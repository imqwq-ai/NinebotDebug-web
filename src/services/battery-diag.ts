/**
 * A35+ / 锂电多模块只读全景诊断服务
 *
 * 严格只读（仅发送 0x01 读寄存器指令，绝不发送任何写入指令）。
 * 用于定位「4813 换原厂 4825 锂电后 App/车端容量打架」的真实数据源：
 *   - 仪表 DIS (0x01)
 *   - 原厂锂电 BMS1 (0x22，若全无应答则兜底探测旧版 0x07)
 *   - BFG 铅酸计量板 (0x10，先探 0x00/0x02，存在才继续读)
 *   - 中控 VCU (0x09) & 控制器 MCU (0x20)
 */

import { toHex } from '../core/bytes'
import { maskSerial } from '../data/sn-models'
import { decodeCapacity, disVoltageLabel, formatCapacity, nominalVoltage } from '../protocol/bfg'
import type { GattSummary, ProbeReadResult } from '../protocol/types'

export type DiagGroup = 'dis' | 'bms' | 'bfg' | 'vcu'

export interface DiagProbeDef {
  id: string
  group: DiagGroup
  module: number
  index: number
  length: number
  label: string
  decode: (data: Uint8Array) => string
}

export interface DiagEntry {
  id: string
  group: DiagGroup
  module: number
  index: number
  length: number
  label: string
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
  bmsDesignMahRaw: number | null
  bmsDesignMah: number | null
  bmsFullMahRaw: number | null
  bmsFullMah: number | null
  bmsRemMahRaw: number | null
  bmsRemMah: number | null
  bmsCycles: number | null
  bmsCurrentA: number | null
  disSoc: number | null
  disVoltageV: number | null
  disBusVoltageV: number | null
  disRemMah: number | null
  disEnergyWh: number | null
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

function formatBmsCapacity(data: Uint8Array): string {
  const raw = readUintLE(data)
  if (raw === null) return '—'
  if (raw >= 5000 && raw <= 150000) return `${raw} mAh (${(raw / 1000).toFixed(1)} Ah)`
  if (raw >= 500 && raw < 5000) {
    return `${raw} (${((raw * 10) / 1000).toFixed(1)} Ah @×10mAh)`
  }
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
    label: '仪表实时电压',
    decode: formatVoltage01,
  },
  {
    id: 'dis_volt_33',
    group: 'dis',
    module: 0x01,
    index: 0x33,
    length: 2,
    label: '总线/保护板电压',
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
    label: '仪表能量参数',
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

const buildBmsProbes = (module: number, prefix: string): DiagProbeDef[] => [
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
    id: `${prefix}_volt_1a`,
    group: 'bms',
    module,
    index: 0x1a,
    length: 2,
    label: 'BMS 电压 A',
    decode: formatVoltage01,
  },
  {
    id: `${prefix}_volt_34`,
    group: 'bms',
    module,
    index: 0x34,
    length: 2,
    label: 'BMS 总压 B',
    decode: formatVoltage01,
  },
  {
    id: `${prefix}_design_cap`,
    group: 'bms',
    module,
    index: 0x18,
    length: 2,
    label: 'BMS 设计容量',
    decode: formatBmsCapacity,
  },
  {
    id: `${prefix}_full_cap`,
    group: 'bms',
    module,
    index: 0x19,
    length: 2,
    label: 'BMS 满充容量',
    decode: formatBmsCapacity,
  },
  {
    id: `${prefix}_rem_cap`,
    group: 'bms',
    module,
    index: 0x31,
    length: 2,
    label: 'BMS 剩余容量',
    decode: formatBmsCapacity,
  },
  {
    id: `${prefix}_cycles`,
    group: 'bms',
    module,
    index: 0x1b,
    length: 2,
    label: 'BMS 循环次数',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v} 次`
    },
  },
]

export const BMS22_PROBES: DiagProbeDef[] = [
  ...buildBmsProbes(0x22, 'bms22'),
  {
    id: 'bms22_chg_cnt',
    group: 'bms',
    module: 0x22,
    index: 0x1c,
    length: 2,
    label: 'BMS 充电次数/容量槽',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v}`
    },
  },
  {
    id: 'bms22_current',
    group: 'bms',
    module: 0x22,
    index: 0x33,
    length: 2,
    label: 'BMS 实时电流',
    decode: (d) => {
      const v = readInt16LE(d)
      return v === null ? '—' : `${(v * 0.01).toFixed(2)} A`
    },
  },
  {
    id: 'bms22_temp',
    group: 'bms',
    module: 0x22,
    index: 0x35,
    length: 2,
    label: 'BMS 温度',
    decode: formatBmsTemp,
  },
  {
    id: 'bms22_soh',
    group: 'bms',
    module: 0x22,
    index: 0x36,
    length: 2,
    label: 'BMS 健康度 SOH',
    decode: (d) => {
      const v = readUintLE(d)
      return v === null ? '—' : `${v}%`
    },
  },
  {
    id: 'bms22_status',
    group: 'bms',
    module: 0x22,
    index: 0x30,
    length: 2,
    label: 'BMS 状态标志',
    decode: formatHexAndU16,
  },
  {
    id: 'bms22_ver',
    group: 'bms',
    module: 0x22,
    index: 0x17,
    length: 2,
    label: 'BMS 固件版本',
    decode: formatHexAndU16,
  },
  {
    id: 'bms22_sn',
    group: 'bms',
    module: 0x22,
    index: 0x10,
    length: 14,
    label: 'BMS 序列号',
    decode: (d) => {
      const sn = decodeAscii(d)
      return sn ? maskSerial(sn) : `0x${toHex(d)}`
    },
  },
]

export const BMS07_FALLBACK_PROBES: DiagProbeDef[] = buildBmsProbes(0x07, 'bms07')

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

export const VCU_MCU_PROBES: DiagProbeDef[] = [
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
    id: 'vcu_probe_10',
    group: 'vcu',
    module: 0x09,
    index: 0x10,
    length: 2,
    label: '中控信息探测 (VCU)',
    decode: formatHexAndU16,
  },
  {
    id: 'mcu_probe_10',
    group: 'vcu',
    module: 0x20,
    index: 0x10,
    length: 2,
    label: '控制器探测 (MCU)',
    decode: formatHexAndU16,
  },
]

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
  const paceMs = hooks.paceMs ?? 60
  const timeoutMs = hooks.timeoutMs ?? 1200
  const entries: DiagEntry[] = []
  let abortedDisconnected = false

  let done = 0
  let total =
    DIS_PROBES.length + BMS22_PROBES.length + BFG_HEAD_PROBES.length + VCU_MCU_PROBES.length

  const probeList = async (defs: DiagProbeDef[]): Promise<boolean> => {
    for (const def of defs) {
      hooks.onProgress?.(done, total, `0x${def.module.toString(16).padStart(2, '0')}:0x${def.index.toString(16).padStart(2, '0')} ${def.label}`)
      const res = await prober(def.module, def.index, def.length, timeoutMs)
      done++
      const rawBytes = res.ok && res.data ? res.data : null
      const entry: DiagEntry = {
        id: def.id,
        group: def.group,
        module: def.module,
        index: def.index,
        length: def.length,
        label: def.label,
        ok: res.ok,
        reason: res.reason,
        error: res.error,
        elapsedMs: res.elapsedMs,
        rawHex: rawBytes ? toHex(rawBytes) : '',
        rawBytes,
        decoded: rawBytes ? def.decode(rawBytes) : res.reason === 'timeout' ? '无应答 (超时)' : `失败 (${res.error ?? 'error'})`,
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
        return false
      }
      await sleepMs(paceMs)
    }
    return true
  }

  hooks.onLog?.('开始只读全景电池诊断（不写入任何参数）…', 'info')

  // 1. 仪表 DIS (0x01)
  if (await probeList(DIS_PROBES)) {
    // 2. 原厂锂电 BMS1 (0x22)
    if (await probeList(BMS22_PROBES)) {
      const bms22Hits = entries.filter((e) => e.module === 0x22 && e.ok).length
      // 若 0x22 完全不应答，兜底探测旧版 0x07
      if (bms22Hits === 0) {
        total += BMS07_FALLBACK_PROBES.length
        hooks.onLog?.('[diag] BMS 0x22 无应答，兜底探测旧版模块 0x07…', 'info')
        await probeList(BMS07_FALLBACK_PROBES)
      }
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

  // 4. 中控 VCU (0x09) & 控制器 MCU (0x20)
  if (!abortedDisconnected) {
    await probeList(VCU_MCU_PROBES)
  }

  hooks.onProgress?.(total, total, abortedDisconnected ? '扫描因断连中断' : '诊断完成')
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
  const findOk = (module: number, index: number): DiagEntry | undefined =>
    entries.find((e) => e.ok && e.module === module && e.index === index && e.rawBytes)

  const valOf = (module: number, index: number): number | null =>
    readUintLE(findOk(module, index)?.rawBytes)

  // 确定有效 BMS 模块（优先 0x22，其次 0x07）
  const bms22Hits = entries.filter((e) => e.ok && e.module === 0x22).length
  const bms07Hits = entries.filter((e) => e.ok && e.module === 0x07).length
  const bmsModule = bms22Hits > 0 ? 0x22 : bms07Hits > 0 ? 0x07 : null

  const bmsSocRaw = bmsModule ? valOf(bmsModule, 0x32) : null
  const bmsSoc = bmsSocRaw !== null && bmsSocRaw <= 100 ? bmsSocRaw : null

  const bmsV1a = bmsModule ? valOf(bmsModule, 0x1a) : null
  const bmsV34 = bmsModule ? valOf(bmsModule, 0x34) : null
  const v1a = bmsV1a !== null ? bmsV1a * 0.01 : null
  const v34 = bmsV34 !== null ? bmsV34 * 0.01 : null
  const bmsVoltageV =
    v1a !== null && v1a >= 20 && v1a <= 100
      ? v1a
      : v34 !== null && v34 >= 20 && v34 <= 100
        ? v34
        : null

  const bmsDesignMahRaw = bmsModule ? valOf(bmsModule, 0x18) : null
  const bmsFullMahRaw = bmsModule ? valOf(bmsModule, 0x19) : null
  const bmsRemMahRaw = bmsModule ? valOf(bmsModule, 0x31) : null
  const bmsDesignMah = normalizeCapacityMah(bmsDesignMahRaw)
  const bmsFullMah = normalizeCapacityMah(bmsFullMahRaw)
  const bmsRemMah = normalizeCapacityMah(bmsRemMahRaw)
  const bmsCycles = bmsModule ? valOf(bmsModule, 0x1b) : null

  const bmsCurrEntry = bmsModule ? findOk(bmsModule, 0x33) : undefined
  const bmsCurrRaw = bmsCurrEntry ? readInt16LE(bmsCurrEntry.rawBytes) : null
  const bmsCurrentA = bmsCurrRaw !== null ? bmsCurrRaw * 0.01 : null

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
    bmsDesignMahRaw,
    bmsDesignMah,
    bmsFullMahRaw,
    bmsFullMah,
    bmsRemMahRaw,
    bmsRemMah,
    bmsCycles,
    bmsCurrentA,
    disSoc,
    disVoltageV,
    disBusVoltageV,
    disRemMah,
    disEnergyWh,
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
    if (bmsVoltageV !== null) parts.push(`${bmsVoltageV.toFixed(2)}V`)
    if (bmsDesignMah !== null) parts.push(`设计 ${(bmsDesignMah / 1000).toFixed(1)}Ah`)
    if (bmsFullMah !== null) parts.push(`满充 ${(bmsFullMah / 1000).toFixed(1)}Ah`)
    if (bmsCycles !== null) parts.push(`循环 ${bmsCycles} 次`)
    findings.push({
      level: 'ok',
      title: '已读到原厂锂电 BMS 遥测',
      detail: parts.join(' · '),
    })
  } else {
    findings.push({
      level: 'warn',
      title: 'BMS (0x22 / 0x07) 未直接应答',
      detail:
        '车辆未通过蓝牙透传 BMS 寄存器，可能仅由中控/仪表汇总，或需在整车完全上电就绪后重试（也可在调试台对 0x09 / 0x22 做单点读取）。',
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

  // 5. 电压对比
  const disV = disVoltageV ?? disBusVoltageV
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
    `电压对比: BMS=${summary.bmsVoltageV !== null ? `${summary.bmsVoltageV.toFixed(2)}V` : '—'} | 仪表B1=${summary.disVoltageV !== null ? `${summary.disVoltageV.toFixed(2)}V` : '—'} | 仪表33=${summary.disBusVoltageV !== null ? `${summary.disBusVoltageV.toFixed(2)}V` : '—'}`,
  )
  lines.push(
    `容量对比: BMS设计=${summary.bmsDesignMah !== null ? `${summary.bmsDesignMah}mAh` : '—'} | BMS满充=${summary.bmsFullMah !== null ? `${summary.bmsFullMah}mAh` : '—'} | 仪表剩余0x44=${summary.disRemMah !== null ? `${summary.disRemMah}mAh` : '—'} | 仪表反推满容=${summary.disInferredFullMah !== null ? `${summary.disInferredFullMah}mAh` : '—'}`,
  )
  lines.push(
    `续航/能量: 仪表剩余=${summary.disLeftKm !== null ? `${summary.disLeftKm.toFixed(1)}km` : '—'} | 预估raw=${summary.disEstRaw ?? '—'} | 能量0x1E=${summary.disEnergyWh !== null ? `${summary.disEnergyWh}Wh` : '—'}`,
  )
  lines.push(
    `BFG (0x10): ${summary.bfgPresent ? `存在 profile=0x${(summary.bfgProfile ?? 0).toString(16).padStart(2, '0')} cap=${summary.bfgCapMah ?? '—'}mAh` : '未检测到'}`,
  )

  lines.push('', `--- 寄存器明细 (${entries.filter((e) => e.ok).length}/${entries.length} 应答) ---`)
  for (const e of entries) {
    const mod = `0x${e.module.toString(16).padStart(2, '0')}`
    const idx = `0x${e.index.toString(16).padStart(2, '0')}`
    if (e.ok) {
      lines.push(`[${mod}:${idx}] OK (${e.elapsedMs}ms) hex=${e.rawHex} => ${e.decoded}`)
    } else {
      lines.push(`[${mod}:${idx}] ${e.reason?.toUpperCase() ?? 'ERR'} (${e.elapsedMs}ms) ${e.label}`)
    }
  }

  return lines.join('\n')
}
