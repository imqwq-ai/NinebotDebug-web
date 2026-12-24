/**
 * 充电曲线与库仑/能量积分分析（零依赖 SVG 坐标生成）
 *
 * 用于「充电验货」：通过实测 BMS 电流 (0x07:0x33) 与总压 (0x07:0x34 / 0x01:0x33)，
 * 计算梯形积分实充 mAh / Wh、峰值功率/电流与充电器健康提示，并生成 320x110 SVG 曲线。
 */

import type { ChargeSample } from './battery-diag'

export interface ChargePoint {
  timeMs: number
  timeLabel: string
  voltV: number | null
  currentA: number | null
  powerW: number | null
  remMah: number | null
  soc: number | null
}

export interface ChargeSessionAnalysis {
  points: ChargePoint[]
  sampleCount: number
  durationMin: number
  chargedMah: number
  chargedWh: number
  deltaRemMah: number | null
  peakCurrentA: number | null
  peakPowerW: number | null
  latestPowerW: number | null
  latestCurrentA: number | null
  latestVoltV: number | null
  chargerVerdict: string | null
  powerPoints: string
  powerAreaPoints: string
  voltPoints: string
  minPowerW: number
  maxPowerW: number
  minVoltV: number
  maxVoltV: number
  hasPowerCurve: boolean
  hasVoltCurve: boolean
}

const SVG_W = 320
const SVG_H = 110
const PAD_X = 6
const PAD_Y = 10
const MAX_INTEGRATE_GAP_SEC = 45

const round1 = (v: number): number => Math.round(v * 10) / 10
const round2 = (v: number): number => Math.round(v * 100) / 100

function classifyCharger(peakCurrentA: number | null): string | null {
  if (peakCurrentA === null || peakCurrentA < 0.2) return null
  if (peakCurrentA >= 3.5) return `实测峰值 ${peakCurrentA.toFixed(2)}A（约 4A 快充水平）`
  if (peakCurrentA >= 2.6) return `实测峰值 ${peakCurrentA.toFixed(2)}A（约 3A 达标输出）`
  if (peakCurrentA >= 1.6) return `实测峰值 ${peakCurrentA.toFixed(2)}A（约 2A 慢充 / 疑似降额）`
  return `实测峰值 ${peakCurrentA.toFixed(2)}A（恒压收尾或小电流浮充）`
}

function toSvgCoords(
  values: Array<{ xRatio: number; yVal: number }>,
  minY: number,
  maxY: number,
): string {
  if (values.length === 0) return ''
  const plotW = SVG_W - PAD_X * 2
  const plotH = SVG_H - PAD_Y * 2
  const spanY = Math.max(0.01, maxY - minY)
  return values
    .map((pt) => {
      const x = PAD_X + pt.xRatio * plotW
      const y = PAD_Y + (1 - (pt.yVal - minY) / spanY) * plotH
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

export function analyzeChargeSession(samplesInput: ChargeSample[]): ChargeSessionAnalysis {
  // 按时间戳升序排列，兼容调用方传入正序或倒序数组
  const sorted = [...samplesInput].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))

  const points: ChargePoint[] = sorted.map((s) => {
    const voltV = s.bmsVoltV ?? s.disVoltV
    const currentA = s.bmsCurrentA
    const powerW = voltV !== null && currentA !== null ? round1(voltV * currentA) : null
    return {
      timeMs: Date.parse(s.timestamp),
      timeLabel: s.timeLabel,
      voltV,
      currentA,
      powerW,
      remMah: s.bmsRemMah,
      soc: s.bmsSoc ?? s.disSoc,
    }
  })

  let chargedMah = 0
  let chargedWh = 0
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!
    const curr = points[i]!
    const dtSec = (curr.timeMs - prev.timeMs) / 1000
    if (!Number.isFinite(dtSec) || dtSec <= 0 || dtSec > MAX_INTEGRATE_GAP_SEC) continue
    if (prev.currentA !== null && curr.currentA !== null) {
      const avgCurr = (prev.currentA + curr.currentA) / 2
      if (avgCurr > 0.03) {
        chargedMah += avgCurr * 1000 * (dtSec / 3600)
        if (prev.powerW !== null && curr.powerW !== null) {
          const avgPower = (prev.powerW + curr.powerW) / 2
          if (avgPower > 0) chargedWh += avgPower * (dtSec / 3600)
        }
      }
    }
  }

  const firstRem = points.find((p) => p.remMah !== null)?.remMah ?? null
  const lastRem = [...points].reverse().find((p) => p.remMah !== null)?.remMah ?? null
  const deltaRemMah = firstRem !== null && lastRem !== null ? lastRem - firstRem : null

  const validCurrents = points.map((p) => p.currentA).filter((v): v is number => v !== null)
  const validPowers = points.map((p) => p.powerW).filter((v): v is number => v !== null)

  const peakCurrentA = validCurrents.length > 0 ? round2(Math.max(...validCurrents)) : null
  const peakPowerW = validPowers.length > 0 ? round1(Math.max(...validPowers)) : null
  const latestPowerW = [...points].reverse().find((p) => p.powerW !== null)?.powerW ?? null
  const latestCurrentA = [...points].reverse().find((p) => p.currentA !== null)?.currentA ?? null
  const latestVoltV = [...points].reverse().find((p) => p.voltV !== null)?.voltV ?? null

  const firstTime = points[0]?.timeMs ?? 0
  const lastTime = points[points.length - 1]?.timeMs ?? firstTime
  const durationMin =
    points.length >= 2 && Number.isFinite(lastTime - firstTime) && lastTime > firstTime
      ? round1((lastTime - firstTime) / 60000)
      : 0

  const spanMs = Math.max(1, lastTime - firstTime)
  const xRatioAt = (idx: number): number => {
    if (points.length <= 1) return 0.5
    const t = points[idx]!.timeMs
    if (Number.isFinite(t) && lastTime > firstTime) return (t - firstTime) / spanMs
    return idx / (points.length - 1)
  }

  const powerCoordsSrc = points
    .map((p, idx) => (p.powerW !== null ? { xRatio: xRatioAt(idx), yVal: Math.max(0, p.powerW) } : null))
    .filter((x): x is { xRatio: number; yVal: number } => x !== null)

  const voltCoordsSrc = points
    .map((p, idx) => (p.voltV !== null ? { xRatio: xRatioAt(idx), yVal: p.voltV } : null))
    .filter((x): x is { xRatio: number; yVal: number } => x !== null)

  const minPowerW = 0
  const rawMaxPower = powerCoordsSrc.length > 0 ? Math.max(...powerCoordsSrc.map((p) => p.yVal)) : 0
  const maxPowerW = rawMaxPower > 0 ? Math.ceil(rawMaxPower * 1.15) : 10

  const rawMinVolt = voltCoordsSrc.length > 0 ? Math.min(...voltCoordsSrc.map((p) => p.yVal)) : 48
  const rawMaxVolt = voltCoordsSrc.length > 0 ? Math.max(...voltCoordsSrc.map((p) => p.yVal)) : 54
  const voltPad = Math.max(0.25, (rawMaxVolt - rawMinVolt) * 0.18)
  const minVoltV = round2(rawMinVolt - voltPad)
  const maxVoltV = round2(rawMaxVolt + voltPad)

  const powerPoints = toSvgCoords(powerCoordsSrc, minPowerW, maxPowerW)
  let powerAreaPoints = ''
  if (powerCoordsSrc.length >= 2) {
    const plotW = SVG_W - PAD_X * 2
    const firstX = (PAD_X + powerCoordsSrc[0]!.xRatio * plotW).toFixed(1)
    const lastX = (PAD_X + powerCoordsSrc[powerCoordsSrc.length - 1]!.xRatio * plotW).toFixed(1)
    const baseY = (SVG_H - PAD_Y).toFixed(1)
    powerAreaPoints = `${firstX},${baseY} ${powerPoints} ${lastX},${baseY}`
  }
  const voltPoints = toSvgCoords(voltCoordsSrc, minVoltV, maxVoltV)

  return {
    points,
    sampleCount: points.length,
    durationMin,
    chargedMah: Math.round(chargedMah),
    chargedWh: round1(chargedWh),
    deltaRemMah,
    peakCurrentA,
    peakPowerW,
    latestPowerW,
    latestCurrentA,
    latestVoltV,
    chargerVerdict: classifyCharger(peakCurrentA),
    powerPoints,
    powerAreaPoints,
    voltPoints,
    minPowerW,
    maxPowerW,
    minVoltV,
    maxVoltV,
    hasPowerCurve: powerCoordsSrc.length >= 2,
    hasVoltCurve: voltCoordsSrc.length >= 2,
  }
}
