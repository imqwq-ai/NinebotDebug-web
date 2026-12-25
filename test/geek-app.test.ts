import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  analyzeBatteryDiag,
  clearDiagHistory,
  diffDiagHistory,
  recordDiagHistory,
  type ChargeSample,
  type DiagEntry,
  type RegisterProber,
} from '../src/services/battery-diag'
import { analyzeChargeSession } from '../src/services/charge-integrator'
import {
  DEFAULT_RANGE_CONFIG,
  blendLearnedConsumption,
  estimateTrueRange,
} from '../src/services/range-engine'
import {
  TelemetrySession,
  buildDemoChargeSamples,
  buildDemoDiagReport,
  buildDemoTelemetrySnapshot,
} from '../src/services/telemetry'
import {
  createRideSession,
  evaluateCheckpointDiff,
  finalizeRideSession,
  formatTripHistoryText,
  updateRideSession,
} from '../src/services/trip-tracker'
import {
  buildDemoXrayReport,
  formatVehicleXrayText,
  runVehicleXray,
} from '../src/services/vehicle-xray'
import { toHex } from '../src/core/bytes'

const u16LE = (v: number): Uint8Array => new Uint8Array([v & 0xff, (v >> 8) & 0xff])
const i16LE = (v: number): Uint8Array => {
  const u = v < 0 ? 0x10000 + v : v
  return u16LE(u)
}
const u32LE = (v: number): Uint8Array =>
  new Uint8Array([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff])

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.get(key) ?? null
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
  }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', createMemoryStorage())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('range-engine', () => {
  it('computes safe & true range for A35+ 4825 vs official 70.5 km', () => {
    const est = estimateTrueRange(
      {
        remMah: 16224,
        bmsFullMah: 16250,
        soc: 100,
        officialRangeKm: 70.5,
        tempC: 20,
      },
      DEFAULT_RANGE_CONFIG,
    )
    expect(est.effectiveFullMah).toBe(16250)
    expect(est.reserveMah).toBe(1625)
    expect(est.trueRangeKm).toBe(36.8)
    expect(est.safeRangeKm).toBe(33.1)
    expect(est.coldDeratingPct).toBe(0)
    expect(est.optimismPct).toBeGreaterThan(100)
  })

  it('handles low-SOC 9% (1988 mAh) with reserve safely clamped at 0', () => {
    const est = estimateTrueRange(
      {
        remMah: 1988,
        bmsFullMah: 16250,
        soc: 9,
        officialRangeKm: 6.3,
        tempC: 15,
      },
      { ...DEFAULT_RANGE_CONFIG, reservePct: 10 },
    )
    expect(est.safeRemMah).toBe(363)
    expect(est.safeRangeKm).toBe(0.8)
    expect(est.optimismPct).toBeNull() // safeRangeKm < 1 => avoid distorted division
  })

  it('applies cold derating below 12C and honors custom full mAh override', () => {
    const est = estimateTrueRange(
      {
        remMah: 16250,
        bmsFullMah: 16250,
        soc: 100,
        officialRangeKm: 70.5,
        tempC: 0,
      },
      { ...DEFAULT_RANGE_CONFIG, useCustomFullMah: true, customFullMah: 17800 },
    )
    expect(est.effectiveFullMah).toBe(17800)
    expect(est.coldDeratingPct).toBe(14)
    expect(est.trueRangeKm).toBeLessThan(36.8)
  })

  it('blends learned consumption smoothly and rejects invalid short/outlier trips', () => {
    const ok = blendLearnedConsumption(0.441, 10, 5000)
    expect(ok.updated).toBe(true)
    expect(ok.tripAhPerKm).toBe(0.5)
    expect(ok.nextAhPerKm).toBe(0.459)

    expect(blendLearnedConsumption(0.441, 0.3, 150).updated).toBe(false)
    expect(blendLearnedConsumption(0.441, 5, 100).updated).toBe(false)
    expect(blendLearnedConsumption(0.441, 1, 5000).updated).toBe(false)
  })
})

describe('TelemetrySession', () => {
  it('polls strictly sequentially, skips optional timeouts after 2 fails, and computes BMS power & sag', async () => {
    let inFlight = 0
    let maxInFlight = 0
    let currA = -20 // -0.20 A resting initially
    let volt = 5000 // 50.00 V

    const prober: RegisterProber = async (mod, idx) => {
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise((r) => setTimeout(r, 1))
      inFlight--

      const key = `${mod}:${idx}`
      if (key === '1:38' || key === '1:189' || key === '1:116') {
        return { ok: false, data: null, reason: 'timeout', elapsedMs: 10 }
      }
      if (mod === 0x07 && idx === 0x19) return { ok: true, data: u16LE(16250), elapsedMs: 5 }
      if (mod === 0x07 && idx === 0x18) return { ok: true, data: u16LE(25000), elapsedMs: 5 }
      if (mod === 0x01 && idx === 0x33) return { ok: true, data: u16LE(volt), elapsedMs: 3 }
      if (mod === 0x07 && idx === 0x33) return { ok: true, data: i16LE(currA), elapsedMs: 5 }
      if (mod === 0x01 && idx === 0xb5) return { ok: true, data: u16LE(80), elapsedMs: 3 }
      if (mod === 0x01 && idx === 0xb7) return { ok: true, data: u32LE(5998723), elapsedMs: 3 }
      if (mod === 0x01 && idx === 0x25) return { ok: true, data: u16LE(564), elapsedMs: 3 }
      if (mod === 0x01 && idx === 0xaf) return { ok: true, data: u16LE(457), elapsedMs: 3 }
      if (mod === 0x07 && idx === 0x31) return { ok: true, data: u16LE(3600), elapsedMs: 5 }
      if (mod === 0x07 && idx === 0x32) return { ok: true, data: u16LE(80), elapsedMs: 5 }
      if (mod === 0x07 && idx === 0x34) return { ok: true, data: u16LE(volt), elapsedMs: 5 }
      if (mod === 0x07 && idx === 0x36) return { ok: true, data: new Uint8Array([40, 41]), elapsedMs: 5 }
      if (mod === 0x01 && idx === 0x39) return { ok: true, data: u16LE(0xffff), elapsedMs: 3 }
      return { ok: false, data: null, reason: 'timeout', elapsedMs: 5 }
    }

    const session = new TelemetrySession(0x07)
    // Tick 0: resting baseline 50.00V
    const t0 = await session.pollTick(prober)
    expect(t0.disconnected).toBe(false)
    expect(t0.snapshot.remMah).toBe(3600) // must NOT be x10 scaled
    expect(t0.snapshot.bmsTempC).toEqual([20, 21])
    expect(t0.snapshot.restingVoltageV).toBe(50)
    expect(t0.snapshot.bmsPowerW).toBe(10) // -(-0.20A) * 50V = +10W

    // Tick 1: discharging -10.00A @ 48.00V => +480W drive power & -2.00V sag
    currA = -1000
    volt = 4800
    const t1 = await session.pollTick(prober)
    expect(t1.snapshot.bmsPowerW).toBe(480)
    expect(t1.snapshot.livePowerW).toBe(480)
    expect(t1.snapshot.voltageSagV).toBe(-2)
    expect(session.getSkippedRegisters()).not.toContain('0x01:0x26') // 4-fail threshold
    expect(session.getSkippedRegisters()).toContain('0x01:0xBD')

    // Tick 2: charging +2.00A @ 50.00V => -100W
    currA = 200
    volt = 5000
    const t2 = await session.pollTick(prober)
    expect(t2.snapshot.bmsPowerW).toBe(-100)
    expect(t2.snapshot.peakRegenW).toBe(-100)
    expect(maxInFlight).toBe(1) // strictly serialized
  })

  it('backs off unconfirmed 0x01:0x26 after 4 timeouts and recovers automatically on tick 10', async () => {
    let allow26 = false
    const prober: RegisterProber = async (mod, idx) => {
      if (mod === 0x07 && idx === 0x19) return { ok: true, data: u16LE(16250), elapsedMs: 2 }
      if (mod === 0x07 && idx === 0x18) return { ok: true, data: u16LE(25000), elapsedMs: 2 }
      if (mod === 0x01 && idx === 0x33) return { ok: true, data: u16LE(4950), elapsedMs: 2 }
      if (mod === 0x01 && idx === 0x26) {
        return allow26
          ? { ok: true, data: u16LE(243), elapsedMs: 2 }
          : { ok: false, data: null, reason: 'timeout', elapsedMs: 2 }
      }
      return { ok: false, data: null, reason: 'timeout', elapsedMs: 2 }
    }

    const session = new TelemetrySession(0x07)
    // ticks 0..3 fail
    for (let i = 0; i < 4; i++) {
      await session.pollTick(prober)
    }
    expect(session.getSkippedRegisters()).toContain('0x01:0x26')

    // ticks 4..9 skip re-probe, tick 10 re-probes and recovers
    allow26 = true
    for (let i = 4; i < 10; i++) {
      await session.pollTick(prober)
      expect(session.getSkippedRegisters()).toContain('0x01:0x26')
    }
    const t10 = await session.pollTick(prober)
    expect(t10.snapshot.bleSpeedKmh).toBe(24.3)
    expect(session.getSkippedRegisters()).not.toContain('0x01:0x26')
  })

  it('never marks confirmed 0x01:0x26 as unsupported after transient timeouts and resumes immediately', async () => {
    let spdResp: number | null = 215 // 21.5 km/h
    const prober: RegisterProber = async (mod, idx) => {
      if (mod === 0x07 && idx === 0x19) return { ok: true, data: u16LE(16250), elapsedMs: 2 }
      if (mod === 0x07 && idx === 0x18) return { ok: true, data: u16LE(25000), elapsedMs: 2 }
      if (mod === 0x01 && idx === 0x33) return { ok: true, data: u16LE(4950), elapsedMs: 2 }
      if (mod === 0x01 && idx === 0x26) {
        return spdResp !== null
          ? { ok: true, data: u16LE(spdResp), elapsedMs: 2 }
          : { ok: false, data: null, reason: 'timeout', elapsedMs: 2 }
      }
      return { ok: false, data: null, reason: 'timeout', elapsedMs: 2 }
    }

    const session = new TelemetrySession(0x07)
    const t0 = await session.pollTick(prober)
    expect(t0.snapshot.bleSpeedKmh).toBe(21.5)

    // 3 transient timeouts: still NOT skipped
    spdResp = null
    for (let i = 0; i < 3; i++) {
      const snap = await session.pollTick(prober)
      expect(snap.snapshot.bleSpeedKmh).toBe(21.5)
      expect(session.getSkippedRegisters()).not.toContain('0x01:0x26')
    }

    // 4th timeout clears stale value but still keeps polling next tick
    const t4 = await session.pollTick(prober)
    expect(t4.snapshot.bleSpeedKmh).toBeNull()
    expect(session.getSkippedRegisters()).not.toContain('0x01:0x26')

    // Next valid reply immediately restores wheel speed
    spdResp = 268
    const t5 = await session.pollTick(prober)
    expect(t5.snapshot.bleSpeedKmh).toBe(26.8)
    expect(session.getSkippedRegisters()).not.toContain('0x01:0x26')
  })

  it('ignores dummy-zero DIS 0x01:0xBD when BMS reports real current and auto-skips after 2 ticks', async () => {
    let bdCalls = 0
    const prober: RegisterProber = async (mod, idx) => {
      if (mod === 0x07 && idx === 0x19) return { ok: true, data: u16LE(16250), elapsedMs: 2 }
      if (mod === 0x07 && idx === 0x18) return { ok: true, data: u16LE(25000), elapsedMs: 2 }
      if (mod === 0x01 && idx === 0x33) return { ok: true, data: u16LE(4810), elapsedMs: 2 } // 48.10V
      if (mod === 0x01 && idx === 0xbd) {
        bdCalls++
        return { ok: true, data: i16LE(0), elapsedMs: 2 } // dummy 0 W
      }
      if (mod === 0x07 && idx === 0x33) return { ok: true, data: i16LE(-1810), elapsedMs: 2 } // -18.10A
      return { ok: false, data: null, reason: 'timeout', elapsedMs: 2 }
    }

    const session = new TelemetrySession(0x07)
    const t0 = await session.pollTick(prober)
    expect(t0.snapshot.bmsPowerW).toBe(871)
    expect(t0.snapshot.livePowerW).toBe(871)
    expect(t0.snapshot.powerSource).toBe('bms')
    expect(t0.snapshot.peakPowerW).toBe(871)
    expect(bdCalls).toBe(1)

    const t1 = await session.pollTick(prober)
    expect(t1.snapshot.livePowerW).toBe(871)
    expect(t1.snapshot.powerSource).toBe('bms')
    expect(bdCalls).toBe(2)
    expect(session.getSkippedRegisters()).toContain('0x01:0xBD(恒0)')

    await session.pollTick(prober)
    expect(bdCalls).toBe(2) // skipped on tick 2+
  })

  it('prefers real non-zero DIS 0x01:0xBD power when supported', async () => {
    const prober: RegisterProber = async (mod, idx) => {
      if (mod === 0x07 && idx === 0x19) return { ok: true, data: u16LE(16250), elapsedMs: 2 }
      if (mod === 0x07 && idx === 0x18) return { ok: true, data: u16LE(25000), elapsedMs: 2 }
      if (mod === 0x01 && idx === 0x33) return { ok: true, data: u16LE(5000), elapsedMs: 2 }
      if (mod === 0x01 && idx === 0xbd) return { ok: true, data: i16LE(650), elapsedMs: 2 }
      if (mod === 0x07 && idx === 0x33) return { ok: true, data: i16LE(-1300), elapsedMs: 2 }
      return { ok: false, data: null, reason: 'timeout', elapsedMs: 2 }
    }

    const session = new TelemetrySession(0x07)
    const t0 = await session.pollTick(prober)
    expect(t0.snapshot.livePowerW).toBe(650)
    expect(t0.snapshot.powerSource).toBe('dis')
  })
})

describe('trip-tracker', () => {
  it('evaluates real-world checkpoint diff (32.33 km / 14259 mAh => 0.441 Ah/km)', () => {
    const diff = evaluateCheckpointDiff(
      {
        timestamp: '2026-12-15T05:50:00.000Z',
        odoKm: 5966.39,
        remMah: 16247,
        soc: 100,
        voltageV: 51.12,
      },
      {
        odoKm: 5998.72,
        remMah: 1988,
        soc: 9,
        voltageV: 48.48,
      },
    )
    expect(diff.status).toBe('valid-ride')
    expect(diff.deltaKm).toBe(32.33)
    expect(diff.usedMah).toBe(14259)
    expect(diff.ahPerKm).toBe(0.441)
    expect(diff.whPerKm).toBeGreaterThan(21)
  })

  it('detects recharge between checkpoints', () => {
    const diff = evaluateCheckpointDiff(
      {
        timestamp: '2026-12-23T01:50:00.000Z',
        odoKm: 5998.72,
        remMah: 1988,
        soc: 9,
        voltageV: 48.48,
      },
      {
        odoKm: 5998.72,
        remMah: 16224,
        soc: 100,
        voltageV: 50.32,
      },
    )
    expect(diff.status).toBe('recharged')
  })

  it('tracks and finalizes a live ride session and formats export', () => {
    const baseMs = Date.parse('2026-12-24T01:00:00.000Z')
    let s = createRideSession({ odoKm: 100.0, remMah: 15000, nowMs: baseMs })
    s = updateRideSession(s, {
      odoKm: 102.5,
      remMah: 13900,
      speedKmh: 33.4,
      livePowerW: 720,
      voltageSagV: -1.1,
      nowMs: baseMs + 10_000,
    })
    const rec = finalizeRideSession(s, 48.8, baseMs + 10_000)
    expect(rec.distanceKm).toBe(2.5)
    expect(rec.usedMah).toBe(1100)
    expect(rec.ahPerKm).toBe(0.44)
    expect(rec.maxSpeedKmh).toBe(33.4)
    expect(rec.maxPowerW).toBe(720)
    expect(formatTripHistoryText([rec])).toContain('2.50 km')
  })
})

describe('charge-integrator', () => {
  it('integrates coulomb mAh & Wh via trapezoid rule and classifies charger', () => {
    const base = Date.parse('2026-12-24T02:00:00.000Z')
    const mk = (sec: number, v: number, a: number, rem: number): ChargeSample => ({
      timestamp: new Date(base + sec * 1000).toISOString(),
      timeLabel: `02:00:${String(sec).padStart(2, '0')}`,
      bmsModule: 0x07,
      disSoc: 80,
      bmsSoc: 80,
      disVoltV: v,
      bmsVoltV: v,
      bmsCurrentA: a,
      bmsRemMah: rem,
      bmsFullMah: 16250,
      disTimeFullMin: 40,
      bmsTempC: [21, 22],
      disconnected: false,
    })
    // 10 samples x 30s = 270s (0.075h) at 2.00A => 150 mAh, 100W => 7.5 Wh
    const samples: ChargeSample[] = []
    for (let i = 0; i < 10; i++) {
      samples.push(mk(i * 30, 50.0, 2.0, 12000 + i * 16))
    }
    const res = analyzeChargeSession(samples)
    expect(res.chargedMah).toBe(150)
    expect(res.chargedWh).toBe(7.5)
    expect(res.peakCurrentA).toBe(2)
    expect(res.chargerVerdict).toContain('2A')
    expect(res.hasPowerCurve).toBe(true)
    expect(res.powerPoints.split(' ').length).toBe(10)
  })
})

describe('vehicle-xray & privacy masking', () => {
  it('decodes uncapped speed, feature flags, and masks all 14B serial registers', async () => {
    const enc = new TextEncoder()
    const fakeVcuSn = '25D00000000001'
    const fakeVcuPn = 'XVDV0000000001'
    const fakeMcuSn = 'EBAU0000000001'
    const prober: RegisterProber = async (mod, idx) => {
      if (mod === 0x01 && idx === 0x26) return { ok: true, data: u16LE(317), elapsedMs: 5 }
      if (mod === 0x01 && idx === 0x84) return { ok: true, data: u16LE(0x2080), elapsedMs: 5 } // TCS + auto park + ebrake + turn sound
      if (mod === 0x01 && idx === 0xd3) return { ok: true, data: u16LE(0x4304), elapsedMs: 5 } // autolock + stand + seat + show range
      if (mod === 0x09 && idx === 0x10) return { ok: true, data: enc.encode(fakeVcuSn), elapsedMs: 5 }
      if (mod === 0x09 && idx === 0x28) return { ok: true, data: enc.encode(fakeVcuPn), elapsedMs: 5 }
      if (mod === 0x02 && idx === 0x10) return { ok: true, data: enc.encode(fakeMcuSn), elapsedMs: 5 }
      return { ok: false, data: null, reason: 'timeout', elapsedMs: 5 }
    }

    const report = await runVehicleXray(prober, { serial: 'NADB0000000001', appVersion: '1.0.0' }, { paceMs: 0 })
    const spd = report.entries.find((e) => e.id === 'dis_speed_now')
    expect(spd?.decoded).toContain('31.7 km/h')
    expect(report.flags.find((f) => f.id === 'ctl_tcs')?.enabled).toBe(true)
    expect(report.flags.find((f) => f.id === 'fun_seat')?.enabled).toBe(true)

    const text = formatVehicleXrayText(report)
    expect(text).not.toContain('NADB0000000001')
    expect(text).not.toContain(fakeVcuSn)
    expect(text).not.toContain(fakeVcuPn)
    expect(text).not.toContain(fakeMcuSn)
    expect(text).toContain('[masked]')
  })
})

describe('battery-diag low-SOC inference & history', () => {
  it('infers 1200 Wh full energy at 9% SOC (108 Wh @ 9%)', () => {
    const mk = (id: string, module: number, index: number, data: Uint8Array): DiagEntry => ({
      id,
      group: module === 0x01 ? 'dis' : 'bms',
      module,
      index,
      length: data.length,
      label: id,
      ok: true,
      elapsedMs: 50,
      rawHex: toHex(data),
      rawBytes: data,
      decoded: '',
    })
    const { summary } = analyzeBatteryDiag([
      mk('dis_soc', 0x01, 0xb5, u16LE(9)),
      mk('dis_energy', 0x01, 0x1e, u16LE(108)),
    ])
    expect(summary.disInferredFullWh).toBe(1200)
  })

  it('records & diffs diagnostic history without storing serial numbers', () => {
    clearDiagHistory()
    const r1 = buildDemoDiagReport()
    const h1 = recordDiagHistory(r1)
    expect(h1).toHaveLength(1)
    expect(JSON.stringify(h1)).not.toContain('NADB0000000001')
    expect(JSON.stringify(h1)).not.toContain('VLAU0000000001')

    const r2 = buildDemoDiagReport()
    r2.summary.cellDeltaMv = 20
    const h2 = recordDiagHistory(r2)
    expect(h2).toHaveLength(2)
    const diff = diffDiagHistory(h2[0]!, h2[1]!)
    expect(diff.deltaSpreadMv).toBe(-15)
  })

  it('demo builders contain only synthetic placeholders', () => {
    const s = buildDemoTelemetrySnapshot()
    expect(s.isDemo).toBe(true)
    const c = buildDemoChargeSamples()
    expect(c.length).toBeGreaterThanOrEqual(5)
    const x = buildDemoXrayReport()
    expect(formatVehicleXrayText(x)).not.toContain('NADB0000000001')
  })
})
