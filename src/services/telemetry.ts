/**
 * 实时座舱遥测会话（严格只读：仅通过 RegisterProber 发送 0x01 读帧）
 *
 * 注意：NinebotBleClient 一次只允许一条在途请求 (this.pending)，
 *       所有寄存器读取必须串行 await，严禁并发 Promise.all。
 * 电流符号约定（实测 A35+ 0x07:0x33）：
 *   - 充电时为正 (+2.00A)
 *   - 放电/待机时为负 (-0.24A / -10.50A)
 *   因此由 BMS 算得的驱动功耗 bmsPowerW = -I * V（放电为正，充电/动能回收为负），
 *   与 DIS 0x01:0xBD 口径保持一致。
 */

import { toHex } from '../core/bytes'
import {
  analyzeBatteryDiag,
  decode07TempPair,
  normalizeCapacityMah,
  normalizeRemainingCapacityMah,
  readInt16LE,
  readUintLE,
  type BatteryDiagReport,
  type ChargeSample,
  type DiagEntry,
  type RegisterProber,
} from './battery-diag'
import { loadJson, saveJson } from './storage'

const LAST_TELEMETRY_KEY = 'lastTelemetry'

export interface TelemetrySnapshot {
  timestamp: string
  tickCount: number
  bmsModule: number
  bleSpeedKmh: number | null
  maxBleSpeedKmh: number
  busVoltageV: number | null
  bmsVoltageV: number | null
  restingVoltageV: number | null
  voltageSagV: number | null
  maxSagV: number
  bmsCurrentA: number | null
  disPowerW: number | null
  bmsPowerW: number | null
  livePowerW: number | null
  powerSource: 'dis' | 'bms' | null
  peakPowerW: number
  peakRegenW: number
  disSoc: number | null
  bmsSoc: number | null
  remMah: number | null
  bmsFullMah: number | null
  bmsDesignMah: number | null
  odoKm: number | null
  officialRangeKm: number | null
  preciseRangeKm: number | null
  bmsTempC: [number, number] | null
  ridingMode: number | null
  timeToFullMin: number | null
  powerHistory: number[]
  isDemo?: boolean
  isCached?: boolean
}

const round1 = (v: number): number => Math.round(v * 10) / 10
const round2 = (v: number): number | null => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null)
const round3 = (v: number): number => Math.round(v * 1000) / 1000

const MAX_OPTIONAL_TIMEOUTS = 2
const MAX_SPEED_INIT_TIMEOUTS = 4
const SPEED_REPROBE_INTERVAL = 10
const MAX_SPARK_POINTS = 48

export class TelemetrySession {
  public readonly bmsModule: number
  private tickCount = 0
  private fullRaw: number | null = null
  private designRaw: number | null = null
  private failCount26 = 0
  private seen26 = false
  private failCountBD = 0
  private failCount74 = 0
  private disPowerZeroContradictions = 0
  private disPowerNonZeroSeen = false
  private capReadDone = false

  private state: TelemetrySnapshot

  constructor(bmsModule = 0x07) {
    this.bmsModule = bmsModule
    this.state = {
      timestamp: new Date().toISOString(),
      tickCount: 0,
      bmsModule,
      bleSpeedKmh: null,
      maxBleSpeedKmh: 0,
      busVoltageV: null,
      bmsVoltageV: null,
      restingVoltageV: null,
      voltageSagV: null,
      maxSagV: 0,
      bmsCurrentA: null,
      disPowerW: null,
      bmsPowerW: null,
      livePowerW: null,
      powerSource: null,
      peakPowerW: 0,
      peakRegenW: 0,
      disSoc: null,
      bmsSoc: null,
      remMah: null,
      bmsFullMah: null,
      bmsDesignMah: null,
      odoKm: null,
      officialRangeKm: null,
      preciseRangeKm: null,
      bmsTempC: null,
      ridingMode: null,
      timeToFullMin: null,
      powerHistory: [],
    }
  }

  public getSnapshot(): TelemetrySnapshot {
    return { ...this.state, powerHistory: [...this.state.powerHistory] }
  }

  public resetPeaks(): void {
    this.state.maxBleSpeedKmh = 0
    this.state.peakPowerW = 0
    this.state.peakRegenW = 0
    this.state.maxSagV = 0
    this.state.powerHistory = []
  }

  public getSkippedRegisters(): string[] {
    const list: string[] = []
    if (!this.seen26 && this.failCount26 >= MAX_SPEED_INIT_TIMEOUTS) list.push('0x01:0x26')
    if (this.disPowerZeroContradictions >= MAX_OPTIONAL_TIMEOUTS) {
      list.push('0x01:0xBD(恒0)')
    } else if (this.failCountBD >= MAX_OPTIONAL_TIMEOUTS) {
      list.push('0x01:0xBD')
    }
    if (this.failCount74 >= MAX_OPTIONAL_TIMEOUTS) list.push('0x01:0x74')
    return list
  }

  /** 串行执行一次遥测轮询；遇断连立即中止并返回 disconnected: true */
  public async pollTick(
    prober: RegisterProber,
  ): Promise<{ snapshot: TelemetrySnapshot; disconnected: boolean }> {
    const tick = this.tickCount
    const mod = this.bmsModule

    const readOne = async (
      m: number,
      idx: number,
      len: number,
      timeoutMs: number,
    ): Promise<{ ok: boolean; data: Uint8Array | null; disconnected: boolean }> => {
      const res = await prober(m, idx, len, timeoutMs)
      if (res.reason === 'disconnected') return { ok: false, data: null, disconnected: true }
      return { ok: res.ok && !!res.data, data: res.ok && res.data ? res.data : null, disconnected: false }
    }

    // 首次读取满充容量与设计容量，用于归一化后续 0x31 剩余 mAh
    if (!this.capReadDone) {
      const rFull = await readOne(mod, 0x19, 2, 850)
      if (rFull.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rFull.ok) {
        this.fullRaw = readUintLE(rFull.data)
        this.state.bmsFullMah = normalizeCapacityMah(this.fullRaw)
      }
      const rDesign = await readOne(mod, 0x18, 2, 850)
      if (rDesign.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rDesign.ok) {
        this.designRaw = readUintLE(rDesign.data)
        this.state.bmsDesignMah = normalizeCapacityMah(this.designRaw)
      }
      if (rFull.ok || rDesign.ok || tick >= 1) {
        this.capReadDone = true
      }
    }

    // Fast group (every tick)
    const shouldPoll26 =
      this.seen26 ||
      this.failCount26 < MAX_SPEED_INIT_TIMEOUTS ||
      tick % SPEED_REPROBE_INTERVAL === 0
    if (shouldPoll26) {
      const rSpd = await readOne(0x01, 0x26, 2, 750)
      if (rSpd.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rSpd.ok) {
        this.seen26 = true
        this.failCount26 = 0
        const u = readUintLE(rSpd.data)
        if (u !== null && u <= 1500) {
          const spd = round1(u * 0.1)
          this.state.bleSpeedKmh = spd
          if (spd > this.state.maxBleSpeedKmh) this.state.maxBleSpeedKmh = spd
        }
      } else {
        this.failCount26++
        if (!this.seen26 && this.failCount26 >= MAX_SPEED_INIT_TIMEOUTS) {
          this.state.bleSpeedKmh = null
        } else if (this.seen26 && this.failCount26 >= 4) {
          this.state.bleSpeedKmh = null
        }
      }
    }

    const rV33 = await readOne(0x01, 0x33, 2, 600)
    if (rV33.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
    if (rV33.ok) {
      const u = readUintLE(rV33.data)
      if (u !== null && u * 0.01 >= 20 && u * 0.01 <= 100) {
        this.state.busVoltageV = round2(u * 0.01)
      }
    }

    if (this.failCountBD < MAX_OPTIONAL_TIMEOUTS) {
      const rPwr = await readOne(0x01, 0xbd, 2, 420)
      if (rPwr.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rPwr.ok) {
        this.failCountBD = 0
        const s = readInt16LE(rPwr.data)
        if (s !== null && s >= -5000 && s <= 15000) {
          this.state.disPowerW = s
          if (s !== 0) {
            this.disPowerNonZeroSeen = true
            this.disPowerZeroContradictions = 0
          }
        }
      } else {
        this.failCountBD++
        if (this.failCountBD >= MAX_OPTIONAL_TIMEOUTS) this.state.disPowerW = null
      }
    }

    const rCurr = await readOne(mod, 0x33, 2, 750)
    if (rCurr.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
    if (rCurr.ok) {
      const s = readInt16LE(rCurr.data)
      if (s !== null) this.state.bmsCurrentA = round2(s * 0.01)
    }

    // Medium group (tick 0 or every 4 ticks)
    if (tick === 0 || tick % 4 === 0) {
      const rDisSoc = await readOne(0x01, 0xb5, 2, 450)
      if (rDisSoc.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rDisSoc.ok) {
        const u = readUintLE(rDisSoc.data)
        if (u !== null && u <= 100) this.state.disSoc = u
      }

      const rOdo = await readOne(0x01, 0xb7, 4, 450)
      if (rOdo.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rOdo.ok) {
        const u = readUintLE(rOdo.data)
        if (u !== null) this.state.odoKm = round3(u * 0.001)
      }

      const rRng = await readOne(0x01, 0x25, 2, 450)
      if (rRng.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rRng.ok) {
        const u = readUintLE(rRng.data)
        if (u !== null) this.state.officialRangeKm = round1(u * 0.1)
      }

      const rPre = await readOne(0x01, 0xaf, 2, 450)
      if (rPre.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rPre.ok) {
        const u = readUintLE(rPre.data)
        if (u !== null) this.state.preciseRangeKm = round1(u * 0.1)
      }

      const rRem = await readOne(mod, 0x31, 2, 800)
      if (rRem.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rRem.ok) {
        const u = readUintLE(rRem.data)
        const norm = normalizeRemainingCapacityMah(u, this.fullRaw, this.designRaw)
        if (norm !== null) this.state.remMah = norm
      }
    }

    // Slow group (tick 0 or every 12 ticks)
    if (tick === 0 || tick % 12 === 0) {
      const rBmsSoc = await readOne(mod, 0x32, 2, 750)
      if (rBmsSoc.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rBmsSoc.ok) {
        const u = readUintLE(rBmsSoc.data)
        if (u !== null && u <= 100) this.state.bmsSoc = u
      }

      const rV34 = await readOne(mod, 0x34, 2, 750)
      if (rV34.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rV34.ok) {
        const u = readUintLE(rV34.data)
        if (u !== null && u * 0.01 >= 20 && u * 0.01 <= 100) {
          this.state.bmsVoltageV = round2(u * 0.01)
        }
      }

      const rTmp = await readOne(mod, mod === 0x07 ? 0x36 : 0x35, 2, 750)
      if (rTmp.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rTmp.ok) {
        const pair = decode07TempPair(rTmp.data)
        if (pair) this.state.bmsTempC = pair
      }

      if (this.failCount74 < MAX_OPTIONAL_TIMEOUTS) {
        const rMode = await readOne(0x01, 0x74, 2, 420)
        if (rMode.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
        if (rMode.ok) {
          this.failCount74 = 0
          const u = readUintLE(rMode.data)
          if (u !== null) this.state.ridingMode = u
        } else {
          this.failCount74++
        }
      }

      const rTime = await readOne(0x01, 0x39, 2, 420)
      if (rTime.disconnected) return { snapshot: this.getSnapshot(), disconnected: true }
      if (rTime.ok) {
        const u = readUintLE(rTime.data)
        this.state.timeToFullMin = u !== null && u !== 0xffff ? u : null
      }
    }

    // 合成瞬时功率与动态压降
    const effVolt = this.state.busVoltageV ?? this.state.bmsVoltageV
    if (effVolt !== null && this.state.bmsCurrentA !== null) {
      // A35+ 0x07:0x33 放电为负、充电为正，故取负号得到「输出/驱动功率为正」
      this.state.bmsPowerW = Math.round(-this.state.bmsCurrentA * effVolt)
    } else {
      this.state.bmsPowerW = null
    }

    const isDisDummyZero =
      !this.disPowerNonZeroSeen &&
      this.state.disPowerW === 0 &&
      this.state.bmsPowerW !== null &&
      Math.abs(this.state.bmsPowerW) >= 25
    if (isDisDummyZero) {
      this.disPowerZeroContradictions++
      if (this.disPowerZeroContradictions >= MAX_OPTIONAL_TIMEOUTS) {
        this.failCountBD = MAX_OPTIONAL_TIMEOUTS
        this.state.disPowerW = null
      }
    }
    const disPowerUsable = this.state.disPowerW !== null && !isDisDummyZero
    if (disPowerUsable) {
      this.state.livePowerW = this.state.disPowerW
      this.state.powerSource = 'dis'
    } else if (this.state.bmsPowerW !== null) {
      this.state.livePowerW = this.state.bmsPowerW
      this.state.powerSource = 'bms'
    } else {
      this.state.livePowerW = null
      this.state.powerSource = null
    }
    if (this.state.livePowerW !== null) {
      if (this.state.livePowerW > this.state.peakPowerW) {
        this.state.peakPowerW = this.state.livePowerW
      }
      if (this.state.livePowerW < this.state.peakRegenW) {
        this.state.peakRegenW = this.state.livePowerW
      }
      this.state.powerHistory = [...this.state.powerHistory, this.state.livePowerW].slice(
        -MAX_SPARK_POINTS,
      )
    }

    const isResting =
      (this.state.bmsCurrentA === null || Math.abs(this.state.bmsCurrentA) <= 0.45) &&
      (this.state.bleSpeedKmh === null || this.state.bleSpeedKmh < 0.8)
    if (isResting && effVolt !== null) {
      this.state.restingVoltageV =
        this.state.restingVoltageV === null
          ? effVolt
          : round2(0.8 * this.state.restingVoltageV + 0.2 * effVolt)
    }
    if (effVolt !== null && this.state.restingVoltageV !== null) {
      const sag = round2(effVolt - this.state.restingVoltageV)
      this.state.voltageSagV = sag
      if (sag !== null && sag < this.state.maxSagV) this.state.maxSagV = sag
    }

    this.tickCount++
    this.state.tickCount = this.tickCount
    this.state.timestamp = new Date().toISOString()

    return { snapshot: this.getSnapshot(), disconnected: false }
  }
}

export function createTelemetrySession(bmsModule = 0x07): TelemetrySession {
  return new TelemetrySession(bmsModule)
}

export function saveCachedTelemetry(snap: TelemetrySnapshot): void {
  if (snap.isDemo) return
  saveJson(LAST_TELEMETRY_KEY, { ...snap, isCached: true })
}

export function loadCachedTelemetry(): TelemetrySnapshot | null {
  const cached = loadJson<TelemetrySnapshot | null>(LAST_TELEMETRY_KEY, null)
  if (!cached || typeof cached.timestamp !== 'string') return null
  return { ...cached, isCached: true }
}

/** 室内离线演示快照（全部为合成占位数据，不含任何真实序列号） */
export function buildDemoTelemetrySnapshot(): TelemetrySnapshot {
  return {
    timestamp: new Date().toISOString(),
    tickCount: 24,
    bmsModule: 0x07,
    bleSpeedKmh: 31.4,
    maxBleSpeedKmh: 36.2,
    busVoltageV: 49.42,
    bmsVoltageV: 50.32,
    restingVoltageV: 50.32,
    voltageSagV: -0.9,
    maxSagV: -1.42,
    bmsCurrentA: -13.6,
    disPowerW: null,
    bmsPowerW: 672,
    livePowerW: 672,
    powerSource: 'bms',
    peakPowerW: 940,
    peakRegenW: -115,
    disSoc: 100,
    bmsSoc: 100,
    remMah: 16224,
    bmsFullMah: 16250,
    bmsDesignMah: 25000,
    odoKm: 5998.723,
    officialRangeKm: 70.5,
    preciseRangeKm: 66.6,
    bmsTempC: [20, 21],
    ridingMode: 3,
    timeToFullMin: null,
    powerHistory: [
      12, 85, 240, 480, 720, 890, 940, 810, 620, 450, 380, 420, 560, 610, 520, 180, -85, -115, -40,
      20, 310, 580, 690, 672,
    ],
    isDemo: true,
  }
}

/** 室内离线演示 15 串体检报告（合成占位 SN：NADB0000000001） */
export function buildDemoDiagReport(): BatteryDiagReport {
  const cellsMv = [3375, 3346, 3355, 3345, 3357, 3365, 3362, 3350, 3351, 3356, 3340, 3370, 3344, 3352, 3359]
  const u16Bytes = (v: number): Uint8Array => new Uint8Array([v & 0xff, (v >> 8) & 0xff])
  const u32Bytes = (v: number): Uint8Array =>
    new Uint8Array([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff])
  const enc = new TextEncoder()
  const cellBlock = new Uint8Array(26)
  for (let i = 0; i < 13; i++) {
    cellBlock[i * 2] = cellsMv[i]! & 0xff
    cellBlock[i * 2 + 1] = (cellsMv[i]! >> 8) & 0xff
  }

  const mk = (
    id: string,
    group: DiagEntry['group'],
    module: number,
    index: number,
    length: number,
    label: string,
    bytes: Uint8Array,
    decoded: string,
    maskRawHex = false,
  ): DiagEntry => ({
    id,
    group,
    module,
    index,
    length,
    label,
    maskRawHex,
    ok: true,
    elapsedMs: module === 0x07 ? 320 : 72,
    rawHex: toHex(bytes),
    rawBytes: bytes,
    decoded,
  })

  const entries: DiagEntry[] = [
    mk('dis_soc', 'dis', 0x01, 0xb5, 2, '仪表电量 SOC', u16Bytes(100), '100%'),
    mk('dis_volt_33', 'dis', 0x01, 0x33, 2, '仪表实时总压 (母线)', u16Bytes(5032), '50.32 V (raw 5032)'),
    mk('dis_energy', 'dis', 0x01, 0x1e, 2, '仪表剩余能量 (Wh)', u16Bytes(1200), '1200 Wh'),
    mk('dis_left_km', 'dis', 0x01, 0x25, 2, '剩余续航 rLeftMileage', u16Bytes(705), '70.5 km (raw 705)'),
    mk('dis_est_km', 'dis', 0x01, 0xaf, 2, '预估续航 rPreciseMileage', u16Bytes(666), 'raw 666 (66.6 km @0.1)'),
    mk('dis_odo', 'dis', 0x01, 0xb7, 4, '仪表总里程', u32Bytes(5998723), '5998.72 km'),
    mk('bms07_soc', 'bms', 0x07, 0x32, 2, 'BMS 电量 SOC', u16Bytes(100), '100%'),
    mk('bms07_volt_34', 'bms', 0x07, 0x34, 2, 'BMS 实时总压', u16Bytes(5032), '50.32 V (raw 5032)'),
    mk('bms07_volt_1a', 'bms', 0x07, 0x1a, 2, 'BMS 标称设计电压', u16Bytes(4800), '48.00 V (raw 4800)'),
    mk('bms07_full_cap', 'bms', 0x07, 0x19, 2, 'BMS 实际满充容量', u16Bytes(16250), '16250 mAh (16.3 Ah)'),
    mk('bms07_design_cap', 'bms', 0x07, 0x18, 2, 'BMS 设计容量', u16Bytes(25000), '25000 mAh (25.0 Ah)'),
    mk('bms07_rem_cap', 'bms', 0x07, 0x31, 2, 'BMS 剩余容量', u16Bytes(16224), '16224 mAh (16.22 Ah)'),
    mk('bms07_curr', 'bms', 0x07, 0x33, 2, 'BMS 实时电流', u16Bytes(0), '0.00 A'),
    mk('bms07_temp_35', 'bms', 0x07, 0x35, 2, 'BMS 温度/SOH', u16Bytes(95), '95% (SOH/健康度, raw 95)'),
    mk('bms07_bal_36', 'bms', 0x07, 0x36, 2, 'BMS 温度/均衡', new Uint8Array([40, 41]), '20℃ / 21℃ (raw 40, 41)'),
    mk('bms07_cycles', 'bms', 0x07, 0x1b, 2, 'BMS 循环次数', u16Bytes(135), '135 次'),
    mk('bms07_fault', 'bms', 0x07, 0x1f, 2, 'BMS 过充/过放计数', new Uint8Array([0, 2]), '过充 0 / 过放 2'),
    mk('bms07_sn', 'bms', 0x07, 0x10, 14, 'BMS 序列号', enc.encode('VLAU0000000001'), 'VLAU****00001', true),
    mk('bms07_cells_blk', 'bms', 0x07, 0x40, 26, '电芯单体块 (0x40)', cellBlock, '13 串 (3340–3375 mV)'),
    mk('bms07_cell_4d', 'bms', 0x07, 0x4d, 2, '电芯 #14', u16Bytes(cellsMv[13]!), `${cellsMv[13]} mV`),
    mk('bms07_cell_4e', 'bms', 0x07, 0x4e, 2, '电芯 #15', u16Bytes(cellsMv[14]!), `${cellsMv[14]} mV`),
  ]

  const { summary, findings } = analyzeBatteryDiag(entries)
  return {
    timestamp: new Date().toISOString(),
    meta: { serial: 'NADB0000000001', modelName: 'A35+ (演示)', authBoard: 0x04, appVersion: '1.0.0' },
    entries,
    summary,
    findings,
    abortedDisconnected: false,
  }
}

/** 室内离线演示充电曲线样本（模拟 3A 达标充电器 CC → CV 过程，间隔 30s 以展示积分效果） */
export function buildDemoChargeSamples(): ChargeSample[] {
  const baseMs = Date.now() - 5 * 60_000
  const samples: ChargeSample[] = []
  const points = [
    { sec: 0, v: 50.12, a: 2.95, rem: 14100, soc: 87, t: [20, 21] as [number, number] },
    { sec: 30, v: 50.45, a: 2.98, rem: 14125, soc: 87, t: [20, 21] as [number, number] },
    { sec: 60, v: 50.88, a: 2.97, rem: 14150, soc: 87, t: [21, 22] as [number, number] },
    { sec: 90, v: 51.45, a: 2.96, rem: 14175, soc: 87, t: [21, 22] as [number, number] },
    { sec: 120, v: 52.10, a: 2.94, rem: 14199, soc: 88, t: [22, 23] as [number, number] },
    { sec: 150, v: 52.86, a: 2.91, rem: 14223, soc: 88, t: [22, 23] as [number, number] },
    { sec: 180, v: 53.55, a: 2.40, rem: 14245, soc: 88, t: [22, 23] as [number, number] },
    { sec: 210, v: 53.88, a: 1.72, rem: 14262, soc: 88, t: [22, 23] as [number, number] },
    { sec: 240, v: 54.02, a: 1.15, rem: 14274, soc: 88, t: [21, 22] as [number, number] },
    { sec: 270, v: 54.10, a: 0.68, rem: 14282, soc: 88, t: [21, 22] as [number, number] },
  ]
  for (const p of points) {
    const dt = new Date(baseMs + p.sec * 1000)
    samples.push({
      timestamp: dt.toISOString(),
      timeLabel: `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}:${String(dt.getSeconds()).padStart(2, '0')}`,
      bmsModule: 0x07,
      disSoc: p.soc,
      bmsSoc: p.soc,
      disVoltV: p.v,
      bmsVoltV: p.v,
      bmsCurrentA: p.a,
      bmsRemMah: p.rem,
      bmsFullMah: 16250,
      disTimeFullMin: Math.max(5, 45 - Math.round(p.sec / 10)),
      bmsTempC: p.t,
      disconnected: false,
    })
  }
  return samples
}
