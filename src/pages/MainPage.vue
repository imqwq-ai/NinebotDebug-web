<script setup lang="ts">
/**
 * 九号极客座舱 · 移动端 4-Tab Web App（v1.0.0）
 * 默认打开即为 100% 只读的极客座舱（免去启动刷机风险弹窗）；
 * 所有写入操作（刷写固件 / 灯条 RGB / BFG 改档 / 手工发帧）隔离于 Tab 4「工程维护与写入区」，需勾选确认后解锁。
 */

import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useClient } from '../composables/useClient'
import { useToast } from '../composables/useToast'
import { useTheme, type ThemeMode } from '../composables/useTheme'
import { usePwa } from '../composables/usePwa'
import { useGpsSpeed } from '../composables/useGpsSpeed'
import { useWakeLock } from '../composables/useWakeLock'
import { fromHex, toHex } from '../core/bytes'
import { UUID_SERVICE_NINEBOT, UUID_SERVICE_NORDIC } from '../protocol/vendor/constants'
import {
  capacityChoices,
  decodeCapacity,
  disVoltageLabel,
  encodeProfile,
  formatCapacity,
  nominalVoltage,
} from '../protocol/bfg'
import type { AuthBoardMode, BfgState } from '../protocol/types'
import { ASSETS, type FirmwareAsset } from '../data/assets'
import { labelOf } from '../data/firmware-labels'
import { MODELS, boardOfModel, modelById, modelIdOf } from '../data/models'
import { detectModel, maskSerial, modelLabel } from '../data/sn-models'
import {
  A35_PREFIX,
  SN_PREFIX_LABEL,
  buildDeviceRequestOptions,
  matchesScanFilter,
  type ScanFilterMode,
} from '../data/sn-prefixes'
import { loadFirmware } from '../services/firmware'
import { loadBackups, loadSecrets, saveBackup } from '../services/storage'
import { runSelfTest, type TestResult } from '../services/selftest'
import {
  BMS_HIDDEN_SCAN_INDICES,
  clearDiagHistory,
  decodeRegisterPreview,
  diffDiagHistory,
  extractDiagOdoKm,
  formatBmsScanReportText,
  formatChargeLogText,
  formatDiagReportText,
  loadDiagHistory,
  readChargingSample,
  recordDiagHistory,
  runBatteryDiag,
  scanBmsRegisters,
  type BatteryDiagReport,
  type BmsScanReport,
  type ChargeSample,
  type DiagHistoryEntry,
} from '../services/battery-diag'
import {
  CONSUMPTION_PRESETS,
  blendLearnedConsumption,
  estimateTrueRange,
  loadGeekRangeConfig,
  saveGeekRangeConfig,
  type GeekRangeConfig,
} from '../services/range-engine'
import {
  buildDemoChargeSamples,
  buildDemoDiagReport,
  buildDemoTelemetrySnapshot,
  createTelemetrySession,
  loadCachedTelemetry,
  saveCachedTelemetry,
  type TelemetrySession,
  type TelemetrySnapshot,
} from '../services/telemetry'
import {
  clearTripCheckpoint,
  clearTripHistory,
  createRideSession,
  evaluateCheckpointDiff,
  finalizeRideSession,
  formatTripHistoryText,
  loadTripCheckpoint,
  loadTripHistory,
  saveTripCheckpoint,
  saveTripRecord,
  updateRideSession,
  type ActiveRideSession,
  type TripCheckpoint,
  type TripRecord,
} from '../services/trip-tracker'
import {
  buildDemoXrayReport,
  formatVehicleXrayText,
  runVehicleXray,
  type VehicleXrayReport,
} from '../services/vehicle-xray'
import RiskDialog from '../components/RiskDialog.vue'
import CellChart from '../components/CellChart.vue'
import ChargeCurve from '../components/ChargeCurve.vue'

const VERSION = '1.0.2'
const RISK_PHRASE = '我已阅读以上内容并同意解锁工程写入区'

type AppTab = 'cockpit' | 'trips' | 'battery' | 'explore'
const activeTab = ref<AppTab>('cockpit')

const {
  state,
  client,
  pair,
  disconnect,
  pushLog,
  clearLogs,
  forgetSecret,
  forgetAllSecrets,
  hasSavedSecret,
  savedSecretCount,
} = useClient()
const { toasts, pushToast } = useToast()
const { mode: themeMode, resolved: themeResolved, setMode, toggle: toggleTheme } = useTheme()
usePwa()
const {
  gpsSupported,
  gpsActive,
  gpsSpeedKmh,
  gpsMaxSpeedKmh,
  gpsAccuracyM,
  gpsDistanceKm,
  gpsFixCount,
  gpsStatus,
  gpsError,
  startGps,
  stopGps,
  resetStats: resetGpsStats,
} = useGpsSpeed((msg, level) => pushLog(msg, level))
const { wakeSupported, wakeActive, wakeWanted, setWakeLock, toggleWakeLock } = useWakeLock()

/* ------------------------------------------------------------ 环境检测 */
const isIOS =
  /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const hasBluetooth = typeof navigator !== 'undefined' && 'bluetooth' in navigator
const isBluefy = /Bluefy/i.test(navigator.userAgent)
const showIOSNotice = isIOS && !hasBluetooth && !isBluefy

/* ------------------------------------------------------------ 工程写入区安全门（默认锁定，纯只读进入） */
const engineeringUnlocked = ref(false)
const engUnlockModalOpen = ref(false)
const engRiskChecked = ref(false)
const disclaimerOpen = ref(false)

function openEngineeringGate(): void {
  engRiskChecked.value = false
  engUnlockModalOpen.value = true
}

function confirmUnlockEngineering(): void {
  if (!engRiskChecked.value) return
  engineeringUnlocked.value = true
  engUnlockModalOpen.value = false
  pushLog('已解锁工程维护与写入区（请务必核对车型与寄存器）', 'warn')
  pushToast('工程写入区已解锁', 'warn', 3500)
}

function lockEngineeringGate(): void {
  engineeringUnlocked.value = false
  engRiskChecked.value = false
  pushLog('已重新锁定工程维护与写入区', 'info')
}

/* ------------------------------------------------------------ 连接与筛选 */
interface FoundDevice {
  id: string
  name: string
  rssi: number
  device: BluetoothDevice
}

const devices = ref<FoundDevice[]>([])
const deviceMap = new Map<string, BluetoothDevice>()
const scanning = ref(false)
const busy = ref(false)
const lastDeviceId = ref(localStorage.getItem('nb.lastDeviceId') ?? '')
const lastDeviceName = ref(localStorage.getItem('nb.lastDeviceName') ?? '')
const storedBoardMode = localStorage.getItem('nb.authBoardMode')
const authBoardMode = ref<AuthBoardMode>(
  storedBoardMode === '0x04' || storedBoardMode === '0x09' ? storedBoardMode : 'auto',
)
client.setAuthBoardMode(authBoardMode.value)
watch(authBoardMode, (v) => {
  localStorage.setItem('nb.authBoardMode', v)
  client.setAuthBoardMode(v)
  pushLog(`握手目标板号模式：${v}`, 'info')
})

const storedScanFilter = localStorage.getItem('nb.scanFilterMode')
const scanFilterMode = ref<ScanFilterMode>(
  storedScanFilter === 'a35' ||
    storedScanFilter === 'last' ||
    storedScanFilter === 'ninebot' ||
    storedScanFilter === 'all'
    ? storedScanFilter
    : 'a35',
)
watch(scanFilterMode, (v) => {
  localStorage.setItem('nb.scanFilterMode', v)
  const desc: Record<ScanFilterMode, string> = {
    a35: `仅筛选 A35+（前缀 ${A35_PREFIX}）`,
    last: `仅匹配上次车辆（${maskSerial(lastDeviceName.value)}）`,
    ninebot: '显示全部已收录九号前缀设备',
    all: '已关闭过滤，将显示附近全部蓝牙设备',
  }
  pushLog(`扫描筛选：${desc[v]}`, v === 'all' ? 'warn' : 'info')
})

let scanStop: (() => void) | null = null
const scanSupported = computed(() => hasBluetooth && 'requestLEScan' in (navigator.bluetooth ?? {}))

const modelName = computed(() => {
  if (demoMode.value && !state.connected) return 'A35+ (演示)'
  const serial = state.identity?.serial
  if (!serial) return '未连接'
  return modelLabel(detectModel(serial))
})

const maskedSerialLabel = computed(() => {
  if (demoMode.value && !state.connected) return 'NADB****00001'
  return state.identity?.serial ? maskSerial(state.identity.serial) : '待连接'
})

const authBoardLabel = computed(() => {
  const b = state.identity?.authBoard
  if (!b) return '—'
  return b === 0x09 ? '0x09 (VCU/中控)' : `0x${b.toString(16).padStart(2, '0')} (BLE)`
})

const statusText = computed(() => {
  if (busy.value) return '通讯中'
  if (scanning.value) return '扫描中'
  if (telemetryActive.value) return '遥测中'
  if (state.authenticated) return '已认证'
  if (state.connected) return '已连接'
  if (demoMode.value) return '离线演示'
  return '只读就绪'
})
const statusKind = computed(() =>
  state.authenticated ? 'ok' : state.connected || demoMode.value ? 'warn' : 'plain',
)

const hasSavedKey = computed(() => hasSavedSecret(state.identity?.serial))

async function startScan(): Promise<void> {
  if (!hasBluetooth) return pushToast('当前浏览器不支持 Web Bluetooth', 'warn', 5000)
  if (scanning.value) return
  devices.value = []
  deviceMap.clear()
  scanning.value = true
  pushLog('开始扫描附近的蓝牙设备…')

  if (!scanSupported.value) {
    scanning.value = false
    await doPicker()
    return
  }

  try {
    const scan = await (navigator.bluetooth as any).requestLEScan({
      acceptAllAdvertisements: true,
      keepRepeatedDevices: false,
    })
    scanStop = () => scan.stop()
    scan.addEventListener('advertisementreceived', (event: any) => {
      const device: BluetoothDevice = event.device
      if (deviceMap.has(device.id)) return
      if (!matchesScanFilter(device.name, scanFilterMode.value, lastDeviceName.value)) return
      deviceMap.set(device.id, device)
      devices.value.push({
        id: device.id,
        name: device.name || '(无广播名)',
        rssi: event.rssi ?? -127,
        device,
      })
      pushLog(`发现 ${device.name || device.id} · ${event.rssi} dBm`)
    })
    window.setTimeout(stopScan, 10_000)
  } catch (error) {
    scanning.value = false
    pushToast(`扫描失败：${(error as Error).message}`, 'error', 5000)
  }
}

function stopScan(): void {
  if (scanStop) {
    try {
      scanStop()
    } catch {
      /* ignore */
    }
    scanStop = null
  }
  if (scanning.value) {
    scanning.value = false
    pushLog(`扫描结束，共 ${devices.value.length} 个设备`)
  }
}

async function doPicker(): Promise<void> {
  busy.value = true
  try {
    const options = buildDeviceRequestOptions(
      scanFilterMode.value,
      [UUID_SERVICE_NORDIC, UUID_SERVICE_NINEBOT],
      lastDeviceName.value,
    )
    const filterMsg: Record<ScanFilterMode, string> = {
      a35: `打开系统选择器（仅显示 A35+ 前缀 ${A35_PREFIX}）…`,
      last: lastDeviceName.value
        ? `打开系统选择器（仅匹配上次车辆 ${maskSerial(lastDeviceName.value)}）…`
        : `打开系统选择器（仅显示 A35+ 前缀 ${A35_PREFIX}）…`,
      ninebot: `打开系统选择器（只显示九号前缀 ${SN_PREFIX_LABEL}）…`,
      all: '打开系统选择器（显示全部设备）…',
    }
    pushLog(filterMsg[scanFilterMode.value])
    await client.pickDevice(options)
    if (client.device) rememberDevice(client.device)
    await afterConnect()
  } catch (error) {
    pushToast(`连接失败：${(error as Error).message}`, 'error', 5000)
  } finally {
    busy.value = false
  }
}

async function waitForDeviceAdvertisement(device: BluetoothDevice, timeoutMs = 2500): Promise<void> {
  const dev = device as BluetoothDevice & {
    watchAdvertisements?: (opts?: { signal?: AbortSignal }) => Promise<void>
  }
  if (device.gatt?.connected || typeof dev.watchAdvertisements !== 'function') return
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | null = null
  await new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      dev.removeEventListener('advertisementreceived', done)
      try {
        ac?.abort()
      } catch {
        /* ignore */
      }
      resolve()
    }
    dev.addEventListener('advertisementreceived', done, { once: true })
    timer = setTimeout(done, timeoutMs)
    dev.watchAdvertisements?.(ac ? { signal: ac.signal } : undefined).catch(done)
  })
}

async function reconnectLast(): Promise<void> {
  const bt = navigator.bluetooth as any
  if (!bt?.getDevices) return pushToast('当前浏览器不支持「直连上次设备」，请点一键连车', 'warn', 4000)
  busy.value = true
  try {
    const list: BluetoothDevice[] = await bt.getDevices()
    const target = list.find((d) => d.id === lastDeviceId.value) ?? list[0]
    if (!target) {
      pushToast('没有已授权的设备，请先扫描连接一次', 'warn', 4000)
      return
    }
    pushLog(`直连 ${maskSerial(target.name || target.id)}…`)
    await waitForDeviceAdvertisement(target, 2500)
    await client.connectDevice(target, target.name || lastDeviceName.value)
    rememberDevice(target)
    await afterConnect()
  } catch (error) {
    pushToast(`直连失败：${(error as Error).message}`, 'error', 5000)
  } finally {
    busy.value = false
  }
}

async function connectTo(found: FoundDevice): Promise<void> {
  stopScan()
  const name = found.name === '(无广播名)' ? '' : found.name
  busy.value = true
  try {
    pushLog(`正在连接 ${maskSerial(name || found.id)}…`)
    await client.connectDevice(found.device, name)
    rememberDevice(found.device)
    await afterConnect()
  } catch (error) {
    pushToast(`连接失败：${(error as Error).message}`, 'error', 5000)
  } finally {
    busy.value = false
  }
}

function rememberDevice(device: BluetoothDevice): void {
  lastDeviceId.value = device.id
  lastDeviceName.value = device.name ?? ''
  localStorage.setItem('nb.lastDeviceId', device.id)
  localStorage.setItem('nb.lastDeviceName', device.name ?? '')
}

async function afterConnect(): Promise<void> {
  if (demoMode.value) {
    exitDemoMode(true)
  }
  const identity = state.identity
  if (!identity) return
  const advName = client.device?.name?.trim() || identity.serial
  lastDeviceName.value = advName
  localStorage.setItem('nb.lastDeviceName', advName)
  const match = detectModel(identity.serial)
  if (match) {
    pushLog(`识别车型：${match.displayName}（SN 前缀 ${match.prefix}）`, 'ok')
    if (match.modelId) {
      modelFilter.value = match.modelId
      selectedKey.value = firmware.find((f) => f.modelId === match.modelId)?.key ?? selectedKey.value
    }
  }
  const secretHex = loadSecrets()[identity.serial]
  if (identity.savedKey && secretHex) {
    pushLog('使用本机保存的密钥自动登录…')
    try {
      await client.login(fromHex(secretHex), { disconnectOnFail: false, timeoutMs: 5000 })
      pushToast('已认证，可开启实时遥测或全景体检', 'ok')
    } catch (error) {
      forgetSecret(identity.serial)
      pushLog(
        `自动登录失败：${(error as Error).message}；已清除本机旧密钥，请点「临时配对认证」重新配对`,
        'warn',
      )
      pushToast(
        state.connected
          ? '本机旧密钥已失效并清除，请点「临时配对」'
          : '旧密钥失效且车辆已断开，请重新连接后配对',
        'warn',
        6000,
      )
    }
  } else {
    pushToast('已连接，请点「临时配对」并在车上按确认键', 'info', 4000)
  }
}

async function doPair(): Promise<void> {
  busy.value = true
  try {
    pushToast('请在车辆按键上确认配对（60 秒）', 'info', 5000)
    await pair()
    pushToast('配对成功', 'ok')
  } catch (error) {
    pushToast(`配对失败：${(error as Error).message}`, 'error', 6000)
  } finally {
    busy.value = false
  }
}

function doDisconnect(): void {
  stopTelemetryLoop()
  telemetrySession = null
  telemetrySkipped.value = []
  stopChargeMonitor()
  stopBmsHiddenScan()
  disconnect()
  pushLog('已主动断开车辆', 'warn')
}

async function doLogin(): Promise<void> {
  const serial = state.identity?.serial
  const hex = serial ? loadSecrets()[serial] : undefined
  if (!hex) return pushToast('本机没有这台车的密钥，请先配对', 'warn', 4000)
  busy.value = true
  try {
    await client.login(fromHex(hex), { disconnectOnFail: false, timeoutMs: 6000 })
    pushToast('认证成功', 'ok')
  } catch (error) {
    if (serial) forgetSecret(serial)
    pushLog(`认证失败：${(error as Error).message}；已清除本机旧密钥，请重新配对`, 'warn')
    pushToast(`认证失败：${(error as Error).message}`, 'error', 5000)
  } finally {
    busy.value = false
  }
}

function doClearSecrets(): void {
  forgetAllSecrets()
  pushLog('已清除本机保存的所有车辆配对密钥', 'warn')
  pushToast('已清除本机密钥，下次连接请重新配对', 'info', 4000)
}

function primaryConnectAction(): void {
  if (!state.connected) {
    void startScan()
  } else if (!state.authenticated) {
    if (hasSavedKey.value) void doLogin()
    else void doPair()
  } else if (!telemetryActive.value) {
    startTelemetry()
  } else {
    stopTelemetry()
  }
}

const primaryCtaLabel = computed(() => {
  if (scanning.value) return '扫描中…'
  if (busy.value) return '通讯中…'
  if (!state.connected) return '一键连车'
  if (!state.authenticated) return hasSavedKey.value ? '密钥认证' : '临时配对'
  return telemetryActive.value ? '停止遥测' : '开启遥测'
})

/* ------------------------------------------------------------ 离线演示模式 */
const demoMode = ref(false)
const liveSnap = ref<TelemetrySnapshot | null>(loadCachedTelemetry())
let preDemoSnap: TelemetrySnapshot | null = null
let preDemoDiag: BatteryDiagReport | null = null
let preDemoCharge: ChargeSample[] = []
let preDemoXray: VehicleXrayReport | null = null

function enterDemoMode(): void {
  if (state.connected) {
    pushToast('当前已连接实车，无需开启演示模式', 'info')
    return
  }
  demoMode.value = true
  preDemoSnap = liveSnap.value
  preDemoDiag = diagReport.value
  preDemoCharge = chargeSamples.value
  preDemoXray = xrayReport.value

  liveSnap.value = buildDemoTelemetrySnapshot()
  diagReport.value = buildDemoDiagReport()
  chargeSamples.value = buildDemoChargeSamples().reverse()
  xrayReport.value = buildDemoXrayReport()
  pushToast('已加载离线演示数据（合成占位，非实车数据）', 'info', 3500)
}

function exitDemoMode(silent = false): void {
  if (!demoMode.value) return
  demoMode.value = false
  liveSnap.value = preDemoSnap ?? loadCachedTelemetry()
  diagReport.value = preDemoDiag
  chargeSamples.value = preDemoCharge
  xrayReport.value = preDemoXray
  preDemoSnap = null
  preDemoDiag = null
  preDemoCharge = []
  preDemoXray = null
  if (!silent) pushToast('已退出演示模式', 'info', 2500)
}

function toggleDemoMode(): void {
  if (demoMode.value) exitDemoMode()
  else enterDemoMode()
}

/* ------------------------------------------------------------ 真实续航引擎 */
const rangeCfg = ref<GeekRangeConfig>(loadGeekRangeConfig())
watch(
  rangeCfg,
  (val) => {
    saveGeekRangeConfig(val)
  },
  { deep: true },
)

function applyRangePreset(ahPerKm: number): void {
  rangeCfg.value = { ...rangeCfg.value, consumptionAhPerKm: ahPerKm }
}

const activeTempC = computed(() => {
  const t = liveSnap.value?.bmsTempC ?? diagReport.value?.summary.bmsTempC ?? null
  return t ? Math.min(t[0], t[1]) : null
})

const rangeEstimate = computed(() => {
  const snap = liveSnap.value
  const d = diagReport.value?.summary
  return estimateTrueRange(
    {
      remMah: snap?.remMah ?? d?.bmsRemMah ?? null,
      bmsFullMah: snap?.bmsFullMah ?? d?.bmsFullMah ?? null,
      soc: snap?.disSoc ?? snap?.bmsSoc ?? d?.disSoc ?? d?.bmsSoc ?? null,
      officialRangeKm: snap?.officialRangeKm ?? d?.disLeftKm ?? null,
      preciseRangeKm: snap?.preciseRangeKm ?? (d?.disEstRaw !== null && d?.disEstRaw !== undefined ? d.disEstRaw * 0.1 : null),
      tempC: activeTempC.value,
    },
    rangeCfg.value,
  )
})

const rangeBarScale = computed(() => {
  const vals = [
    rangeEstimate.value.safeRangeKm ?? 0,
    rangeEstimate.value.trueRangeKm ?? 0,
    rangeEstimate.value.officialRangeKm ?? 0,
    10,
  ]
  return Math.max(...vals)
})

const barPct = (km: number | null): string => {
  if (km === null || km <= 0) return '0%'
  return `${Math.min(100, Math.round((km / rangeBarScale.value) * 100))}%`
}

/* ------------------------------------------------------------ HUD 实时遥测（严格串行只读） */
type SpeedSource = 'auto' | 'gps' | 'ble'
const speedSource = ref<SpeedSource>('auto')
const telemetryActive = ref(false)
const telemetryPolling = ref(false)
const telemetrySkipped = ref<string[]>([])
let telemetryWanted = false
let telemetrySession: TelemetrySession | null = null
let telemetryTimer: ReturnType<typeof setTimeout> | null = null

const primarySpeed = computed(() => {
  const gps = gpsSpeedKmh.value
  const ble = liveSnap.value?.bleSpeedKmh ?? null
  if (speedSource.value === 'gps') return { value: gps, label: gpsActive.value ? 'GPS 卫星真速' : 'GPS 未开启' }
  if (speedSource.value === 'ble') return { value: ble, label: 'BLE 0x26 轮速' }
  if (gpsActive.value && gps !== null) return { value: gps, label: 'GPS 卫星真速' }
  if (ble !== null) return { value: ble, label: 'BLE 0x26 轮速' }
  return { value: null, label: '待机中' }
})

const maxCombinedSpeedKmh = computed(() =>
  Math.max(gpsMaxSpeedKmh.value, liveSnap.value?.maxBleSpeedKmh ?? 0),
)

const isOverGb25 = computed(() => (primarySpeed.value.value ?? 0) > 25.5)

const powerState = computed(() => {
  const p = liveSnap.value?.livePowerW ?? null
  const src = liveSnap.value?.powerSource === 'bms' ? ' · BMS实算' : liveSnap.value?.powerSource === 'dis' ? ' · DIS' : ''
  if (p === null) return { text: '—', kind: '', regenWidth: '0%', driveWidth: '0%', tag: '待机' }
  if (p < -15) {
    const pct = Math.min(25, (Math.abs(p) / 400) * 25)
    const isCharging = (liveSnap.value?.bmsCurrentA ?? 0) > 0.3 && (primarySpeed.value.value ?? 0) < 0.8
    return {
      text: `${Math.abs(p)} W`,
      kind: 'regen',
      regenWidth: `${pct}%`,
      driveWidth: '0%',
      tag: (isCharging ? '充电中' : '回收') + src,
    }
  }
  const pct = Math.min(75, (Math.max(0, p) / 1500) * 75)
  return {
    text: `${p} W`,
    kind: p >= 1100 ? 'peak' : p >= 700 ? 'high' : '',
    regenWidth: '0%',
    driveWidth: `${pct}%`,
    tag: (p > 15 ? '驱动' : '待机') + src,
  }
})

const powerSparkPoints = computed(() => {
  const arr = liveSnap.value?.powerHistory ?? []
  if (arr.length < 2) return { line: '', zeroY: 26 }
  const maxAbs = Math.max(250, ...arr.map((v) => Math.abs(v)))
  const minV = Math.min(-60, ...arr)
  const maxV = Math.max(maxAbs, ...arr)
  const span = Math.max(100, maxV - minV)
  const line = arr
    .map((v, i) => {
      const x = (i / (arr.length - 1)) * 280
      const y = 4 + (1 - (v - minV) / span) * 28
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
  const zeroY = 4 + (1 - (0 - minV) / span) * 28
  return { line, zeroY }
})

function scheduleTelemetryNext(delayMs = 550): void {
  if (telemetryTimer) clearTimeout(telemetryTimer)
  telemetryTimer = setTimeout(() => {
    void pollTelemetryOnce()
  }, delayMs)
}

async function pollTelemetryOnce(): Promise<void> {
  if (!telemetryWanted || !state.authenticated) {
    stopTelemetryLoop()
    return
  }
  if (oneShotBusy.value || telemetryPolling.value) return
  if (!telemetrySession) {
    telemetrySession = createTelemetrySession(diagSummary.value?.bmsModule ?? 0x07)
  }
  telemetryPolling.value = true
  try {
    const { snapshot, disconnected } = await telemetrySession.pollTick((m, idx, len, t) =>
      client.probeRegister(m, idx, len, t),
    )
    if (disconnected || !state.authenticated) {
      stopTelemetryLoop()
      pushToast('蓝牙已断开，停止实时遥测', 'warn', 3500)
      return
    }
    liveSnap.value = snapshot
    telemetrySkipped.value = telemetrySession.getSkippedRegisters()
    if (snapshot.tickCount % 6 === 0) saveCachedTelemetry(snapshot)
    maybeAutoSeedCheckpoint()
    if (activeRide.value) {
      activeRide.value = updateRideSession(activeRide.value, {
        odoKm: snapshot.odoKm,
        remMah: snapshot.remMah,
        gpsDistanceKm: gpsDistanceKm.value,
        speedKmh: primarySpeed.value.value,
        livePowerW: snapshot.livePowerW,
        voltageSagV: snapshot.voltageSagV,
      })
    }
  } catch (error) {
    pushLog(`[hud] 遥测异常：${(error as Error).message}`, 'warn')
  } finally {
    telemetryPolling.value = false
    if (telemetryWanted && state.authenticated && !oneShotBusy.value) {
      scheduleTelemetryNext(550)
    }
  }
}

function startTelemetry(): void {
  if (!state.authenticated) {
    pushToast('请先连接并完成车辆认证', 'warn')
    return
  }
  if (chargeMonActive.value || diagBusy.value || bmsScanBusy.value || xrayBusy.value || flashBusy.value) {
    pushToast('请先停止或等待当前蓝牙任务完成', 'warn')
    return
  }
  telemetryWanted = true
  telemetryActive.value = true
  if (!telemetrySession || telemetrySkipped.value.includes('0x01:0x26')) {
    telemetrySession = createTelemetrySession(diagSummary.value?.bmsModule ?? 0x07)
    telemetrySkipped.value = []
  }
  pushLog('[hud] 已开启只读实时遥测', 'info')
  void pollTelemetryOnce()
}

function stopTelemetryLoop(): void {
  if (telemetryTimer) {
    clearTimeout(telemetryTimer)
    telemetryTimer = null
  }
  telemetryActive.value = false
  telemetryWanted = false
}

function stopTelemetry(): void {
  stopTelemetryLoop()
  if (liveSnap.value && !liveSnap.value.isDemo) saveCachedTelemetry(liveSnap.value)
  pushLog('[hud] 已停止实时遥测', 'info')
}

async function runWithTelemetryPaused<T>(fn: () => Promise<T>): Promise<T> {
  const resume = telemetryWanted
  if (telemetryTimer) {
    clearTimeout(telemetryTimer)
    telemetryTimer = null
  }
  while (telemetryPolling.value) {
    await new Promise((r) => setTimeout(r, 60))
  }
  try {
    return await fn()
  } finally {
    if (resume && telemetryWanted && state.authenticated && !chargeMonActive.value) {
      scheduleTelemetryNext(450)
    }
  }
}

function toggleGps(): void {
  if (gpsActive.value) {
    stopGps()
    pushLog('[gps] 已关闭 GPS 测速', 'info')
  } else {
    startGps()
    pushLog('[gps] 已开启 GPS 真实时速追踪', 'info')
  }
}

async function onToggleWakeLock(): Promise<void> {
  if (!wakeSupported) {
    pushToast('当前浏览器不支持屏幕常亮 API', 'warn', 3500)
    return
  }
  const ok = await toggleWakeLock()
  if (!ok) pushToast('屏幕常亮请求被系统拒绝', 'warn', 3000)
  else pushToast(wakeWanted.value ? '已开启骑行屏幕常亮' : '已关闭屏幕常亮', 'ok', 2200)
}

/* ------------------------------------------------------------ 行程与锚点差分 */
const checkpoint = ref<TripCheckpoint | null>(loadTripCheckpoint())
const tripHistory = ref<TripRecord[]>(loadTripHistory())
const activeRide = ref<ActiveRideSession | null>(null)

const diagOdoKm = computed(() => (diagReport.value ? extractDiagOdoKm(diagReport.value.entries) : null))

const currentAnchorSource = computed(() => {
  const s = liveSnap.value
  const d = diagReport.value?.summary
  return {
    odoKm: s?.odoKm ?? diagOdoKm.value ?? null,
    remMah: s?.remMah ?? d?.bmsRemMah ?? null,
    soc: s?.disSoc ?? s?.bmsSoc ?? d?.disSoc ?? d?.bmsSoc ?? null,
    voltageV: s?.busVoltageV ?? s?.bmsVoltageV ?? d?.bmsVoltageV ?? null,
  }
})

const checkpointDiff = computed(() =>
  evaluateCheckpointDiff(checkpoint.value, currentAnchorSource.value, rangeCfg.value.nominalVoltageV),
)

function maybeAutoSeedCheckpoint(): void {
  if (demoMode.value || !state.authenticated || checkpoint.value !== null) return
  const cur = currentAnchorSource.value
  if (cur.odoKm === null || cur.remMah === null) return
  const cp: TripCheckpoint = {
    timestamp: new Date().toISOString(),
    odoKm: cur.odoKm,
    remMah: cur.remMah,
    soc: cur.soc,
    voltageV: cur.voltageV,
  }
  saveTripCheckpoint(cp)
  checkpoint.value = cp
  pushLog('[trip] 已自动记录首次实车里程锚点', 'ok')
}

function setNewCheckpoint(): void {
  if (demoMode.value && !state.authenticated) {
    pushToast('当前为离线演示模式，连接实车后即可保存真实锚点', 'info')
    return
  }
  const cur = currentAnchorSource.value
  if (cur.odoKm === null || cur.remMah === null) {
    pushToast('需要读取到总里程 (0xB7) 与剩余 mAh (0x31) 后才能设锚点', 'warn', 4000)
    return
  }
  const cp: TripCheckpoint = {
    timestamp: new Date().toISOString(),
    odoKm: cur.odoKm,
    remMah: cur.remMah,
    soc: cur.soc,
    voltageV: cur.voltageV,
  }
  saveTripCheckpoint(cp)
  checkpoint.value = cp
  pushLog(`[trip] 已记录里程锚点：${cp.odoKm.toFixed(3)} km / ${cp.remMah} mAh`, 'ok')
  pushToast('已设当前状态为新锚点', 'ok')
}

function removeCheckpoint(): void {
  clearTripCheckpoint()
  checkpoint.value = null
  pushToast('已清除里程锚点', 'info')
}

function archiveCheckpointRide(): void {
  if (demoMode.value && !state.authenticated) {
    pushToast('当前为离线演示模式，连接实车后即可保存真实锚点', 'info')
    return
  }
  const diff = checkpointDiff.value
  if (diff.status !== 'valid-ride' || diff.deltaKm === null || diff.usedMah === null || !checkpoint.value) {
    return
  }
  const record: TripRecord = {
    id: `cp-${Date.now()}`,
    source: 'checkpoint',
    startedAt: checkpoint.value.timestamp,
    endedAt: new Date().toISOString(),
    distanceKm: diff.deltaKm,
    usedMah: diff.usedMah,
    usedWh: diff.estUsedWh,
    ahPerKm: diff.ahPerKm,
    whPerKm: diff.whPerKm,
    maxSpeedKmh: null,
    maxPowerW: null,
    maxSagV: null,
  }
  tripHistory.value = saveTripRecord(record)

  if (rangeCfg.value.autoLearnConsumption) {
    const learned = blendLearnedConsumption(rangeCfg.value.consumptionAhPerKm, diff.deltaKm, diff.usedMah)
    if (learned.updated) {
      rangeCfg.value = { ...rangeCfg.value, consumptionAhPerKm: learned.nextAhPerKm }
      pushToast(`已归档并学习新电耗：${learned.nextAhPerKm.toFixed(3)} Ah/km`, 'ok', 4500)
    } else {
      pushToast('已归档本次锚点行程', 'ok')
    }
  } else {
    pushToast('已归档本次锚点行程', 'ok')
  }
  setNewCheckpoint()
}

function startRideRecording(): void {
  resetGpsStats()
  telemetrySession?.resetPeaks()
  activeRide.value = createRideSession({
    odoKm: currentAnchorSource.value.odoKm,
    remMah: currentAnchorSource.value.remMah,
  })
  if (!gpsActive.value && gpsSupported) startGps()
  if (state.authenticated && !telemetryWanted) startTelemetry()
  void setWakeLock(true)
  pushToast('已开始记录本次骑行', 'ok')
}

function stopAndArchiveRide(): void {
  if (!activeRide.value) return
  const rec = finalizeRideSession(activeRide.value, rangeCfg.value.nominalVoltageV)
  activeRide.value = null
  if (rec.distanceKm >= 0.05 || (rec.usedWh ?? 0) > 0) {
    tripHistory.value = saveTripRecord(rec)
    if (rangeCfg.value.autoLearnConsumption && rec.usedMah !== null) {
      const learned = blendLearnedConsumption(rangeCfg.value.consumptionAhPerKm, rec.distanceKm, rec.usedMah)
      if (learned.updated) {
        rangeCfg.value = { ...rangeCfg.value, consumptionAhPerKm: learned.nextAhPerKm }
        pushToast(`骑行已归档，电耗更新为 ${learned.nextAhPerKm.toFixed(3)} Ah/km`, 'ok', 4500)
        return
      }
    }
    pushToast(`已归档 ${rec.distanceKm.toFixed(2)} km 骑行记录`, 'ok')
  } else {
    pushToast('距离过短，未写入历史账本', 'info')
  }
}

async function copyTripHistory(): Promise<void> {
  await copyTextToClipboard(formatTripHistoryText(tripHistory.value), '已复制行程能耗账本')
}

function doClearTripHistory(): void {
  clearTripHistory()
  tripHistory.value = []
  pushToast('已清空行程历史', 'info')
}

/* ------------------------------------------------------------ 全景电池诊断 & 历史趋势 */
const diagBusy = ref(false)
const diagDone = ref(0)
const diagTotal = ref(0)
const diagCurrent = ref('')
const diagReport = ref<BatteryDiagReport | null>(null)
const diagHistory = ref<DiagHistoryEntry[]>(loadDiagHistory())

const diagPercent = computed(() =>
  diagTotal.value > 0 ? Math.min(100, Math.round((diagDone.value * 100) / diagTotal.value)) : 0,
)
const diagSummary = computed(() => diagReport.value?.summary ?? null)
const diagOkCount = computed(() => diagReport.value?.entries.filter((e) => e.ok).length ?? 0)
const latestDiagDiff = computed(() =>
  diagHistory.value.length >= 2 ? diffDiagHistory(diagHistory.value[0]!, diagHistory.value[1]!) : null,
)

/* ------------------------------------------------------------ 充电监测 & 0x07 隐藏扫描 & 整车透视 */
const bmsScanBusy = ref(false)
const bmsScanDone = ref(0)
const bmsScanTotal = ref(0)
const bmsScanCurrent = ref('')
const bmsScanReport = ref<BmsScanReport | null>(null)
const bmsScanStopFlag = ref(false)
const bmsScanPercent = computed(() =>
  bmsScanTotal.value > 0 ? Math.min(100, Math.round((bmsScanDone.value * 100) / bmsScanTotal.value)) : 0,
)

const chargeMonActive = ref(false)
const chargeMonPolling = ref(false)
const chargeSamples = ref<ChargeSample[]>([])
let chargeTimer: ReturnType<typeof setTimeout> | null = null

const xrayBusy = ref(false)
const xrayDone = ref(0)
const xrayTotal = ref(0)
const xrayCurrent = ref('')
const xrayReport = ref<VehicleXrayReport | null>(null)
const xrayPercent = computed(() =>
  xrayTotal.value > 0 ? Math.min(100, Math.round((xrayDone.value * 100) / xrayTotal.value)) : 0,
)

/* ------------------------------------------------------------ 工程区状态 */
const firmware = Object.entries(ASSETS).map(([key, asset]) => ({
  key,
  asset: asset as FirmwareAsset,
  label: labelOf(key, (asset as FirmwareAsset).label),
  modelId: modelIdOf(key),
}))
const modelFilter = ref<string>('dis')
const selectedKey = ref<string>(firmware.find((f) => f.modelId === 'dis')?.key ?? '')
const flashBusy = ref(false)
const flashPercent = ref(0)
const flashStage = ref('')
const flashConfirmOpen = ref(false)

const visibleFirmware = computed(() =>
  modelFilter.value === 'all' ? firmware : firmware.filter((f) => f.modelId === modelFilter.value),
)
const selected = computed(() => firmware.find((f) => f.key === selectedKey.value) ?? null)
const selectedModel = computed(() =>
  selected.value ? modelById(selected.value.modelId) : modelById(modelFilter.value),
)

const QUICK_COLORS = [
  { name: '白', hex: '#FFFFFF' },
  { name: '红', hex: '#FF3B30' },
  { name: '绿', hex: '#34C759' },
  { name: '蓝', hex: '#0A84FF' },
  { name: '关', hex: '#000000' },
]
const lightColor = ref('#FFFFFF')
const whiteFixed = ref(true)
const noResponseWrite = ref(true)
const lightsBusy = ref(false)

const payload = computed(() => {
  const hex = lightColor.value
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  const w = whiteFixed.value ? 255 : r === 255 && g === 255 && b === 255 ? 255 : 0
  return new Uint8Array([r, g, b, w])
})

const bfg = ref<BfgState | null>(null)
const voltageCode = ref(0)
const capacityIndex = ref(0)
const bfgBusy = ref(false)
const bfgConfirmOpen = ref(false)
const pairGuideOpen = ref(false)
const captureBle = ref(false)
watch(captureBle, (v) => {
  client.setCapture(v)
  pushLog(v ? '已开启原始 BLE 抓包' : '已关闭原始 BLE 抓包', v ? 'warn' : 'info')
})
const rawConfirmOpen = ref(false)
const rawHex = ref('')
const choices = computed(() => capacityChoices(voltageCode.value))
const targetProfile = computed(() => encodeProfile(capacityIndex.value, voltageCode.value))
const bfgDirty = computed(() => !!bfg.value && bfg.value.profile !== targetProfile.value)

const oneShotBusy = computed(
  () =>
    diagBusy.value ||
    bmsScanBusy.value ||
    chargeMonActive.value ||
    xrayBusy.value ||
    busy.value ||
    bfgBusy.value ||
    flashBusy.value ||
    lightsBusy.value,
)

const fmtV = (v: number | null): string => (v !== null ? `${v.toFixed(2)}V` : '—')
const fmtAh = (mah: number | null): string => (mah !== null ? `${(mah / 1000).toFixed(2)} Ah` : '—')
const fmtPct = (p: number | null): string => (p !== null ? `${p}%` : '—')
const fmtAmp = (a: number | null): string => (a !== null ? `${a.toFixed(2)}A` : '—')

const diagMetaNow = () => ({
  serial: state.identity?.serial ?? (demoMode.value ? 'NADB0000000001' : null),
  modelName: modelName.value,
  authBoard: state.identity?.authBoard ?? null,
  appVersion: VERSION,
  gatt: client.getGattSummary(),
})

async function copyTextToClipboard(text: string, okMsg: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      throw new Error('clipboard api unavailable')
    }
    pushToast(okMsg, 'ok')
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-9999px'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    pushToast(ok ? okMsg : '复制失败，请从日志查看', ok ? 'ok' : 'warn', 4000)
  }
}

async function startBatteryDiag(): Promise<void> {
  if (!state.authenticated) return pushToast('请先连接并完成认证', 'warn')
  if (oneShotBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  diagBusy.value = true
  diagDone.value = 0
  diagTotal.value = 46
  diagCurrent.value = '准备只读体检…'
  try {
    const report = await runWithTelemetryPaused(() =>
      runBatteryDiag(
        (mod, idx, len, timeoutMs) => client.probeRegister(mod, idx, len, timeoutMs),
        diagMetaNow(),
        {
          onProgress: (done, total, label) => {
            diagDone.value = done
            diagTotal.value = total
            diagCurrent.value = label
          },
          onLog: (msg, level = 'info') => pushLog(msg, level),
        },
      ),
    )
    diagReport.value = report
    if (!report.abortedDisconnected && report.summary.bmsModule) {
      diagHistory.value = recordDiagHistory(report)
      maybeAutoSeedCheckpoint()
    }
    pushToast(
      report.abortedDisconnected ? '体检因断连中断（已保留已读结果）' : '锂电全景体检完成',
      report.abortedDisconnected ? 'warn' : 'ok',
      4000,
    )
  } catch (error) {
    pushToast(`体检异常：${(error as Error).message}`, 'error', 5000)
  } finally {
    diagBusy.value = false
  }
}

async function copyDiagReport(): Promise<void> {
  if (!diagReport.value) return
  await copyTextToClipboard(formatDiagReportText(diagReport.value), '已复制脱敏体检报告')
}

function doClearDiagHistory(): void {
  clearDiagHistory()
  diagHistory.value = []
  pushToast('已清空体检历史趋势', 'info')
}

async function startVehicleXray(): Promise<void> {
  if (!state.authenticated) return pushToast('请先连接并完成认证', 'warn')
  if (oneShotBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  xrayBusy.value = true
  xrayDone.value = 0
  xrayTotal.value = 24
  xrayCurrent.value = '准备整车透视…'
  try {
    const report = await runWithTelemetryPaused(() =>
      runVehicleXray(
        (mod, idx, len, timeoutMs) => client.probeRegister(mod, idx, len, timeoutMs),
        diagMetaNow(),
        {
          onProgress: (done, total, label) => {
            xrayDone.value = done
            xrayTotal.value = total
            xrayCurrent.value = label
          },
          onLog: (msg, level = 'info') => pushLog(msg, level),
        },
      ),
    )
    xrayReport.value = report
    pushToast(
      report.abortedDisconnected ? '透视因断连中断' : `整车透视完成：解码 ${report.flags.length} 项开关位`,
      report.abortedDisconnected ? 'warn' : 'ok',
      4000,
    )
  } catch (error) {
    pushToast(`透视异常：${(error as Error).message}`, 'error', 5000)
  } finally {
    xrayBusy.value = false
  }
}

async function copyXrayReport(): Promise<void> {
  if (!xrayReport.value) return
  await copyTextToClipboard(formatVehicleXrayText(xrayReport.value), '已复制整车透视报告')
}

async function startBmsHiddenScan(): Promise<void> {
  if (!state.authenticated) return pushToast('请先连接并完成认证', 'warn')
  if (oneShotBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  bmsScanBusy.value = true
  bmsScanStopFlag.value = false
  bmsScanDone.value = 0
  bmsScanTotal.value = BMS_HIDDEN_SCAN_INDICES.length
  bmsScanCurrent.value = '准备扫描 0x07 隐藏寄存器…'
  const mod = diagSummary.value?.bmsModule ?? 0x07
  try {
    const report = await runWithTelemetryPaused(() =>
      scanBmsRegisters(
        (m, idx, len, timeoutMs) => client.probeRegister(m, idx, len, timeoutMs),
        mod,
        diagMetaNow(),
        {
          onProgress: (done, total, label) => {
            bmsScanDone.value = done
            bmsScanTotal.value = total
            bmsScanCurrent.value = label
          },
          onLog: (msg, level = 'info') => pushLog(msg, level),
          shouldStop: () => bmsScanStopFlag.value,
        },
      ),
    )
    bmsScanReport.value = report
    pushToast(
      report.abortedDisconnected
        ? '扫描因断连中断'
        : report.aborted
          ? `扫描已停止（命中 ${report.hits.length} 项）`
          : `隐藏扫描完成：命中 ${report.hits.length} 项`,
      report.abortedDisconnected ? 'warn' : 'ok',
      4000,
    )
  } catch (error) {
    pushToast(`隐藏扫描异常：${(error as Error).message}`, 'error', 5000)
  } finally {
    bmsScanBusy.value = false
  }
}

function stopBmsHiddenScan(): void {
  if (!bmsScanBusy.value) return
  bmsScanStopFlag.value = true
  bmsScanCurrent.value = '正在停止…'
}

async function copyBmsScanReport(): Promise<void> {
  if (!bmsScanReport.value) return
  await copyTextToClipboard(formatBmsScanReportText(bmsScanReport.value), '已复制 0x07 隐藏扫描报告')
}

async function pollChargeOnce(): Promise<void> {
  if (!chargeMonActive.value || !state.authenticated) {
    stopChargeMonitor()
    return
  }
  if (chargeMonPolling.value) return
  chargeMonPolling.value = true
  const mod = diagSummary.value?.bmsModule ?? 0x07
  try {
    const sample = await readChargingSample(
      (m, idx, len, timeoutMs) => client.probeRegister(m, idx, len, timeoutMs),
      mod,
    )
    chargeSamples.value = [sample, ...chargeSamples.value].slice(0, 120)
    if (sample.disconnected || !state.authenticated) {
      stopChargeMonitor()
      pushToast('蓝牙已断开，停止充电监测', 'warn', 4000)
      return
    }
    if (chargeMonActive.value) {
      chargeTimer = setTimeout(() => {
        void pollChargeOnce()
      }, 5000)
    }
  } catch (error) {
    pushLog(`[charge-mon] 采样失败：${(error as Error).message}`, 'warn')
    if (chargeMonActive.value && state.authenticated) {
      chargeTimer = setTimeout(() => {
        void pollChargeOnce()
      }, 5000)
    } else {
      stopChargeMonitor()
    }
  } finally {
    chargeMonPolling.value = false
  }
}

function startChargeMonitor(): void {
  if (!state.authenticated) return pushToast('请先连接并完成认证', 'warn')
  if (oneShotBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  if (telemetryWanted) stopTelemetryLoop()
  chargeMonActive.value = true
  pushLog('[charge-mon] 开启充电曲线实时监测（每 5 秒只读采样）', 'info')
  pushToast('已开启充电实时监测（自动暂停骑行遥测）', 'ok')
  void pollChargeOnce()
}

function stopChargeMonitor(): void {
  if (chargeTimer) {
    clearTimeout(chargeTimer)
    chargeTimer = null
  }
  if (chargeMonActive.value) {
    chargeMonActive.value = false
    pushLog('[charge-mon] 已停止充电实时监测', 'info')
  }
}

function clearChargeSamples(): void {
  chargeSamples.value = []
}

async function copyChargeLog(): Promise<void> {
  if (chargeSamples.value.length === 0) return
  const chronological = [...chargeSamples.value].reverse()
  await copyTextToClipboard(formatChargeLogText(chronological, diagMetaNow()), '已复制充电监测记录')
}

watch(
  () => state.authenticated,
  (ok) => {
    if (!ok) {
      stopTelemetryLoop()
      telemetrySession = null
      telemetrySkipped.value = []
      stopChargeMonitor()
      stopBmsHiddenScan()
    }
  },
)

/* ------------------------------------------------------------ 只读探测台 */
const probeModule = ref(0x01)
const probeIndex = ref('0x26')
const probeLength = ref(2)
const probeResult = ref('')

async function readProbe(): Promise<void> {
  if (!state.authenticated) return pushToast('请先连接并完成认证', 'warn')
  const idx = Number(probeIndex.value.startsWith('0x') ? probeIndex.value : `0x${probeIndex.value}`)
  if (!Number.isFinite(idx)) return pushToast('索引不是合法 hex', 'warn')
  const res = await runWithTelemetryPaused(() =>
    client.probeRegister(probeModule.value, idx, probeLength.value, 2500),
  )
  if (res.ok && res.data) {
    const preview = decodeRegisterPreview(res.data)
    probeResult.value = preview
    pushLog(
      `读 [0x${probeModule.value.toString(16).padStart(2, '0')}:0x${idx.toString(16).padStart(2, '0')}] (${res.elapsedMs}ms) ${preview}`,
      'ok',
    )
  } else {
    const msg = res.reason === 'timeout' ? '无应答 (超时，未断连)' : `失败 (${res.error ?? res.reason})`
    probeResult.value = msg
    pushLog(
      `读 [0x${probeModule.value.toString(16).padStart(2, '0')}:0x${idx.toString(16).padStart(2, '0')}] ${msg}`,
      'warn',
    )
    pushToast(msg, 'warn', 3500)
  }
}

/* ------------------------------------------------------------ 工程区操作（仅解锁后可见） */
function pickModel(id: string): void {
  modelFilter.value = id
  selectedKey.value = firmware.find((f) => f.modelId === id)?.key ?? ''
  flashStage.value = ''
  flashPercent.value = 0
}

function startFlash(): void {
  if (!selected.value) return pushToast('先选择固件', 'warn')
  if (!state.authenticated) return pushToast('先连接并认证', 'warn')
  if (oneShotBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  flashConfirmOpen.value = true
}

async function doFlash(): Promise<void> {
  if (!selected.value || oneShotBusy.value) return
  stopTelemetryLoop()
  flashConfirmOpen.value = false
  flashBusy.value = true
  flashPercent.value = 0
  flashStage.value = '准备中…'
  const board = boardOfModel(selected.value.modelId)
  try {
    const bytes = await loadFirmware(selected.value.asset, {
      log: (m) => pushLog(m),
      onDetail: (m) => {
        flashStage.value = m
      },
    })
    await client.flash(board, bytes, {
      onStage: (s: string) => {
        flashStage.value = s
        pushLog(`[ota] ${s}`)
      },
      onProgress: (p: number) => {
        flashPercent.value = p
      },
    })
    pushToast('刷写完成', 'ok', 5000)
  } catch (error) {
    pushToast(`刷写失败：${(error as Error).message}`, 'error', 7000)
  } finally {
    flashBusy.value = false
  }
}

async function sendLights(): Promise<void> {
  if (!state.authenticated) return pushToast('先连接并认证', 'warn')
  if (oneShotBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  lightsBusy.value = true
  try {
    await runWithTelemetryPaused(() =>
      client.setHandleRgbColors(payload.value, payload.value.slice(), {
        mode: noResponseWrite.value ? 'no-response' : 'with-response',
      }),
    )
    pushLog(`灯条 142/157 = ${toHex(payload.value)}`, 'ok')
    pushToast('灯条指令已发送', 'ok')
  } catch (error) {
    pushToast(`发送失败：${(error as Error).message}`, 'error', 5000)
  } finally {
    lightsBusy.value = false
  }
}

async function readBfg(): Promise<void> {
  if (!state.authenticated) return pushToast('先连接并认证', 'warn')
  if (oneShotBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  bfgBusy.value = true
  try {
    const st = await runWithTelemetryPaused(() => client.readBfgState())
    bfg.value = st
    voltageCode.value = st.profile & 0x0f
    capacityIndex.value = (st.profile >> 4) & 0x0f
    saveBackup(state.identity?.serial ?? 'unknown', st.profile)
    pushToast('读取成功', 'ok')
  } catch (error) {
    pushToast(`读取失败：${(error as Error).message}`, 'error', 5000)
  } finally {
    bfgBusy.value = false
  }
}

function openWriteConfirm(): void {
  if (oneShotBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  if (!bfg.value) return pushToast('请先读取当前状态', 'warn')
  if (!bfgDirty.value) return pushToast('与当前档位相同，无需写入', 'warn')
  bfgConfirmOpen.value = true
}

async function doWrite(): Promise<void> {
  if (oneShotBusy.value) return
  bfgConfirmOpen.value = false
  bfgBusy.value = true
  try {
    const readback = await runWithTelemetryPaused(() => client.writeBfgProfile(targetProfile.value))
    bfg.value = { ...(bfg.value as BfgState), profile: readback, capacity: decodeCapacity(readback) }
    const ok = readback === targetProfile.value
    pushToast(ok ? '写入成功，回读一致' : '回读不一致', ok ? 'ok' : 'error', 4000)
  } catch (error) {
    pushToast(`写入失败：${(error as Error).message}`, 'error', 6000)
  } finally {
    bfgBusy.value = false
  }
}

function restoreBfg(): void {
  const original = loadBackups()[state.identity?.serial ?? 'unknown']
  if (original === undefined) return pushToast('没有找到备份', 'warn')
  voltageCode.value = original & 0x0f
  capacityIndex.value = (original >> 4) & 0x0f
  pushToast('已填回备份值', 'info', 3000)
}

function sendRaw(): void {
  const clean = rawHex.value.replace(/[^0-9a-fA-F]/g, '')
  if (!clean || clean.length % 2) return pushToast('请输入偶数长度 hex', 'warn')
  rawConfirmOpen.value = true
}

async function doSendRaw(): Promise<void> {
  rawConfirmOpen.value = false
  const clean = rawHex.value.replace(/[^0-9a-fA-F]/g, '')
  if (!clean) return
  try {
    await runWithTelemetryPaused(() => client.sendRawPlain(fromHex(clean)))
    pushLog(`[raw] ${clean.toLowerCase()}`)
    pushToast('已发送', 'ok')
  } catch (error) {
    pushToast(`发送失败：${(error as Error).message}`, 'error', 5000)
  }
}

/* ------------------------------------------------------------ 日志 & 自检 */
const logBox = ref<HTMLElement | null>(null)
const stickToBottom = ref(true)
function onLogScroll(): void {
  const el = logBox.value
  if (!el) return
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}
watch(
  () => state.logs.length,
  () => {
    if (!stickToBottom.value) return
    nextTick(() => {
      const el = logBox.value
      if (el) el.scrollTop = el.scrollHeight
    })
  },
  { flush: 'post' },
)
function scrollLogToBottom(): void {
  stickToBottom.value = true
  const el = logBox.value
  if (el) el.scrollTop = el.scrollHeight
}

const test = ref<TestResult | null>(null)
const testing = ref(false)
async function doSelfTest(): Promise<void> {
  testing.value = true
  try {
    test.value = await runSelfTest()
    pushLog(test.value.ok ? '[SELFTEST] PASS' : '[SELFTEST] FAIL', test.value.ok ? 'ok' : 'error')
  } finally {
    testing.value = false
  }
}

const flashWarnings = computed(() => [
  `本次目标：${selectedModel.value?.name ?? '未选择车型'} · ${selected.value?.label.name ?? '未选择固件'}`,
  'A35+ 暂无内置兼容固件，跨车型刷写必导致仪表黑屏或无法启动。',
  '刷写全程保持车辆上电：不要锁车、不要断电、不要锁屏、不要离开蓝牙范围。',
])
const bfgWarnings = computed(() => [
  `当前档位 0x${(bfg.value?.profile ?? 0).toString(16).toUpperCase().padStart(2, '0')} → 目标 0x${targetProfile.value.toString(16).toUpperCase().padStart(2, '0')}`,
  'A35+ 原厂为锂电 BMS 一线通架构，不含 0x10 铅酸计量板，请勿盲目写入。',
  '写入后会自动回读校验；原值已备份，可在本机「恢复」。',
])
const rawWarnings = computed(() => [
  `即将发送：${rawHex.value || '(空)'}`,
  '自定义帧会直接写入车辆，可能修改参数或触发不可预期的状态。',
])

const themeOptions: Array<{ key: ThemeMode; label: string }> = [
  { key: 'light', label: '浅色' },
  { key: 'dark', label: '深色' },
  { key: 'system', label: '系统' },
]

const xrayBySection = computed(() => {
  const entries = xrayReport.value?.entries ?? []
  return {
    drive: entries.filter((e) => e.section === 'drive'),
    flags: entries.filter((e) => e.section === 'flags'),
    boards: entries.filter((e) => e.section === 'boards'),
  }
})

onBeforeUnmount(() => {
  stopScan()
  stopTelemetryLoop()
  stopChargeMonitor()
  stopBmsHiddenScan()
})
</script>

<template>
  <div class="app-shell">
    <main class="page cockpit-page">
      <!-- 顶部栏 -->
      <header class="topbar">
        <div class="titles">
          <h1>九号极客座舱</h1>
          <div class="sub">纯只读极客版 · v{{ VERSION }}</div>
        </div>
        <div class="topbar-actions">
          <button
            id="btn-wakelock"
            type="button"
            class="pill-btn"
            :class="{ on: wakeActive || wakeWanted }"
            :title="wakeSupported ? '保持屏幕常亮' : '浏览器不支持常亮'"
            @click="onToggleWakeLock"
          >
            常亮
          </button>
          <button
            id="btn-demo-mode"
            type="button"
            class="pill-btn"
            :class="{ on: demoMode }"
            @click="toggleDemoMode"
          >
            {{ demoMode ? '退演示' : '演示' }}
          </button>
          <button
            type="button"
            class="icon-btn"
            :aria-label="themeResolved === 'dark' ? '切换浅色' : '切换深色'"
            @click="toggleTheme"
          >
            <svg v-if="themeResolved === 'dark'" viewBox="0 0 24 24">
              <circle cx="12" cy="12" r="4.2" />
              <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4" />
            </svg>
            <svg v-else viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z" /></svg>
          </button>
        </div>
      </header>

      <div v-if="showIOSNotice" class="notice">
        <b>Safari 不支持 Web Bluetooth</b>
        <p>iOS 上请使用支持 Web Bluetooth 的 Bluefy 或 WebBLE 打开本页；纯室内预览可直接点右上角「演示」。</p>
        <div class="store-links">
          <a
            class="store-link primary"
            href="https://apps.apple.com/cn/app/id1492822055"
            target="_blank"
            rel="noreferrer"
          >
            下载 Bluefy
          </a>
          <a
            class="store-link"
            href="https://apps.apple.com/app/id1193531073"
            target="_blank"
            rel="noreferrer"
          >
            WebBLE（海外区）
          </a>
        </div>
      </div>

      <!-- 紧凑连接卡片 -->
      <section class="card conn-bar">
        <div class="conn-bar-main">
          <div class="conn-id">
            <div class="conn-title">
              <span>{{ modelName }}</span>
              <span class="chip" :class="statusKind">{{ statusText }}</span>
            </div>
            <div class="conn-sub mono">
              {{ maskedSerialLabel }}
              <template v-if="state.identity"> · {{ authBoardLabel }}</template>
              <template v-else-if="liveSnap?.isCached && !demoMode"> · 已显示上次缓存</template>
            </div>
          </div>
          <button
            id="btn-primary-connect"
            type="button"
            class="btn primary sm conn-cta"
            :disabled="scanning || busy"
            @click="primaryConnectAction"
          >
            {{ primaryCtaLabel }}
          </button>
        </div>

        <div v-if="demoMode" class="demo-banner">
          <span>正在预览合成演示数据（NADB****00001），非实车读数</span>
          <button type="button" @click="exitDemoMode()">退出</button>
        </div>

        <div v-if="devices.length" class="list" style="margin-top: 8px">
          <div v-for="d in devices" :key="d.id" class="item" @click="connectTo(d)">
            <div class="txt">
              <div class="name">{{ maskSerial(d.name) }}</div>
              <div class="sub mono">{{ d.id }}</div>
            </div>
            <span class="meta">{{ d.rssi }} dBm</span>
          </div>
        </div>

        <details class="subfold">
          <summary>连接与筛选设置</summary>
          <div class="subfold-body">
            <label class="field">
              <span>扫描筛选</span>
              <select v-model="scanFilterMode" class="input" :disabled="scanning || busy">
                <option value="a35">仅 A35+（前缀 NADB，推荐）</option>
                <option v-if="lastDeviceName" value="last">仅上次车辆（{{ maskSerial(lastDeviceName) }}）</option>
                <option value="ninebot">全部已收录九号车型</option>
                <option value="all">附近全部蓝牙设备（不过滤）</option>
              </select>
            </label>
            <label class="field" style="margin-top: 8px">
              <span>握手目标板号</span>
              <select v-model="authBoardMode" class="input">
                <option value="auto">自动 0x04 → 0x09（推荐）</option>
                <option value="0x04">仅 0x04（新款 DIS/BLE）</option>
                <option value="0x09">仅 0x09（老款 VCU/中控）</option>
              </select>
            </label>
            <div class="row two" style="margin-top: 10px">
              <button type="button" class="btn sm" :disabled="scanning || busy" @click="startScan">
                {{ state.connected ? '重新扫描' : '扫描连接' }}
              </button>
              <button
                type="button"
                class="btn sm"
                :disabled="!state.connected || state.authenticated || busy"
                @click="doPair"
              >
                临时配对认证
              </button>
              <button
                type="button"
                class="btn sm"
                :disabled="!state.connected || state.authenticated || !hasSavedKey || busy"
                @click="doLogin"
              >
                已存密钥认证
              </button>
              <button type="button" class="btn sm" :disabled="!state.connected" @click="doDisconnect">
                断开连接
              </button>
            </div>
            <div class="foot-links" style="margin-top: 8px">
              <button type="button" class="link-btn" @click="pairGuideOpen = true">配对步骤说明</button>
              <button type="button" class="link-btn" @click="reconnectLast">直连上次设备</button>
              <button v-if="savedSecretCount > 0" type="button" class="link-btn" @click="doClearSecrets">
                清除密钥 ({{ savedSecretCount }})
              </button>
            </div>
          </div>
        </details>
      </section>

      <!-- ======================== TAB 1: 座舱 HUD ======================== -->
      <template v-if="activeTab === 'cockpit'">
        <div class="ctrl-strip">
          <button
            id="btn-toggle-telemetry"
            type="button"
            class="btn"
            :class="{ primary: telemetryActive }"
            :disabled="!state.authenticated && !telemetryActive"
            @click="telemetryActive ? stopTelemetry() : startTelemetry()"
          >
            {{ telemetryActive ? '停止 BLE 遥测' : '开启 BLE 遥测' }}
          </button>
          <button
            id="btn-toggle-gps"
            type="button"
            class="btn"
            :class="{ primary: gpsActive }"
            :disabled="!gpsSupported"
            @click="toggleGps"
          >
            {{ gpsActive ? '关闭 GPS 真速' : '开启 GPS 真速' }}
          </button>
        </div>

        <p v-if="gpsError || (gpsActive && gpsStatus)" class="muted" style="margin: -6px 2px 0; color: var(--warn)">
          GPS: {{ gpsError || gpsStatus }}
          <template v-if="!gpsError && gpsActive && gpsFixCount === 0">（已等待首帧定位）</template>
        </p>

        <!-- HUD 主仪表 -->
        <section class="card hud-hero">
          <div class="hud-top">
            <span class="muted" style="font-size: 11.5px">
              {{ primarySpeed.label }}
              <template v-if="gpsActive && gpsAccuracyM !== null"> · ±{{ gpsAccuracyM }}m</template>
            </span>
            <div class="seg" aria-label="速度来源切换">
              <button :class="{ on: speedSource === 'auto' }" @click="speedSource = 'auto'">自动</button>
              <button :class="{ on: speedSource === 'gps' }" @click="speedSource = 'gps'">GPS</button>
              <button :class="{ on: speedSource === 'ble' }" @click="speedSource = 'ble'">BLE</button>
            </div>
          </div>

          <div class="hud-speed-block">
            <div class="hud-speed-num">
              {{ primarySpeed.value !== null ? primarySpeed.value.toFixed(1) : '--.-' }}
            </div>
            <div class="hud-speed-unit">
              <span>km/h</span>
              <small v-if="isOverGb25">已突破表显25</small>
            </div>
          </div>

          <div class="hud-speed-compare tabular">
            <div class="cmp-cell">
              <span class="cmp-k">GPS 真速</span>
              <span class="cmp-v">
                {{
                  gpsSpeedKmh !== null
                    ? gpsSpeedKmh.toFixed(1)
                    : gpsActive
                      ? '定位中'
                      : '未开启'
                }}
              </span>
            </div>
            <div class="cmp-cell">
              <span class="cmp-k">BLE 0x26 轮速</span>
              <span class="cmp-v">
                {{
                  liveSnap?.bleSpeedKmh !== null && liveSnap?.bleSpeedKmh !== undefined
                    ? liveSnap.bleSpeedKmh.toFixed(1)
                    : telemetrySkipped.includes('0x01:0x26')
                      ? '未暴露'
                      : '—'
                }}
              </span>
            </div>
            <div class="cmp-cell">
              <span class="cmp-k">本次极速</span>
              <span class="cmp-v" :class="{ 'is-capped': maxCombinedSpeedKmh > 25.5 }">
                {{ maxCombinedSpeedKmh > 0 ? maxCombinedSpeedKmh.toFixed(1) : '—' }}
              </span>
            </div>
          </div>

          <!-- 双向功率条 -->
          <div class="power-meter">
            <div class="power-hd tabular">
              <div>
                <span class="muted" style="margin-right: 6px">{{ powerState.tag }}</span>
                <span class="power-val" :class="powerState.kind">{{ powerState.text }}</span>
              </div>
              <div class="power-peaks">
                峰值 {{ liveSnap?.peakPowerW ? `${liveSnap.peakPowerW}W` : '—' }} · 回收
                {{ liveSnap?.peakRegenW ? `${liveSnap.peakRegenW}W` : '—' }}
              </div>
            </div>
            <div class="bi-track" aria-label="双向实时功率条">
              <div class="bi-fill-regen" :style="{ width: powerState.regenWidth }" />
              <div
                class="bi-fill-drive"
                :class="powerState.kind"
                :style="{ width: powerState.driveWidth }"
              />
              <div class="bi-center" />
            </div>
            <svg
              v-if="powerSparkPoints.line"
              viewBox="0 0 280 36"
              class="spark-svg"
              aria-label="实时功率趋势线"
            >
              <line x1="0" :y1="powerSparkPoints.zeroY" x2="280" :y2="powerSparkPoints.zeroY" class="spark-zero" />
              <polyline :points="powerSparkPoints.line" class="spark-line" />
            </svg>
          </div>

          <div class="metric-strip tabular">
            <div class="metric-cell">
              <span class="mk">电流</span>
              <span class="mv">{{ liveSnap?.bmsCurrentA !== null && liveSnap?.bmsCurrentA !== undefined ? liveSnap.bmsCurrentA.toFixed(1) : '—' }}<small> A</small></span>
            </div>
            <div class="metric-cell">
              <span class="mk">母线总压</span>
              <span class="mv">{{ liveSnap?.busVoltageV !== null && liveSnap?.busVoltageV !== undefined ? liveSnap.busVoltageV.toFixed(2) : liveSnap?.bmsVoltageV !== null && liveSnap?.bmsVoltageV !== undefined ? liveSnap.bmsVoltageV.toFixed(2) : '—' }}<small> V</small></span>
            </div>
            <div class="metric-cell">
              <span class="mk">动态压降</span>
              <span
                class="mv"
                :class="{ warn: (liveSnap?.voltageSagV ?? 0) <= -2.0 }"
              >
                {{
                  liveSnap?.voltageSagV !== null && liveSnap?.voltageSagV !== undefined
                    ? `${liveSnap.voltageSagV > 0 ? '+' : ''}${liveSnap.voltageSagV.toFixed(2)}`
                    : '—'
                }}<small> V</small>
              </span>
            </div>
            <div class="metric-cell">
              <span class="mk">电芯温度</span>
              <span class="mv">{{ liveSnap?.bmsTempC ? `${liveSnap.bmsTempC[0]}/${liveSnap.bmsTempC[1]}` : '—' }}<small> ℃</small></span>
            </div>
          </div>
        </section>

        <!-- 真实续航引擎卡片 -->
        <section class="card">
          <div class="sec-hd">
            <h2>真实续航引擎</h2>
            <span class="right">
              <span
                v-if="rangeEstimate.optimismPct !== null && rangeEstimate.optimismPct > 15"
                class="chip warn"
              >
                表显虚高 +{{ rangeEstimate.optimismPct }}%
              </span>
              <span v-else class="chip ok">实测基准</span>
            </span>
          </div>

          <div class="range-hero-row tabular">
            <div>
              <div class="range-primary-label">保底真续航（预留 {{ rangeCfg.reservePct }}%）</div>
              <div class="range-primary-val" id="val-safe-range">
                {{ rangeEstimate.safeRangeKm !== null ? rangeEstimate.safeRangeKm.toFixed(1) : '—' }}<small>km</small>
              </div>
            </div>
            <div class="range-sub-grid">
              <div class="range-sub-line">
                极限续航 <b>{{ rangeEstimate.trueRangeKm !== null ? `${rangeEstimate.trueRangeKm.toFixed(1)} km` : '—' }}</b>
              </div>
              <div class="range-sub-line">
                电量 <b>{{ rangeEstimate.effectiveRemMah !== null ? (rangeEstimate.effectiveRemMah / 1000).toFixed(2) : '—' }}</b>
                / {{ (rangeEstimate.effectiveFullMah / 1000).toFixed(2) }} Ah
              </div>
              <div class="range-sub-line">
                电耗 <b>{{ rangeCfg.consumptionAhPerKm.toFixed(3) }} Ah/km</b> · {{ rangeEstimate.whPerKm }} Wh/km
              </div>
            </div>
          </div>

          <div class="range-bars tabular">
            <div class="rbar-row">
              <span class="rbar-lbl">保底真续航</span>
              <div class="rbar-track"><div class="rbar-fill safe" :style="{ width: barPct(rangeEstimate.safeRangeKm) }" /></div>
              <span class="rbar-val">{{ rangeEstimate.safeRangeKm !== null ? `${rangeEstimate.safeRangeKm.toFixed(1)}km` : '—' }}</span>
            </div>
            <div class="rbar-row">
              <span class="rbar-lbl">极限真续航</span>
              <div class="rbar-track"><div class="rbar-fill true" :style="{ width: barPct(rangeEstimate.trueRangeKm) }" /></div>
              <span class="rbar-val">{{ rangeEstimate.trueRangeKm !== null ? `${rangeEstimate.trueRangeKm.toFixed(1)}km` : '—' }}</span>
            </div>
            <div class="rbar-row">
              <span class="rbar-lbl">官方快乐表</span>
              <div class="rbar-track"><div class="rbar-fill official" :style="{ width: barPct(rangeEstimate.officialRangeKm) }" /></div>
              <span class="rbar-val">{{ rangeEstimate.officialRangeKm !== null ? `${rangeEstimate.officialRangeKm.toFixed(1)}km` : '—' }}</span>
            </div>
          </div>

          <p v-if="rangeEstimate.coldDeratingPct > 0" class="muted" style="margin: 8px 0 0; color: var(--warn)">
            当前电芯温度偏低（{{ activeTempC }}℃），已自动按低温折减 -{{ rangeEstimate.coldDeratingPct }}% 估算。
          </p>

          <details class="subfold">
            <summary>续航参数标定（满充 {{ rangeEstimate.fullSafeRangeKm }}–{{ rangeEstimate.fullTrueRangeKm }} km）</summary>
            <div class="subfold-body">
              <div class="preset-row">
                <button
                  v-for="p in CONSUMPTION_PRESETS"
                  :key="p.id"
                  type="button"
                  class="preset-btn"
                  :class="{ on: Math.abs(rangeCfg.consumptionAhPerKm - p.ahPerKm) < 0.005 }"
                  @click="applyRangePreset(p.ahPerKm)"
                >
                  <b>{{ p.label }}</b>
                  <span>{{ p.ahPerKm }} Ah/km</span>
                </button>
              </div>
              <label class="field">
                <span>自定义百公里/单公里电耗：{{ rangeCfg.consumptionAhPerKm.toFixed(3) }} Ah/km（约 {{ rangeEstimate.whPerKm }} Wh/km）</span>
                <input
                  v-model.number="rangeCfg.consumptionAhPerKm"
                  type="range"
                  min="0.20"
                  max="0.90"
                  step="0.005"
                  class="range-slider"
                />
              </label>
              <div class="opt-row" style="margin-top: 4px">
                <span class="opt-k">保底预留电量</span>
                <div class="seg">
                  <button
                    v-for="pct in [0, 5, 10, 15, 20]"
                    :key="pct"
                    type="button"
                    :class="{ on: rangeCfg.reservePct === pct }"
                    @click="rangeCfg.reservePct = pct"
                  >
                    {{ pct }}%
                  </button>
                </div>
              </div>
              <label class="switch-row">
                <span>覆盖 BMS 满充容量（如 4825 实测 17800mAh）</span>
                <input v-model="rangeCfg.useCustomFullMah" type="checkbox" />
              </label>
              <label v-if="rangeCfg.useCustomFullMah" class="field" style="margin-bottom: 6px">
                <span>真实满充容量 (mAh)</span>
                <input v-model.number="rangeCfg.customFullMah" type="number" min="5000" max="80000" step="100" class="input mono" />
              </label>
              <label class="switch-row">
                <span>归档有效行程后自动平滑学习能耗（0.7 旧 + 0.3 新）</span>
                <input v-model="rangeCfg.autoLearnConsumption" type="checkbox" />
              </label>
            </div>
          </details>
        </section>
      </template>

      <!-- ======================== TAB 2: 行程能耗 ======================== -->
      <template v-else-if="activeTab === 'trips'">
        <!-- 跨天里程锚点差分 -->
        <section class="card">
          <div class="sec-hd">
            <h2>里程锚点差分</h2>
            <span class="right">
              <span
                class="chip"
                :class="
                  checkpointDiff.status === 'valid-ride'
                    ? 'ok'
                    : checkpointDiff.status === 'recharged'
                      ? 'warn'
                      : 'plain'
                "
              >
                {{
                  checkpointDiff.status === 'valid-ride'
                    ? '可归档'
                    : checkpointDiff.status === 'recharged'
                      ? '期间已充电'
                      : checkpointDiff.status === 'no-checkpoint'
                        ? '未设锚点'
                        : '待积累里程'
                }}
              </span>
            </span>
          </div>
          <p class="muted" style="margin: 0">
            利用仪表 0x01:0xB7（1 米精度总里程）与 BMS 0x07:0x31（剩余 mAh），无需全程开着手机，下次重连自动算出真实电耗。
          </p>

          <div v-if="checkpoint" class="kv tabular" style="margin-top: 10px">
            <div class="k">锚点时间</div>
            <div class="v">{{ checkpoint.timestamp.slice(0, 16).replace('T', ' ') }}</div>
            <div class="k">锚点读数</div>
            <div class="v">{{ checkpoint.odoKm.toFixed(3) }} km · {{ checkpoint.remMah }} mAh</div>
            <div class="k">当前读数</div>
            <div class="v">
              {{ currentAnchorSource.odoKm !== null ? `${currentAnchorSource.odoKm.toFixed(3)} km` : '—' }} ·
              {{ currentAnchorSource.remMah !== null ? `${currentAnchorSource.remMah} mAh` : '—' }}
            </div>
            <template v-if="checkpointDiff.status === 'valid-ride'">
              <div class="k">区间实跑</div>
              <div class="v" style="color: var(--accent); font-weight: 700">
                {{ checkpointDiff.deltaKm?.toFixed(2) }} km · 耗 {{ checkpointDiff.usedMah }} mAh
              </div>
              <div class="k">实测能耗</div>
              <div class="v" style="color: var(--accent); font-weight: 700">
                {{ checkpointDiff.ahPerKm?.toFixed(3) }} Ah/km · {{ checkpointDiff.whPerKm?.toFixed(1) }} Wh/km
              </div>
            </template>
          </div>
          <p v-if="checkpointDiff.status === 'recharged'" class="muted" style="margin: 8px 0 0; color: var(--warn)">
            检测到电池容量回升（期间充过电），建议重新把当前状态设为新锚点。
          </p>

          <div class="row btns" style="margin-top: 12px">
            <button
              v-if="checkpointDiff.status === 'valid-ride'"
              type="button"
              class="btn primary"
              @click="archiveCheckpointRide"
            >
              采纳并归档
            </button>
            <button type="button" class="btn" @click="setNewCheckpoint">
              设为新锚点
            </button>
            <button v-if="checkpoint" type="button" class="btn" @click="removeCheckpoint">
              清除锚点
            </button>
          </div>
        </section>

        <!-- 实时骑行记录仪 -->
        <section class="card">
          <div class="sec-hd">
            <h2>实时骑行记录仪</h2>
            <span class="right">
              <span class="chip" :class="activeRide ? 'ok' : 'plain'">
                {{ activeRide ? '记录中' : '未开始' }}
              </span>
            </span>
          </div>
          <div v-if="activeRide" class="metric-strip tabular">
            <div class="metric-cell">
              <span class="mk">本次距离</span>
              <span class="mv">
                {{
                  activeRide.startOdoKm !== null && activeRide.lastOdoKm !== null
                    ? (activeRide.lastOdoKm - activeRide.startOdoKm).toFixed(2)
                    : activeRide.gpsDistanceKm.toFixed(2)
                }}<small> km</small>
              </span>
            </div>
            <div class="metric-cell">
              <span class="mk">积分耗能</span>
              <span class="mv">{{ activeRide.integratedWh.toFixed(1) }}<small> Wh</small></span>
            </div>
            <div class="metric-cell">
              <span class="mk">本次极速</span>
              <span class="mv">{{ activeRide.maxSpeedKmh.toFixed(1) }}<small> km/h</small></span>
            </div>
            <div class="metric-cell">
              <span class="mk">峰值功率</span>
              <span class="mv">{{ activeRide.maxPowerW }}<small> W</small></span>
            </div>
          </div>
          <p v-else class="muted" style="margin: 0">
            出发前点开始（可自动拉起 GPS 与屏幕常亮），到达后结束自动写入下方历史账本并平滑校准续航模型。
          </p>
          <div class="row btns" style="margin-top: 10px">
            <button v-if="!activeRide" type="button" class="btn primary" @click="startRideRecording">
              开始记录骑行
            </button>
            <button v-else type="button" class="btn danger" @click="stopAndArchiveRide">
              结束并归档
            </button>
          </div>
        </section>

        <!-- 历史行程账本 -->
        <section class="card">
          <div class="sec-hd">
            <h2>历史行程账本 ({{ tripHistory.length }})</h2>
            <div class="right">
              <button type="button" class="btn sm ghost" :disabled="tripHistory.length === 0" @click="copyTripHistory">
                复制
              </button>
              <button type="button" class="btn sm ghost" :disabled="tripHistory.length === 0" @click="doClearTripHistory">
                清空
              </button>
            </div>
          </div>
          <div v-if="tripHistory.length === 0" class="empty">
            暂无归档行程；完成一次骑行记录或锚点差分即可查看真实能耗趋势。
          </div>
          <div v-else class="tabular">
            <div v-for="t in tripHistory" :key="t.id" class="trip-item">
              <div class="trip-row-top">
                <span class="trip-km">{{ t.distanceKm.toFixed(2) }} km</span>
                <span class="chip plain">{{ t.source === 'checkpoint' ? '锚点差分' : '实时骑行' }}</span>
              </div>
              <div class="trip-meta">
                {{ t.endedAt.slice(0, 16).replace('T', ' ') }} ·
                {{ t.usedMah !== null ? `${t.usedMah} mAh` : '—' }} ·
                {{ t.ahPerKm !== null ? `${t.ahPerKm.toFixed(3)} Ah/km` : '—' }}
                <template v-if="t.whPerKm !== null"> · {{ t.whPerKm.toFixed(1) }} Wh/km</template>
                <template v-if="t.maxSpeedKmh !== null"> · 极速 {{ t.maxSpeedKmh.toFixed(1) }}km/h</template>
              </div>
            </div>
          </div>
        </section>
      </template>

      <!-- ======================== TAB 3: 电芯充电 ======================== -->
      <template v-else-if="activeTab === 'battery'">
        <!-- 锂电全景体检 -->
        <section class="card">
          <div class="sec-hd">
            <h2>15 串电芯与锂电体检</h2>
            <span class="right"><span class="chip ok">只读 · 零写入</span></span>
          </div>

          <div v-if="diagBusy || diagCurrent" class="progress">
            <div class="bar" :style="{ width: diagPercent + '%' }" />
          </div>
          <p v-if="diagBusy" class="muted" style="margin: 0 0 6px">
            正在体检 ({{ diagDone }}/{{ diagTotal }})：{{ diagCurrent }}
          </p>

          <div class="row btns">
            <button
              id="btn-start-diag"
              type="button"
              class="btn primary"
              :disabled="!state.authenticated || oneShotBusy"
              @click="startBatteryDiag"
            >
              {{ diagBusy ? '体检中…' : diagReport ? '重新全景体检' : '开始全景体检' }}
            </button>
            <button type="button" class="btn" :disabled="!diagReport" @click="copyDiagReport">
              复制脱敏报告
            </button>
          </div>

          <template v-if="diagReport && diagSummary">
            <CellChart
              :cells-mv="diagSummary.bmsCellsMv"
              :min-mv="diagSummary.cellMinMv"
              :max-mv="diagSummary.cellMaxMv"
              :delta-mv="diagSummary.cellDeltaMv"
            />

            <div class="diag-findings">
              <div
                v-for="(f, idx) in diagReport.findings"
                :key="idx"
                class="diag-finding"
                :class="f.level"
              >
                <div class="diag-finding-title">{{ f.title }}</div>
                <div class="diag-finding-detail">{{ f.detail }}</div>
              </div>
            </div>

            <div class="kv tabular" style="margin-top: 12px">
              <div class="k">BMS 模块</div>
              <div class="v mono">
                {{ diagSummary.bmsModule ? `0x${diagSummary.bmsModule.toString(16).padStart(2, '0')}` : '无应答' }}
              </div>
              <div class="k">BMS / 仪表电量</div>
              <div class="v">{{ fmtPct(diagSummary.bmsSoc) }} / {{ fmtPct(diagSummary.disSoc) }}</div>
              <div class="k">BMS / 仪表总压</div>
              <div class="v">
                {{ fmtV(diagSummary.bmsVoltageV) }} / {{ fmtV(diagSummary.disBusVoltageV ?? diagSummary.disVoltageV) }}
              </div>
              <div class="k">容量 (设/满/余)</div>
              <div class="v">
                {{ fmtAh(diagSummary.bmsDesignMah) }} / {{ fmtAh(diagSummary.bmsFullMah) }} / {{ fmtAh(diagSummary.bmsRemMah) }}
              </div>
              <div class="k">SOH / 循环 / 温度</div>
              <div class="v">
                {{ fmtPct(diagSummary.bmsSoh) }} ·
                {{ diagSummary.bmsCycles !== null ? `${diagSummary.bmsCycles}次` : '—' }} ·
                {{ diagSummary.bmsTempC ? `${diagSummary.bmsTempC[0]}/${diagSummary.bmsTempC[1]}℃` : '—' }}
              </div>
              <div class="k">表显 / 反推满电</div>
              <div class="v">
                {{ diagSummary.disEnergyWh !== null ? `${diagSummary.disEnergyWh} Wh` : '—' }} /
                {{ diagSummary.disInferredFullWh !== null ? `${diagSummary.disInferredFullWh} Wh` : '—' }}
              </div>
            </div>

            <details class="subfold">
              <summary>查看全部寄存器明细（{{ diagOkCount }}/{{ diagReport.entries.length }} 应答）</summary>
              <div class="subfold-body diag-table">
                <div
                  v-for="e in diagReport.entries"
                  :key="e.id"
                  class="diag-row"
                  :class="{ miss: !e.ok }"
                >
                  <div class="diag-k">
                    <div class="diag-addr mono">
                      0x{{ e.module.toString(16).padStart(2, '0') }}:0x{{ e.index.toString(16).padStart(2, '0') }} ({{ e.length }}B)
                    </div>
                    <div class="diag-lbl">{{ e.label }}</div>
                  </div>
                  <div class="diag-v">
                    <div class="diag-val">{{ e.decoded }}</div>
                    <div v-if="e.rawHex" class="diag-hex mono">
                      {{ e.maskRawHex ? '[masked]' : e.rawHex }} · {{ e.elapsedMs }}ms
                    </div>
                  </div>
                </div>
              </div>
            </details>
          </template>
          <p v-else class="muted" style="margin: 10px 0 0">
            连接车辆后点「开始全景体检」，或点右上角「演示」预览 15 串电芯柱状图。
          </p>

          <!-- 历史体检趋势 -->
          <div v-if="diagHistory.length > 0" style="margin-top: 12px; padding-top: 10px; border-top: 1px dashed var(--line)">
            <div style="display: flex; align-items: center; justify-content: space-between">
              <span style="font-size: 12.5px; font-weight: 620">历史体检趋势（共 {{ diagHistory.length }} 次）</span>
              <button type="button" class="btn sm ghost" @click="doClearDiagHistory">清空</button>
            </div>
            <div v-if="latestDiagDiff" class="trend-strip tabular">
              <span v-if="latestDiagDiff.deltaKm !== null" class="trend-item">
                较上次里程 {{ latestDiagDiff.deltaKm >= 0 ? '+' : '' }}{{ latestDiagDiff.deltaKm }} km
              </span>
              <span v-if="latestDiagDiff.deltaFullMah !== null" class="trend-item">
                满充变化 {{ latestDiagDiff.deltaFullMah >= 0 ? '+' : '' }}{{ latestDiagDiff.deltaFullMah }} mAh
              </span>
              <span v-if="latestDiagDiff.deltaSpreadMv !== null" class="trend-item">
                压差变化 {{ latestDiagDiff.deltaSpreadMv >= 0 ? '+' : '' }}{{ latestDiagDiff.deltaSpreadMv }} mV
              </span>
              <span v-if="latestDiagDiff.deltaCycles !== null" class="trend-item">
                循环 +{{ latestDiagDiff.deltaCycles }}
              </span>
            </div>
            <div class="diag-table" style="margin-top: 6px">
              <div v-for="h in diagHistory.slice(0, 5)" :key="h.id" class="diag-row tabular">
                <div class="diag-k">
                  <div class="diag-addr">{{ h.timestamp.slice(0, 16).replace('T', ' ') }}</div>
                  <div class="diag-lbl">
                    {{ h.odoKm !== null ? `${h.odoKm.toFixed(2)} km` : '—' }} · SOC {{ fmtPct(h.disSoc ?? h.bmsSoc) }}
                  </div>
                </div>
                <div class="diag-v">
                  <div class="diag-val">压差 {{ h.cellDeltaMv ?? '—' }} mV</div>
                  <div class="diag-hex">FCC {{ fmtAh(h.bmsFullMah) }} · 最低 #{{ h.minCellIndex ?? '—' }}</div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 充电曲线与实充容量跑分 -->
        <section class="card">
          <div class="sec-hd">
            <h2>充电曲线与验货跑分</h2>
            <span class="right">
              <span class="chip" :class="chargeMonActive ? 'ok' : 'plain'">
                {{ chargeMonActive ? '5 秒采样中' : '只读积分' }}
              </span>
            </span>
          </div>
          <p class="muted" style="margin: 0">
            插上充电器后开启（自动暂停骑行遥测），实时绘制功率/电压曲线、积分实充 Ah/Wh，一眼看穿 2A 虚标/降额充电器。
          </p>

          <div class="row btns" style="margin-top: 10px">
            <button
              v-if="!chargeMonActive"
              type="button"
              class="btn primary sm"
              :disabled="!state.authenticated || oneShotBusy"
              @click="startChargeMonitor"
            >
              开始监测
            </button>
            <button v-else type="button" class="btn sm danger" @click="stopChargeMonitor">
              停止监测
            </button>
            <button type="button" class="btn sm" :disabled="chargeSamples.length === 0" @click="copyChargeLog">
              复制记录
            </button>
            <button
              type="button"
              class="btn sm"
              :disabled="chargeSamples.length === 0 || chargeMonActive"
              @click="clearChargeSamples"
            >
              清空
            </button>
          </div>

          <ChargeCurve :samples="chargeSamples" />

          <details v-if="chargeSamples.length > 0" class="subfold">
            <summary>采样明细（{{ chargeSamples.length }} 条）</summary>
            <div class="subfold-body diag-table tabular">
              <div
                v-for="(s, idx) in chargeSamples.slice(0, 30)"
                :key="`${s.timestamp}-${idx}`"
                class="diag-row"
              >
                <div class="diag-k">
                  <div class="diag-addr mono">{{ s.timeLabel }}</div>
                  <div class="diag-lbl">SOC {{ fmtPct(s.bmsSoc) }}/{{ fmtPct(s.disSoc) }}</div>
                </div>
                <div class="diag-v mono">
                  <div class="diag-val">{{ fmtV(s.bmsVoltV) }} · {{ fmtAmp(s.bmsCurrentA) }}</div>
                  <div class="diag-hex">{{ s.bmsRemMah ?? '—' }}/{{ s.bmsFullMah ?? '—' }} mAh</div>
                </div>
              </div>
            </div>
          </details>
        </section>
      </template>

      <!-- ======================== TAB 4: 透视 / 工程 ======================== -->
      <template v-else>
        <!-- 整车极客透视（纯只读） -->
        <section class="card">
          <div class="sec-hd">
            <h2>整车极客透视</h2>
            <span class="right"><span class="chip ok">只读 · 零写入</span></span>
          </div>
          <p class="muted" style="margin: 0">
            探索仪表 (0x01)、蓝牙 (0x04)、中控 (0x09) 与控制器 (0x02) 的未封顶真轮速、速度锁、TCS/电子刹/驻车/坐垫/边撑等隐藏功能开关位。所有序列号默认脱敏。
          </p>

          <div v-if="xrayBusy || xrayCurrent" class="progress">
            <div class="bar" :style="{ width: xrayPercent + '%' }" />
          </div>
          <p v-if="xrayBusy" class="muted" style="margin: 0 0 6px">
            正在透视 ({{ xrayDone }}/{{ xrayTotal }})：{{ xrayCurrent }}
          </p>

          <div class="row btns" style="margin-top: 10px">
            <button
              id="btn-start-xray"
              type="button"
              class="btn primary"
              :disabled="!state.authenticated || oneShotBusy"
              @click="startVehicleXray"
            >
              {{ xrayBusy ? '透视中…' : xrayReport ? '重新整车透视' : '开始整车透视' }}
            </button>
            <button type="button" class="btn" :disabled="!xrayReport" @click="copyXrayReport">
              复制透视报告
            </button>
          </div>

          <template v-if="xrayReport">
            <div v-if="xrayReport.flags.length > 0" class="flag-grid">
              <div
                v-for="f in xrayReport.flags"
                :key="f.id"
                class="flag-pill"
                :class="{ on: f.enabled }"
              >
                <span>{{ f.label }}</span>
                <b>{{ f.enabled ? 'ON' : 'OFF' }}</b>
              </div>
            </div>

            <details class="subfold" open>
              <summary>行驶与限速 ({{ xrayBySection.drive.filter((x) => x.ok).length }}/{{ xrayBySection.drive.length }})</summary>
              <div class="subfold-body diag-table">
                <div v-for="e in xrayBySection.drive" :key="e.id" class="diag-row" :class="{ miss: !e.ok }">
                  <div class="diag-k">
                    <div class="diag-addr mono">0x01:0x{{ e.index.toString(16).padStart(2, '0') }}</div>
                    <div class="diag-lbl">{{ e.label }}</div>
                  </div>
                  <div class="diag-v mono">
                    <div class="diag-val">{{ e.decoded }}</div>
                  </div>
                </div>
              </div>
            </details>

            <details class="subfold">
              <summary>多板卡透视 &amp; 开关原值</summary>
              <div class="subfold-body diag-table">
                <div
                  v-for="e in [...xrayBySection.boards, ...xrayBySection.flags]"
                  :key="e.id"
                  class="diag-row"
                  :class="{ miss: !e.ok }"
                >
                  <div class="diag-k">
                    <div class="diag-addr mono">
                      0x{{ e.module.toString(16).padStart(2, '0') }}:0x{{ e.index.toString(16).padStart(2, '0') }}
                    </div>
                    <div class="diag-lbl">{{ e.label }}</div>
                  </div>
                  <div class="diag-v mono">
                    <div class="diag-val">{{ e.decoded }}</div>
                    <div v-if="e.rawHex" class="diag-hex">
                      {{ e.maskRawHex ? '[masked]' : e.rawHex }}
                    </div>
                  </div>
                </div>
              </div>
            </details>
          </template>
        </section>

        <!-- 0x07 隐藏寄存器扫描 -->
        <section class="card">
          <div class="sec-hd">
            <h2>0x07 隐藏寄存器扫描</h2>
            <span class="right"><span class="chip ok">只读</span></span>
          </div>
          <div v-if="bmsScanBusy || bmsScanCurrent" class="progress">
            <div class="bar" :style="{ width: bmsScanPercent + '%' }" />
          </div>
          <p v-if="bmsScanBusy" class="muted" style="margin: 0 0 6px">
            正在扫描 ({{ bmsScanDone }}/{{ bmsScanTotal }})：{{ bmsScanCurrent }}
          </p>
          <div class="row btns">
            <button
              v-if="!bmsScanBusy"
              type="button"
              class="btn"
              :disabled="!state.authenticated || oneShotBusy"
              @click="startBmsHiddenScan"
            >
              开始扫描 0x07
            </button>
            <button v-else type="button" class="btn danger" @click="stopBmsHiddenScan">停止扫描</button>
            <button type="button" class="btn" :disabled="!bmsScanReport" @click="copyBmsScanReport">
              复制结果
            </button>
          </div>
          <div v-if="bmsScanReport" style="margin-top: 8px">
            <p class="muted" style="margin: 0 0 6px">
              命中 {{ bmsScanReport.hits.length }} / 探测 {{ bmsScanReport.probedCount }} 项
            </p>
            <div v-if="bmsScanReport.hits.length > 0" class="diag-table">
              <div v-for="h in bmsScanReport.hits" :key="h.index" class="diag-row">
                <div class="diag-k">
                  <div class="diag-addr mono">
                    0x{{ bmsScanReport.module.toString(16).padStart(2, '0') }}:0x{{ h.index.toString(16).padStart(2, '0') }}
                  </div>
                  <div class="diag-lbl">{{ h.note || '常规寄存器' }}</div>
                </div>
                <div class="diag-v mono">
                  <div class="diag-val">u16={{ h.u16 }} · i16={{ h.i16 }}</div>
                  <div class="diag-hex">hex={{ h.rawHex }}</div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 只读单寄存器探测台 -->
        <details class="card fold">
          <summary>
            <div class="sec-hd">
              <h2>只读单寄存器探测台</h2>
              <span class="right muted">展开</span>
            </div>
          </summary>
          <label class="field">
            <span>模块</span>
            <select v-model.number="probeModule" class="input">
              <option :value="1">0x01 仪表 (DIS)</option>
              <option :value="2">0x02 控制器 (MCU 电自)</option>
              <option :value="4">0x04 蓝牙 (BLE)</option>
              <option :value="7">0x07 锂电 BMS1</option>
              <option :value="9">0x09 中控 (VCU)</option>
              <option :value="16">0x10 计量板 (BFG)</option>
              <option :value="32">0x20 控制器 (MCU 滑板车)</option>
              <option :value="34">0x22 锂电 BMS1 (0x22)</option>
            </select>
          </label>
          <div class="row two" style="margin-top: 8px">
            <label class="field">
              <span>寄存器</span>
              <input v-model="probeIndex" class="input mono" />
            </label>
            <label class="field">
              <span>长度 (字节)</span>
              <select v-model.number="probeLength" class="input">
                <option :value="1">1 字节</option>
                <option :value="2">2 字节</option>
                <option :value="4">4 字节</option>
                <option :value="14">14 字节 (SN)</option>
              </select>
            </label>
          </div>
          <button
            type="button"
            class="btn block"
            style="margin-top: 10px"
            :disabled="!state.authenticated || diagBusy"
            @click="readProbe"
          >
            读取寄存器（只读 · 超时不断连）
          </button>
          <p v-if="probeResult" class="mono" style="margin: 8px 0 0">返回 {{ probeResult }}</p>
        </details>

        <!-- BLE 实时日志 -->
        <section class="card">
          <div class="sec-hd">
            <h2>BLE 实时日志</h2>
            <div class="right">
              <button type="button" class="btn sm ghost" @click="scrollLogToBottom">最新</button>
              <button type="button" class="btn sm ghost" @click="clearLogs">清空</button>
            </div>
          </div>
          <label class="switch-row" style="margin-bottom: 8px">
            <span>抓取原始 BLE 收发（排查配对用）</span>
            <input v-model="captureBle" type="checkbox" />
          </label>
          <div ref="logBox" class="logbox" @scroll.passive="onLogScroll">
            <div v-for="l in state.logs" :key="l.id" class="logline" :class="l.level">
              <span class="t">{{ l.time }}</span>{{ l.text }}
            </div>
          </div>
        </section>

        <!-- 关于与自检 -->
        <section class="card">
          <div class="sec-hd">
            <h2>关于与自检</h2>
            <span class="right muted">v{{ VERSION }}</span>
          </div>
          <div class="opt-row">
            <span class="opt-k">外观主题</span>
            <div class="seg">
              <button
                v-for="t in themeOptions"
                :key="t.key"
                type="button"
                :class="{ on: themeMode === t.key }"
                @click="setMode(t.key)"
              >
                {{ t.label }}
              </button>
            </div>
          </div>
          <div class="opt-row">
            <span class="opt-k">协议自检</span>
            <button type="button" class="btn sm" :disabled="testing" @click="doSelfTest">
              {{ testing ? '测试中…' : '运行' }}
            </button>
          </div>
          <div v-if="test" class="test-box">
            <div v-for="l in test.lines" :key="l.label" class="test-line">
              <span class="ok" :class="l.ok ? 'pass' : 'fail'">{{ l.ok ? '✓' : '✗' }}</span>
              <span class="k">{{ l.label }}</span>
              <span class="v mono">{{ l.detail }}</span>
            </div>
            <div class="test-result" :class="test.ok ? 'pass' : 'fail'">
              {{ test.ok ? '自检通过 · 可以继续' : '存在失败项，请勿写入' }}
            </div>
          </div>
          <div class="opt-row">
            <span class="opt-k">免责声明</span>
            <button type="button" class="btn sm" @click="disclaimerOpen = true">查看</button>
          </div>
          <p class="muted" style="margin: 8px 0 0">
            协议层基于
            <a href="https://github.com/EVWD1337/NinebotDebug" target="_blank" rel="noreferrer">EVWD1337/NinebotDebug</a>
            （MIT）开源实现移植。本项目默认纯只读运行，不收集也不上传任何车辆数据。
          </p>
        </section>

        <!-- 工程维护与写入区（高危隔离，默认锁定） -->
        <section class="card eng-lock-card">
          <div class="sec-hd">
            <h2>工程维护与写入区</h2>
            <span class="right">
              <span class="chip" :class="engineeringUnlocked ? 'err' : 'plain'">
                {{ engineeringUnlocked ? '已解锁写入' : '已锁定' }}
              </span>
            </span>
          </div>

          <template v-if="!engineeringUnlocked">
            <p class="muted" style="margin: 0">
              刷写固件、改写 BFG 容量档、控制灯条 RGB 与手工发帧等写入操作已隔离在此处。<b>A35+ 暂无内置刷机固件且不含 0x10 铅酸板</b>，日常使用无需解锁。
            </p>
            <button
              id="btn-unlock-eng"
              type="button"
              class="btn danger block"
              style="margin-top: 10px"
              @click="openEngineeringGate"
            >
              解锁工程写入区
            </button>
          </template>

          <template v-else>
            <div class="eng-unlocked-head">
              <span class="muted" style="color: var(--danger)">高危写入区已开放，请勿跨车型刷写。</span>
              <button id="btn-lock-eng" type="button" class="btn sm" @click="lockEngineeringGate">
                重新锁定
              </button>
            </div>

            <div class="eng-stack">
              <!-- 灯条颜色 -->
              <div class="subfold" style="margin-top: 0">
                <div style="font-size: 13px; font-weight: 620; margin-bottom: 8px">灯条颜色 (handle 142 / 157)</div>
                <div class="light-row">
                  <span class="wheel"><i :style="{ background: lightColor }"></i></span>
                  <div class="light-txt">
                    <div class="name">两侧同色</div>
                    <div class="sub mono">{{ toHex(payload) }}</div>
                  </div>
                  <input v-model="lightColor" type="color" class="color-mini" />
                  <button type="button" class="btn sm" :disabled="!state.authenticated || oneShotBusy" @click="sendLights">
                    发送
                  </button>
                </div>
                <div class="swatches">
                  <span class="sw-label">测试色</span>
                  <button
                    v-for="c in QUICK_COLORS"
                    :key="c.name"
                    type="button"
                    class="sw"
                    :class="{ on: lightColor.toUpperCase() === c.hex }"
                    :style="{ '--c': c.hex }"
                    @click="lightColor = c.hex"
                  >
                    <i></i><span>{{ c.name }}</span>
                  </button>
                </div>
                <label class="switch-row">
                  <span>第 4 字节固定 255</span>
                  <input v-model="whiteFixed" type="checkbox" />
                </label>
                <label class="switch-row">
                  <span>使用无应答写</span>
                  <input v-model="noResponseWrite" type="checkbox" />
                </label>
              </div>

              <!-- 固件方案 -->
              <div class="subfold" style="margin-top: 0">
                <div style="font-size: 13px; font-weight: 620; margin-bottom: 8px">
                  固件刷写（无 A35+ 固件，仅限对应车型）
                </div>
                <div class="chips">
                  <button
                    v-for="m in MODELS"
                    :key="m.id"
                    type="button"
                    class="chip-btn"
                    :class="{ on: modelFilter === m.id }"
                    @click="pickModel(m.id)"
                  >
                    <span class="chip-name">{{ m.name }}</span>
                    <span class="chip-desc">{{ m.desc }}</span>
                  </button>
                </div>
                <div class="list">
                  <div
                    v-for="f in visibleFirmware"
                    :key="f.key"
                    class="item"
                    :class="{ on: selectedKey === f.key }"
                    @click="selectedKey = f.key"
                  >
                    <div class="txt"><div class="name">{{ f.label.name }}</div></div>
                    <span
                      class="kind-tag"
                      :class="f.label.kind === '解速' || f.label.kind === '解锁' ? 'warn' : f.label.kind === '救砖' ? 'err' : ''"
                    >
                      {{ f.label.kind }}
                    </span>
                  </div>
                </div>
                <div v-if="flashStage" class="progress"><div class="bar" :style="{ width: flashPercent + '%' }" /></div>
                <p v-if="flashStage" class="muted" style="margin: 0 0 6px">{{ flashStage }} · {{ flashPercent }}%</p>
                <button
                  type="button"
                  class="btn danger block"
                  style="margin-top: 8px"
                  :disabled="!state.authenticated || oneShotBusy || !selected"
                  @click="startFlash"
                >
                  {{ flashBusy ? '刷写中…' : `刷写 ${selected ? selected.label.name : '固件'}` }}
                </button>
              </div>

              <!-- BFG 铅酸计量板改档 -->
              <div class="subfold" style="margin-top: 0">
                <div style="font-size: 13px; font-weight: 620; margin-bottom: 6px">
                  BFG 电池容量改档（仅限含 0x10 铅酸计量板车型）
                </div>
                <div v-if="bfg" class="kv" style="margin-bottom: 8px">
                  <div class="k">标称</div>
                  <div class="v">{{ nominalVoltage(bfg.profile) }}V · {{ formatCapacity(decodeCapacity(bfg.profile)) }}</div>
                  <div class="k">实测 / 电量</div>
                  <div class="v">{{ bfg.capacity }} mAh · {{ bfg.soc }}%</div>
                  <div class="k">仪表电压</div>
                  <div class="v">{{ disVoltageLabel(bfg.voltageConfig) }}</div>
                </div>
                <div class="row two">
                  <label class="field">
                    <span>电压</span>
                    <select v-model.number="voltageCode" class="input">
                      <option :value="0">72V</option>
                      <option :value="1">60V</option>
                      <option :value="2">48V</option>
                    </select>
                  </label>
                  <label class="field">
                    <span>容量档</span>
                    <select v-model.number="capacityIndex" class="input">
                      <option v-for="c in choices" :key="c.index" :value="c.index">
                        {{ formatCapacity(c.mah) }}
                      </option>
                    </select>
                  </label>
                </div>
                <div class="row btns" style="margin-top: 8px">
                  <button type="button" class="btn sm" :disabled="!state.authenticated || oneShotBusy" @click="readBfg">读取</button>
                  <button type="button" class="btn sm" :disabled="!bfg" @click="restoreBfg">恢复</button>
                  <button
                    type="button"
                    class="btn danger sm"
                    :disabled="!state.authenticated || oneShotBusy || !bfgDirty"
                    @click="openWriteConfirm"
                  >
                    写入 0x{{ targetProfile.toString(16).toUpperCase() }}
                  </button>
                </div>
              </div>

              <!-- 手工发帧 -->
              <div class="subfold" style="margin-top: 0">
                <label class="field">
                  <span>手工发帧（明文 hex · 高危）</span>
                  <input v-model="rawHex" class="input mono" placeholder="5a a5 01 3e 10 01 00 01" />
                </label>
                <button
                  type="button"
                  class="btn danger block sm"
                  style="margin-top: 8px"
                  :disabled="!state.authenticated"
                  @click="sendRaw"
                >
                  发送自定义帧
                </button>
              </div>
            </div>
          </template>
        </section>
      </template>
    </main>

    <!-- 底部 4-Tab 导航栏 -->
    <nav class="tabbar" aria-label="主导航">
      <div class="tabbar-inner">
        <button
          id="tab-cockpit"
          type="button"
          class="tab-btn"
          :class="{ on: activeTab === 'cockpit' }"
          @click="activeTab = 'cockpit'"
        >
          <svg viewBox="0 0 24 24">
            <path d="M12 14l4-4" />
            <path d="M3.34 19a10 10 0 1 1 17.32 0" />
          </svg>
          <span>座舱 HUD</span>
        </button>
        <button
          id="tab-trips"
          type="button"
          class="tab-btn"
          :class="{ on: activeTab === 'trips' }"
          @click="activeTab = 'trips'"
        >
          <svg viewBox="0 0 24 24">
            <circle cx="6" cy="19" r="3" />
            <circle cx="18" cy="5" r="3" />
            <path d="M12 19h4.5a3.5 3.5 0 0 0 0-7h-9a3.5 3.5 0 0 1 0-7H12" />
          </svg>
          <span>行程能耗</span>
        </button>
        <button
          id="tab-battery"
          type="button"
          class="tab-btn"
          :class="{ on: activeTab === 'battery' }"
          @click="activeTab = 'battery'"
        >
          <svg viewBox="0 0 24 24">
            <rect x="2" y="7" width="16" height="10" rx="2" />
            <path d="M22 11v2" />
            <path d="M7 12h6" />
            <path d="M10 9v6" />
          </svg>
          <span>电芯充电</span>
        </button>
        <button
          id="tab-explore"
          type="button"
          class="tab-btn"
          :class="{ on: activeTab === 'explore' }"
          @click="activeTab = 'explore'"
        >
          <svg viewBox="0 0 24 24">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 8v8M8 12h8" />
          </svg>
          <span>透视/工程</span>
        </button>
      </div>
    </nav>
  </div>

  <!-- 工程写入区解锁风险确认 -->
  <div v-if="engUnlockModalOpen" class="risk-mask" @click.self="engUnlockModalOpen = false">
    <div class="risk">
      <h2>解锁工程写入区</h2>
      <div class="risk-body">
        <p><b>本 App 默认处于纯只读模式，完全不会修改车辆任何参数。</b></p>
        <p>
          工程维护区包含 <b class="warn">DIS / TFT 固件刷写、BFG 计量板改档、灯条 RGB 写入与手工发帧</b>。
          <b class="warn">写错车型或中断供电可能导致仪表黑屏或车辆无法启动。</b>
        </p>
        <p>提示：九号 <b>A35+ 暂无内置兼容固件，也不含 0x10 铅酸计量板</b>，请仅在清楚风险的情况下解锁。</p>
      </div>
      <label class="risk-check">
        <input v-model="engRiskChecked" type="checkbox" />
        <span>{{ RISK_PHRASE }}</span>
      </label>
      <div class="risk-actions">
        <button type="button" class="btn" @click="engUnlockModalOpen = false">取消</button>
        <button
          id="btn-confirm-unlock-eng"
          type="button"
          class="btn danger"
          :disabled="!engRiskChecked"
          @click="confirmUnlockEngineering"
        >
          确认解锁
        </button>
      </div>
    </div>
  </div>

  <!-- 配对步骤说明 -->
  <div v-if="pairGuideOpen" class="modal-mask" @click.self="pairGuideOpen = false">
    <div class="modal guide">
      <h3>配对流程</h3>
      <ol class="guide-list">
        <li><b>准备</b>：仪表通电撑好脚撑，关掉九号官方 App 等占用蓝牙的程序。</li>
        <li><b>扫描</b>：点「一键连车」，默认仅筛选 A35+ 前缀（{{ A35_PREFIX }}）。</li>
        <li><b>配对</b>：首次连接点「临时配对」，<b>60 秒内短按右把手自定义键</b>确认配对。</li>
        <li><b>免按键</b>：密钥保存在本机浏览器，后续重连点「密钥认证」即可。</li>
      </ol>
      <div class="row btns" style="margin-top: 12px">
        <button type="button" class="btn block" @click="pairGuideOpen = false">知道了</button>
      </div>
    </div>
  </div>

  <RiskDialog
    :open="flashConfirmOpen"
    title="确认刷写固件"
    :items="flashWarnings"
    :countdown="10"
    check-text="我已确认车型与固件匹配，并知晓刷写途中不可断电、锁车或断开蓝牙"
    confirm-text="开始刷写"
    danger
    @cancel="flashConfirmOpen = false"
    @confirm="doFlash"
  />
  <RiskDialog
    :open="bfgConfirmOpen"
    title="确认写入容量档"
    :items="bfgWarnings"
    check-text="我已确认电压与容量档与实际电池一致"
    confirm-text="确认写入"
    danger
    @cancel="bfgConfirmOpen = false"
    @confirm="doWrite"
  />
  <RiskDialog
    :open="rawConfirmOpen"
    title="确认发送自定义帧"
    :items="rawWarnings"
    check-text="我已确认该帧内容与目标模块匹配"
    confirm-text="发送"
    danger
    @cancel="rawConfirmOpen = false"
    @confirm="doSendRaw"
  />

  <div v-if="disclaimerOpen" class="modal-mask" @click.self="disclaimerOpen = false">
    <div class="modal">
      <h3>免责声明</h3>
      <p>本工具按 MIT 许可移植自上游公开项目，默认以 100% 只读模式运行。</p>
      <p>工程写入区操作存在不可逆风险，仅限自有车辆调试研究，作者不对任何车辆或人身损害承担责任。</p>
      <div class="row btns" style="margin-top: 12px">
        <button type="button" class="btn block" @click="disclaimerOpen = false">我知道了</button>
      </div>
    </div>
  </div>

  <div class="toasts">
    <div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind">{{ t.text }}</div>
  </div>
</template>
