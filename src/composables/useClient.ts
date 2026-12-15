/**
 * 全局 client 状态（单例）
 *
 * 底层协议 = 参考实现的逐字节移植（src/protocol/vendor/client.ts），
 * 这里只做「映射到 Vue 响应式状态」和少量便捷方法。
 */

import { computed, reactive, readonly, ref } from 'vue'
import { NinebotBleClient } from '../protocol/vendor/client'
import { fromHex } from '../core/bytes'
import type { AuthBoardMode, GattSummary, ProbeReadResult, VehicleIdentity } from '../protocol/types'
import { clearSecrets, deleteSecret, loadSecrets, saveSecret } from '../services/storage'

export type { VehicleIdentity }

export interface LogItem {
  id: number
  time: string
  text: string
  level: 'info' | 'ok' | 'warn' | 'error'
}

interface ClientState {
  connected: boolean
  authenticated: boolean
  busy: boolean
  deviceName: string
  identity: VehicleIdentity | null
  logs: LogItem[]
}

const state = reactive<ClientState>({
  connected: false,
  authenticated: false,
  busy: false,
  deviceName: localStorage.getItem('nb.deviceName') ?? '',
  identity: null,
  logs: [],
})

const secretsVersion = ref(0)

export function forgetSecret(serial: string): void {
  deleteSecret(serial)
  secretsVersion.value++
}

export function forgetAllSecrets(): void {
  clearSecrets()
  secretsVersion.value++
}

export function hasSavedSecret(serial?: string | null): boolean {
  void secretsVersion.value
  return !!(serial && loadSecrets()[serial])
}

const savedSecretCount = computed(() => {
  void secretsVersion.value
  return Object.keys(loadSecrets()).length
})

let seq = 0
const pushLog = (text: string, level: LogItem['level'] = 'info'): void => {
  const d = new Date()
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  state.logs.push({ id: ++seq, time, text, level })
  if (state.logs.length > 1500) state.logs.splice(0, state.logs.length - 1500)
}

const raw = new NinebotBleClient({
  onLog: (m: string) => pushLog(m, 'info'),
  onStatus: (m: string) => pushLog(`[status] ${m}`, 'info'),
  onIdentity: (identity: VehicleIdentity) => {
    state.identity = identity
    const boardTag = identity.authBoard
      ? ` authBoard=0x${identity.authBoard.toString(16).padStart(2, '0')}`
      : ''
    pushLog(`身份: SN=${identity.serial}${boardTag} savedKey=${identity.savedKey}`, 'ok')
  },
  onAuthenticated: () => {
    state.authenticated = true
    pushLog('Encryption2 认证通过', 'ok')
  },
  onDisconnected: (reason: string) => {
    state.connected = false
    state.authenticated = false
    pushLog(`已断开：${reason}`, 'warn')
  },
})

/** 对外暴露的 client：在参考实现基础上补几个便捷入口 */
export const client = Object.assign(raw as unknown as Record<string, unknown>, {
  /** 直接连扫描列表里选中的设备 */
  async connectDevice(device: BluetoothDevice, nameOverride = ''): Promise<VehicleIdentity> {
    const identity = await raw.connect(nameOverride, device as never)
    state.connected = true
    return identity as VehicleIdentity
  },
  /** 用系统选择器连接（可传 filters / acceptAllDevices） */
  async pickDevice(requestOptions?: unknown): Promise<VehicleIdentity> {
    const identity = await raw.connect('', null, requestOptions as never)
    state.connected = true
    return identity as VehicleIdentity
  },
  /** 原始 BLE 抓包开关 */
  setCapture(value: boolean): void {
    ;(raw as unknown as { debugCaptureBle: boolean }).debugCaptureBle = value
  },
  /** 手动填入 secret（16/32 字节 hex）直接认证 */
  async loginWithSecretHex(hexText: string): Promise<void> {
    const clean = String(hexText).replace(/[^0-9a-fA-F]/g, '')
    if (clean.length !== 32 && clean.length !== 64) {
      throw new Error('secret 需要 16 或 32 字节（32 / 64 个 hex 字符）')
    }
    await raw.login(fromHex(clean))
  },
}) as unknown as Omit<
  NinebotBleClient,
  'device' | 'login' | 'probeRegister' | 'setAuthBoardMode' | 'getAuthBoardMode' | 'getGattSummary'
> & {
  device: BluetoothDevice | null
  login(key16: Uint8Array, options?: { disconnectOnFail?: boolean; timeoutMs?: number }): Promise<void>
  connectDevice(device: BluetoothDevice, nameOverride?: string): Promise<VehicleIdentity>
  pickDevice(requestOptions?: unknown): Promise<VehicleIdentity>
  loginWithSecretHex(hexText: string): Promise<void>
  setCapture(value: boolean): void
  setAuthBoardMode(mode: AuthBoardMode): void
  getAuthBoardMode(): AuthBoardMode
  getGattSummary(): GattSummary | null
  probeRegister(module: number, index: number, length?: number, timeoutMs?: number): Promise<ProbeReadResult>
}

/** 用系统选择器连接（参考实现原生路径） */
export async function connect(): Promise<void> {
  state.busy = true
  try {
    const identity = (await raw.connect(state.deviceName)) as VehicleIdentity
    state.connected = true
    const secretHex = loadSecrets()[identity.serial]
    if (identity.savedKey && secretHex) {
      pushLog('尝试用本机保存的 secret 免按键登录…')
      try {
        await raw.login(fromHex(secretHex), { disconnectOnFail: false })
      } catch (error) {
        forgetSecret(identity.serial)
        pushLog(`自动登录失败：${(error as Error).message}；已清除本机旧密钥，请重新配对`, 'warn')
      }
    }
  } finally {
    state.busy = false
  }
}

/** 临时配对（需要车端按键），成功后持久化 secret */
export async function pair(): Promise<void> {
  state.busy = true
  try {
    const secret = (await raw.pair()) as Uint8Array
    const serial = state.identity?.serial ?? 'unknown'
    saveSecret(serial, Array.from(secret, (b) => b.toString(16).padStart(2, '0')).join(''))
    secretsVersion.value++
    pushLog(`配对成功，secret 已保存（SN ${serial}）`, 'ok')
  } finally {
    state.busy = false
  }
}

/** 用本机保存的 secret 认证 */
export async function login(): Promise<void> {
  const serial = state.identity?.serial
  const hexText = serial ? loadSecrets()[serial] : undefined
  if (!hexText) throw new Error('本机没有这台车的密钥，请先临时配对')
  await raw.login(fromHex(hexText), { disconnectOnFail: false })
}

export function disconnect(): void {
  raw.disconnect('用户主动断开')
  state.connected = false
  state.authenticated = false
}

export function clearLogs(): void {
  state.logs.splice(0, state.logs.length)
}

export function useClient() {
  return {
    state: readonly(state) as Readonly<ClientState>,
    client,
    connect,
    pair,
    login,
    disconnect,
    clearLogs,
    pushLog,
    forgetSecret,
    forgetAllSecrets,
    hasSavedSecret,
    savedSecretCount,
    canOperate: computed(() => state.connected && state.authenticated),
    setDeviceName(name: string) {
      state.deviceName = name
      localStorage.setItem('nb.deviceName', name)
    },
  }
}

pushLog('九号调试已启动（协议层 = 参考实现移植版 v2）', 'ok')
if (typeof navigator !== 'undefined' && !navigator.bluetooth) {
  pushLog('当前浏览器没有 Web Bluetooth：请用桌面 Chrome/Edge、Android Chrome，或 iOS Bluefy 打开', 'warn')
}
