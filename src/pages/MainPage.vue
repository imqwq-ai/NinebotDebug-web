<script setup lang="ts">
/**
 * 九号调试 · 单页（v0.6）
 * 布局参照原生版：步骤条 → 设备卡 → 连接与认证 → 固件方案 → 灯条 → 电池 → 调试台 → 日志 → 关于
 */

import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useClient } from '../composables/useClient'
import { useToast } from '../composables/useToast'
import { useTheme, type ThemeMode } from '../composables/useTheme'
import { usePwa } from '../composables/usePwa'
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
  decodeRegisterPreview,
  formatBmsScanReportText,
  formatChargeLogText,
  formatDiagReportText,
  readChargingSample,
  runBatteryDiag,
  scanBmsRegisters,
  type BatteryDiagReport,
  type BmsScanReport,
  type ChargeSample,
} from '../services/battery-diag'
import RiskDialog from '../components/RiskDialog.vue'

const VERSION = '0.9.11'
const RISK_PHRASE = '我已阅读以上内容并同意继续使用'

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
usePwa() // 仅用于注册 Service Worker

/* ------------------------------------------------------------ 环境检测 */
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const hasBluetooth = typeof navigator !== 'undefined' && 'bluetooth' in navigator
const isBluefy = /Bluefy/i.test(navigator.userAgent)
const showIOSNotice = isIOS && !hasBluetooth && !isBluefy

/* ------------------------------------------------------------ 风险提示 */
const riskAccepted = ref(false)
const riskBlocked = ref(false)
const riskChecked = ref(false)

function acceptRisk(): void {
  if (!riskChecked.value) return
  riskAccepted.value = true
  pushLog('已确认风险提示', 'warn')
}

/* ------------------------------------------------------------ 连接 */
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
let scanStop: (() => void) | null = null

const scanSupported = computed(() => hasBluetooth && 'requestLEScan' in (navigator.bluetooth ?? {}))

const modelName = computed(() => {
  const serial = state.identity?.serial
  if (!serial) return '未识别'
  return modelLabel(detectModel(serial))
})

const authBoardLabel = computed(() => {
  const b = state.identity?.authBoard
  if (!b) return '—'
  return b === 0x09 ? '0x09 (VCU/中控)' : `0x${b.toString(16).padStart(2, '0')} (BLE)`
})

const statusText = computed(() => {
  if (busy.value) return '通讯中'
  if (scanning.value) return '扫描中'
  if (state.authenticated) return '已认证'
  if (state.connected) return '已连接'
  return '蓝牙就绪'
})
const statusKind = computed(() => (state.authenticated ? 'ok' : state.connected ? 'warn' : 'plain'))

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
      // 默认仅保留当前筛选条件匹配的设备（默认仅 A35+ / NADB），避免列表里全是无关蓝牙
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

/** 直连上次设备：需要浏览器支持 getDevices()（Chrome 支持） */
async function reconnectLast(): Promise<void> {
  const bt = navigator.bluetooth as any
  if (!bt?.getDevices) return pushToast('当前浏览器不支持「直连上次设备」，请扫描', 'warn', 4000)
  busy.value = true
  try {
    const list: BluetoothDevice[] = await bt.getDevices()
    const target = list.find((d) => d.id === lastDeviceId.value) ?? list[0]
    if (!target) {
      pushToast('没有已授权的设备，请先扫描一次', 'warn', 4000)
      return
    }
    pushLog(`直连 ${target.name || target.id}…`)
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
    pushLog(`正在连接 ${name || found.id}…`)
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
    pushLog('使用本机保存的密钥登录…')
    try {
      await client.login(fromHex(secretHex), { disconnectOnFail: false, timeoutMs: 5000 })
      pushToast('已认证', 'ok')
    } catch (error) {
      forgetSecret(identity.serial)
      pushLog(
        `自动登录失败：${(error as Error).message}；已自动清除本机旧密钥，请点「临时配对认证」重新配对`,
        'warn',
      )
      pushToast(
        state.connected
          ? '本机旧密钥已失效并自动清除，请点「临时配对认证」'
          : '旧密钥登录失败且车辆已断开，已清除旧密钥，请重新连接后配对',
        'warn',
        6000,
      )
    }
  } else {
    pushToast('已连接，请点「临时配对」在车上按确认键', 'info', 4000)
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
    pushLog(`认证失败：${(error as Error).message}；已清除本机旧密钥，请点「临时配对认证」`, 'warn')
    pushToast(`认证失败：${(error as Error).message}`, 'error', 5000)
  } finally {
    busy.value = false
  }
}

function doClearSecrets(): void {
  forgetAllSecrets()
  pushLog('已清除本机保存的所有车辆配对密钥', 'warn')
  pushToast('已清除本机密钥，下次连接请点「临时配对认证」', 'info', 4000)
}

/** 连接卡里的动态提示：按当前所处阶段告诉用户下一步做什么 */
const connectHint = computed(() => {
  if (!state.connected) {
    return '仪表通电后点「连接车辆」，默认仅筛选 A35+（前缀 NADB）；找不到时可在上方切换「扫描筛选」。'
  }
  if (state.authenticated) {
    return '已认证：可以刷写固件、调容量档、改灯条颜色。'
  }
  if (hasSavedKey.value) {
    return '这台车本机已有密钥 → 点「用已保存密钥认证」即可，不必按键。'
  }
  return '首次连接：点「临时配对认证」→ 仪表闪灯或响提示 → 60 秒内按车上确认键。'
})

const hasSavedKey = computed(() => hasSavedSecret(state.identity?.serial))

/* ------------------------------------------------------------ 固件 */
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

const visibleFirmware = computed(() =>
  modelFilter.value === 'all' ? firmware : firmware.filter((f) => f.modelId === modelFilter.value),
)
const selected = computed(() => firmware.find((f) => f.key === selectedKey.value) ?? null)
const selectedModel = computed(() =>
  selected.value ? modelById(selected.value.modelId) : modelById(modelFilter.value),
)

function pickModel(id: string): void {
  modelFilter.value = id
  selectedKey.value = firmware.find((f) => f.modelId === id)?.key ?? ''
  flashStage.value = ''
  flashPercent.value = 0
}

function startFlash(): void {
  if (!selected.value) return pushToast('先选择固件', 'warn')
  if (!state.authenticated) return pushToast('先连接并认证', 'warn')
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  flashConfirmOpen.value = true
}

async function doFlash(): Promise<void> {
  if (!selected.value) return
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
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

/* ------------------------------------------------------------ 灯条 */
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

async function sendLights(): Promise<void> {
  if (!state.authenticated) return pushToast('先连接并认证', 'warn')
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  lightsBusy.value = true
  try {
    await client.setHandleRgbColors(payload.value, payload.value.slice(), {
      mode: noResponseWrite.value ? 'no-response' : 'with-response',
    })
    pushLog(`灯条 142/157 = ${toHex(payload.value)}`, 'ok')
    pushToast('灯条指令已发送', 'ok')
  } catch (error) {
    pushToast(`发送失败：${(error as Error).message}`, 'error', 5000)
  } finally {
    lightsBusy.value = false
  }
}

/* ------------------------------------------------------------ 电池 */
const bfg = ref<BfgState | null>(null)
const voltageCode = ref(0)
const capacityIndex = ref(0)
const bfgBusy = ref(false)
const bfgConfirmOpen = ref(false)
const flashConfirmOpen = ref(false)
const pairGuideOpen = ref(false)
/** BLE 扫描筛选模式（默认仅 A35+ / NADB，避免周围无关蓝牙干扰选择） */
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
const captureBle = ref(false)
watch(captureBle, (v) => {
  client.setCapture(v)
  pushLog(v ? '已开启原始 BLE 抓包' : '已关闭原始 BLE 抓包', v ? 'warn' : 'info')
})

const rawConfirmOpen = ref(false)

const choices = computed(() => capacityChoices(voltageCode.value))
const targetProfile = computed(() => encodeProfile(capacityIndex.value, voltageCode.value))
const bfgDirty = computed(() => !!bfg.value && bfg.value.profile !== targetProfile.value)

async function readBfg(): Promise<void> {
  if (!state.authenticated) return pushToast('先连接并认证', 'warn')
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  bfgBusy.value = true
  try {
    const st = await client.readBfgState()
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
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  if (!bfg.value) return pushToast('请先读取当前状态', 'warn')
  if (!bfgDirty.value) return pushToast('与当前档位相同，无需写入', 'warn')
  bfgConfirmOpen.value = true
}

async function doWrite(): Promise<void> {
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  bfgConfirmOpen.value = false
  bfgBusy.value = true
  try {
    const readback = await client.writeBfgProfile(targetProfile.value)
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

/* ------------------------------------------------------------ 全景电池诊断（只读） */
const diagBusy = ref(false)
const diagDone = ref(0)
const diagTotal = ref(0)
const diagCurrent = ref('')
const diagReport = ref<BatteryDiagReport | null>(null)

const diagPercent = computed(() =>
  diagTotal.value > 0 ? Math.min(100, Math.round((diagDone.value * 100) / diagTotal.value)) : 0,
)
const diagSummary = computed(() => diagReport.value?.summary ?? null)
const diagOkCount = computed(() => diagReport.value?.entries.filter((e) => e.ok).length ?? 0)

/* ------------------------------------------------------------ 0x07 隐藏寄存器扫描 & 99% 充电实时监测 */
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
const latestChargeSample = computed(() => chargeSamples.value[0] ?? null)

const anyBleBusy = computed(
  () =>
    diagBusy.value ||
    bmsScanBusy.value ||
    chargeMonActive.value ||
    busy.value ||
    bfgBusy.value ||
    flashBusy.value ||
    lightsBusy.value,
)

const fmtV = (v: number | null): string => (v !== null ? `${v.toFixed(2)}V` : '—')
const fmtAh = (mah: number | null): string => (mah !== null ? `${(mah / 1000).toFixed(1)} Ah` : '—')
const fmtPct = (p: number | null): string => (p !== null ? `${p}%` : '—')
const fmtAmp = (a: number | null): string => (a !== null ? `${a.toFixed(2)}A` : '—')

const diagMetaNow = () => ({
  serial: state.identity?.serial ?? null,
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
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  diagBusy.value = true
  diagDone.value = 0
  diagTotal.value = 41
  diagCurrent.value = '准备只读扫描…'
  try {
    const report = await runBatteryDiag(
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
    )
    diagReport.value = report
    pushToast(
      report.abortedDisconnected ? '扫描因断连中断（已保留已读结果）' : '全景诊断完成',
      report.abortedDisconnected ? 'warn' : 'ok',
      4000,
    )
  } catch (error) {
    pushToast(`诊断异常：${(error as Error).message}`, 'error', 5000)
  } finally {
    diagBusy.value = false
  }
}

async function copyDiagReport(): Promise<void> {
  if (!diagReport.value) return
  await copyTextToClipboard(formatDiagReportText(diagReport.value), '已复制脱敏诊断报告')
}

async function startBmsHiddenScan(): Promise<void> {
  if (!state.authenticated) return pushToast('请先连接并完成认证', 'warn')
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  bmsScanBusy.value = true
  bmsScanStopFlag.value = false
  bmsScanDone.value = 0
  bmsScanTotal.value = BMS_HIDDEN_SCAN_INDICES.length
  bmsScanCurrent.value = '准备扫描 0x07 隐藏寄存器…'
  const mod = diagSummary.value?.bmsModule ?? 0x07
  try {
    const report = await scanBmsRegisters(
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
    )
    bmsScanReport.value = report
    pushToast(
      report.abortedDisconnected
        ? '扫描因断连中断'
        : report.aborted
          ? `扫描已停止（命中 ${report.hits.length} 项）`
          : `隐藏寄存器扫描完成：命中 ${report.hits.length} 项`,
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
    chargeSamples.value = [sample, ...chargeSamples.value].slice(0, 60)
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
  if (anyBleBusy.value) return pushToast('请先等待或停止当前蓝牙任务', 'warn')
  chargeMonActive.value = true
  pushLog('[charge-mon] 开启 99% 实时充电监测（每 5 秒只读采样）', 'info')
  pushToast('已开启 99% 实时充电监测', 'ok')
  void pollChargeOnce()
}

function stopChargeMonitor(): void {
  if (chargeTimer) {
    clearTimeout(chargeTimer)
    chargeTimer = null
  }
  if (chargeMonActive.value) {
    chargeMonActive.value = false
    pushLog('[charge-mon] 已停止实时充电监测', 'info')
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
      stopChargeMonitor()
      stopBmsHiddenScan()
    }
  },
)

/* ------------------------------------------------------------ 调试台 */
const probeModule = ref(0x01)
const probeIndex = ref('0x3d')
const probeLength = ref(2)
const probeResult = ref('')
const rawHex = ref('')

async function readProbe(): Promise<void> {
  const idx = Number(probeIndex.value.startsWith('0x') ? probeIndex.value : `0x${probeIndex.value}`)
  if (!Number.isFinite(idx)) return pushToast('索引不是合法 hex', 'warn')
  const res = await client.probeRegister(probeModule.value, idx, probeLength.value, 2500)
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
    await client.sendRawPlain(fromHex(clean))
    pushLog(`[raw] ${clean.toLowerCase()}`)
    pushToast('已发送', 'ok')
  } catch (error) {
    pushToast(`发送失败：${(error as Error).message}`, 'error', 5000)
  }
}

/* ------------------------------------------------------------ 日志自动滚动 */
const logBox = ref<HTMLElement | null>(null)
/** 只有当用户本来就在底部时才自动跟随，向上翻看时不打断 */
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

/* ------------------------------------------------------------ 风险确认条目 */
const flashWarnings = computed(() => [
  `本次目标：${selectedModel.value?.name ?? '未选择车型'} · ${selected.value?.label.name ?? '未选择固件'}`,
  '写错车型、板卡（仪表 / 彩屏）或固件包，可能导致仪表黑屏、车辆无法启动、动力异常，甚至需要拆机或编程器恢复。',
  '刷写全程保持车辆上电：不要锁车、不要断电、不要锁屏、不要离开蓝牙范围。',
  '刷写途中不要退出页面 / 关闭浏览器 / 离开蓝牙范围，否则可能刷写失败导致仪表无法开机。',
  '进度走完前不要操作车辆；结束后蓝牙自动断开属正常现象，等待仪表重启即可。',
  '建议先确认对应车型的原厂固件可回刷，再写入解速 / 解锁 / 自定义固件。',
])

const bfgWarnings = computed(() => [
  `当前档位 0x${(bfg.value?.profile ?? 0).toString(16).toUpperCase().padStart(2, '0')} → 目标 0x${targetProfile.value.toString(16).toUpperCase().padStart(2, '0')}`,
  'BGF 档位写错会导致电量、续航与充电显示异常，需要重新标定修正。',
  '请确认车辆电压（72V / 60V / 48V）与电池实际容量档完全一致。',
  '写入后会自动回读校验；原值已备份，可在本机「恢复备份」。',
])

const rawWarnings = computed(() => [
  `即将发送：${rawHex.value || '(空)'}`,
  '自定义帧会直接写入车辆，可能修改参数或触发不可预期的状态。',
  '请确认模块号、寄存器与数据长度都正确，必要时先在调试台读取当前值。',
])

/* ------------------------------------------------------------ 关于 */
const test = ref<TestResult | null>(null)
const testing = ref(false)
const disclaimerOpen = ref(false)

async function doSelfTest(): Promise<void> {
  testing.value = true
  try {
    test.value = await runSelfTest()
    pushLog(test.value.ok ? '[SELFTEST] PASS' : '[SELFTEST] FAIL', test.value.ok ? 'ok' : 'error')
  } finally {
    testing.value = false
  }
}

const themeOptions: Array<{ key: ThemeMode; label: string }> = [
  { key: 'light', label: '浅色' },
  { key: 'dark', label: '深色' },
  { key: 'system', label: '系统' },
]

// 仅开发环境：把确认弹窗开关挂到 window，便于自动化测试逐个截图
if (import.meta.env.DEV) {
  ;(window as unknown as Record<string, unknown>).__nbDebug = {
    flashConfirmOpen,
    bfgConfirmOpen,
    rawConfirmOpen,
  }
}

onBeforeUnmount(() => {
  stopScan()
  stopChargeMonitor()
  stopBmsHiddenScan()
})
</script>

<template>
  <!-- 风险提示（勾选确认，不用打字） -->
  <div v-if="!riskAccepted" class="risk-mask">
    <div class="risk">
      <h2>风险提示</h2>
      <div class="risk-body">
        <p><b>本项目为免费分享。</b>协议与思路来自公开的恶世大佬源码及上游 MIT 项目；<b class="warn">禁止任何形式的倒卖、代充或收费引流，发现即公开并拉黑。</b></p>
        <p>
          本页面通过 BLE 向九号车辆写入 <b>DIS / TFT 仪表固件</b>，并可能改写 BGF 计量模块的
          <b>容量档与电压档</b>，属于实质性修改，而非只读查询。
        </p>
        <p>
          <b class="warn">固件与车型、板卡不匹配，轻则显示异常，重则仪表黑屏、整车无法上电、动力输出异常，往往需要拆机、上编程器甚至更换仪表才能恢复。</b>
        </p>
        <p>
          TFT 自定义固件仍处于试验阶段，未在实车完整验证；部分车型（如 MZ MIX 24 原厂仪表）的
          RGB 灯条通常无法点亮；<b class="warn">容量档写错会让电量、续航与充电指示失真。</b>
        </p>
        <p>操作前请逐项确认：<b class="warn">车辆归你所有或已获车主同意；车型、板卡、固件包三者一致；写入期间保持车辆通电，不锁车、不断电、不离开蓝牙范围、不切换页面。</b></p>
        <p class="thank">
          特别鸣谢
          <a href="https://github.com/EVWD1337/NinebotDebug" target="_blank" rel="noreferrer"
            >EVWD1337 / NinebotDebug</a
          >（作者：恶世，MIT）：本项目的 BLE 协议实现、固件清单与刷写流程均移植自该仓库。
        </p>
        <p><b class="warn">本移植按 MIT 许可分发，作者不对固件损坏、车辆故障、数据丢失或任何人身与财产损失负责。勾选继续即表示你已知悉并自愿承担全部后果。</b></p>
      </div>
      <label class="risk-check">
        <input v-model="riskChecked" type="checkbox" />
        <span>{{ RISK_PHRASE }}</span>
      </label>
      <div class="risk-actions">
        <button class="btn" @click="riskBlocked = true">退出</button>
        <button class="btn danger" :disabled="!riskChecked" @click="acceptRisk">确认并进入</button>
      </div>
    </div>
  </div>

  <div v-else-if="riskBlocked" class="page">
    <div class="card" style="text-align: center; padding: 30px 16px">
      <h2 style="margin: 0 0 8px">已退出</h2>
      <p class="muted">你选择了不继续使用本工具，关闭页面即可。</p>
      <button class="btn" style="margin-top: 16px" @click="riskBlocked = false">重新查看风险提示</button>
    </div>
  </div>

  <div v-else class="page">
    <header class="topbar">
      <div class="titles">
        <h1>九号调试</h1>
        <div class="sub">基于 GitHub 恶世大佬源码还原实现的 Web 网页版本 · v{{ VERSION }}</div>
      </div>
      <button class="icon-btn" :aria-label="themeResolved === 'dark' ? '浅色' : '深色'" @click="toggleTheme">
        <svg v-if="themeResolved === 'dark'" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="4.2" />
          <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4" />
        </svg>
        <svg v-else viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z" /></svg>
      </button>
    </header>

    <div v-if="showIOSNotice" class="notice">
      <b>Safari 不支持 Web Bluetooth</b>
      <p>
        iOS 上的 Safari 与 Chrome 都是 WebKit 内核，均不提供该接口。想在本页使用蓝牙，
        请先安装支持 Web Bluetooth 的浏览器，再用它打开本页。
      </p>
      <div class="store-links">
        <a
          class="store-link primary"
          href="https://apps.apple.com/cn/app/id1492822055"
          target="_blank"
          rel="noreferrer"
        >
          前往 App Store 下载 Bluefy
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

    <!-- 连接车辆 -->
    <section class="card">
      <div class="sec-hd">
        <h2>连接车辆</h2>
        <span class="right"><span class="chip" :class="statusKind">{{ statusText }}</span></span>
      </div>

      <div class="stat">
        <span class="k">蓝牙</span>
        <span class="v">{{ state.connected ? '已连接' : '就绪' }}</span>
      </div>
      <div class="stat">
        <span class="k">车型</span>
        <span class="v">{{ modelName }}</span>
      </div>
      <div class="stat">
        <span class="k">SN</span>
        <span class="v mono">{{ state.identity?.serial || '------' }}</span>
      </div>
      <div v-if="state.identity" class="stat">
        <span class="k">握手板</span>
        <span class="v mono">{{ authBoardLabel }}</span>
      </div>

      <label class="field" style="margin-top: 10px">
        <span>扫描筛选</span>
        <select v-model="scanFilterMode" class="input" :disabled="scanning || busy">
          <option value="a35">仅 A35+（前缀 NADB，推荐）</option>
          <option v-if="lastDeviceName" value="last">仅上次车辆（{{ maskSerial(lastDeviceName) }}）</option>
          <option value="ninebot">全部已收录九号车型</option>
          <option value="all">附近全部蓝牙设备（不过滤）</option>
        </select>
      </label>

      <!-- 与参考实现一致的四步操作 -->
      <div class="row two" style="margin-top: 12px">
        <button class="btn" :disabled="scanning || busy" @click="startScan">
          {{ scanning ? '扫描中…' : state.connected ? '重新连接' : '连接车辆' }}
        </button>
        <button
          class="btn"
          :class="{ primary: state.connected && !state.authenticated && !hasSavedKey }"
          :disabled="!state.connected || state.authenticated || busy"
          @click="doPair"
        >
          临时配对认证
        </button>
        <button
          class="btn"
          :class="{ primary: state.connected && !state.authenticated && hasSavedKey }"
          :disabled="!state.connected || state.authenticated || !hasSavedKey || busy"
          @click="doLogin"
        >
          用已保存密钥认证
        </button>
        <button class="btn" :disabled="!state.connected" @click="doDisconnect">断开连接</button>
      </div>

      <p class="muted conn-hint">{{ connectHint }}</p>

      <div class="foot-links">
        <button class="link-btn" @click="pairGuideOpen = true">配对步骤说明</button>
        <button class="link-btn" @click="reconnectLast">直连上次设备</button>
        <button v-if="savedSecretCount > 0" class="link-btn" @click="doClearSecrets">
          清除本机密钥 ({{ savedSecretCount }})
        </button>
      </div>

      <details class="subfold">
        <summary>连接兼容设置（A35+ / 未收录车型）</summary>
        <div class="subfold-body">
          <label class="field">
            <span>握手目标板号</span>
            <select v-model="authBoardMode" class="input">
              <option value="auto">自动 0x04 → 0x09（推荐）</option>
              <option value="0x04">仅 0x04（新款 DIS/BLE）</option>
              <option value="0x09">仅 0x09（老款 VCU/中控）</option>
            </select>
          </label>
        </div>
      </details>

      <div v-if="devices.length" class="list" style="margin-top: 4px">
        <div v-for="d in devices" :key="d.id" class="item" @click="connectTo(d)">
          <div class="txt">
            <div class="name">{{ d.name }}</div>
            <div class="sub mono">{{ d.id }}</div>
          </div>
          <span class="meta">{{ d.rssi }} dBm</span>
        </div>
      </div>

      <p v-if="!hasSavedKey && state.connected && !state.authenticated" class="muted" style="margin: 8px 0 0">
        首次连接需要「配对」：点配对后在车上按确认键，之后可用本机密钥免按键认证。
      </p>
    </section>

    <!-- 固件方案 -->
    <section class="card">
      <div class="sec-hd">
        <h2>固件方案</h2>
        <span class="right muted">{{ selectedModel?.board === 'TFT' ? '仅 TFT' : '仅 DIS' }}</span>
      </div>

      <div class="chips">
        <button
          v-for="m in MODELS"
          :key="m.id"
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
          <div class="txt">
            <div class="name">{{ f.label.name }}</div>
          </div>
          <span
            class="kind-tag"
            :class="f.label.kind === '解速' || f.label.kind === '解锁' ? 'warn' : f.label.kind === '救砖' ? 'err' : ''"
          >
            {{ f.label.kind }}
          </span>
        </div>
      </div>

      <p v-if="selected?.label.note" class="muted" style="margin: 8px 0 0">⚠ {{ selected.label.note }}</p>

      <div class="picked">
        <div class="picked-hd">
          <span class="dot" :class="selected ? 'warn' : ''"></span>
          <span>已选固件</span>
          <span class="chip plain" style="margin-left: auto">{{ selectedModel?.name ?? '未选择' }}</span>
        </div>
        <div class="picked-name">{{ selected ? selected.label.name : '请先在上方选择固件' }}</div>
      </div>

      <div v-if="flashStage" class="progress"><div class="bar" :style="{ width: flashPercent + '%' }" /></div>
      <p v-if="flashStage" class="muted" style="margin: 0 0 4px">{{ flashStage }} · {{ flashPercent }}%</p>

      <p v-if="flashBusy" class="flash-warn">
        刷写过程中请务必保持车辆连接，不要退出本页面、关闭浏览器或让手机离开蓝牙范围，
        否则可能刷写失败，导致仪表无法开机。
      </p>

      <button
        class="btn danger block tall"
        style="margin-top: 10px"
        :disabled="!state.authenticated || anyBleBusy || !selected"
        @click="startFlash"
      >
        {{ flashBusy ? '刷写中…' : `刷写 ${selected ? selected.label.name : '固件'}` }}
      </button>
      <p class="muted" style="margin: 8px 0 0">可浏览所有固件，完成车辆认证后才能写入。</p>
    </section>

    <!-- 灯条 -->
    <section class="card">
      <div class="sec-hd">
        <h2>灯条颜色</h2>
        <span class="right muted">handle 142 / 157</span>
      </div>

      <div class="light-row">
        <span class="wheel"><i :style="{ background: lightColor }"></i></span>
        <div class="light-txt">
          <div class="name">两侧同色</div>
          <div class="sub mono">{{ toHex(payload) }}</div>
        </div>
        <input v-model="lightColor" type="color" class="color-mini" />
        <button class="btn sm" :disabled="!state.authenticated || anyBleBusy" @click="sendLights">发送</button>
      </div>

      <div class="swatches">
        <span class="sw-label">测试色</span>
        <button
          v-for="c in QUICK_COLORS"
          :key="c.name"
          class="sw"
          :class="{ on: lightColor.toUpperCase() === c.hex }"
          :style="{ '--c': c.hex }"
          @click="lightColor = c.hex"
        >
          <i></i><span>{{ c.name }}</span>
        </button>
      </div>

      <label class="switch-row">
        <span>第 4 字节固定 255（可能是开关位而非白通道）</span>
        <input v-model="whiteFixed" type="checkbox" />
      </label>
      <label class="switch-row">
        <span>使用无应答写（和安卓一致）</span>
        <input v-model="noResponseWrite" type="checkbox" />
      </label>
      <p class="muted" style="margin: 6px 0 0">
        彩色不亮、白色能亮：把「第 4 字节固定 255」关掉再试。都不亮：先在仪表菜单把灯效切到自定义/蓝牙模式。
      </p>
    </section>

    <!-- 电池 / 锂电全景诊断（只读） -->
    <section class="card">
      <div class="sec-hd">
        <h2>电池 / 锂电全景诊断</h2>
        <span class="right"><span class="chip ok">只读 · 零写入</span></span>
      </div>
      <p class="muted" style="margin: 0">
        针对 A35+ / 4813 换 4825 锂电容量打架与「99% 充好几小时」排查：安全只读仪表 (0x01)、0x07/0x22 BMS 单串电芯、BFG (0x10)、中控 (0x09) 与控制器 (0x02)，并内置 0x07 隐藏电芯扫描与 99% 充电实时监测。
      </p>

      <div v-if="diagBusy || diagCurrent" class="progress">
        <div class="bar" :style="{ width: diagPercent + '%' }" />
      </div>
      <p v-if="diagBusy" class="muted" style="margin: 0 0 6px">
        正在扫描 ({{ diagDone }}/{{ diagTotal }})：{{ diagCurrent }}
      </p>

      <div class="row btns" style="margin-top: 10px">
        <button
          class="btn primary"
          :disabled="!state.authenticated || anyBleBusy"
          @click="startBatteryDiag"
        >
          {{ diagBusy ? '诊断中…' : diagReport ? '重新全景诊断' : '开始全景诊断' }}
        </button>
        <button class="btn" :disabled="!diagReport" @click="copyDiagReport">复制诊断报告</button>
      </div>

      <template v-if="diagReport && diagSummary">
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

        <div class="kv" style="margin-top: 12px">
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
          <div class="k">BMS 标称 / SOH</div>
          <div class="v">
            {{ diagSummary.bmsDesignVoltageV !== null ? `${diagSummary.bmsDesignVoltageV.toFixed(1)}V` : '—' }} /
            {{ fmtPct(diagSummary.bmsSoh) }}
          </div>
          <div class="k">BMS 设计 / 满充</div>
          <div class="v">{{ fmtAh(diagSummary.bmsDesignMah) }} / {{ fmtAh(diagSummary.bmsFullMah) }}</div>
          <div class="k">BMS 温度 / 循环</div>
          <div class="v">
            {{ diagSummary.bmsTempC ? `${diagSummary.bmsTempC[0]}℃ / ${diagSummary.bmsTempC[1]}℃` : '—' }} ·
            {{ diagSummary.bmsCycles !== null ? `${diagSummary.bmsCycles} 次` : '—' }}
          </div>
          <div class="k">电芯串数 / 压差</div>
          <div class="v">
            {{
              diagSummary.bmsCellsMv.length > 0
                ? `${diagSummary.bmsCellsMv.length} 串 · 压差 ${diagSummary.cellDeltaMv} mV`
                : '未读出'
            }}
          </div>
          <div class="k">仪表能量 / 反推满电</div>
          <div class="v">
            {{ diagSummary.disEnergyWh !== null ? `${diagSummary.disEnergyWh} Wh` : '—' }} /
            {{ diagSummary.disInferredFullWh !== null ? `${diagSummary.disInferredFullWh} Wh` : '—' }}
          </div>
          <div class="k">仪表剩余 / 反推</div>
          <div class="v">
            {{ diagSummary.disRemMah !== null ? `${diagSummary.disRemMah} mAh` : '—' }} / {{ fmtAh(diagSummary.disInferredFullMah) }}
          </div>
          <div class="k">剩余续航 / BFG</div>
          <div class="v">
            {{ diagSummary.disLeftKm !== null ? `${diagSummary.disLeftKm.toFixed(1)} km` : '—' }} /
            {{ diagSummary.bfgPresent ? '存在 (0x10)' : '未检测到' }}
          </div>
        </div>

        <div v-if="diagSummary.bmsCellsMv.length > 0" class="diag-finding info" style="margin-top: 10px">
          <div class="diag-finding-title">
            电芯逐串电压（{{ diagSummary.bmsCellsMv.length }} 串 · 最低 {{ diagSummary.cellMinMv }} mV / 最高
            {{ diagSummary.cellMaxMv }} mV · 压差 {{ diagSummary.cellDeltaMv }} mV）
          </div>
          <div class="diag-finding-detail mono" style="word-break: break-word">
            {{ diagSummary.bmsCellsMv.map((mv, i) => `#${i + 1}:${(mv / 1000).toFixed(3)}V`).join('  ') }}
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

      <details class="subfold">
        <summary>进阶只读工具：99% 充电监测 &amp; 0x07 隐藏电芯扫描</summary>
        <div class="subfold-body">
          <!-- 1. 99% 充电实时监测 -->
          <div>
            <div style="font-size: 13px; font-weight: 600">99% 充电实时监测（只读 · 每 5 秒采样）</div>
            <p class="muted" style="margin: 3px 0 8px">
              插着充电器卡在 99% 时开启，持续观察 BMS 实时总压、电流 (0x33)、剩余/满充 mAh 与仪表预计充满时间。
            </p>
            <div class="row btns">
              <button
                v-if="!chargeMonActive"
                class="btn primary sm"
                :disabled="!state.authenticated || anyBleBusy"
                @click="startChargeMonitor"
              >
                开始监测
              </button>
              <button v-else class="btn sm" @click="stopChargeMonitor">停止监测</button>
              <button class="btn sm" :disabled="chargeSamples.length === 0" @click="copyChargeLog">
                复制监测记录
              </button>
              <button
                class="btn sm"
                :disabled="chargeSamples.length === 0 || chargeMonActive"
                @click="clearChargeSamples"
              >
                清空
              </button>
            </div>

            <div v-if="latestChargeSample" class="diag-finding info" style="margin-top: 8px">
              <div class="diag-finding-title">
                最新采样 {{ latestChargeSample.timeLabel }} · SOC
                {{ fmtPct(latestChargeSample.bmsSoc) }}/{{ fmtPct(latestChargeSample.disSoc) }}
              </div>
              <div class="diag-finding-detail mono">
                BMS {{ fmtV(latestChargeSample.bmsVoltV) }} · 仪表 {{ fmtV(latestChargeSample.disVoltV) }} · 电流
                {{ fmtAmp(latestChargeSample.bmsCurrentA) }} · 容量
                {{ latestChargeSample.bmsRemMah ?? '—' }}/{{ latestChargeSample.bmsFullMah ?? '—' }}mAh · 充满
                {{ latestChargeSample.disTimeFullMin !== null ? `${latestChargeSample.disTimeFullMin}min` : '未充电/—' }}
              </div>
            </div>

            <div v-if="chargeSamples.length > 0" class="diag-table" style="margin-top: 6px">
              <div v-for="(s, idx) in chargeSamples" :key="`${s.timestamp}-${idx}`" class="diag-row">
                <div class="diag-k">
                  <div class="diag-addr mono">{{ s.timeLabel }}</div>
                  <div class="diag-lbl">
                    SOC {{ fmtPct(s.bmsSoc) }}/{{ fmtPct(s.disSoc) }} · 充满
                    {{ s.disTimeFullMin !== null ? `${s.disTimeFullMin}min` : '未充电/—' }}
                  </div>
                </div>
                <div class="diag-v mono">
                  <div class="diag-val">
                    {{ fmtV(s.bmsVoltV) }} · {{ fmtAmp(s.bmsCurrentA) }}
                  </div>
                  <div class="diag-hex">
                    {{ s.bmsRemMah ?? '—' }}/{{ s.bmsFullMah ?? '—' }} mAh
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 2. 0x07 隐藏寄存器扫描 -->
          <div style="margin-top: 14px; padding-top: 12px; border-top: 1px dashed var(--line)">
            <div style="font-size: 13px; font-weight: 600">0x07 隐藏寄存器扫描（找单串电芯电压）</div>
            <p class="muted" style="margin: 3px 0 8px">
              当 0x40 超时时，只读探测 0x07 隐藏寄存器段（遇疑似电芯电压会自动展开 16 串），用于确认压差与串数。
            </p>
            <div v-if="bmsScanBusy || bmsScanCurrent" class="progress">
              <div class="bar" :style="{ width: bmsScanPercent + '%' }" />
            </div>
            <p v-if="bmsScanBusy" class="muted" style="margin: 0 0 6px">
              正在扫描 ({{ bmsScanDone }}/{{ bmsScanTotal }})：{{ bmsScanCurrent }}
            </p>
            <div class="row btns">
              <button
                v-if="!bmsScanBusy"
                class="btn primary sm"
                :disabled="!state.authenticated || anyBleBusy"
                @click="startBmsHiddenScan"
              >
                开始扫描 0x07
              </button>
              <button v-else class="btn sm" @click="stopBmsHiddenScan">停止扫描</button>
              <button class="btn sm" :disabled="!bmsScanReport" @click="copyBmsScanReport">
                复制扫描结果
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
                    <div class="diag-lbl">
                      {{ h.note || '常规寄存器' }}
                    </div>
                  </div>
                  <div class="diag-v mono">
                    <div class="diag-val">u16={{ h.u16 }} · i16={{ h.i16 }}</div>
                    <div class="diag-hex">hex={{ h.rawHex }} · {{ h.elapsedMs }}ms</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </details>
    </section>

    <!-- 电池 -->
    <section class="card">
      <div class="sec-hd">
        <h2>电池容量</h2>
        <span class="right muted">{{ bfg ? `0x${bfg.profile.toString(16).toUpperCase()}` : '未读取' }}</span>
      </div>

      <div class="kv" v-if="bfg">
        <div class="k">标称</div>
        <div class="v">{{ nominalVoltage(bfg.profile) }}V · {{ formatCapacity(decodeCapacity(bfg.profile)) }}</div>
        <div class="k">实测容量</div>
        <div class="v">{{ bfg.capacity }} mAh</div>
        <div class="k">电量</div>
        <div class="v">{{ bfg.soc }}%</div>
        <div class="k">仪表电压</div>
        <div class="v">{{ disVoltageLabel(bfg.voltageConfig) }}</div>
      </div>
      <p v-else class="muted" style="margin: 0">尚未读取</p>

      <div class="row two" style="margin-top: 12px">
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
              {{ formatCapacity(c.mah) }} · {{ c.mah }} mAh
            </option>
          </select>
        </label>
      </div>

      <div class="row btns" style="margin-top: 10px">
        <button class="btn" :disabled="!state.authenticated || anyBleBusy" @click="readBfg">读取</button>
        <button class="btn" :disabled="!bfg" @click="restoreBfg">恢复</button>
        <button class="btn primary" :disabled="!state.authenticated || anyBleBusy || !bfgDirty" @click="openWriteConfirm">
          写入 0x{{ targetProfile.toString(16).toUpperCase() }}
        </button>
      </div>
    </section>

    <!-- 调试台 -->
    <details class="card fold">
      <summary>
        <div class="sec-hd">
          <h2>调试台</h2>
          <span class="right muted">展开</span>
        </div>
      </summary>
      <label class="field">
        <span>模块</span>
        <select v-model.number="probeModule" class="input">
          <option :value="1">0x01 仪表 (DIS)</option>
          <option :value="2">0x02 控制器 (MCU 电自)</option>
          <option :value="4">0x04 蓝牙 (BLE)</option>
          <option :value="7">0x07 锂电 BMS1 (A/B/C/E/N)</option>
          <option :value="9">0x09 中控 (VCU)</option>
          <option :value="16">0x10 计量板 (BFG)</option>
          <option :value="32">0x20 控制器 (MCU 滑板车)</option>
          <option :value="34">0x22 锂电 BMS1 (0x22)</option>
          <option :value="35">0x23 彩屏/BMS2</option>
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
      <button class="btn block" style="margin-top: 10px" :disabled="!state.authenticated || diagBusy" @click="readProbe">读取寄存器（超时不断连）</button>
      <p v-if="probeResult" class="mono" style="margin: 8px 0 0">返回 {{ probeResult }}</p>

      <div class="sep"></div>

      <label class="field">
        <span>手工发帧（明文 hex）</span>
        <input v-model="rawHex" class="input mono" placeholder="5a a5 01 3e 10 01 00 01" />
      </label>
      <button class="btn block" style="margin-top: 10px" :disabled="!state.authenticated" @click="sendRaw">发送</button>
    </details>

    <!-- 日志 -->
    <section class="card">
      <div class="sec-hd">
        <h2>日志</h2>
        <div class="right">
          <button class="btn sm ghost" @click="scrollLogToBottom">最新</button>
          <button class="btn sm ghost" @click="clearLogs">清空</button>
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

    <!-- 关于 -->
    <section class="card">
      <div class="sec-hd">
        <h2>关于</h2>
        <span class="right muted">{{ VERSION }}</span>
      </div>

      <div class="opt-row">
        <span class="opt-k">外观</span>
        <div class="seg">
          <button v-for="t in themeOptions" :key="t.key" :class="{ on: themeMode === t.key }" @click="setMode(t.key)">
            {{ t.label }}
          </button>
        </div>
      </div>
      <div class="opt-row">
        <span class="opt-k">协议自检</span>
        <button class="btn sm" :disabled="testing" @click="doSelfTest">{{ testing ? '测试中…' : '运行' }}</button>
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
        <span class="opt-k">蓝牙扫描筛选</span>
        <div class="seg">
          <button :class="{ on: scanFilterMode === 'a35' }" @click="scanFilterMode = 'a35'">仅 A35+</button>
          <button :class="{ on: scanFilterMode === 'ninebot' }" @click="scanFilterMode = 'ninebot'">全九号</button>
          <button :class="{ on: scanFilterMode === 'all' }" @click="scanFilterMode = 'all'">全部</button>
        </div>
      </div>
      <p class="muted" style="margin: 0 0 8px">
        默认仅筛选 A35+ 实机前缀（{{ A35_PREFIX }}），避免周围其它蓝牙干扰；如需连接其他九号车型（{{ SN_PREFIX_LABEL }}）
        或查看附近全部 BLE 设备，可在此或连接卡片切换。
      </p>

      <div class="opt-row">
        <span class="opt-k">本项目仓库</span>
        <a
          class="opt-link"
          href="https://ninebotdebug.netlify.app/repo"
          target="_blank"
          rel="noreferrer"
          >NinebotDebug-web</a
        >
      </div>
      <p class="muted" style="margin: 0 0 8px">
        源码全部开源（MIT），问题反馈与改进建议欢迎提到 Issues；觉得好用就给个 <b>Star ⭐</b>。
      </p>

      <p class="muted" style="margin: 0 0 8px">
        鸣谢 EVWD1337（恶世）大佬开源
        <a href="https://github.com/EVWD1337/NinebotDebug" target="_blank" rel="noreferrer"
          >NinebotDebug</a
        >（MIT）：本项目的 BLE 协议、固件清单与刷写流程均移植自该仓库。
      </p>

      <div class="opt-row">
        <span class="opt-k">免责声明</span>
        <button class="btn sm" @click="disclaimerOpen = true">查看</button>
      </div>

      <p class="muted" style="margin: 12px 0 0">
        基于上游 Android 2.7.1 的 Web 移植（协议层 TypeScript 重写）。固件写入有风险，请确认车型与包匹配。
      </p>
      <p class="muted" style="margin: 6px 0 0">
        本项目按 MIT 许可移植，不对固件、车辆、数据或人身损害承担责任。继续即表示你自愿承担全部风险。
      </p>
    </section>
  </div>

  <!-- 配对步骤说明 -->
  <div v-if="pairGuideOpen" class="modal-mask" @click.self="pairGuideOpen = false">
    <div class="modal guide">
      <h3>配对流程</h3>
      <ol class="guide-list">
        <li><b>准备</b>仪表通电、车辆静止撑好脚撑，手机离车 1 米内；关掉其它连着这台车的 App。</li>
        <li><b>扫描</b>点「扫描」，在系统选择器里选广播名为 <b>车辆 SN</b> 的设备（14 位，如 2PDE********）。</li>
        <li><b>读身份</b>连接后自动读 0x5B，卡片里显示 SN 与车型；读不到说明选错设备或仪表没通电。</li>
        <li><b>配对</b>点「配对」，应用会连发 3 次 0x5D 再发 0x5C，此时仪表闪灯或响提示音。</li>
        <li><b>按键</b><b>60 秒内</b>按车上确认键（多为右把手功能键/自定义键，部分车型短按 1 下，部分车型需长按 1–2 秒，或仪表按键；A35+ 等 A+ 系列建议先尝试<b>短按右把手自定义键</b>，避免长按误关机）。</li>
        <li><b>认证</b>成功后自动完成 Encryption2 认证，日志出现「认证通过」，密钥存进本机。</li>
        <li><b>以后</b>同一台车再连，直接点「认证」即可免按键，不必重复配对。</li>
      </ol>

      <div class="guide-warn">
        <b>按了键没反应？</b>
        <ul>
          <li>仪表已保存过密钥：先「认证」，认证失败再考虑覆盖配对</li>
          <li>车端没进配对模式：仪表菜单里先进入蓝牙配对，或钥匙重新上电</li>
          <li>距离远 / 有干扰：靠近仪表，别隔着金属或车身</li>
          <li>广播名不是 SN：名字参与密钥派生，选错设备必然配对失败</li>
          <li>日志一直重发 <code>0x5C 重发 #n</code>：车端收到了但没人确认，检查按键位置</li>
        </ul>
      </div>

      <div class="row btns" style="margin-top: 12px">
        <button class="btn block" @click="pairGuideOpen = false">知道了</button>
      </div>
    </div>
  </div>

  <!-- 刷写确认 -->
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

  <!-- 电池档位写入确认 -->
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

  <!-- 手工发帧确认 -->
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

  <!-- 免责声明 -->
  <div v-if="disclaimerOpen" class="modal-mask" @click.self="disclaimerOpen = false">
    <div class="modal">
      <h3>免责声明</h3>
      <p>本工具按 MIT 许可移植自上游公开项目，仅用于设备调试与学习研究。</p>
      <p>固件、BGF 容量档与灯条写入均属对车辆的修改操作，存在不可逆风险。</p>
      <p>作者不对固件、车辆、数据或人身损害承担责任；继续即表示你自愿承担全部风险。</p>
      <div class="row btns" style="margin-top: 12px">
        <button class="btn block" @click="disclaimerOpen = false">我知道了</button>
      </div>
    </div>
  </div>

  <div class="toasts">
    <div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind">{{ t.text }}</div>
  </div>
</template>
