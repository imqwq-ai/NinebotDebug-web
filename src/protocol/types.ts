/** 协议层与 UI 层共享的数据类型 */

import type { Bytes } from '../core/bytes'

export type AuthBoardMode = 'auto' | '0x04' | '0x09'

export interface GattSummary {
  deviceName: string
  serviceUuid: string
  txUuid: string
  rxUuid: string
  writeWithResponse: boolean
  writeWithoutResponse: boolean
}

export interface ProbeReadResult {
  ok: boolean
  data: Uint8Array | null
  reason?: 'timeout' | 'disconnected' | 'error'
  error?: string
  elapsedMs: number
}

export interface VehicleIdentity {
  /** 车辆是否已保存过 BLE 密码（true 表示可直接 login） */
  savedKey: boolean
  /** 16 字节认证参数，参与会话密钥派生 */
  authParam: Bytes
  /** 14 字节 SN 原始数据 */
  serialBytes: Bytes
  /** SN 字符串（大写） */
  serial: string
  /** 握手/认证使用的目标板号（0x04=BLE, 0x09=VCU） */
  authBoard?: number
}

export interface ClientEvents {
  onLog?: (message: string) => void
  onStatus?: (message: string) => void
  onIdentity?: (identity: VehicleIdentity) => void
  onAuthenticated?: () => void
  onDisconnected?: (reason: string) => void
}

export interface BfgState {
  profile: number
  soc: number
  /** 计量模块实测容量（0x1C，mAh） */
  capacity: number
  /** 仪表电压配置（DIS 0x92），读取失败为 null */
  voltageConfig: number | null
  /** 计量模块版本（DIS 0x3D），读取失败为 null */
  meterVersion: number | null
}

export interface OtaListener {
  onStage?: (stage: string) => void
  onProgress?: (percent: number, done: number, total: number) => void
}

/** 帧谓词：拿到解密后的明文帧，判断是不是自己要等的那条回复 */
export type FramePredicate = (plain: Bytes) => boolean
