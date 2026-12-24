/**
 * 整车极客透视（严格只读：仅发送 0x01 读寄存器指令）
 *
 * 覆盖 DIS (0x01) 行驶/限速/功能开关位 + BLE (0x04) + VCU (0x09) + MCU (0x02)，
 * 并严格脱敏所有 14 字节序列号/料号字段（maskSerial + maskRawHex: true）。
 */

import { toHex } from '../core/bytes'
import { maskSerial } from '../data/sn-models'
import { decodeAscii, readInt16LE, readUintLE, type DiagMeta, type RegisterProber } from './battery-diag'

export interface XrayProbeDef {
  id: string
  section: 'drive' | 'flags' | 'boards'
  module: number
  index: number
  length: number
  label: string
  maskRawHex?: boolean
  decode: (data: Uint8Array) => string
}

export interface XrayEntry {
  id: string
  section: 'drive' | 'flags' | 'boards'
  module: number
  index: number
  length: number
  label: string
  maskRawHex?: boolean
  ok: boolean
  reason?: 'timeout' | 'disconnected' | 'error'
  elapsedMs: number
  rawHex: string
  rawBytes: Uint8Array | null
  decoded: string
}

export interface FeatureFlagPill {
  id: string
  label: string
  enabled: boolean
  source: string
  detail: string
}

export interface VehicleXrayReport {
  timestamp: string
  meta: DiagMeta
  entries: XrayEntry[]
  flags: FeatureFlagPill[]
  abortedDisconnected: boolean
}

const fmtSpeed01 = (d: Uint8Array): string => {
  const u = readUintLE(d)
  if (u === null) return '—'
  if (u > 3000) return `无效 (raw ${u})`
  return `${(u * 0.1).toFixed(1)} km/h (raw ${u})`
}

const fmtHexU16 = (d: Uint8Array): string => {
  const u = readUintLE(d)
  if (u === null) return '—'
  return `0x${u.toString(16).padStart(4, '0')} (${u})`
}

const fmtTempSmart = (d: Uint8Array): string => {
  const s = readInt16LE(d)
  if (s === null) return '—'
  if (s >= -200 && s <= 1200 && Math.abs(s) > 100) {
    return `${(s * 0.1).toFixed(1)} ℃ (raw ${s})`
  }
  return `${s} ℃ (raw ${s})`
}

export const VEHICLE_XRAY_PROBES: XrayProbeDef[] = [
  // 行驶与限速 (DIS 0x01)
  {
    id: 'dis_speed_now',
    section: 'drive',
    module: 0x01,
    index: 0x26,
    length: 2,
    label: '实时真轮速 (未封顶)',
    decode: fmtSpeed01,
  },
  {
    id: 'dis_speed_max',
    section: 'drive',
    module: 0x01,
    index: 0x24,
    length: 2,
    label: '本次极速',
    decode: fmtSpeed01,
  },
  {
    id: 'dis_speed_avg',
    section: 'drive',
    module: 0x01,
    index: 0x27,
    length: 2,
    label: '本次均速',
    decode: fmtSpeed01,
  },
  {
    id: 'dis_speed_rated',
    section: 'drive',
    module: 0x01,
    index: 0x48,
    length: 2,
    label: '出厂额定最高车速',
    decode: fmtSpeed01,
  },
  {
    id: 'dis_speed_lock',
    section: 'drive',
    module: 0x01,
    index: 0x93,
    length: 2,
    label: '速度安全锁阈值',
    decode: (d) => {
      const u = readUintLE(d)
      if (u === null) return '—'
      return u === 0 ? '未设限 (0)' : `${u} km/h`
    },
  },
  {
    id: 'dis_mode',
    section: 'drive',
    module: 0x01,
    index: 0x74,
    length: 2,
    label: '当前骑行模式/档位',
    decode: fmtHexU16,
  },
  {
    id: 'dis_power_now',
    section: 'drive',
    module: 0x01,
    index: 0xbd,
    length: 2,
    label: '实时整车功率',
    decode: (d) => {
      const s = readInt16LE(d)
      return s === null ? '—' : `${s} W`
    },
  },
  {
    id: 'dis_power_max',
    section: 'drive',
    module: 0x01,
    index: 0x49,
    length: 2,
    label: '峰值/最大功率寄存器',
    decode: (d) => {
      const u = readUintLE(d)
      return u === null ? '—' : `${u} (0x${u.toString(16).padStart(4, '0')})`
    },
  },
  {
    id: 'dis_temp',
    section: 'drive',
    module: 0x01,
    index: 0x3e,
    length: 2,
    label: '仪表/车体温度',
    decode: fmtTempSmart,
  },
  {
    id: 'dis_odo',
    section: 'drive',
    module: 0x01,
    index: 0xb7,
    length: 4,
    label: '总里程 (1m 精度)',
    decode: (d) => {
      const u = readUintLE(d)
      return u === null ? '—' : `${(u * 0.001).toFixed(3)} km (${u} m)`
    },
  },
  {
    id: 'dis_trip',
    section: 'drive',
    module: 0x01,
    index: 0xb9,
    length: 2,
    label: '小计里程',
    decode: (d) => {
      const u = readUintLE(d)
      if (u === null) return '—'
      return u === 0xffff ? '无效/未计 (0xFFFF)' : `${(u * 0.1).toFixed(1)} km`
    },
  },
  {
    id: 'dis_runtime',
    section: 'drive',
    module: 0x01,
    index: 0xba,
    length: 2,
    label: '本次运行时间',
    decode: (d) => {
      const u = readUintLE(d)
      return u === null ? '—' : `${u} (raw)`
    },
  },
  {
    id: 'dis_sound',
    section: 'drive',
    module: 0x01,
    index: 0x75,
    length: 2,
    label: '提示音量与音效',
    decode: (d) => {
      const u = readUintLE(d)
      if (u === null) return '—'
      return `音量 ${u & 0xff}% · 音效 E${((u >> 8) & 0xff) + 1}`
    },
  },

  // 隐藏功能开关位 (DIS 0x01)
  {
    id: 'dis_bool_b2',
    section: 'flags',
    module: 0x01,
    index: 0xb2,
    length: 2,
    label: 'rBool (电源/锁车/密码)',
    decode: fmtHexU16,
  },
  {
    id: 'dis_ctl_84',
    section: 'flags',
    module: 0x01,
    index: 0x84,
    length: 2,
    label: 'rCTLBool2 (电刹/驻车/TCS)',
    decode: fmtHexU16,
  },
  {
    id: 'dis_fun_d3',
    section: 'flags',
    module: 0x01,
    index: 0xd3,
    length: 2,
    label: 'rFunBool (感应/尾灯/倒车)',
    decode: fmtHexU16,
  },
  {
    id: 'dis_app_8a',
    section: 'flags',
    module: 0x01,
    index: 0x8a,
    length: 2,
    label: 'rFunAppBool (App 能力位)',
    decode: fmtHexU16,
  },

  // 多板卡透视 (BLE 0x04 / VCU 0x09 / MCU 0x02)
  {
    id: 'ble_fw',
    section: 'boards',
    module: 0x04,
    index: 0x68,
    length: 2,
    label: '蓝牙板 BLE 固件版本',
    decode: fmtHexU16,
  },
  {
    id: 'vcu_pwr',
    section: 'boards',
    module: 0x09,
    index: 0x03,
    length: 2,
    label: 'VCU 主电源状态',
    decode: (d) => {
      const u = readUintLE(d)
      if (u === null) return '—'
      return `主电在线: ${(u & 0x04) !== 0 ? '是' : '否'} (0x${u.toString(16).padStart(4, '0')})`
    },
  },
  {
    id: 'vcu_sn',
    section: 'boards',
    module: 0x09,
    index: 0x10,
    length: 14,
    label: 'VCU 序列号',
    maskRawHex: true,
    decode: (d) => maskSerial(decodeAscii(d)),
  },
  {
    id: 'vcu_pn',
    section: 'boards',
    module: 0x09,
    index: 0x28,
    length: 14,
    label: 'VCU 硬件料号',
    maskRawHex: true,
    decode: (d) => maskSerial(decodeAscii(d)),
  },
  {
    id: 'mcu_sn',
    section: 'boards',
    module: 0x02,
    index: 0x10,
    length: 14,
    label: '控制器 MCU 序列号',
    maskRawHex: true,
    decode: (d) => maskSerial(decodeAscii(d)),
  },
  {
    id: 'mcu_max_spd',
    section: 'boards',
    module: 0x02,
    index: 0x09,
    length: 2,
    label: '控制器 MCU 极速上限',
    decode: fmtHexU16,
  },
  {
    id: 'mcu_safe_lock',
    section: 'boards',
    module: 0x02,
    index: 0x53,
    length: 2,
    label: '控制器 MCU 安全锁',
    decode: fmtHexU16,
  },
]

export function decodeXrayFeatureFlags(entries: XrayEntry[]): FeatureFlagPill[] {
  const getVal = (module: number, index: number): number | null => {
    const e = entries.find((x) => x.ok && x.module === module && x.index === index && x.rawBytes)
    return readUintLE(e?.rawBytes)
  }

  const pills: FeatureFlagPill[] = []

  const b2 = getVal(0x01, 0xb2)
  if (b2 !== null) {
    pills.push({
      id: 'b2_passcode',
      label: '密码解锁',
      enabled: (b2 & 0x0040) !== 0,
      source: '0xB2',
      detail: 'bit 0x0040',
    })
  }

  const ctl84 = getVal(0x01, 0x84)
  if (ctl84 !== null) {
    pills.push(
      {
        id: 'ctl_tcs',
        label: 'TCS 牵引力',
        enabled: (ctl84 & 0x2000) !== 0,
        source: '0x84',
        detail: 'bit 0x2000',
      },
      {
        id: 'ctl_autopark',
        label: '坡道自动驻车',
        enabled: (ctl84 & 0x0080) !== 0,
        source: '0x84',
        detail: 'bit 0x0080',
      },
      {
        id: 'ctl_ebrake',
        label: '电子刹',
        enabled: (ctl84 & 0x0400) === 0,
        source: '0x84',
        detail: '!(0x0400)',
      },
      {
        id: 'ctl_turn_sound',
        label: '转向提示音',
        enabled: (ctl84 & 0x0008) === 0,
        source: '0x84',
        detail: '!(0x0008)',
      },
    )
  }

  const d3 = getVal(0x01, 0xd3)
  if (d3 !== null) {
    pills.push(
      {
        id: 'fun_assist',
        label: '推行/常亮',
        enabled: (d3 & 0x0002) !== 0,
        source: '0xD3',
        detail: 'bit 0x0002',
      },
      {
        id: 'fun_autolock',
        label: '离车自动锁',
        enabled: (d3 & 0x0004) !== 0,
        source: '0xD3',
        detail: 'bit 0x0004',
      },
      {
        id: 'fun_low_ext',
        label: '低电长续航',
        enabled: (d3 & 0x0080) !== 0,
        source: '0xD3',
        detail: 'bit 0x0080',
      },
      {
        id: 'fun_stand',
        label: '边撑感应',
        enabled: (d3 & 0x0100) !== 0,
        source: '0xD3',
        detail: 'bit 0x0100',
      },
      {
        id: 'fun_seat',
        label: '坐垫感应',
        enabled: (d3 & 0x0200) !== 0,
        source: '0xD3',
        detail: 'bit 0x0200',
      },
      {
        id: 'fun_tail',
        label: '流光尾灯',
        enabled: (d3 & 0x0400) !== 0,
        source: '0xD3',
        detail: 'bit 0x0400',
      },
      {
        id: 'fun_turn_off',
        label: '转向自动回位',
        enabled: (d3 & 0x0800) !== 0,
        source: '0xD3',
        detail: 'bit 0x0800',
      },
      {
        id: 'fun_reverse',
        label: '倒车档',
        enabled: (d3 & 0x2000) !== 0,
        source: '0xD3',
        detail: 'bit 0x2000',
      },
      {
        id: 'fun_show_rng',
        label: '显示续航',
        enabled: (d3 & 0x4000) !== 0,
        source: '0xD3',
        detail: 'bit 0x4000',
      },
    )
  }

  const app8a = getVal(0x01, 0x8a)
  if (app8a !== null) {
    pills.push(
      {
        id: 'app_limit_ebrake',
        label: '限速/电刹/驻车支持',
        enabled: (app8a & 0x0010) !== 0,
        source: '0x8A',
        detail: 'bit 0x0010',
      },
      {
        id: 'app_precise_rng',
        label: '精准续航支持',
        enabled: (app8a & 0x0400) !== 0,
        source: '0x8A',
        detail: 'bit 0x0400',
      },
    )
  }

  return pills
}

export interface XrayHooks {
  onProgress?: (done: number, total: number, label: string) => void
  onLog?: (msg: string, level?: 'info' | 'ok' | 'warn' | 'error') => void
  paceMs?: number
  timeoutMs?: number
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export async function runVehicleXray(
  prober: RegisterProber,
  meta: DiagMeta = {},
  hooks: XrayHooks = {},
): Promise<VehicleXrayReport> {
  const paceMs = hooks.paceMs ?? 35
  const timeoutMs = hooks.timeoutMs ?? 900
  const entries: XrayEntry[] = []
  let abortedDisconnected = false

  hooks.onLog?.('[xray] 开始整车只读极客透视 (0x01 / 0x02 / 0x04 / 0x09)…', 'info')

  for (let i = 0; i < VEHICLE_XRAY_PROBES.length; i++) {
    const def = VEHICLE_XRAY_PROBES[i]!
    hooks.onProgress?.(i + 1, VEHICLE_XRAY_PROBES.length, def.label)
    const res = await prober(def.module, def.index, def.length, timeoutMs)
    if (res.ok && res.data) {
      entries.push({
        id: def.id,
        section: def.section,
        module: def.module,
        index: def.index,
        length: def.length,
        label: def.label,
        maskRawHex: def.maskRawHex,
        ok: true,
        elapsedMs: res.elapsedMs,
        rawHex: toHex(res.data),
        rawBytes: res.data,
        decoded: def.decode(res.data),
      })
    } else {
      entries.push({
        id: def.id,
        section: def.section,
        module: def.module,
        index: def.index,
        length: def.length,
        label: def.label,
        maskRawHex: def.maskRawHex,
        ok: false,
        reason: res.reason,
        elapsedMs: res.elapsedMs,
        rawHex: '',
        rawBytes: null,
        decoded: res.reason === 'disconnected' ? '已断开' : 'TIMEOUT',
      })
      if (res.reason === 'disconnected') {
        abortedDisconnected = true
        hooks.onLog?.('[xray] 蓝牙已断开，保留已读结果', 'warn')
        break
      }
    }
    if (paceMs > 0) await wait(paceMs)
  }

  const flags = decodeXrayFeatureFlags(entries)
  hooks.onLog?.(
    `[xray] 透视完成：应答 ${entries.filter((e) => e.ok).length}/${entries.length} · 解码功能位 ${flags.length} 项`,
    'ok',
  )

  return {
    timestamp: new Date().toISOString(),
    meta,
    entries,
    flags,
    abortedDisconnected,
  }
}

export function formatVehicleXrayText(report: VehicleXrayReport): string {
  const lines: string[] = [
    '=== 九号极客座舱 整车只读透视报告 ===',
    `时间: ${report.timestamp}`,
    `版本: ${report.meta.appVersion ?? 'unknown'}`,
    `SN: ${maskSerial(report.meta.serial)}`,
    `应答: ${report.entries.filter((e) => e.ok).length}/${report.entries.length}`,
    '',
  ]

  if (report.flags.length > 0) {
    lines.push('--- 解码功能开关位 ---')
    for (const f of report.flags) {
      lines.push(`[${f.enabled ? 'ON ' : 'OFF'}] ${f.label} (${f.source} ${f.detail})`)
    }
    lines.push('')
  }

  lines.push('--- 寄存器明细 ---')
  for (const e of report.entries) {
    const mod = `0x${e.module.toString(16).padStart(2, '0')}`
    const idx = `0x${e.index.toString(16).padStart(2, '0')}`
    if (e.ok) {
      const hex = e.maskRawHex ? '[masked]' : e.rawHex
      lines.push(`[${mod}:${idx}] OK (${e.elapsedMs}ms) hex=${hex} => ${e.decoded}`)
    } else {
      lines.push(`[${mod}:${idx}] ${e.decoded} (${e.elapsedMs}ms) ${e.label}`)
    }
  }
  return lines.join('\n')
}

export function buildDemoXrayReport(): VehicleXrayReport {
  const mk = (
    def: XrayProbeDef,
    bytes: number[] | null,
    elapsedMs = 68,
  ): XrayEntry => {
    if (!bytes) {
      return {
        id: def.id,
        section: def.section,
        module: def.module,
        index: def.index,
        length: def.length,
        label: def.label,
        maskRawHex: def.maskRawHex,
        ok: false,
        reason: 'timeout',
        elapsedMs: 900,
        rawHex: '',
        rawBytes: null,
        decoded: 'TIMEOUT',
      }
    }
    const rawBytes = new Uint8Array(bytes)
    return {
      id: def.id,
      section: def.section,
      module: def.module,
      index: def.index,
      length: def.length,
      label: def.label,
      maskRawHex: def.maskRawHex,
      ok: true,
      elapsedMs,
      rawHex: toHex(rawBytes),
      rawBytes,
      decoded: def.decode(rawBytes),
    }
  }
  const enc = new TextEncoder()
  const samples: Record<string, number[] | null> = {
    dis_speed_now: [0x3d, 0x01], // 31.7 km/h
    dis_speed_max: [0x6e, 0x01], // 36.6 km/h
    dis_speed_avg: [0xee, 0x00], // 23.8 km/h
    dis_speed_rated: [0xfa, 0x00], // 25.0 km/h
    dis_speed_lock: [0x00, 0x00],
    dis_mode: [0x03, 0x00],
    dis_power_now: [0xa8, 0x02], // 680 W
    dis_power_max: [0xb0, 0x04],
    dis_temp: [0xeb, 0x00], // 23.5℃
    dis_odo: [0x83, 0x88, 0x5b, 0x00], // 5998.723 km
    dis_trip: [0x7e, 0x00], // 12.6 km
    dis_runtime: [0xc4, 0x09],
    dis_sound: [0x3c, 0x00], // 60%, E1
    dis_bool_b2: [0x41, 0x59],
    dis_ctl_84: [0x80, 0x00], // 自动驻车 ON, 电子刹 ON, 转向提示音 ON
    dis_fun_d3: [0x04, 0x4b], // 离车锁/边撑/坐垫/转向回位/显示续航
    dis_app_8a: [0x10, 0x04],
    ble_fw: [0x28, 0x02],
    vcu_pwr: [0xf7, 0x05],
    vcu_sn: Array.from(enc.encode('25D00000000001')),
    vcu_pn: Array.from(enc.encode('XVDV0000000001')),
    mcu_sn: Array.from(enc.encode('EBAU0000000001')),
    mcu_max_spd: null,
    mcu_safe_lock: null,
  }
  const entries = VEHICLE_XRAY_PROBES.map((def) => mk(def, samples[def.id] ?? null))
  return {
    timestamp: new Date().toISOString(),
    meta: { serial: 'NADB0000000001', modelName: 'A35+', authBoard: 0x04, appVersion: '1.0.0' },
    entries,
    flags: decodeXrayFeatureFlags(entries),
    abortedDisconnected: false,
  }
}
