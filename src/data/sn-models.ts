/**
 * 通过 SN 前缀识别车型
 *
 * 前缀来自上游实现的车型映射表（AUTO_PROFILE）：
 *   0WDA → 未测试固件, 4LDA/4LDB → MZ3 30, 2PDE → MZ MIX 25,
 *   0KDK → F2z 110 MAX, 1RDA/1RDF → Mmax2 110P
 * 命中后自动切到对应车型的固件方案，并显示车型名。
 */

import { modelById, type ModelInfo } from './models'

export interface SnMatch {
  /** 前缀（4 位） */
  prefix: string
  /** 对应车型 id（没有对应固件时为 null） */
  modelId: string | null
  /** 展示名（可比固件方案名更口语化） */
  displayName: string
  /** 备注 */
  note?: string
}

/** 前缀表：越靠前越优先（这里都是互斥 4 位前缀） */
const PREFIX_TABLE: SnMatch[] = [
  { prefix: '0WDA', modelId: 'dis', displayName: 'MzMIX 2024' },
  { prefix: '2PDE', modelId: 'mzmix25', displayName: 'MzMIX 2025' },
  { prefix: '2PDA', modelId: null, displayName: 'MzMAX 2025 / MMAX2 110P' },
  { prefix: '2PDD', modelId: null, displayName: 'Mz110' },
  { prefix: '2VDA', modelId: null, displayName: 'MMAX110 Mk2' },
  { prefix: '1RDA', modelId: 'mmax2', displayName: 'MMAX2 110P' },
  { prefix: '1RDF', modelId: 'mmax2', displayName: 'MMAX2 110P EVA' },
  { prefix: 'N4DE', modelId: null, displayName: 'Dz110P' },
  { prefix: 'N4DI', modelId: null, displayName: 'Dz110P Mk2' },
  { prefix: '1PDB', modelId: null, displayName: 'Kz110' },
  { prefix: '0KDK', modelId: 'f2z', displayName: 'F2z110 MAX' },
  { prefix: '0MDA', modelId: null, displayName: 'Cz90' },
  { prefix: '26DA', modelId: null, displayName: 'Fz1 60' },
  { prefix: '36DB', modelId: null, displayName: 'Fz3 110' },
  { prefix: '36DC', modelId: null, displayName: 'Fz3 30' },
  { prefix: '3QDB', modelId: null, displayName: 'Fz5 110' },
  { prefix: '4LDA', modelId: 'mz3', displayName: 'Mz3 30' },
  { prefix: '4LDB', modelId: 'mz3', displayName: 'Mz3 30 闪骑' },
  { prefix: '2HDC', modelId: null, displayName: 'N3 70c' },
  { prefix: 'NADB', modelId: null, displayName: 'A35+' },
]

/** SN → 车型 */
export function detectModel(serial: string | null | undefined): SnMatch | null {
  if (!serial) return null
  const sn = serial.toUpperCase()
  return PREFIX_TABLE.find((row) => sn.startsWith(row.prefix)) ?? null
}

/** 展示用的车型名（识别不出来就回落到「未知车型」） */
export const modelLabel = (match: SnMatch | null): string =>
  match?.displayName ?? '未知车型'

/** SN 打码显示：2PDE******** */
export function maskSerial(serial: string | null | undefined): string {
  if (!serial) return '------'
  if (serial.length <= 8) return serial
  return `${serial.slice(0, 4)}****${serial.slice(-5)}`
}

/** 车型对应的固件方案信息（给 UI 显示） */
export function firmwareModelFor(match: SnMatch | null): ModelInfo | undefined {
  return match?.modelId ? modelById(match.modelId) : undefined
}
