/**
 * 极客真实续航引擎（纯只读计算 + 本机参数持久化）
 *
 * 目标：替代九号仪表/App 按铭牌 1200Wh (25Ah) 估算的「快乐表」，
 * 基于 BMS 真实剩余 mAh（或自定义实际满充容量）、实测能耗 Ah/km、保底电量余量
 * 与低温折减系数，动态给出「保底真续航」与「极限续航」。
 */

import { loadJson, saveJson } from './storage'

const RANGE_CFG_KEY = 'geekRangeCfg'

export interface GeekRangeConfig {
  /** 实测电耗 (Ah/km)，A35+ 解速 30+km/h 实测基准 = 0.441 */
  consumptionAhPerKm: number
  /** 是否在有效行程归档时按 0.7/0.3 平滑自学习能耗 */
  autoLearnConsumption: boolean
  /** 保底余量百分比（0 / 5 / 10 / 15 / 20），低于此值不计入安全续航 */
  reservePct: number
  /** 是否覆盖 BMS 满充容量 (FCC) */
  useCustomFullMah: boolean
  /** 自定义真实满充容量 (mAh)，例如 A35+ 换 4825 实测 ~17800 */
  customFullMah: number
  /** 标称运行平均电压 (V)，用于换算 Wh/km */
  nominalVoltageV: number
}

export interface ConsumptionPreset {
  id: string
  label: string
  ahPerKm: number
  desc: string
}

export const CONSUMPTION_PRESETS: ConsumptionPreset[] = [
  { id: 'gb25', label: '新国标 25km/h', ahPerKm: 0.33, desc: '~16 Wh/km 平路经济' },
  { id: 'a35_unlock', label: 'A35+ 解速实测', ahPerKm: 0.441, desc: '~21.5 Wh/km 30+巡航' },
  { id: 'sport', label: '高速满把/低温', ahPerKm: 0.55, desc: '~27 Wh/km 激进或冬季' },
]

export const DEFAULT_RANGE_CONFIG: GeekRangeConfig = {
  consumptionAhPerKm: 0.441,
  autoLearnConsumption: true,
  reservePct: 10,
  useCustomFullMah: false,
  customFullMah: 17800,
  nominalVoltageV: 48.8,
}

export interface TrueRangeInput {
  remMah: number | null
  bmsFullMah: number | null
  soc: number | null
  officialRangeKm: number | null
  preciseRangeKm?: number | null
  tempC?: number | null
}

export interface TrueRangeEstimate {
  effectiveFullMah: number
  effectiveRemMah: number | null
  reserveMah: number
  safeRemMah: number | null
  trueSocPct: number | null
  coldDeratingPct: number
  usableFactor: number
  trueRangeKm: number | null
  safeRangeKm: number | null
  fullTrueRangeKm: number
  fullSafeRangeKm: number
  optimismPct: number | null
  whPerKm: number
  officialRangeKm: number | null
  preciseRangeKm: number | null
}

const round1 = (v: number): number => Math.round(v * 10) / 10
const round3 = (v: number): number => Math.round(v * 1000) / 1000
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v))

export function clampRangeConfig(cfg: Partial<GeekRangeConfig>): GeekRangeConfig {
  const consumptionRaw = Number(cfg.consumptionAhPerKm)
  const reserveRaw = Number(cfg.reservePct)
  const customMahRaw = Number(cfg.customFullMah)
  const voltRaw = Number(cfg.nominalVoltageV)
  return {
    consumptionAhPerKm: Number.isFinite(consumptionRaw)
      ? round3(clamp(consumptionRaw, 0.15, 1.5))
      : DEFAULT_RANGE_CONFIG.consumptionAhPerKm,
    autoLearnConsumption:
      typeof cfg.autoLearnConsumption === 'boolean'
        ? cfg.autoLearnConsumption
        : DEFAULT_RANGE_CONFIG.autoLearnConsumption,
    reservePct: Number.isFinite(reserveRaw)
      ? clamp(Math.round(reserveRaw), 0, 30)
      : DEFAULT_RANGE_CONFIG.reservePct,
    useCustomFullMah:
      typeof cfg.useCustomFullMah === 'boolean'
        ? cfg.useCustomFullMah
        : DEFAULT_RANGE_CONFIG.useCustomFullMah,
    customFullMah: Number.isFinite(customMahRaw)
      ? Math.round(clamp(customMahRaw, 5000, 80000))
      : DEFAULT_RANGE_CONFIG.customFullMah,
    nominalVoltageV: Number.isFinite(voltRaw)
      ? round1(clamp(voltRaw, 24, 96))
      : DEFAULT_RANGE_CONFIG.nominalVoltageV,
  }
}

export function loadGeekRangeConfig(): GeekRangeConfig {
  const raw = loadJson<Partial<GeekRangeConfig>>(RANGE_CFG_KEY, {})
  return clampRangeConfig(raw)
}

export function saveGeekRangeConfig(cfg: Partial<GeekRangeConfig>): GeekRangeConfig {
  const next = clampRangeConfig(cfg)
  saveJson(RANGE_CFG_KEY, next)
  return next
}

export function estimateTrueRange(
  input: TrueRangeInput,
  rawCfg: GeekRangeConfig = DEFAULT_RANGE_CONFIG,
): TrueRangeEstimate {
  const cfg = clampRangeConfig(rawCfg)
  const effectiveFullMah = cfg.useCustomFullMah
    ? cfg.customFullMah
    : input.bmsFullMah !== null && input.bmsFullMah > 0
      ? input.bmsFullMah
      : cfg.customFullMah

  const effectiveRemMah =
    input.remMah !== null && input.remMah >= 0
      ? input.remMah
      : input.soc !== null && input.soc >= 0
        ? Math.round((effectiveFullMah * Math.min(100, input.soc)) / 100)
        : null

  let coldDeratingPct = 0
  if (input.tempC !== null && input.tempC !== undefined && Number.isFinite(input.tempC) && input.tempC < 12) {
    coldDeratingPct = Math.min(20, Math.max(0, Math.round((12 - input.tempC) * 1.2)))
  }
  const usableFactor = 1 - coldDeratingPct / 100

  const reserveMah = Math.round((effectiveFullMah * cfg.reservePct) / 100)
  const safeRemMah = effectiveRemMah !== null ? Math.max(0, effectiveRemMah - reserveMah) : null

  const trueRangeKm =
    effectiveRemMah !== null
      ? round1(((effectiveRemMah / 1000) * usableFactor) / cfg.consumptionAhPerKm)
      : null
  const safeRangeKm =
    safeRemMah !== null
      ? round1(((safeRemMah / 1000) * usableFactor) / cfg.consumptionAhPerKm)
      : null

  const fullTrueRangeKm = round1(((effectiveFullMah / 1000) * usableFactor) / cfg.consumptionAhPerKm)
  const fullSafeRangeKm = round1(
    (((Math.max(0, effectiveFullMah - reserveMah)) / 1000) * usableFactor) / cfg.consumptionAhPerKm,
  )

  const trueSocPct =
    effectiveRemMah !== null && effectiveFullMah > 0
      ? Math.min(100, Math.max(0, Math.round((effectiveRemMah * 100) / effectiveFullMah)))
      : input.soc

  let optimismPct: number | null = null
  if (input.officialRangeKm !== null && input.officialRangeKm >= 0 && safeRangeKm !== null) {
    if (safeRangeKm >= 1) {
      optimismPct = Math.round(((input.officialRangeKm - safeRangeKm) / safeRangeKm) * 100)
    } else if (input.officialRangeKm > 0) {
      optimismPct = null
    } else {
      optimismPct = 0
    }
  }

  return {
    effectiveFullMah,
    effectiveRemMah,
    reserveMah,
    safeRemMah,
    trueSocPct,
    coldDeratingPct,
    usableFactor,
    trueRangeKm,
    safeRangeKm,
    fullTrueRangeKm,
    fullSafeRangeKm,
    optimismPct,
    whPerKm: round1(cfg.consumptionAhPerKm * cfg.nominalVoltageV),
    officialRangeKm: input.officialRangeKm,
    preciseRangeKm: input.preciseRangeKm ?? null,
  }
}

export interface LearnedConsumptionResult {
  updated: boolean
  nextAhPerKm: number
  tripAhPerKm: number | null
}

/**
 * 依据实跑行程平滑更新能耗（70% 历史基准 + 30% 本次实测）。
 * 过滤掉过短 (<0.8km) 或耗电过小 (<250mAh) 或异常离群的记录。
 */
export function blendLearnedConsumption(
  currentAhPerKm: number,
  tripDistanceKm: number,
  tripUsedMah: number,
): LearnedConsumptionResult {
  const safeCurr = Number.isFinite(currentAhPerKm)
    ? clamp(currentAhPerKm, 0.15, 1.5)
    : DEFAULT_RANGE_CONFIG.consumptionAhPerKm
  if (!Number.isFinite(tripDistanceKm) || !Number.isFinite(tripUsedMah)) {
    return { updated: false, nextAhPerKm: round3(safeCurr), tripAhPerKm: null }
  }
  if (tripDistanceKm < 0.8 || tripUsedMah < 250) {
    return { updated: false, nextAhPerKm: round3(safeCurr), tripAhPerKm: null }
  }
  const tripAhPerKm = (tripUsedMah / 1000) / tripDistanceKm
  if (tripAhPerKm < 0.15 || tripAhPerKm > 1.5) {
    return { updated: false, nextAhPerKm: round3(safeCurr), tripAhPerKm: round3(tripAhPerKm) }
  }
  const next = round3(0.7 * safeCurr + 0.3 * tripAhPerKm)
  return { updated: true, nextAhPerKm: next, tripAhPerKm: round3(tripAhPerKm) }
}
