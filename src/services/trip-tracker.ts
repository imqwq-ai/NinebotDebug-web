/**
 * 行程与里程锚点差分账本（纯只读数据，localStorage 持久化）
 *
 * 支持两种模式：
 *   1. 跨天断连「里程锚点差分」：今天记下 0x01:0xB7 (1m 精度总里程) 与 0x07:0x31 (剩余 mAh)，
 *      骑几天后重连自动算出真实 km / mAh / Ah·km / Wh·km。
 *   2. 单次实时骑行记录：骑行中持续更新距离、耗能、极速、峰值功率与最大压降。
 */

import { loadJson, saveJson } from './storage'

const CHECKPOINT_KEY = 'tripCheckpoint'
const TRIP_HISTORY_KEY = 'tripHistory'
const MAX_TRIP_HISTORY = 50

export interface TripCheckpoint {
  timestamp: string
  odoKm: number
  remMah: number
  soc: number | null
  voltageV: number | null
}

export type CheckpointDiffStatus =
  | 'no-checkpoint'
  | 'awaiting-data'
  | 'idle'
  | 'recharged'
  | 'valid-ride'

export interface CheckpointDiff {
  status: CheckpointDiffStatus
  checkpoint: TripCheckpoint | null
  deltaKm: number | null
  usedMah: number | null
  estUsedWh: number | null
  ahPerKm: number | null
  whPerKm: number | null
}

export interface TripRecord {
  id: string
  source: 'checkpoint' | 'live'
  startedAt: string
  endedAt: string
  distanceKm: number
  usedMah: number | null
  usedWh: number | null
  ahPerKm: number | null
  whPerKm: number | null
  maxSpeedKmh: number | null
  maxPowerW: number | null
  maxSagV: number | null
  note?: string
}

export interface ActiveRideSession {
  startedAt: string
  startTimeMs: number
  startOdoKm: number | null
  startRemMah: number | null
  lastOdoKm: number | null
  lastRemMah: number | null
  gpsDistanceKm: number
  lastTickMs: number
  integratedWh: number
  regenWh: number
  maxSpeedKmh: number
  maxPowerW: number
  maxSagV: number
}

const round1 = (v: number): number => Math.round(v * 10) / 10
const round2 = (v: number): number => Math.round(v * 100) / 100
const round3 = (v: number): number => Math.round(v * 1000) / 1000

export function loadTripCheckpoint(): TripCheckpoint | null {
  const cp = loadJson<TripCheckpoint | null>(CHECKPOINT_KEY, null)
  if (!cp || typeof cp.odoKm !== 'number' || typeof cp.remMah !== 'number') return null
  return cp
}

export function saveTripCheckpoint(cp: TripCheckpoint): void {
  saveJson(CHECKPOINT_KEY, cp)
}

export function clearTripCheckpoint(): void {
  saveJson(CHECKPOINT_KEY, null)
}

export function loadTripHistory(): TripRecord[] {
  const list = loadJson<TripRecord[]>(TRIP_HISTORY_KEY, [])
  return Array.isArray(list) ? list.slice(0, MAX_TRIP_HISTORY) : []
}

export function saveTripRecord(record: TripRecord): TripRecord[] {
  const prev = loadTripHistory()
  const next = [record, ...prev].slice(0, MAX_TRIP_HISTORY)
  saveJson(TRIP_HISTORY_KEY, next)
  return next
}

export function clearTripHistory(): void {
  saveJson(TRIP_HISTORY_KEY, [])
}

export function evaluateCheckpointDiff(
  cp: TripCheckpoint | null,
  curr: { odoKm: number | null; remMah: number | null; soc: number | null; voltageV: number | null },
  nominalVoltageV = 48.8,
): CheckpointDiff {
  if (!cp) {
    return {
      status: 'no-checkpoint',
      checkpoint: null,
      deltaKm: null,
      usedMah: null,
      estUsedWh: null,
      ahPerKm: null,
      whPerKm: null,
    }
  }
  if (curr.odoKm === null || curr.remMah === null) {
    return {
      status: 'awaiting-data',
      checkpoint: cp,
      deltaKm: null,
      usedMah: null,
      estUsedWh: null,
      ahPerKm: null,
      whPerKm: null,
    }
  }

  const deltaKm = round3(Math.max(0, curr.odoKm - cp.odoKm))
  const remDelta = curr.remMah - cp.remMah

  // 电量回升超过 180mAh 视为期间充过电，不作为纯放电能耗统计
  if (remDelta > 180) {
    return {
      status: 'recharged',
      checkpoint: cp,
      deltaKm,
      usedMah: null,
      estUsedWh: null,
      ahPerKm: null,
      whPerKm: null,
    }
  }

  const usedMah = Math.max(0, Math.round(cp.remMah - curr.remMah))
  if (deltaKm >= 0.2 && usedMah >= 50) {
    const ahPerKm = round3(usedMah / 1000 / deltaKm)
    const avgV =
      cp.voltageV !== null && curr.voltageV !== null
        ? (cp.voltageV + curr.voltageV) / 2
        : nominalVoltageV
    const estUsedWh = round1((usedMah / 1000) * avgV)
    const whPerKm = round1(estUsedWh / deltaKm)
    return {
      status: 'valid-ride',
      checkpoint: cp,
      deltaKm,
      usedMah,
      estUsedWh,
      ahPerKm,
      whPerKm,
    }
  }

  return {
    status: 'idle',
    checkpoint: cp,
    deltaKm,
    usedMah,
    estUsedWh: null,
    ahPerKm: null,
    whPerKm: null,
  }
}

export function createRideSession(initial: {
  odoKm: number | null
  remMah: number | null
  nowMs?: number
}): ActiveRideSession {
  const nowMs = initial.nowMs ?? Date.now()
  return {
    startedAt: new Date(nowMs).toISOString(),
    startTimeMs: nowMs,
    startOdoKm: initial.odoKm,
    startRemMah: initial.remMah,
    lastOdoKm: initial.odoKm,
    lastRemMah: initial.remMah,
    gpsDistanceKm: 0,
    lastTickMs: nowMs,
    integratedWh: 0,
    regenWh: 0,
    maxSpeedKmh: 0,
    maxPowerW: 0,
    maxSagV: 0,
  }
}

export function updateRideSession(
  session: ActiveRideSession,
  tick: {
    odoKm?: number | null
    remMah?: number | null
    gpsDistanceKm?: number | null
    speedKmh?: number | null
    livePowerW?: number | null
    voltageSagV?: number | null
    nowMs?: number
  },
): ActiveRideSession {
  const nowMs = tick.nowMs ?? Date.now()
  const dtSec = Math.max(0, (nowMs - session.lastTickMs) / 1000)
  const next: ActiveRideSession = { ...session, lastTickMs: nowMs }

  if (tick.odoKm !== undefined && tick.odoKm !== null) {
    if (next.startOdoKm === null) next.startOdoKm = tick.odoKm
    next.lastOdoKm = tick.odoKm
  }
  if (tick.remMah !== undefined && tick.remMah !== null) {
    if (next.startRemMah === null) next.startRemMah = tick.remMah
    next.lastRemMah = tick.remMah
  }
  if (tick.gpsDistanceKm !== undefined && tick.gpsDistanceKm !== null && tick.gpsDistanceKm >= 0) {
    next.gpsDistanceKm = Math.max(next.gpsDistanceKm, round3(tick.gpsDistanceKm))
  }
  if (tick.speedKmh !== undefined && tick.speedKmh !== null && tick.speedKmh > next.maxSpeedKmh) {
    next.maxSpeedKmh = round1(tick.speedKmh)
  }
  if (tick.livePowerW !== undefined && tick.livePowerW !== null) {
    if (tick.livePowerW > next.maxPowerW) next.maxPowerW = Math.round(tick.livePowerW)
    if (dtSec > 0 && dtSec <= 15) {
      if (tick.livePowerW > 0) {
        next.integratedWh = round2(next.integratedWh + (tick.livePowerW * dtSec) / 3600)
      } else if (tick.livePowerW < 0) {
        next.regenWh = round2(next.regenWh + (-tick.livePowerW * dtSec) / 3600)
      }
    }
  }
  if (tick.voltageSagV !== undefined && tick.voltageSagV !== null && tick.voltageSagV < next.maxSagV) {
    next.maxSagV = round2(tick.voltageSagV)
  }
  return next
}

export function finalizeRideSession(
  session: ActiveRideSession,
  nominalVoltageV = 48.8,
  nowMs = Date.now(),
): TripRecord {
  const bleKm =
    session.startOdoKm !== null && session.lastOdoKm !== null && session.lastOdoKm >= session.startOdoKm
      ? round3(session.lastOdoKm - session.startOdoKm)
      : null
  const distanceKm = bleKm !== null && bleKm >= 0.05 ? bleKm : round3(session.gpsDistanceKm)
  const usedMah =
    session.startRemMah !== null && session.lastRemMah !== null && session.startRemMah >= session.lastRemMah
      ? Math.round(session.startRemMah - session.lastRemMah)
      : null
  const usedWh =
    session.integratedWh > 0
      ? round1(session.integratedWh)
      : usedMah !== null && usedMah > 0
        ? round1((usedMah / 1000) * nominalVoltageV)
        : null
  const ahPerKm =
    usedMah !== null && usedMah > 0 && distanceKm >= 0.1 ? round3(usedMah / 1000 / distanceKm) : null
  const whPerKm =
    usedWh !== null && usedWh > 0 && distanceKm >= 0.1 ? round1(usedWh / distanceKm) : null

  return {
    id: `live-${nowMs}`,
    source: 'live',
    startedAt: session.startedAt,
    endedAt: new Date(nowMs).toISOString(),
    distanceKm,
    usedMah,
    usedWh,
    ahPerKm,
    whPerKm,
    maxSpeedKmh: session.maxSpeedKmh > 0 ? session.maxSpeedKmh : null,
    maxPowerW: session.maxPowerW > 0 ? session.maxPowerW : null,
    maxSagV: session.maxSagV < 0 ? session.maxSagV : null,
  }
}

export function formatTripHistoryText(trips: TripRecord[]): string {
  const lines: string[] = [
    '=== 九号极客座舱 行程与能耗账本 ===',
    `导出时间: ${new Date().toISOString()}`,
    `记录条数: ${trips.length}`,
    '',
  ]
  if (trips.length === 0) {
    lines.push('(暂无行程记录)')
    return lines.join('\n')
  }
  for (const t of trips) {
    const dt = t.endedAt.slice(0, 16).replace('T', ' ')
    const src = t.source === 'checkpoint' ? '锚点差分' : '实时骑行'
    const ah = t.ahPerKm !== null ? `${t.ahPerKm.toFixed(3)} Ah/km` : '—'
    const wh = t.whPerKm !== null ? `${t.whPerKm.toFixed(1)} Wh/km` : '—'
    const spd = t.maxSpeedKmh !== null ? ` · 极速 ${t.maxSpeedKmh.toFixed(1)}km/h` : ''
    const pwr = t.maxPowerW !== null ? ` · 峰值 ${t.maxPowerW}W` : ''
    lines.push(
      `${dt} [${src}] ${t.distanceKm.toFixed(2)} km | ${t.usedMah ?? '—'} mAh | ${ah} | ${wh}${spd}${pwr}`,
    )
  }
  return lines.join('\n')
}
