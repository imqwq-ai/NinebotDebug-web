/**
 * A35+ / 锂电多模块只读全景诊断服务
 *
 * 严格只读（仅发送 0x01 读寄存器指令，绝不发送任何写入指令）。
 * 用于定位「4813 换原厂 4825 锂电后 App/车端容量打架」及单串电芯健康状况：
 *   - 仪表 DIS (0x01)：SOC、母线电压 0x33、能量 0x1E、续航 0x25/0xAF、固件版本
 *   - 原厂锂电 BMS (优先快探 0x07，其次 0x22)：SOC、总压 0x34、设计压 0x1A、FCC/设计容量、SOH、均衡位、单串电芯 0x40..0x4F
 *   - BFG 铅酸计量板 (0x10)：先探 0x00/0x02，存在才继续读
 *   - 中控 VCU (0x09) & 控制器 MCU (优先 0x02，无应答再兜底 0x20)
 */

import { toHex } from '../core/bytes'
import { maskSerial } from '../data/sn-models'
import { decodeCapacity, disVoltageLabel, formatCapacity, nominalVoltage } from '../protocol/bfg'
import type { GattSummary, ProbeReadResult } from '../protocol/types'
import { loadJson, saveJson } from './storage'

export type DiagGroup = 'dis' | 'bms' | 'bfg' | 'vcu'

export interface DiagProbeDef {
  id: string
  group: DiagGroup
  module: number
  index: number
  length: number
  label: string
  maskRawHex?: boolean
  retryOnTimeout?: boolean
  decode: (data: Uint8Array) => string
}

export interface DiagEntry {
  id: string
  group: DiagGroup
  module: number
  index: number
  length: number
  label: string
  maskRawHex?: boolean
  ok: boolean
  reason?: 'timeout' | 'disconnected' | 'error'
  error?: string
  elapsedMs: number
  rawHex: string
  rawBytes: Uint8Array | null
  decoded: string
}

export interface DiagFinding {
  level: 'ok' | 'warn' | 'info'
  title: string
  detail: string
}

export interface DiagSummary {
  bmsModule: number | null
  bmsSoc: number | null
  bmsVoltageV: number | null
  bmsDesignVoltageV: number | null
  bmsDesignMahRaw: number | null
  bmsDesignMah: number | null
  bmsFullMahRaw: number | null
  bmsFullMah: number | null
  bmsRemMahRaw: number | null
  bmsRemMah: number | null
  bmsCycles: number | null
  bmsCurrentA: number | null
  bmsSoh: number | null
  bmsTempC: [number, number] | null
  bmsBalanceMask: number | null
  bmsManufactureDate: string | null
  bmsCellsMv: number[]
  cellMinMv: number | null
  cellMaxMv: number | null
  cellDeltaMv: number | null
  disSoc: number | null
  disVoltageV: number | null
  disBusVoltageV: number | null
  disRemMah: number | null
  disEnergyWh: number | null
  disInferredFullWh: number | null
  disLeftKm: number | null
  disEstRaw: number | null
  disVoltageCfgRaw: number | null
  disInferredVoltageV: number | null
  disInferredFullMah: number | null
  bfgPresent: boolean
  bfgProfile: number | null
  bfgSoc: number | null
  bfgCapMah: number | null
}

export interface DiagMeta {
  serial?: string | null
  modelName?: string | null
  authBoard?: number | null
  appVersion?: string
  gatt?: GattSummary | null
}

export interface BatteryDiagReport {
  timestamp: string
  meta: DiagMeta
  entries: DiagEntry[]
  summary: DiagSummary
  findings: DiagFinding[]
  abortedDisconnected: boolean
}

export type RegisterProber = (
  module: number,
  index: number,
  length: number,
  timeoutMs?: number,
) => Promise<ProbeReadResult>

export interface DiagHooks {
  onProgress?: (done: number, total: number, currentLabel: string) => void
  onLog?: (message: string, level?: 'info' | 'ok' | 'warn' | 'error') => void
  paceMs?: number
  timeoutMs?: number
  bmsRetries?: number
}

export interface BmsScanHit {
  index: number
  length: number
  rawHex: string
  u16: number
  i16: number
  bytes: [number, number]
  looksLikeCellMv: boolean
  looksLikeTemp: boolean
  note: string
  elapsedMs: number
}

export interface BmsScanReport {
  timestamp: string
  module: number
  meta: DiagMeta
  probedCount: number
  hits: BmsScanHit[]
  aborted: boolean
  abortedDisconnected: boolean
}

export interface BmsScanHooks {
  onProgress?: (done: number, total: number, label: string) => void
  onLog?: (message: string, level?: 'info' | 'ok' | 'warn' | 'error') => void
  shouldStop?: () => boolean
  paceMs?: number
  timeoutMs?: number
}

export interface ChargeSample {
  timestamp: string
  timeLabel: string
  bmsModule: number
  disSoc: number | null
  bmsSoc: number | null
  disVoltV: number | null
  bmsVoltV: number | null
  bmsCurrentA: number | null
  bmsRemMah: number | null
  bmsFullMah: number | null
  disTimeFullMin: number | null
  bmsTempC: [number, number] | null
  disconnected: boolean
}

/* ------------------------------------------------------------------ */
/* 字节解析辅助                                                        */
/* ------------------------------------------------------------------ */

export function readUintLE(data: Uint8Array | null | undefined): number | null {
  if (!data || data.length === 0) return null
  if (data.length === 1) return data[0]! & 0xff
  if (data.length === 2) return (data[0]! & 0xff) | ((data[1]! & 0xff) << 8)
  if (data.length === 3) {
    return ((data[0]! & 0xff) | ((data[1]! & 0xff) << 8) | ((data[2]! & 0xff) << 16)) >>> 0
  }
  return (
    ((data[0]! & 0xff) |
      ((data[1]! & 0xff) << 8) |
      ((data[2]! & 0xff) << 16) |
      ((data[3]! & 0xff) << 24)) >>>
    0
  )
}

export function readInt16LE(data: Uint8Array | null | undefined): number | null {
  if (!data || data.length === 0) return null
  if (data.length === 1) {
    const v = data[0]! & 0xff
    return v >= 0x80 ? v - 0x100 : v
  }
  const u = (data[0]! & 0xff) | ((data[1]! & 0xff) << 8)
  return u >= 0x8000 ? u - 0x10000 : u
}

export function decodeAscii(data: Uint8Array | null | undefined): string {
  if (!data || data.length === 0) return ''
  let out = ''
  for (let i = 0; i < data.length; i++) {
    const c = data[i]!
    if (c === 0) break
    if (c >= 32 && c <= 126) out += String.fromCharCode(c)
  }
  return out.trim()
}

export function normalizeCapacityMah(raw: number | null): number | null {
  if (raw === null || raw <= 0) return null
  if (raw >= 5000 && raw <= 150000) return raw
  if (raw >= 500 && raw < 5000) return raw * 10
  return null
}

export function detectCapacityScale(fullRaw: number | null, designRaw: number | null): 1 | 10 {
  if (
    (fullRaw !== null && fullRaw >= 5000 && fullRaw <= 150000) ||
    (designRaw !== null && designRaw >= 5000 && designRaw <= 150000)
  ) {
    return 1
  }
  if (
    (fullRaw !== null && fullRaw >= 500 && fullRaw < 5000) ||
    (designRaw !== null && designRaw >= 500 && designRaw < 5000)
  ) {
    return 10
  }
  return 1
}

export function normalizeRemainingCapacityMah(
  raw: number | null,
  fullRaw: number | null = null,
  designRaw: number | null = null,
): number | null {
  if (raw === null || raw < 0 || raw > 150000) return null
  if ((fullRaw !== null && fullRaw > 0) || (designRaw !== null && designRaw > 0)) {
    return raw * detectCapacityScale(fullRaw, designRaw)
  }
  return raw
}

export function decodeManufactureDate(data: Uint8Array | null | undefined): string | null {
  const raw = readUintLE(data)
  if (raw === null || raw === 0) return null
  const year = (raw >> 9) + 2000
  const month = (raw >> 5) & 0x0f
  const day = raw & 0x1f
  if (year < 2015 || year > 2035 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null
  }
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function decodeCellsBlock(data: Uint8Array | null | undefined): number[] {
  if (!data || data.length < 2) return []
  const cells: number[] = []
  for (let i = 0; i + 1 < data.length; i += 2) {
    const mv = (data[i]! & 0xff) | ((data[i + 1]! & 0xff) << 8)
    if (mv >= 1500 && mv <= 4500) {
      cells.push(mv)
    }
  }
  return cells
}

function formatBmsCapacity(data: Uint8Array): string {
  const raw = readUintLE(data)
  if (raw === null) return '—'
  if (raw >= 5000 && raw <= 150000) return `${raw} mAh (${(raw / 1000).toFixed(1)} Ah)`
  if (raw >= 500 && raw < 5000) {
    return `${raw} (${((raw * 10) / 1000).toFixed(1)} Ah @×10mAh)`
  }
  return `${raw}`
}

function formatBmsRemCapacity(data: Uint8Array): string {
  const raw = readUintLE(data)
  if (raw === null) return '—'
  if (raw <= 150000) return `${raw} mAh (${(raw / 1000).toFixed(2)} Ah)`
  return `${raw}`
}

function formatVoltage01(data: Uint8Array): string {
  const raw = readUintLE(data)
  if (raw === null) return '—'
  return `${(raw * 0.01).toFixed(2)} V (raw ${raw})`
}

function formatHexAndU16(data: Uint8Array): string {
  const val = readUintLE(data)
  if (val === null) return '—'
  return `0x${toHex(data)} (${val})`
}

export function isPlausibleDualTemp(data: Uint8Array | null | undefined): boolean {
  if (!data || data.length < 2) return false
  const b0 = data[0]! & 0xff
  const b1 = data[1]! & 0xff
  if (b0 === 0 || b1 === 0) return false
  const t1 = b0 - 20
  const t2 = b1 - 20
  return t1 >= -10 && t1 <= 80 && t2 >= -10 && t2 <= 80 && Math.abs(t1 - t2) <= 25
}

export function decode07TempPair(data: Uint8Array | null | undefined): [number, number] | null {
  if (!data || !isPlausibleDualTemp(data)) return null
  return [(data[0]! & 0xff) - 20, (data[1]! & 0xff) - 20]
}

export function isPlausibleSoh07(data: Uint8Array | null | undefined): boolean {
  if (!data || data.length < 2) return false
  const lo = data[0]! & 0xff
  const hi = data[1]! & 0xff
  return hi === 0 && lo >= 1 && lo <= 100
}

function formatBmsTemp(data: Uint8Array): string {
  if (data.length === 0) return '—'
  if (data.length === 1) {
    const t = data[0]! & 0xff
    return `${t - 20}℃ (raw ${t})`
  }
  const t1 = data[0]! & 0xff
  const t2 = data[1]! & 0xff
  return `${t1 - 20}℃ / ${t2 - 20}℃ (raw ${t1}, ${t2})`
}

function formatCellMv(data: Uint8Array): string {
  const mv = readUintLE(data)
  if (mv === null) return '—'
  if (mv >= 1500 && mv <= 4500) {
    return `${mv} mV (${(mv / 1000).toFixed(3)} V)`
  }
  return `0x${toHex(data)} (${mv})`
}

export function decodeRegisterPreview(data: Uint8Array): string {
  if (!data || data.length === 0) return '(空)'
  const hex = toHex(data)
  const u = readUintLE(data)
  const ascii = decodeAscii(data)
  const parts = [`hex=${hex}`]
  if (u !== null) parts.push(`u=${u}`)
  if (ascii.length >= 4) parts.push(`ascii="${ascii}"`)
  return parts.join(' · ')
}

/* ------------------------------------------------------------------ */
/* 寄存器探测清单                                                      */
/* ------------------------------------------------------------------ */

export const DIS_PROBES: DiagProbeDef[] = [
  {
    id: 'dis_soc',
    group: 'dis',
    module: 0x01,
    index: 0xb5,
    length: 2,
    label: '仪表电量 SOC',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v}%`
    },
  },
  {
    id: 'dis_volt_b1',
    group: 'dis',
    module: 0x01,
    index: 0xb1,
    length: 2,
    label: '仪表电压源 B1 (备用)',
    decode: formatVoltage01,
  },
  {
    id: 'dis_volt_33',
    group: 'dis',
    module: 0x01,
    index: 0x33,
    length: 2,
    label: '仪表实时总压 (母线)',
    decode: formatVoltage01,
  },
  {
    id: 'dis_rem_cap',
    group: 'dis',
    module: 0x01,
    index: 0x44,
    length: 2,
    label: '仪表剩余容量',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v} mAh (${(v / 1000).toFixed(2)} Ah)`
    },
  },
  {
    id: 'dis_energy',
    group: 'dis',
    module: 0x01,
    index: 0x1e,
    length: 2,
    label: '仪表剩余能量 (Wh)',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v} Wh`
    },
  },
  {
    id: 'dis_left_km',
    group: 'dis',
    module: 0x01,
    index: 0x25,
    length: 2,
    label: '剩余续航 rLeftMileage',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${(v * 0.1).toFixed(1)} km (raw ${v})`
    },
  },
  {
    id: 'dis_est_km',
    group: 'dis',
    module: 0x01,
    index: 0xaf,
    length: 2,
    label: '预估续航 rPreciseMileage',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `raw ${v} (${(v * 0.1).toFixed(1)} km @0.1)`
    },
  },
  {
    id: 'dis_volt_cfg',
    group: 'dis',
    module: 0x01,
    index: 0x92,
    length: 2,
    label: '仪表电压配置',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${disVoltageLabel(v)} (0x${v.toString(16).padStart(4, '0')})`
    },
  },
  {
    id: 'dis_bfg_ver',
    group: 'dis',
    module: 0x01,
    index: 0x3d,
    length: 2,
    label: 'BFG 计量模块版本',
    decode: formatHexAndU16,
  },
  {
    id: 'dis_ver',
    group: 'dis',
    module: 0x01,
    index: 0x1a,
    length: 2,
    label: '仪表固件版本',
    decode: formatHexAndU16,
  },
  {
    id: 'dis_bms1_ver',
    group: 'dis',
    module: 0x01,
    index: 0x30,
    length: 2,
    label: '仪表读 BMS1 版本',
    decode: formatHexAndU16,
  },
  {
    id: 'dis_mcu_ver',
    group: 'dis',
    module: 0x01,
    index: 0x28,
    length: 2,
    label: '仪表读 MCU 版本',
    decode: formatHexAndU16,
  },
  {
    id: 'dis_ecu_ver',
    group: 'dis',
    module: 0x01,
    index: 0x4c,
    length: 2,
    label: '仪表读 ECU 版本',
    decode: formatHexAndU16,
  },
  {
    id: 'dis_time_full',
    group: 'dis',
    module: 0x01,
    index: 0x39,
    length: 2,
    label: '充满剩余时间',
    decode: (d) => {
      const raw = readUintLE(d)
      if (raw === null) return '—'
      return raw === 0xffff ? '未充电 (0xFFFF)' : `${raw} min`
    },
  },
  {
    id: 'dis_odo',
    group: 'dis',
    module: 0x01,
    index: 0xb7,
    length: 4,
    label: '仪表总里程',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${(v * 0.001).toFixed(2)} km`
    },
  },
]

const buildFullBmsProbes = (module: number, prefix: string): DiagProbeDef[] => {
  const isEmoped07 = module === 0x07
  return [
    {
      id: `${prefix}_soc`,
      group: 'bms',
      module,
      index: 0x32,
      length: 2,
      label: 'BMS 电量 SOC',
      decode: (d) => {
        const v = readUintLE(d)
        return v === null ? '—' : `${v}%`
      },
    },
    {
      id: `${prefix}_volt_34`,
      group: 'bms',
      module,
      index: 0x34,
      length: 2,
      label: 'BMS 实时总压',
      retryOnTimeout: isEmoped07,
      decode: formatVoltage01,
    },
    {
      id: `${prefix}_volt_1a`,
      group: 'bms',
      module,
      index: 0x1a,
      length: 2,
      label: 'BMS 标称设计电压',
      retryOnTimeout: isEmoped07,
      decode: formatVoltage01,
    },
    {
      id: `${prefix}_full_cap`,
      group: 'bms',
      module,
      index: 0x19,
      length: 2,
      label: 'BMS 实际满充容量',
      retryOnTimeout: isEmoped07,
      decode: formatBmsCapacity,
    },
    {
      id: `${prefix}_design_cap`,
      group: 'bms',
      module,
      index: 0x18,
      length: 2,
      label: 'BMS 工厂设计容量',
      retryOnTimeout: isEmoped07,
      decode: formatBmsCapacity,
    },
    {
      id: `${prefix}_rem_cap`,
      group: 'bms',
      module,
      index: 0x31,
      length: 2,
      label: 'BMS 剩余容量',
      retryOnTimeout: isEmoped07,
      decode: formatBmsRemCapacity,
    },
    {
      id: `${prefix}_current`,
      group: 'bms',
      module,
      index: 0x33,
      length: 2,
      label: 'BMS 实时电流',
      retryOnTimeout: isEmoped07,
      decode: (d) => {
        const v = readInt16LE(d)
        return v === null ? '—' : `${(v * 0.01).toFixed(2)} A`
      },
    },
    {
      id: `${prefix}_temp`,
      group: 'bms',
      module,
      index: 0x35,
      length: 2,
      label: isEmoped07 ? 'BMS 健康度/温度 (0x35)' : 'BMS 温度',
      retryOnTimeout: isEmoped07,
      decode: isEmoped07
        ? (d) => {
            if (isPlausibleDualTemp(d)) return formatBmsTemp(d)
            if (isPlausibleSoh07(d)) return `${d[0]! & 0xff}% (SOH/健康度, raw ${d[0]! & 0xff})`
            return formatHexAndU16(d)
          }
        : formatBmsTemp,
    },
    {
      id: `${prefix}_soh`,
      group: 'bms',
      module,
      index: 0x3b,
      length: 2,
      label: isEmoped07 ? 'BMS 扩展健康/镜像容 (0x3B)' : 'BMS 健康度 SOH',
      retryOnTimeout: isEmoped07,
      decode: isEmoped07
        ? (d) => {
            const v = readUintLE(d)
            if (v === null) return '—'
            if (v <= 100) return `${v}%`
            if (v >= 500 && v <= 150000) return `${v} mAh (镜像剩余容量)`
            return `${v} (raw)`
          }
        : (d) => {
            const v = readUintLE(d)
            if (v === null) return '—'
            return v <= 100 ? `${v}%` : `${v} (raw)`
          },
    },
    {
      id: `${prefix}_balance`,
      group: 'bms',
      module,
      index: 0x36,
      length: 2,
      label: isEmoped07 ? 'BMS 温度/均衡 (0x36)' : 'BMS 均衡位掩码',
      retryOnTimeout: isEmoped07,
      decode: isEmoped07
        ? (d) => (isPlausibleDualTemp(d) ? formatBmsTemp(d) : formatHexAndU16(d))
        : formatHexAndU16,
    },
    {
      id: `${prefix}_uv_state`,
      group: 'bms',
      module,
      index: 0x37,
      length: 2,
      label: 'BMS 欠压状态位',
      decode: formatHexAndU16,
    },
    {
      id: `${prefix}_ov_state`,
      group: 'bms',
      module,
      index: 0x38,
      length: 2,
      label: 'BMS 过压状态位',
      decode: formatHexAndU16,
    },
    {
      id: `${prefix}_status`,
      group: 'bms',
      module,
      index: 0x30,
      length: 2,
      label: 'BMS 状态标志',
      decode: formatHexAndU16,
    },
    {
      id: `${prefix}_cycles`,
      group: 'bms',
      module,
      index: 0x1b,
      length: 2,
      label: 'BMS 循环次数',
      retryOnTimeout: isEmoped07,
      decode: (d) => {
        const v = readUintLE(d)
        return v === null ? '—' : `${v} 次`
      },
    },
    {
      id: `${prefix}_chg_cnt`,
      group: 'bms',
      module,
      index: 0x1c,
      length: 2,
      label: 'BMS 充电次数',
      retryOnTimeout: isEmoped07,
      decode: (d) => {
        const v = readUintLE(d)
        return v === null ? '—' : `${v} 次`
      },
    },
    {
      id: `${prefix}_over_cnt`,
      group: 'bms',
      module,
      index: 0x1f,
      length: 2,
      label: 'BMS 过充/过放次数',
      retryOnTimeout: isEmoped07,
      decode: (d) => {
        const v = readUintLE(d)
        if (v === null) return '—'
        return `过充 ${v & 0xff} / 过放 ${(v >>> 8) & 0xff}`
      },
    },
    {
      id: `${prefix}_mfg_date`,
      group: 'bms',
      module,
      index: 0x20,
      length: 2,
      label: 'BMS 生产日期',
      decode: (d) => decodeManufactureDate(d) ?? formatHexAndU16(d),
    },
    {
      id: `${prefix}_ver`,
      group: 'bms',
      module,
      index: 0x17,
      length: 2,
      label: 'BMS 固件版本',
      retryOnTimeout: isEmoped07,
      decode: formatHexAndU16,
    },
    {
      id: `${prefix}_sn`,
      group: 'bms',
      module,
      index: 0x10,
      length: 14,
      label: 'BMS 序列号',
      maskRawHex: true,
      retryOnTimeout: isEmoped07,
      decode: (d) => {
        const sn = decodeAscii(d)
        return sn ? maskSerial(sn) : '[non-ascii 14B]'
      },
    },
  ]
}

export const BMS07_PROBES: DiagProbeDef[] = buildFullBmsProbes(0x07, 'bms07')
export const BMS22_PROBES: DiagProbeDef[] = buildFullBmsProbes(0x22, 'bms22')
/** 向后兼容导出别名 */
export const BMS07_FALLBACK_PROBES: DiagProbeDef[] = BMS07_PROBES

export const BMS07_EXT_PROBES: Array<DiagProbeDef & { triggerMissingIndex: number }> = [
  {
    id: 'bms07_ext_design_cap',
    group: 'bms',
    module: 0x07,
    index: 0x13,
    length: 2,
    label: 'BMS 扩展设计容量 (0x13)',
    triggerMissingIndex: 0x18,
    decode: formatBmsCapacity,
  },
  {
    id: 'bms07_ext_cycles',
    group: 'bms',
    module: 0x07,
    index: 0x59,
    length: 2,
    label: 'BMS 扩展循环次数 (0x59)',
    triggerMissingIndex: 0x1b,
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v} 次`
    },
  },
  {
    id: 'bms07_ext_rem_cap',
    group: 'bms',
    module: 0x07,
    index: 0x8a,
    length: 2,
    label: 'BMS 扩展剩余容量 (0x8A)',
    triggerMissingIndex: 0x31,
    decode: formatBmsRemCapacity,
  },
]

export const BFG_HEAD_PROBES: DiagProbeDef[] = [
  {
    id: 'bfg_profile',
    group: 'bfg',
    module: 0x10,
    index: 0x00,
    length: 1,
    label: 'BFG Profile 档位',
    decode: (d) => {
      const v = readUintLE(d)
      if (v === null) return '—'
      const volt = nominalVoltage(v)
      const cap = formatCapacity(decodeCapacity(v))
      return `0x${v.toString(16).toUpperCase().padStart(2, '0')} (${volt > 0 ? `${volt}V` : '未知'} · ${cap})`
    },
  },
  {
    id: 'bfg_soc',
    group: 'bfg',
    module: 0x10,
    index: 0x02,
    length: 1,
    label: 'BFG SOC',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v}%`
    },
  },
]

export const BFG_TAIL_PROBES: DiagProbeDef[] = [
  {
    id: 'bfg_cap_core',
    group: 'bfg',
    module: 0x10,
    index: 0x1c,
    length: 2,
    label: 'BFG capacity_core',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v} mAh (${(v / 1000).toFixed(1)} Ah)`
    },
  },
  {
    id: 'bfg_cap_0e',
    group: 'bfg',
    module: 0x10,
    index: 0x0e,
    length: 2,
    label: 'BFG 兼容容量 0x0E',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v} mAh`
    },
  },
  {
    id: 'bfg_cap_0f',
    group: 'bfg',
    module: 0x10,
    index: 0x0f,
    length: 2,
    label: 'BFG 兼容容量 0x0F',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v} mAh`
    },
  },
]

export const VCU_PROBES: DiagProbeDef[] = [
  {
    id: 'vcu_power',
    group: 'vcu',
    module: 0x09,
    index: 0x03,
    length: 2,
    label: '中控主电源状态 (VCU)',
    decode: formatHexAndU16,
  },
  {
    id: 'vcu_sn',
    group: 'vcu',
    module: 0x09,
    index: 0x10,
    length: 14,
    label: '中控序列号 (VCU)',
    maskRawHex: true,
    decode: (d) => {
      const sn = decodeAscii(d)
      return sn ? maskSerial(sn) : formatHexAndU16(d)
    },
  },
  {
    id: 'vcu_ecu_pn',
    group: 'vcu',
    module: 0x09,
    index: 0x28,
    length: 14,
    label: '中控料号 (ECU PN)',
    maskRawHex: true,
    decode: (d) => {
      const sn = decodeAscii(d)
      return sn ? maskSerial(sn) : '[non-ascii 14B]'
    },
  },
]

export const MCU02_PROBES: DiagProbeDef[] = [
  {
    id: 'mcu02_sn',
    group: 'vcu',
    module: 0x02,
    index: 0x10,
    length: 14,
    label: '控制器序列号 (MCU 0x02)',
    maskRawHex: true,
    decode: (d) => {
      const sn = decodeAscii(d)
      return sn ? maskSerial(sn) : '[non-ascii 14B]'
    },
  },
  {
    id: 'mcu02_ver',
    group: 'vcu',
    module: 0x02,
    index: 0x1a,
    length: 2,
    label: '控制器固件版本 (MCU 0x02)',
    decode: formatHexAndU16,
  },
]

export const MCU20_FALLBACK_PROBE: DiagProbeDef = {
  id: 'mcu_probe_10',
  group: 'vcu',
  module: 0x20,
  index: 0x10,
  length: 2,
  label: '控制器探测 (MCU 0x20)',
  decode: formatHexAndU16,
}

export const VCU_MCU_PROBES: DiagProbeDef[] = [...VCU_PROBES, ...MCU02_PROBES]

/* ------------------------------------------------------------------ */
/* 只读全景诊断流程                                                    */
/* ------------------------------------------------------------------ */

const sleepMs = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve()

export async function runBatteryDiag(
  prober: RegisterProber,
  meta: DiagMeta = {},
  hooks: DiagHooks = {},
): Promise<BatteryDiagReport> {
  const paceMs = hooks.paceMs ?? 50
  const timeoutMs = hooks.timeoutMs ?? 1000
  const bmsRetries = hooks.bmsRetries ?? 1
  const entries: DiagEntry[] = []
  let abortedDisconnected = false

  let done = 0
  let total = DIS_PROBES.length + 1 + BFG_HEAD_PROBES.length + VCU_MCU_PROBES.length

  const probeOne = async (def: DiagProbeDef): Promise<DiagEntry> => {
    hooks.onProgress?.(
      done,
      total,
      `0x${def.module.toString(16).padStart(2, '0')}:0x${def.index.toString(16).padStart(2, '0')} ${def.label}`,
    )
    let res = await prober(def.module, def.index, def.length, timeoutMs)
    if (!res.ok && res.reason === 'timeout' && def.retryOnTimeout && bmsRetries > 0) {
      for (let attempt = 1; attempt <= bmsRetries; attempt++) {
        await sleepMs(paceMs > 0 ? Math.min(paceMs + 30, 80) : 0)
        hooks.onLog?.(
          `[diag] 0x${def.module.toString(16).padStart(2, '0')}:0x${def.index.toString(16).padStart(2, '0')} 偶发超时，重试 #${attempt}…`,
          'info',
        )
        res = await prober(def.module, def.index, def.length, timeoutMs)
        if (res.ok || res.reason !== 'timeout') break
      }
    }
    done++
    if (done > total) total = done
    const rawBytes = res.ok && res.data ? res.data : null
    const entry: DiagEntry = {
      id: def.id,
      group: def.group,
      module: def.module,
      index: def.index,
      length: def.length,
      label: def.label,
      maskRawHex: def.maskRawHex,
      ok: res.ok,
      reason: res.reason,
      error: res.error,
      elapsedMs: res.elapsedMs,
      rawHex: rawBytes ? toHex(rawBytes) : '',
      rawBytes,
      decoded: rawBytes
        ? def.decode(rawBytes)
        : res.reason === 'timeout'
          ? '无应答 (超时)'
          : `失败 (${res.error ?? 'error'})`,
    }
    entries.push(entry)
    if (res.ok) {
      hooks.onLog?.(
        `[diag] 0x${def.module.toString(16).padStart(2, '0')}:0x${def.index.toString(16).padStart(2, '0')} ${def.label} = ${entry.decoded}`,
        'ok',
      )
    }
    if (res.reason === 'disconnected') {
      abortedDisconnected = true
      hooks.onLog?.('[diag] 蓝牙连接已断开，终止诊断扫描', 'warn')
    } else {
      await sleepMs(paceMs)
    }
    return entry
  }

  const probeList = async (defs: DiagProbeDef[]): Promise<boolean> => {
    for (const def of defs) {
      await probeOne(def)
      if (abortedDisconnected) return false
    }
    return true
  }

  const probeCellRangeFrom = async (module: number, prefix: string, base: number): Promise<void> => {
    const isDefault40 = base === 0x40
    const baseHex = base.toString(16).padStart(2, '0')
    total++
    const blkEntry = await probeOne({
      id: isDefault40 ? `${prefix}_cells_blk13` : `${prefix}_cells_${baseHex}_blk`,
      group: 'bms',
      module,
      index: base,
      length: 26,
      label: isDefault40 ? '电芯 #1–#13 电压块' : `扩展电芯 #1–#13 电压块 (0x${baseHex.toUpperCase()})`,
      decode: (d) => {
        const cells = decodeCellsBlock(d)
        return cells.length
          ? `${cells.length} 串 (${Math.min(...cells)}–${Math.max(...cells)} mV)`
          : `0x${toHex(d)}`
      },
    })
    if (abortedDisconnected) return

    if (blkEntry.ok) {
      // 续探 base+13..base+15 兼容 14/15/16 串磷酸铁锂，遇首个超时或无效电芯即停
      for (let offset = 13; offset <= 15; offset++) {
        const idx = base + offset
        const cellNum = offset + 1
        total++
        const tail = await probeOne({
          id: isDefault40 ? `${prefix}_cell_${cellNum}` : `${prefix}_cell_${baseHex}_${cellNum}`,
          group: 'bms',
          module,
          index: idx,
          length: 2,
          label: isDefault40
            ? `电芯 #${cellNum} 电压`
            : `扩展电芯 #${cellNum} 电压 (0x${idx.toString(16).toUpperCase()})`,
          retryOnTimeout: module === 0x07 && offset <= 14,
          decode: formatCellMv,
        })
        if (abortedDisconnected) return
        if (!tail.ok) break
        const mv = readUintLE(tail.rawBytes)
        if (mv === null || mv < 1500 || mv > 4500) break
      }
    } else {
      // 块读超时时退回逐串 2B 读取 base+1..base+15
      let consecutiveTimeouts = 0
      for (let offset = 1; offset <= 15; offset++) {
        const idx = base + offset
        const cellNum = offset + 1
        const padNum = String(cellNum).padStart(2, '0')
        total++
        const cell = await probeOne({
          id: isDefault40 ? `${prefix}_cell_${padNum}` : `${prefix}_cell_${baseHex}_${padNum}`,
          group: 'bms',
          module,
          index: idx,
          length: 2,
          label: isDefault40
            ? `电芯 #${cellNum} 电压`
            : `扩展电芯 #${cellNum} 电压 (0x${idx.toString(16).toUpperCase()})`,
          retryOnTimeout: module === 0x07 && offset <= 14,
          decode: formatCellMv,
        })
        if (abortedDisconnected) return
        if (!cell.ok) {
          consecutiveTimeouts++
          if (offset > 12 || consecutiveTimeouts >= 2) break
        } else {
          consecutiveTimeouts = 0
          const mv = readUintLE(cell.rawBytes)
          if (offset > 12 && (mv === null || mv < 1500 || mv > 4500)) break
        }
      }
    }
  }

  const probeBmsCells = async (module: number): Promise<void> => {
    if (abortedDisconnected) return
    const prefix = module === 0x07 ? 'bms07' : 'bms22'
    total++
    const c1 = await probeOne({
      id: `${prefix}_cell_01`,
      group: 'bms',
      module,
      index: 0x40,
      length: 2,
      label: '电芯 #1 电压',
      retryOnTimeout: module === 0x07,
      decode: formatCellMv,
    })
    if (abortedDisconnected) return

    if (c1.ok) {
      await probeCellRangeFrom(module, prefix, 0x40)
      return
    }

    // 0x40 无应答时尝试常见电芯基址 [0x41, 0x60, 0x80, 0xA0]（A35+ FW 0x0916 起址为 0x41）
    for (const base of [0x41, 0x60, 0x80, 0xa0]) {
      const baseHex = base.toString(16).padStart(2, '0')
      total++
      const headEntry = await probeOne({
        id: `${prefix}_cell_${baseHex}`,
        group: 'bms',
        module,
        index: base,
        length: 2,
        label: `扩展电芯 #1 (0x${baseHex.toUpperCase()})`,
        retryOnTimeout: module === 0x07 && base === 0x41,
        decode: formatCellMv,
      })
      if (abortedDisconnected) return
      const headMv = readUintLE(headEntry.rawBytes)
      if (headEntry.ok && headMv !== null && headMv >= 1500 && headMv <= 4500) {
        await probeCellRangeFrom(module, prefix, base)
        break
      }
    }
  }

  hooks.onLog?.('开始只读全景电池诊断（不写入任何参数）…', 'info')

  // 1. 仪表 DIS (0x01)
  if (await probeList(DIS_PROBES)) {
    // 2. BMS 快探（优先 0x07:0x32，其次 0x22:0x32，均无应答时再试 0x34 总压）
    let activeBms: DiagProbeDef[] | null = null
    let bmsStartIdx = 1

    const p07Soc = await probeOne(BMS07_PROBES[0]!)
    if (!abortedDisconnected && p07Soc.ok) {
      activeBms = BMS07_PROBES
    } else if (!abortedDisconnected) {
      total++
      const p22Soc = await probeOne(BMS22_PROBES[0]!)
      if (!abortedDisconnected && p22Soc.ok) {
        activeBms = BMS22_PROBES
      } else if (!abortedDisconnected) {
        total++
        const p07V = await probeOne(BMS07_PROBES[1]!)
        if (!abortedDisconnected && p07V.ok) {
          activeBms = BMS07_PROBES
          bmsStartIdx = 2
        } else if (!abortedDisconnected) {
          total++
          const p22V = await probeOne(BMS22_PROBES[1]!)
          if (!abortedDisconnected && p22V.ok) {
            activeBms = BMS22_PROBES
            bmsStartIdx = 2
          }
        }
      }
    }

    if (!abortedDisconnected && activeBms) {
      const mod = activeBms[0]!.module
      const rest = activeBms.slice(bmsStartIdx)
      total += rest.length
      if (await probeList(rest)) {
        if (mod === 0x07) {
          const okIndices = new Set(entries.filter((e) => e.ok && e.module === 0x07).map((e) => e.index))
          const extToRun = BMS07_EXT_PROBES.filter((p) => !okIndices.has(p.triggerMissingIndex))
          if (extToRun.length > 0) {
            total += extToRun.length
            await probeList(extToRun)
          }
        }
        if (!abortedDisconnected) {
          await probeBmsCells(mod)
        }
      }
    } else if (!abortedDisconnected) {
      hooks.onLog?.('[diag] BMS 0x07 / 0x22 均未应答，跳过其余 BMS 项', 'warn')
    }
  }

  // 3. BFG 铅酸计量板 (0x10)：先探 0x00 / 0x02
  if (!abortedDisconnected) {
    if (await probeList(BFG_HEAD_PROBES)) {
      const bfgHeadHits = entries.filter((e) => e.module === 0x10 && e.ok).length
      if (bfgHeadHits > 0) {
        total += BFG_TAIL_PROBES.length
        await probeList(BFG_TAIL_PROBES)
      } else {
        hooks.onLog?.('[diag] 模块 0x10 (BFG) 无应答，跳过其余 BFG 寄存器', 'info')
      }
    }
  }

  // 4. 中控 VCU (0x09) & 控制器 MCU (优先 0x02，静默再兜底 0x20:0x10)
  if (!abortedDisconnected) {
    if (await probeList(VCU_MCU_PROBES)) {
      const mcu02Hits = entries.filter((e) => e.module === 0x02 && e.ok).length
      if (mcu02Hits === 0) {
        total++
        await probeOne(MCU20_FALLBACK_PROBE)
      }
    }
  }

  hooks.onProgress?.(entries.length, entries.length, abortedDisconnected ? '扫描因断连中断' : '诊断完成')
  const { summary, findings } = analyzeBatteryDiag(entries)

  const okCount = entries.filter((e) => e.ok).length
  hooks.onLog?.(`全景诊断完成：应答 ${okCount}/${entries.length} 项`, okCount > 0 ? 'ok' : 'warn')

  return {
    timestamp: new Date().toISOString(),
    meta,
    entries,
    summary,
    findings,
    abortedDisconnected,
  }
}

/* ------------------------------------------------------------------ */
/* 口径对照与打架原因自动分析                                          */
/* ------------------------------------------------------------------ */

export function analyzeBatteryDiag(entries: DiagEntry[]): {
  summary: DiagSummary
  findings: DiagFinding[]
} {
  const findOk = (module: number, index: number, pred?: (e: DiagEntry) => boolean): DiagEntry | undefined =>
    entries.find((e) => e.ok && e.module === module && e.index === index && e.rawBytes && (!pred || pred(e)))

  const valOf = (module: number, index: number): number | null =>
    readUintLE(findOk(module, index)?.rawBytes)

  // 确定有效 BMS 模块（按应答数优先，平局优先 0x07）
  const bms07Hits = entries.filter((e) => e.ok && e.module === 0x07).length
  const bms22Hits = entries.filter((e) => e.ok && e.module === 0x22).length
  const bmsModule = bms07Hits > 0 ? 0x07 : bms22Hits > 0 ? 0x22 : null

  const bmsSocRaw = bmsModule ? valOf(bmsModule, 0x32) : null
  const bmsSoc = bmsSocRaw !== null && bmsSocRaw <= 100 ? bmsSocRaw : null

  const bmsV1a = bmsModule ? valOf(bmsModule, 0x1a) : null
  const bmsV34 = bmsModule ? valOf(bmsModule, 0x34) : null
  const v1a = bmsV1a !== null ? bmsV1a * 0.01 : null
  const v34 = bmsV34 !== null ? bmsV34 * 0.01 : null
  const bmsDesignVoltageV = v1a !== null && v1a >= 20 && v1a <= 100 ? v1a : null

  const bmsDesignMahRaw = bmsModule ? valOf(bmsModule, 0x18) ?? valOf(bmsModule, 0x13) : null
  const bmsFullMahRaw = bmsModule ? valOf(bmsModule, 0x19) : null
  const bmsRemMahRaw = bmsModule ? valOf(bmsModule, 0x31) ?? valOf(bmsModule, 0x8a) : null
  const bmsDesignMah = normalizeCapacityMah(bmsDesignMahRaw)
  const bmsFullMah = normalizeCapacityMah(bmsFullMahRaw)
  const bmsRemMah = normalizeRemainingCapacityMah(bmsRemMahRaw, bmsFullMahRaw, bmsDesignMahRaw)
  const cycles1b = bmsModule ? valOf(bmsModule, 0x1b) : null
  const cycles59 = bmsModule ? valOf(bmsModule, 0x59) : null
  const bmsCycles = cycles1b ?? (cycles59 !== null && cycles59 > 0 ? cycles59 : null)

  const bmsCurrEntry = bmsModule ? findOk(bmsModule, 0x33) : undefined
  const bmsCurrRaw = bmsCurrEntry ? readInt16LE(bmsCurrEntry.rawBytes) : null
  const bmsCurrentA = bmsCurrRaw !== null ? bmsCurrRaw * 0.01 : null

  const val3b = bmsModule ? valOf(bmsModule, 0x3b) : null
  let bmsSoh: number | null = val3b !== null && val3b <= 100 ? val3b : null

  const bmsTempEntry = bmsModule ? findOk(bmsModule, 0x35) : undefined
  const bmsBalanceEntry = bmsModule ? findOk(bmsModule, 0x36) : undefined
  let bmsTempC: [number, number] | null = null
  let bmsBalanceMask: number | null = bmsModule ? valOf(bmsModule, 0x36) : null

  if (bmsModule === 0x07) {
    if (bmsSoh === null && isPlausibleSoh07(bmsTempEntry?.rawBytes)) {
      bmsSoh = bmsTempEntry!.rawBytes![0]! & 0xff
    }
    if (isPlausibleDualTemp(bmsBalanceEntry?.rawBytes)) {
      bmsTempC = [
        (bmsBalanceEntry!.rawBytes![0]! & 0xff) - 20,
        (bmsBalanceEntry!.rawBytes![1]! & 0xff) - 20,
      ]
      bmsBalanceMask = null
    } else if (isPlausibleDualTemp(bmsTempEntry?.rawBytes)) {
      bmsTempC = [
        (bmsTempEntry!.rawBytes![0]! & 0xff) - 20,
        (bmsTempEntry!.rawBytes![1]! & 0xff) - 20,
      ]
    }
  } else if (bmsTempEntry?.rawBytes && bmsTempEntry.rawBytes.length >= 1) {
    if (bmsTempEntry.rawBytes.length >= 2) {
      if (isPlausibleDualTemp(bmsTempEntry.rawBytes)) {
        bmsTempC = [
          (bmsTempEntry.rawBytes[0]! & 0xff) - 20,
          (bmsTempEntry.rawBytes[1]! & 0xff) - 20,
        ]
      }
    } else if ((bmsTempEntry.rawBytes[0]! & 0xff) !== 0) {
      const t1 = (bmsTempEntry.rawBytes[0]! & 0xff) - 20
      if (t1 >= -10 && t1 <= 80) {
        bmsTempC = [t1, t1]
      }
    }
  }

  const bmsMfgEntry = bmsModule ? findOk(bmsModule, 0x20) : undefined
  const bmsManufactureDate = bmsMfgEntry ? decodeManufactureDate(bmsMfgEntry.rawBytes) : null

  // 提取电芯单体电压（两阶段：优先块读 >2B + 尾部补齐，再逐串 2B，兼容 0x40 / 0x41 / 0x60 / 0x80 / 0xA0）
  const cellBases = [0x40, 0x41, 0x60, 0x80, 0xa0] as const
  let bmsCellsMv: number[] = []
  if (bmsModule !== null) {
    // 阶段 1：优先匹配 >2B 整块电芯应答，避免 0x40 循环误吞 0x41 整块读取
    for (const base of cellBases) {
      const blkEntry = findOk(bmsModule, base, (e) => (e.rawBytes?.length ?? 0) > 2)
      if (!blkEntry?.rawBytes) continue
      const cells = decodeCellsBlock(blkEntry.rawBytes)
      if (cells.length > 0) {
        bmsCellsMv = cells
        for (let idx = base + 13; idx <= base + 15; idx++) {
          const tail = findOk(bmsModule, idx)
          const mv = readUintLE(tail?.rawBytes)
          if (mv !== null && mv >= 1500 && mv <= 4500) {
            bmsCellsMv.push(mv)
          }
        }
        break
      }
    }

    // 阶段 2：无块读命中时按基址逐串 2B 回退（要求基址自身存在，防止 0x40 抢占 0x41）
    if (bmsCellsMv.length === 0) {
      for (const base of cellBases) {
        const baseHead = findOk(bmsModule, base, (e) => (e.rawBytes?.length ?? 0) <= 2)
        if (!baseHead) continue
        const cells: number[] = []
        for (let idx = base; idx <= base + 15; idx++) {
          const cell = findOk(bmsModule, idx, (e) => (e.rawBytes?.length ?? 0) <= 2)
          const mv = readUintLE(cell?.rawBytes)
          if (mv !== null && mv >= 1500 && mv <= 4500) {
            cells.push(mv)
          }
        }
        if (cells.length > 0) {
          bmsCellsMv = cells
          break
        }
      }
    }
  }

  const cellMinMv = bmsCellsMv.length > 0 ? Math.min(...bmsCellsMv) : null
  const cellMaxMv = bmsCellsMv.length > 0 ? Math.max(...bmsCellsMv) : null
  const cellDeltaMv = cellMinMv !== null && cellMaxMv !== null ? cellMaxMv - cellMinMv : null

  // 0x34 才是 BMS 实时总压；超时时优先用单体电压之和，0x07 绝不回退到静态标称电压 0x1A
  const cellsSumV =
    bmsCellsMv.length >= 10
      ? Math.round(bmsCellsMv.reduce((acc, mv) => acc + mv, 0) / 10) / 100
      : null
  const bmsVoltageV =
    v34 !== null && v34 >= 20 && v34 <= 100
      ? v34
      : cellsSumV !== null && cellsSumV >= 20 && cellsSumV <= 100
        ? cellsSumV
        : bmsModule === 0x07
          ? null
          : bmsDesignVoltageV

  // 仪表 DIS (0x01)
  const disSocRaw = valOf(0x01, 0xb5)
  const disSoc = disSocRaw !== null && disSocRaw <= 100 ? disSocRaw : null
  const disVb1Raw = valOf(0x01, 0xb1)
  const disV33Raw = valOf(0x01, 0x33)
  const disVoltageV =
    disVb1Raw !== null && disVb1Raw * 0.01 >= 20 && disVb1Raw * 0.01 <= 100
      ? disVb1Raw * 0.01
      : null
  const disBusVoltageV =
    disV33Raw !== null && disV33Raw * 0.01 >= 20 && disV33Raw * 0.01 <= 100
      ? disV33Raw * 0.01
      : null

  const disRemMah = valOf(0x01, 0x44)
  const disEnergyWh = valOf(0x01, 0x1e)
  const refSoc = disSoc ?? bmsSoc
  const disInferredFullWh =
    disEnergyWh !== null && disEnergyWh > 0 && refSoc !== null && refSoc >= 5 && refSoc <= 100
      ? Math.round(disEnergyWh / (refSoc / 100))
      : disEnergyWh !== null && disEnergyWh > 0
        ? disEnergyWh
        : null
  const disLeftRaw = valOf(0x01, 0x25)
  const disLeftKm = disLeftRaw !== null ? disLeftRaw * 0.1 : null
  const disEstRaw = valOf(0x01, 0xaf)
  const disVoltageCfgRaw = valOf(0x01, 0x92)

  const disInferredVoltageV =
    disEnergyWh !== null &&
    disEnergyWh > 0 &&
    disRemMah !== null &&
    disRemMah >= 500
      ? (disEnergyWh * 1000) / disRemMah
      : null

  const disInferredFullMah =
    disRemMah !== null &&
    disRemMah > 0 &&
    disSoc !== null &&
    disSoc >= 10 &&
    disSoc <= 100
      ? Math.round(disRemMah / (disSoc / 100))
      : null

  // BFG (0x10)
  const bfgPresent = entries.some((e) => e.ok && e.module === 0x10)
  const bfgProfile = valOf(0x10, 0x00)
  const bfgSoc = valOf(0x10, 0x02)
  const bfgCapMah = valOf(0x10, 0x1c)

  const summary: DiagSummary = {
    bmsModule,
    bmsSoc,
    bmsVoltageV,
    bmsDesignVoltageV,
    bmsDesignMahRaw,
    bmsDesignMah,
    bmsFullMahRaw,
    bmsFullMah,
    bmsRemMahRaw,
    bmsRemMah,
    bmsCycles,
    bmsCurrentA,
    bmsSoh,
    bmsTempC,
    bmsBalanceMask,
    bmsManufactureDate,
    bmsCellsMv,
    cellMinMv,
    cellMaxMv,
    cellDeltaMv,
    disSoc,
    disVoltageV,
    disBusVoltageV,
    disRemMah,
    disEnergyWh,
    disInferredFullWh,
    disLeftKm,
    disEstRaw,
    disVoltageCfgRaw,
    disInferredVoltageV,
    disInferredFullMah,
    bfgPresent,
    bfgProfile,
    bfgSoc,
    bfgCapMah,
  }

  const findings: DiagFinding[] = []

  // 1. BFG 检测结论
  if (!bfgPresent) {
    findings.push({
      level: 'info',
      title: '未检测到铅酸计量板 (0x10)',
      detail:
        'A35+ 原厂为锂电 BMS 一线通架构，不含 0x10 铅酸计量板；下方「电池容量 BFG 改档」不适用，切勿盲目尝试写入 0x10。',
    })
  } else {
    const profileDesc =
      bfgProfile !== null
        ? `Profile 0x${bfgProfile.toString(16).toUpperCase().padStart(2, '0')} (${nominalVoltage(bfgProfile)}V · ${formatCapacity(decodeCapacity(bfgProfile))})`
        : 'Profile 未读出'
    const capDesc = bfgCapMah !== null ? `，实测容量 ${bfgCapMah} mAh` : ''
    const isStuck13Ah = bfgCapMah !== null && bfgCapMah >= 10000 && bfgCapMah <= 16000
    findings.push({
      level: isStuck13Ah ? 'warn' : 'info',
      title: isStuck13Ah ? '检测到 BFG 模块 (0x10) 且口径在 13Ah 档位' : '检测到 BFG 计量模块 (0x10)',
      detail: `当前读取：${profileDesc}${capDesc}。${
        isStuck13Ah ? '若实际装车为 25Ah 电池，可对照下方 BFG 档位进一步核对。' : ''
      }`,
    })
  }

  // 2. BMS 检测结论
  if (bmsModule !== null) {
    const parts: string[] = [`模块 0x${bmsModule.toString(16).padStart(2, '0')}`]
    if (bmsSoc !== null) parts.push(`SOC ${bmsSoc}%`)
    if (bmsVoltageV !== null) parts.push(`总压 ${bmsVoltageV.toFixed(2)}V`)
    if (bmsDesignVoltageV !== null) parts.push(`标称 ${bmsDesignVoltageV.toFixed(1)}V`)
    if (bmsDesignMah !== null) parts.push(`设计 ${(bmsDesignMah / 1000).toFixed(1)}Ah`)
    if (bmsFullMah !== null) parts.push(`满充 ${(bmsFullMah / 1000).toFixed(2)}Ah`)
    if (bmsSoh !== null) parts.push(`SOH ${bmsSoh}%`)
    if (bmsCycles !== null) parts.push(`循环 ${bmsCycles} 次`)
    findings.push({
      level: 'ok',
      title: '已读到原厂锂电 BMS 遥测',
      detail: parts.join(' · '),
    })
  } else {
    findings.push({
      level: 'warn',
      title: 'BMS (0x07 / 0x22) 未直接应答',
      detail:
        '车辆未通过蓝牙透传 BMS 寄存器，可能仅由中控/仪表汇总，或需在整车完全上电就绪后重试（也可在调试台对 0x09 / 0x07 做单点读取）。',
    })
  }

  // 3. SOC 对比
  if (bmsSoc !== null && disSoc !== null) {
    const diff = Math.abs(bmsSoc - disSoc)
    if (diff >= 3) {
      findings.push({
        level: 'warn',
        title: 'BMS 与仪表电量 SOC 不一致',
        detail: `BMS 上报 ${bmsSoc}%，仪表当前显示 ${disSoc}%（相差 ${diff}%），说明仪表/中控与电池之间的电量同步或采样存在延迟/口径偏差。`,
      })
    } else {
      findings.push({
        level: 'ok',
        title: 'BMS 与仪表电量 SOC 一致',
        detail: `BMS ${bmsSoc}% · 仪表 ${disSoc}%（差值 ${diff}%），两者实时百分比口径对齐。`,
      })
    }
  }

  // 4. 容量口径对比（4813 → 4825 打架排查核心）
  const bmsCap = bmsFullMah ?? bmsDesignMah
  const disFullWh = disInferredFullWh ?? disEnergyWh
  if (
    disInferredFullMah !== null &&
    disInferredFullMah >= 10000 &&
    disInferredFullMah <= 16000 &&
    bmsCap !== null &&
    bmsCap >= 20000
  ) {
    findings.push({
      level: 'warn',
      title: '仪表容量口径仍为 13Ah 级，与 25Ah BMS 打架',
      detail: `仪表 0x44/0xB5 反推满容仅约 ${(disInferredFullMah / 1000).toFixed(1)} Ah（原 4813 口径），而 BMS 标称 ${(bmsCap / 1000).toFixed(1)} Ah。请保存并复制本诊断报告发回分析仪表/中控寄存器。`,
    })
  } else if (
    disFullWh !== null &&
    disFullWh >= 1000 &&
    bmsFullMah !== null &&
    bmsFullMah > 0 &&
    bmsFullMah <= 19000
  ) {
    const disAh = disFullWh / (bmsDesignVoltageV ?? 48)
    const whDesc =
      disEnergyWh !== null && refSoc !== null && refSoc < 100
        ? `仪表 0x01:0x1E 当前剩余 ${disEnergyWh} Wh（按 ${refSoc}% 反推满电 ${disFullWh} Wh ≈ ${disAh.toFixed(1)} Ah）`
        : `仪表 0x01:0x1E = ${disFullWh} Wh（约 ${disAh.toFixed(1)} Ah）`
    findings.push({
      level: 'warn',
      title: '仪表标称能量与 BMS 满充容量口径不一致',
      detail: `${whDesc}，但 BMS 0x19 满充容量仅 ${(bmsFullMah / 1000).toFixed(2)} Ah${
        bmsDesignMah !== null
          ? `（设计容量 ${(bmsDesignMah / 1000).toFixed(1)} Ah 的 ${Math.round((bmsFullMah / bmsDesignMah) * 100)}%）`
          : ''
      }；两者相差较大时易出现「99% 长时间充不满」与掉电百分比虚快。`,
    })
  } else if (
    bmsFullMah !== null &&
    bmsDesignMah !== null &&
    bmsDesignMah >= 20000 &&
    bmsFullMah <= 16000
  ) {
    findings.push({
      level: 'warn',
      title: 'BMS 满充学习容量 (FCC) 明显偏低',
      detail: `BMS 设计容量 ${(bmsDesignMah / 1000).toFixed(1)} Ah，但当前满充容量仅 ${(bmsFullMah / 1000).toFixed(1)} Ah，可能导致电量跳变或续航偏短；建议做 2–3 次 15%→100% 完整充放电让 BMS 重新学习。`,
    })
  } else if (bmsCap !== null && disInferredFullMah !== null) {
    const ratioDiff = Math.abs(bmsCap - disInferredFullMah) / bmsCap
    if (ratioDiff >= 0.2) {
      findings.push({
        level: 'warn',
        title: 'BMS 容量与仪表反推满容存在偏差',
        detail: `BMS 口径约 ${(bmsCap / 1000).toFixed(1)} Ah，仪表反推满容约 ${(disInferredFullMah / 1000).toFixed(1)} Ah（偏差 ${Math.round(ratioDiff * 100)}%）。`,
      })
    } else {
      findings.push({
        level: 'ok',
        title: '车端 BMS 与仪表容量口径一致',
        detail: `BMS 约 ${(bmsCap / 1000).toFixed(1)} Ah，仪表反推满容约 ${(disInferredFullMah / 1000).toFixed(1)} Ah；若《九号出行》App 首页仍按 4813 算预估续航，属于云端按车架 SN 车型库/历史能耗计算，本地蓝牙无法修改云端配置。`,
      })
    }
  } else if (bmsCap !== null) {
    findings.push({
      level: 'info',
      title: '已确认 BMS 容量，仪表未暴露 0x44 剩余容量',
      detail: `BMS 当前容量约 ${(bmsCap / 1000).toFixed(1)} Ah${
        disLeftKm !== null ? `，仪表剩余续航 ${disLeftKm.toFixed(1)} km` : ''
      }。若 App 首页续航/标称规格仍按原 4813 展示，多为九号云端按车架 SN 默认车型参数或历史电耗学习所致，建议完成 2–3 次完整充放电循环并对比实跑续航。`,
    })
  }

  if (
    bmsDesignMah !== null &&
    bmsFullMah !== null &&
    bmsDesignMah >= 20000 &&
    bmsFullMah > 0 &&
    bmsFullMah <= bmsDesignMah * 0.8 &&
    !findings.some((f) => f.title === 'BMS 满充学习容量 (FCC) 明显偏低')
  ) {
    const ratioPct = Math.round((bmsFullMah / bmsDesignMah) * 100)
    const remPct = bmsRemMah !== null ? Math.round((bmsRemMah / bmsFullMah) * 100) : null
    findings.push({
      level: 'warn',
      title: 'BMS 满充学习容量 (FCC) 明显偏低',
      detail: `BMS 设计容量 ${(bmsDesignMah / 1000).toFixed(1)} Ah，但实际满充容量 0x19 仅 ${(bmsFullMah / 1000).toFixed(2)} Ah（仅为设计的 ${ratioPct}%）${
        bmsRemMah !== null && remPct !== null
          ? `；当前剩余 ${(bmsRemMah / 1000).toFixed(2)} Ah ÷ ${(bmsFullMah / 1000).toFixed(2)} Ah ≈ ${remPct}%`
          : ''
      }。这会直接导致 99% 长时间充不满（库仑计提前数满或单串过压截断）；建议核对充电器规格后做 1 次 5–10%→绿灯后浮充 1–2h 的完整校准，若仍锁定低容则需排查单串衰减/压差。`,
    })
  }

  // 5. 满电 SOC vs 总压异常 / 化学体系核查
  if (bmsSoc !== null && bmsSoc >= 95 && bmsVoltageV !== null && bmsVoltageV < 51.5) {
    if (bmsCellsMv.length === 13) {
      findings.push({
        level: 'warn',
        title: '13 串三元锂满电总压偏低',
        detail: `BMS 报 ${bmsSoc}% 但总压仅 ${bmsVoltageV.toFixed(2)}V（单串均值 ${(bmsVoltageV / 13).toFixed(3)} V），低于 13 串三元锂满电 53.6–54.6V；常见于单串偏高提前触发停充、库仑计学习漂移或实际未充满。`,
      })
    } else if (bmsCellsMv.length === 15) {
      findings.push({
        level: 'ok',
        title: '15 串磷酸铁锂满电静置电压正常',
        detail: `BMS 报 ${bmsSoc}% · 总压 ${bmsVoltageV.toFixed(2)}V（单串均值 ${(bmsVoltageV / 15).toFixed(3)} V），符合 15 串磷酸铁锂满电静置平台。`,
      })
    } else {
      findings.push({
        level: 'info',
        title: `满电状态总压偏低 (${bmsVoltageV.toFixed(2)}V)，需确认电芯串数（三元 13 串 vs 铁锂 15 串）`,
        detail: `当前 SOC ${bmsSoc}%、总压 ${bmsVoltageV.toFixed(2)}V；未读出全部电芯串数前暂无法区分是 13 串三元欠充/锁容，还是 15 串磷酸铁锂正常静置电压。`,
      })
    }
  } else if (
    bmsSoc !== null &&
    bmsSoc >= 85 &&
    bmsSoc < 95 &&
    bmsVoltageV !== null &&
    bmsVoltageV < 50.8 &&
    bmsCellsMv.length === 0
  ) {
    findings.push({
      level: 'info',
      title: `高电量段总压 (${bmsVoltageV.toFixed(2)}V @ ${bmsSoc}%)，需区分 15 串铁锂与 13 串三元`,
      detail: `若为 15 串磷酸铁锂，约 ${(bmsVoltageV / 15).toFixed(3)} V/串 属正常静置平台；若铭牌为 13 串三元锂（约 ${(bmsVoltageV / 13).toFixed(3)} V/串），则实际电压偏低。可通过「0x07 隐藏寄存器扫描」进一步寻找单串电芯。`,
    })
  }

  // 6. 单串压差检查
  if (bmsCellsMv.length >= 2 && cellDeltaMv !== null) {
    if (cellDeltaMv >= 80) {
      findings.push({
        level: 'warn',
        title: `电芯单体压差偏大 (${cellDeltaMv} mV)`,
        detail: `共读到 ${bmsCellsMv.length} 串电芯，最低 ${cellMinMv} mV / 最高 ${cellMaxMv} mV，压差 ${cellDeltaMv} mV（≥ 80 mV）；单串压差过大会导致充电提前停充与可用容量缩水。`,
      })
    } else if (cellDeltaMv >= 40) {
      findings.push({
        level: 'info',
        title: `电芯单体轻微压差 (${cellDeltaMv} mV)`,
        detail: `共读到 ${bmsCellsMv.length} 串电芯，最低 ${cellMinMv} mV / 最高 ${cellMaxMv} mV，压差 ${cellDeltaMv} mV（40–79 mV），建议充满后继续插电静置均衡。`,
      })
    } else {
      findings.push({
        level: 'ok',
        title: `电芯单体压差正常 (${bmsCellsMv.length} 串 · 压差 ${cellDeltaMv} mV)`,
        detail: `最低 ${cellMinMv} mV / 最高 ${cellMaxMv} mV，各串电压一致性良好。`,
      })
    }
  }

  // 7. 电压对比（优先仪表母线 0x01:0x33，其次 0x01:0xB1）
  const disV = disBusVoltageV ?? disVoltageV
  if (bmsVoltageV !== null && disV !== null) {
    const vDiff = Math.abs(bmsVoltageV - disV)
    if (vDiff >= 1.5) {
      findings.push({
        level: 'warn',
        title: 'BMS 与仪表电压存在明显压差',
        detail: `BMS 报 ${bmsVoltageV.toFixed(2)}V，仪表报 ${disV.toFixed(2)}V（差 ${vDiff.toFixed(2)}V），请检查电池主插头接触与线束压降。`,
      })
    } else {
      findings.push({
        level: 'ok',
        title: 'BMS 与仪表电压一致',
        detail: `BMS ${bmsVoltageV.toFixed(2)}V · 仪表 ${disV.toFixed(2)}V。`,
      })
    }
  }

  return { summary, findings }
}

/* ------------------------------------------------------------------ */
/* 脱敏诊断报告导出                                                    */
/* ------------------------------------------------------------------ */

export function formatDiagReportText(report: BatteryDiagReport): string {
  const { meta, summary, findings, entries, timestamp, abortedDisconnected } = report
  const maskedSn = maskSerial(meta.serial)
  const prefix = meta.serial ? meta.serial.slice(0, 4).toUpperCase() : '----'
  const boardStr = meta.authBoard
    ? `0x${meta.authBoard.toString(16).padStart(2, '0')}`
    : '未知'

  const lines: string[] = [
    '=== NinebotDebug-web A35+ / 锂电全景诊断报告 ===',
    `时间: ${timestamp}`,
    `应用版本: ${meta.appVersion ?? 'unknown'}`,
    `SN 前缀: ${prefix} (${maskedSn})`,
    `识别车型: ${meta.modelName ?? '未知车型'}`,
    `握手板号: ${boardStr}`,
  ]

  if (meta.gatt) {
    lines.push(
      `GATT: name=${maskSerial(meta.gatt.deviceName)} svc=${meta.gatt.serviceUuid} wr=${meta.gatt.writeWithResponse} wrNR=${meta.gatt.writeWithoutResponse}`,
    )
  }
  if (abortedDisconnected) {
    lines.push('警告: 扫描过程中连接断开，以下结果不完整')
  }

  lines.push('', '--- 自动分析结论 ---')
  for (const f of findings) {
    lines.push(`[${f.level.toUpperCase()}] ${f.title}: ${f.detail}`)
  }

  lines.push('', '--- 核心对比摘要 ---')
  lines.push(
    `BMS 模块: ${summary.bmsModule ? `0x${summary.bmsModule.toString(16).padStart(2, '0')}` : '无应答'}`,
  )
  lines.push(
    `SOC 对比: BMS=${summary.bmsSoc !== null ? `${summary.bmsSoc}%` : '—'} | 仪表=${summary.disSoc !== null ? `${summary.disSoc}%` : '—'}`,
  )
  lines.push(
    `电压对比: BMS=${summary.bmsVoltageV !== null ? `${summary.bmsVoltageV.toFixed(2)}V` : '—'} | 标称=${summary.bmsDesignVoltageV !== null ? `${summary.bmsDesignVoltageV.toFixed(2)}V` : '—'} | 仪表33=${summary.disBusVoltageV !== null ? `${summary.disBusVoltageV.toFixed(2)}V` : '—'} | 仪表B1=${summary.disVoltageV !== null ? `${summary.disVoltageV.toFixed(2)}V` : '—'}`,
  )
  lines.push(
    `容量对比: BMS设计=${summary.bmsDesignMah !== null ? `${summary.bmsDesignMah}mAh` : '—'} | BMS满充=${summary.bmsFullMah !== null ? `${summary.bmsFullMah}mAh` : '—'} | BMS剩余=${summary.bmsRemMah !== null ? `${summary.bmsRemMah}mAh` : '—'} | 仪表剩余0x44=${summary.disRemMah !== null ? `${summary.disRemMah}mAh` : '—'} | 仪表反推满容=${summary.disInferredFullMah !== null ? `${summary.disInferredFullMah}mAh` : '—'}`,
  )
  lines.push(
    `健康状态: SOH=${summary.bmsSoh !== null ? `${summary.bmsSoh}%` : '—'} | 循环=${summary.bmsCycles !== null ? `${summary.bmsCycles}次` : '—'} | 温度=${summary.bmsTempC ? `${summary.bmsTempC[0]}℃/${summary.bmsTempC[1]}℃` : '—'} | 均衡位=${summary.bmsBalanceMask !== null ? `0x${summary.bmsBalanceMask.toString(16).padStart(4, '0')}` : '—'} | 生产日期=${summary.bmsManufactureDate ?? '—'}`,
  )
  if (summary.bmsCellsMv.length > 0) {
    lines.push(
      `电芯单体 (${summary.bmsCellsMv.length} 串): 最低=${summary.cellMinMv}mV | 最高=${summary.cellMaxMv}mV | 压差=${summary.cellDeltaMv}mV | 逐串=[${summary.bmsCellsMv.join(', ')}]`,
    )
  } else {
    lines.push('电芯单体: 未读出 (超时或固件未透传 0x40/0x41/0x60/0x80/0xA0)')
  }
  lines.push(
    `续航/能量: 仪表剩余=${summary.disLeftKm !== null ? `${summary.disLeftKm.toFixed(1)}km` : '—'} | 预估raw=${summary.disEstRaw ?? '—'} | 剩余能量0x1E=${summary.disEnergyWh !== null ? `${summary.disEnergyWh}Wh` : '—'}${summary.disInferredFullWh !== null ? ` (反推满电 ${summary.disInferredFullWh}Wh)` : ''}`,
  )
  lines.push(
    `BFG (0x10): ${summary.bfgPresent ? `存在 profile=0x${(summary.bfgProfile ?? 0).toString(16).padStart(2, '0')} cap=${summary.bfgCapMah ?? '—'}mAh` : '未检测到'}`,
  )

  lines.push('', `--- 寄存器明细 (${entries.filter((e) => e.ok).length}/${entries.length} 应答) ---`)
  for (const e of entries) {
    const mod = `0x${e.module.toString(16).padStart(2, '0')}`
    const idx = `0x${e.index.toString(16).padStart(2, '0')}`
    if (e.ok) {
      const hexOut = e.maskRawHex ? '[masked]' : e.rawHex
      lines.push(`[${mod}:${idx}] OK (${e.elapsedMs}ms) hex=${hexOut} => ${e.decoded}`)
    } else {
      lines.push(`[${mod}:${idx}] ${e.reason?.toUpperCase() ?? 'ERR'} (${e.elapsedMs}ms) ${e.label}`)
    }
  }

  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* 只读 0x07 隐藏寄存器扫描 & 99% 实时充电监测                          */
/* ------------------------------------------------------------------ */

export const BMS_HIDDEN_SCAN_INDICES: readonly number[] = [
  0x1a, 0x1c, 0x1d, 0x1e, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x33, 0x39,
  0x3a, 0x3c, 0x3d, 0x3e, 0x3f, 0x40, 0x41, 0x42, 0x50, 0x51, 0x58, 0x59, 0x60, 0x61, 0x70, 0x71,
  0x80, 0x81, 0x8a, 0x90, 0xa0, 0xb0, 0xc0, 0xd0, 0xe0, 0xf0,
]

const CELL_BANK_HEADS = new Set<number>([0x40, 0x41, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0, 0xd0])

export async function scanBmsRegisters(
  prober: RegisterProber,
  module = 0x07,
  meta: DiagMeta = {},
  hooks: BmsScanHooks = {},
): Promise<BmsScanReport> {
  const paceMs = hooks.paceMs ?? 40
  const timeoutMs = hooks.timeoutMs ?? 750
  const queue = [...BMS_HIDDEN_SCAN_INDICES]
  const seen = new Set<number>(queue)
  const hits: BmsScanHit[] = []
  let probedCount = 0
  let total = queue.length
  let aborted = false
  let abortedDisconnected = false

  hooks.onLog?.(
    `[bms-scan] 开始只读扫描模块 0x${module.toString(16).padStart(2, '0')} 隐藏寄存器（零写入）…`,
    'info',
  )

  while (queue.length > 0) {
    if (hooks.shouldStop?.()) {
      aborted = true
      hooks.onLog?.('[bms-scan] 已手动停止隐藏寄存器扫描', 'warn')
      break
    }

    const idx = queue.shift()!
    const hexIdx = idx.toString(16).padStart(2, '0')
    hooks.onProgress?.(
      probedCount,
      total,
      `0x${module.toString(16).padStart(2, '0')}:0x${hexIdx}`,
    )

    const res = await prober(module, idx, 2, timeoutMs)
    probedCount++

    if (res.reason === 'disconnected') {
      abortedDisconnected = true
      hooks.onLog?.('[bms-scan] 蓝牙连接已断开，停止扫描', 'warn')
      break
    }

    if (res.ok && res.data) {
      const b0 = res.data[0]! & 0xff
      const b1 = (res.data[1] ?? 0) & 0xff
      const u16 = readUintLE(res.data) ?? 0
      const i16 = readInt16LE(res.data) ?? 0
      const looksLikeCellMv = u16 >= 1500 && u16 <= 4500
      const looksLikeTemp = isPlausibleDualTemp(res.data)

      const noteParts: string[] = []
      if (looksLikeCellMv) noteParts.push(`疑似电芯电压 ${(u16 / 1000).toFixed(3)}V`)
      if (looksLikeTemp) noteParts.push(`疑似双温 ${b0 - 20}℃/${b1 - 20}℃`)
      const note = noteParts.join(' · ')

      const hit: BmsScanHit = {
        index: idx,
        length: res.data.length,
        rawHex: toHex(res.data),
        u16,
        i16,
        bytes: [b0, b1],
        looksLikeCellMv,
        looksLikeTemp,
        note,
        elapsedMs: res.elapsedMs,
      }
      hits.push(hit)
      hooks.onLog?.(
        `[bms-scan] 命中 0x${module.toString(16).padStart(2, '0')}:0x${hexIdx} hex=${hit.rawHex} u16=${u16}${note ? ` [${note}]` : ''}`,
        'ok',
      )

      if (looksLikeCellMv && CELL_BANK_HEADS.has(idx)) {
        const extra: number[] = []
        for (let next = idx + 1; next <= idx + 15; next++) {
          if (!seen.has(next)) {
            seen.add(next)
            extra.push(next)
          }
        }
        if (extra.length > 0) {
          queue.unshift(...extra)
          total += extra.length
          hooks.onLog?.(
            `[bms-scan] 0x${hexIdx} 疑似电芯组首地址，自动展开扫描 ${extra.length} 个相邻索引…`,
            'info',
          )
        }
      }
    }

    if (queue.length > 0 && paceMs > 0) {
      await sleepMs(paceMs)
    }
  }

  hooks.onProgress?.(
    probedCount,
    probedCount,
    abortedDisconnected ? '扫描因断连中断' : aborted ? '扫描已停止' : '扫描完成',
  )
  hooks.onLog?.(
    `[bms-scan] 扫描完成：命中 ${hits.length} / 探测 ${probedCount} 项`,
    hits.length > 0 ? 'ok' : 'info',
  )

  return {
    timestamp: new Date().toISOString(),
    module,
    meta,
    probedCount,
    hits,
    aborted,
    abortedDisconnected,
  }
}

export function formatBmsScanReportText(report: BmsScanReport): string {
  const modHex = `0x${report.module.toString(16).padStart(2, '0')}`
  const lines: string[] = [
    `=== NinebotDebug-web ${modHex} 隐藏寄存器只读扫描报告 ===`,
    `时间: ${report.timestamp}`,
    `应用版本: ${report.meta.appVersion ?? 'unknown'}`,
    `SN: ${maskSerial(report.meta.serial)}`,
    `统计: 命中 ${report.hits.length} / 扫描 ${report.probedCount} 项${
      report.abortedDisconnected ? ' (因断连中断)' : report.aborted ? ' (手动停止)' : ''
    }`,
    '',
  ]

  if (report.hits.length === 0) {
    lines.push('(本次未发现有应答的隐藏寄存器)')
    return lines.join('\n')
  }

  for (const h of report.hits) {
    const idxHex = `0x${h.index.toString(16).padStart(2, '0')}`
    const tags: string[] = []
    if (h.looksLikeCellMv) tags.push(`[疑似电芯电压 ${(h.u16 / 1000).toFixed(3)}V]`)
    if (h.looksLikeTemp) tags.push(`[疑似双温 ${h.bytes[0] - 20}℃/${h.bytes[1] - 20}℃]`)
    lines.push(
      `[${modHex}:${idxHex}] hex=${h.rawHex} u16=${h.u16} i16=${h.i16}${
        tags.length > 0 ? ` ${tags.join(' ')}` : ''
      }`,
    )
  }

  return lines.join('\n')
}

export async function readChargingSample(
  prober: RegisterProber,
  bmsModule = 0x07,
  timeoutMs = 900,
  paceMs = 30,
): Promise<ChargeSample> {
  const now = new Date()
  const sample: ChargeSample = {
    timestamp: now.toISOString(),
    timeLabel: now.toTimeString().slice(0, 8),
    bmsModule,
    disSoc: null,
    bmsSoc: null,
    disVoltV: null,
    bmsVoltV: null,
    bmsCurrentA: null,
    bmsRemMah: null,
    bmsFullMah: null,
    disTimeFullMin: null,
    bmsTempC: null,
    disconnected: false,
  }

  const readOne = async (mod: number, idx: number): Promise<Uint8Array | null> => {
    const res = await prober(mod, idx, 2, timeoutMs)
    if (res.reason === 'disconnected') {
      sample.disconnected = true
      return null
    }
    if (paceMs > 0) await sleepMs(paceMs)
    return res.ok && res.data ? res.data : null
  }

  const dSoc = await readOne(0x01, 0xb5)
  if (sample.disconnected) return sample
  const dSocV = readUintLE(dSoc)
  if (dSocV !== null && dSocV <= 100) sample.disSoc = dSocV

  const dVolt = await readOne(0x01, 0x33)
  if (sample.disconnected) return sample
  const dVoltRaw = readUintLE(dVolt)
  if (dVoltRaw !== null && dVoltRaw * 0.01 >= 20 && dVoltRaw * 0.01 <= 100) {
    sample.disVoltV = dVoltRaw * 0.01
  }

  const dTime = await readOne(0x01, 0x39)
  if (sample.disconnected) return sample
  const dTimeRaw = readUintLE(dTime)
  if (dTimeRaw !== null && dTimeRaw !== 0xffff) {
    sample.disTimeFullMin = dTimeRaw
  }

  const bSoc = await readOne(bmsModule, 0x32)
  if (sample.disconnected) return sample
  const bSocV = readUintLE(bSoc)
  if (bSocV !== null && bSocV <= 100) sample.bmsSoc = bSocV

  const bVolt = await readOne(bmsModule, 0x34)
  if (sample.disconnected) return sample
  const bVoltRaw = readUintLE(bVolt)
  if (bVoltRaw !== null && bVoltRaw * 0.01 >= 20 && bVoltRaw * 0.01 <= 100) {
    sample.bmsVoltV = bVoltRaw * 0.01
  }

  const bCurr = await readOne(bmsModule, 0x33)
  if (sample.disconnected) return sample
  const bCurrRaw = readInt16LE(bCurr)
  if (bCurrRaw !== null) sample.bmsCurrentA = bCurrRaw * 0.01

  const bRem = await readOne(bmsModule, 0x31)
  if (sample.disconnected) return sample
  const bRemRaw = readUintLE(bRem)

  const bFull = await readOne(bmsModule, 0x19)
  if (sample.disconnected) return sample
  const bFullRaw = readUintLE(bFull)
  sample.bmsFullMah = normalizeCapacityMah(bFullRaw)
  sample.bmsRemMah = normalizeRemainingCapacityMah(bRemRaw, bFullRaw, null)

  const bTemp = await readOne(bmsModule, bmsModule === 0x07 ? 0x36 : 0x35)
  if (sample.disconnected) return sample
  if (bTemp && isPlausibleDualTemp(bTemp)) {
    sample.bmsTempC = [(bTemp[0]! & 0xff) - 20, (bTemp[1]! & 0xff) - 20]
  }

  return sample
}

export function formatChargeLogText(samples: ChargeSample[], meta: DiagMeta = {}): string {
  const mod = samples[0]?.bmsModule ?? 0x07
  const lines: string[] = [
    '=== NinebotDebug-web 99% 实时充电监测记录 (只读) ===',
    `导出时间: ${new Date().toISOString()}`,
    `应用版本: ${meta.appVersion ?? 'unknown'}`,
    `SN: ${maskSerial(meta.serial)}`,
    `BMS 模块: 0x${mod.toString(16).padStart(2, '0')} | 采样数: ${samples.length}`,
    '',
  ]

  if (samples.length === 0) {
    lines.push('(暂无采样数据)')
    return lines.join('\n')
  }

  for (const s of samples) {
    const bSocStr = s.bmsSoc !== null ? `${s.bmsSoc}%` : '—'
    const dSocStr = s.disSoc !== null ? `${s.disSoc}%` : '—'
    const bVStr = s.bmsVoltV !== null ? `${s.bmsVoltV.toFixed(2)}V` : '—'
    const dVStr = s.disVoltV !== null ? `${s.disVoltV.toFixed(2)}V` : '—'
    const cStr = s.bmsCurrentA !== null ? `${s.bmsCurrentA.toFixed(2)}A` : '—'
    const capStr = `${s.bmsRemMah ?? '—'}/${s.bmsFullMah ?? '—'}mAh`
    const fullStr = s.disTimeFullMin !== null ? `${s.disTimeFullMin}min` : '未充电/—'
    const tStr = s.bmsTempC ? `${s.bmsTempC[0]}/${s.bmsTempC[1]}℃` : '—'
    lines.push(
      `${s.timeLabel} | SOC ${bSocStr}/${dSocStr} | 总压 ${bVStr}/${dVStr} | 电流 ${cStr} | 容量 ${capStr} | 预计充满 ${fullStr} | 温度 ${tStr}${
        s.disconnected ? ' [断连]' : ''
      }`,
    )
  }

  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* 体检历史存档 & 趋势对比（不保存任何真实序列号）                      */
/* ------------------------------------------------------------------ */

const DIAG_HISTORY_KEY = 'diagHistory'
const MAX_DIAG_HISTORY = 30

export interface DiagHistoryEntry {
  id: string
  timestamp: string
  odoKm: number | null
  disSoc: number | null
  bmsSoc: number | null
  bmsFullMah: number | null
  bmsRemMah: number | null
  bmsVoltageV: number | null
  bmsSoh: number | null
  bmsCycles: number | null
  cellCount: number
  cellMinMv: number | null
  cellMaxMv: number | null
  cellDeltaMv: number | null
  minCellIndex: number | null
}

export interface DiagHistoryDiff {
  deltaKm: number | null
  deltaFullMah: number | null
  deltaSpreadMv: number | null
  deltaCycles: number | null
  deltaRemMah: number | null
}

export function extractDiagOdoKm(entries: DiagEntry[]): number | null {
  const odo = entries.find((e) => e.ok && e.module === 0x01 && e.index === 0xb7 && e.rawBytes)
  const raw = readUintLE(odo?.rawBytes)
  if (raw === null || raw < 0) return null
  return Math.round(raw) / 1000
}

export function loadDiagHistory(): DiagHistoryEntry[] {
  const list = loadJson<DiagHistoryEntry[]>(DIAG_HISTORY_KEY, [])
  return Array.isArray(list) ? list.slice(0, MAX_DIAG_HISTORY) : []
}

export function clearDiagHistory(): void {
  saveJson(DIAG_HISTORY_KEY, [])
}

export function recordDiagHistory(report: BatteryDiagReport): DiagHistoryEntry[] {
  const s = report.summary
  let minCellIndex: number | null = null
  if (s.bmsCellsMv.length > 0 && s.cellMinMv !== null) {
    const idx = s.bmsCellsMv.indexOf(s.cellMinMv)
    if (idx >= 0) minCellIndex = idx + 1
  }
  const entry: DiagHistoryEntry = {
    id: `${report.timestamp}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: report.timestamp,
    odoKm: extractDiagOdoKm(report.entries),
    disSoc: s.disSoc,
    bmsSoc: s.bmsSoc,
    bmsFullMah: s.bmsFullMah,
    bmsRemMah: s.bmsRemMah,
    bmsVoltageV: s.bmsVoltageV !== null ? Math.round(s.bmsVoltageV * 100) / 100 : null,
    bmsSoh: s.bmsSoh,
    bmsCycles: s.bmsCycles,
    cellCount: s.bmsCellsMv.length,
    cellMinMv: s.cellMinMv,
    cellMaxMv: s.cellMaxMv,
    cellDeltaMv: s.cellDeltaMv,
    minCellIndex,
  }
  const prev = loadDiagHistory()
  const next = [entry, ...prev].slice(0, MAX_DIAG_HISTORY)
  saveJson(DIAG_HISTORY_KEY, next)
  return next
}

export function diffDiagHistory(curr: DiagHistoryEntry, prev: DiagHistoryEntry): DiagHistoryDiff {
  const deltaKm =
    curr.odoKm !== null && prev.odoKm !== null
      ? Math.round((curr.odoKm - prev.odoKm) * 100) / 100
      : null
  const deltaFullMah =
    curr.bmsFullMah !== null && prev.bmsFullMah !== null
      ? curr.bmsFullMah - prev.bmsFullMah
      : null
  const deltaSpreadMv =
    curr.cellDeltaMv !== null && prev.cellDeltaMv !== null
      ? curr.cellDeltaMv - prev.cellDeltaMv
      : null
  const deltaCycles =
    curr.bmsCycles !== null && prev.bmsCycles !== null ? curr.bmsCycles - prev.bmsCycles : null
  const deltaRemMah =
    curr.bmsRemMah !== null && prev.bmsRemMah !== null ? curr.bmsRemMah - prev.bmsRemMah : null
  return { deltaKm, deltaFullMah, deltaSpreadMv, deltaCycles, deltaRemMah }
}


