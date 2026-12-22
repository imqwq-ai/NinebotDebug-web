import { describe, expect, it, vi } from 'vitest'
import {
  BFG_HEAD_PROBES,
  BMS07_EXT_PROBES,
  BMS07_PROBES,
  BMS_HIDDEN_SCAN_INDICES,
  DIS_PROBES,
  MCU20_FALLBACK_PROBE,
  analyzeBatteryDiag,
  decodeAscii,
  decodeCellsBlock,
  decodeManufactureDate,
  decodeRegisterPreview,
  detectCapacityScale,
  formatBmsScanReportText,
  formatChargeLogText,
  formatDiagReportText,
  isPlausibleDualTemp,
  isPlausibleSoh07,
  normalizeCapacityMah,
  normalizeRemainingCapacityMah,
  readChargingSample,
  readInt16LE,
  readUintLE,
  runBatteryDiag,
  scanBmsRegisters,
} from '../src/services/battery-diag'
import { NinebotBleClient } from '../src/protocol/vendor/client'
import { detectModel } from '../src/data/sn-models'
import {
  buildDeviceRequestOptions,
  looksLikeNinebot,
  matchesScanFilter,
} from '../src/data/sn-prefixes'
import type { ProbeReadResult } from '../src/protocol/types'

const u16 = (v: number): Uint8Array => new Uint8Array([v & 0xff, (v >>> 8) & 0xff])
const u32 = (v: number): Uint8Array =>
  new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff])
const ascii = (s: string, len = 14): Uint8Array => {
  const out = new Uint8Array(len)
  for (let i = 0; i < Math.min(s.length, len); i++) out[i] = s.charCodeAt(i)
  return out
}
const cellsBytes = (cellsMv: number[]): Uint8Array => {
  const out = new Uint8Array(cellsMv.length * 2)
  cellsMv.forEach((mv, idx) => {
    out[idx * 2] = mv & 0xff
    out[idx * 2 + 1] = (mv >>> 8) & 0xff
  })
  return out
}

const keyOf = (mod: number, idx: number, len?: number): string =>
  len !== undefined
    ? `${mod.toString(16).padStart(2, '0')}:${idx.toString(16).padStart(2, '0')}:${len}`
    : `${mod.toString(16).padStart(2, '0')}:${idx.toString(16).padStart(2, '0')}`

function makeProber(
  map: Record<string, Uint8Array | 'timeout' | 'disconnected'>,
): {
  calls: string[]
  callsWithLen: string[]
  prober: (m: number, i: number, l: number, t?: number) => Promise<ProbeReadResult>
} {
  const calls: string[] = []
  const callsWithLen: string[] = []
  const prober = async (m: number, i: number, l: number): Promise<ProbeReadResult> => {
    const k = keyOf(m, i)
    const kl = keyOf(m, i, l)
    calls.push(k)
    callsWithLen.push(kl)
    const spec = map[kl] ?? map[k]
    if (!spec || spec === 'timeout') {
      return { ok: false, data: null, reason: 'timeout', error: 'TIMEOUT', elapsedMs: 12 }
    }
    if (spec === 'disconnected') {
      return { ok: false, data: null, reason: 'disconnected', error: '断开', elapsedMs: 5 }
    }
    return { ok: true, data: spec, elapsedMs: 18 }
  }
  return { calls, callsWithLen, prober }
}

describe('battery-diag 解码辅助', () => {
  it('正确解析小端无符号与有符号整数', () => {
    expect(readUintLE(new Uint8Array([0x82]))).toBe(0x82)
    expect(readUintLE(u16(25000))).toBe(25000)
    expect(readUintLE(u32(123456))).toBe(123456)
    expect(readInt16LE(new Uint8Array([0x9c, 0xff]))).toBe(-100) // -1.00 A
    expect(readInt16LE(u16(320))).toBe(320)
  })

  it('正确解析 ASCII、生产日期、电芯块、容量归一化与通用预览', () => {
    expect(decodeAscii(ascii('NBAT2500123456'))).toBe('NBAT2500123456')
    expect(normalizeCapacityMah(25000)).toBe(25000)
    expect(normalizeCapacityMah(2500)).toBe(25000) // x10 mAh 协议兼容
    expect(normalizeCapacityMah(0)).toBeNull()
    expect(decodeRegisterPreview(u16(5120))).toContain('u=5120')

    // (2023 - 2000) << 9 | (6 << 5) | 15
    const encodedDate = ((23 << 9) | (6 << 5) | 15) >>> 0
    expect(decodeManufactureDate(u16(encodedDate))).toBe('2023-06-15')
    expect(decodeManufactureDate(u16(0))).toBeNull()

    const cells = decodeCellsBlock(cellsBytes([3810, 3812, 4210, 0, 100]))
    expect(cells).toEqual([3810, 3812, 4210])
  })

  it('各模块探测定义内置解码正常', () => {
    const socDef = DIS_PROBES.find((d) => d.index === 0xb5)!
    expect(socDef.decode(u16(85))).toBe('85%')

    const voltDef = DIS_PROBES.find((d) => d.index === 0x33)!
    expect(voltDef.decode(u16(4995))).toBe('49.95 V (raw 4995)')

    const cfgDef = DIS_PROBES.find((d) => d.index === 0x92)!
    expect(cfgDef.decode(u16(0x0003))).toContain('48V')

    const timeDef = DIS_PROBES.find((d) => d.index === 0x39)!
    expect(timeDef.decode(u16(0xffff))).toContain('未充电')
    expect(timeDef.decode(u16(125))).toBe('125 min')

    const odoDef = DIS_PROBES.find((d) => d.index === 0xb7)!
    expect(odoDef.decode(u32(1234560))).toBe('1234.56 km')

    const tempDef = BMS07_PROBES.find((d) => d.index === 0x35)!
    expect(tempDef.decode(new Uint8Array([45, 48]))).toBe('25℃ / 28℃ (raw 45, 48)')

    const bfgProfDef = BFG_HEAD_PROBES.find((d) => d.index === 0x00)!
    expect(bfgProfDef.decode(new Uint8Array([0x82]))).toContain('48V · 13.0 Ah')
  })
})

describe('runBatteryDiag 编排逻辑', () => {
  it('优先快探 0x07：命中后跳过 0x22，读取扩展寄存器/13串电芯与 0x02 MCU', async () => {
    const c13 = Array.from({ length: 13 }, () => 3820)
    const { calls, callsWithLen, prober } = makeProber({
      '01:b5': u16(100),
      '01:33': u16(4995),
      '07:32': u16(100),
      '07:34': u16(4996),
      '07:1a': u16(4800),
      '07:19': u16(16250),
      '07:40:2': u16(3820),
      '07:40:26': cellsBytes(c13),
      '02:1a': u16(0x0123),
    })
    const report = await runBatteryDiag(
      prober,
      { serial: 'NADB0000000001', modelName: 'A35+', authBoard: 0x04, appVersion: '0.9.8' },
      { paceMs: 0 },
    )

    expect(report.abortedDisconnected).toBe(false)
    expect(report.summary.bmsModule).toBe(0x07)
    expect(report.summary.bmsCellsMv).toEqual(c13)
    expect(report.summary.bfgPresent).toBe(false)
    // 命中 0x07 后不应再探 0x22；0x02 有应答后不应再探 0x20
    expect(calls.some((c) => c.startsWith('22:'))).toBe(false)
    expect(calls.some((c) => c.startsWith('20:'))).toBe(false)
    // 07:18 / 07:1b / 07:31 超时，触发 BMS07_EXT_PROBES (0x13/0x59/0x8A)
    expect(calls).toContain('07:13')
    expect(calls).toContain('07:59')
    expect(calls).toContain('07:8a')
    expect(callsWithLen).toContain('07:40:2')
    expect(callsWithLen).toContain('07:40:26')
    expect(calls).toContain('07:4d') // 续探第 14 串后遇超时即停
    expect(calls).not.toContain('07:4e')
    expect(calls).toContain('09:03')
    expect(calls).toContain('02:1a')
    expect(BMS07_EXT_PROBES).toHaveLength(3)
  })

  it('0x07 静默且 0x22 应答时走 0x22 全量读取，并在 0x02 静默时兜底 0x20', async () => {
    const { calls, prober } = makeProber({
      '01:b5': u16(90),
      '01:33': u16(5210),
      '22:32': u16(90),
      '22:34': u16(5220),
      '22:18': u16(25000),
      '22:19': u16(24800),
      '22:10': ascii('NB25A123456789'),
      '10:00': new Uint8Array([0x82]),
      '10:02': new Uint8Array([90]),
      '10:1c': u16(13000),
    })
    const report = await runBatteryDiag(prober, {}, { paceMs: 0 })

    expect(report.summary.bmsModule).toBe(0x22)
    expect(report.summary.bfgPresent).toBe(true)
    expect(report.summary.bfgCapMah).toBe(13000)
    // 探了 07:32 与 22:32，随后只扫 0x22
    expect(calls.filter((c) => c.startsWith('07:'))).toEqual(['07:32'])
    expect(calls).toContain('22:18')
    expect(calls).toContain('10:1c')
    expect(calls).toContain('20:10')
    expect(MCU20_FALLBACK_PROBE.module).toBe(0x20)
  })

  it('电芯 26B 块读超时时退回逐串 2B 读取且不重复计入第 1 串', async () => {
    const map: Record<string, Uint8Array | 'timeout'> = {
      '01:b5': u16(80),
      '07:32': u16(80),
      '07:34': u16(4950),
      '07:18': u16(25000),
      '07:1b': u16(12),
      '07:31': u16(20000),
      '07:40:2': u16(3800),
      '07:40:26': 'timeout',
    }
    for (let i = 1; i <= 12; i++) {
      map[keyOf(0x07, 0x40 + i, 2)] = u16(3800 + i)
    }
    const { calls, callsWithLen, prober } = makeProber(map)
    const report = await runBatteryDiag(prober, {}, { paceMs: 0 })

    expect(callsWithLen).toContain('07:40:2')
    expect(callsWithLen).toContain('07:40:26')
    expect(calls).toContain('07:41')
    expect(calls).toContain('07:4c')
    expect(calls).toContain('07:4d')
    expect(calls).not.toContain('07:4e')
    expect(report.summary.bmsCellsMv).toHaveLength(13)
    expect(report.summary.bmsCellsMv[0]).toBe(3800)
    expect(report.summary.bmsCellsMv[12]).toBe(3812)
    expect(report.summary.cellDeltaMv).toBe(12)
  })

  it('蓝牙中途断开时立即停止并标记 abortedDisconnected', async () => {
    const { calls, prober } = makeProber({
      '01:b5': u16(80),
      '01:b1': 'disconnected',
    })
    const report = await runBatteryDiag(prober, {}, { paceMs: 0 })
    expect(report.abortedDisconnected).toBe(true)
    expect(calls).toEqual(['01:b5', '01:b1'])
  })
})

describe('analyzeBatteryDiag 与报告导出', () => {
  it('复现 A35+ 实机口径（01:33 vs 07:34）：无误报压差、检出 1200Wh/16.25Ah 冲突、13串失衡与 SN rawHex 打码', async () => {
    const c13 = [...Array.from({ length: 12 }, () => 3810), 4210]
    const syntheticBmsSn = 'N9BAT000000001'
    const rawSnHex = Array.from(syntheticBmsSn, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')

    const { prober } = makeProber({
      '01:b5': u16(100),
      '01:b1': u16(4578),
      '01:33': u16(4995),
      '01:1e': u16(1200),
      '01:25': u16(705),
      '07:32': u16(100),
      '07:1a': u16(4800),
      '07:34': u16(4996),
      '07:19': u16(16250),
      '07:3b': u16(78),
      '07:10': ascii(syntheticBmsSn),
      '07:40:2': u16(3810),
      '07:40:26': cellsBytes(c13),
    })

    const report = await runBatteryDiag(
      prober,
      { serial: 'NADB0000000001', modelName: 'A35+', authBoard: 0x04, appVersion: '0.9.8' },
      { paceMs: 0 },
    )

    expect(report.summary.bmsVoltageV).toBeCloseTo(49.96, 2)
    expect(report.summary.bmsDesignVoltageV).toBeCloseTo(48.0, 2)
    expect(report.summary.bmsSoh).toBe(78)
    expect(report.summary.bmsCellsMv).toHaveLength(13)
    expect(report.summary.cellDeltaMv).toBe(400)

    // 49.96V vs 49.95V 必须判定一致，不可误报 2.22V 压差
    expect(report.findings.some((f) => f.level === 'ok' && f.title === 'BMS 与仪表电压一致')).toBe(true)
    expect(report.findings.some((f) => f.title === 'BMS 与仪表电压存在明显压差')).toBe(false)

    // 检出 1200Wh vs 16.25Ah 口径冲突、13 串满电总压偏低、电芯压差偏大
    expect(
      report.findings.some(
        (f) => f.level === 'warn' && f.title === '仪表标称能量与 BMS 满充容量口径不一致',
      ),
    ).toBe(true)
    expect(
      report.findings.some((f) => f.level === 'warn' && f.title === '13 串三元锂满电总压偏低'),
    ).toBe(true)
    expect(
      report.findings.some((f) => f.level === 'warn' && f.title.includes('电芯单体压差偏大 (400 mV)')),
    ).toBe(true)

    const text = formatDiagReportText(report)
    expect(text).toContain('电芯单体 (13 串)')
    expect(text).toContain('[0x07:0x10] OK')
    expect(text).toContain('hex=[masked]')
    expect(text).toContain('N9BA****00001')
    expect(text).not.toContain(syntheticBmsSn)
    expect(text).not.toContain(rawSnHex)
  })

  it('识别 15 串磷酸铁锂 49.95V 满电静置与电芯压差正常', async () => {
    const first13 = Array.from({ length: 13 }, () => 3330)
    const { prober } = makeProber({
      '01:b5': u16(100),
      '01:33': u16(4995),
      '07:32': u16(100),
      '07:34': u16(4995),
      '07:19': u16(25000),
      '07:40:2': u16(3330),
      '07:40:26': cellsBytes(first13),
      '07:4d:2': u16(3330),
      '07:4e:2': u16(3330),
    })

    const report = await runBatteryDiag(prober, {}, { paceMs: 0 })
    expect(report.summary.bmsCellsMv).toHaveLength(15)
    expect(report.summary.cellDeltaMv).toBe(0)
    expect(
      report.findings.some((f) => f.level === 'ok' && f.title === '15 串磷酸铁锂满电静置电压正常'),
    ).toBe(true)
    expect(
      report.findings.some((f) => f.level === 'ok' && f.title.includes('电芯单体压差正常 (15 串')),
    ).toBe(true)
  })

  it('识别「4813 仪表口径 vs 4825 锂电 BMS」打架与 SOC 偏差', async () => {
    const { prober } = makeProber({
      '01:b5': u16(50),
      '01:33': u16(5010),
      '01:44': u16(6500), // 50% 时剩余 6500mAh => 反推满容 13000mAh
      '22:32': u16(65), // 与仪表 50% 相差 15%
      '22:34': u16(5020),
      '22:18': u16(25000),
      '22:19': u16(24800),
      '22:1b': u16(42),
      '22:10': ascii('N9BAT482512345'),
    })
    const report = await runBatteryDiag(
      prober,
      {
        serial: '0ABCDE12345678',
        modelName: '未知车型',
        authBoard: 0x09,
        appVersion: '0.9.8',
        gatt: {
          deviceName: '0ABCDE12345678',
          serviceUuid: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
          txUuid: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
          rxUuid: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
          writeWithResponse: true,
          writeWithoutResponse: true,
        },
      },
      { paceMs: 0 },
    )

    expect(report.summary.disInferredFullMah).toBe(13000)
    expect(report.findings.some((f) => f.level === 'warn' && f.title.includes('13Ah'))).toBe(true)
    expect(report.findings.some((f) => f.level === 'warn' && f.title.includes('SOC 不一致'))).toBe(true)

    const text = formatDiagReportText(report)
    expect(text).toContain('0ABC****45678')
    expect(text).toContain('N9BA****12345')
    expect(text).not.toContain('0ABCDE12345678')
    expect(text).not.toContain('N9BAT482512345')
    expect(text).toContain('握手板号: 0x09')
    expect(text).toContain('[0x22:0x32] OK')
  })

  it('无 BFG 且 BMS/电压一致时给出清晰的锂电架构结论', () => {
    const entries = [
      {
        id: 'dis_soc',
        group: 'dis' as const,
        module: 0x01,
        index: 0xb5,
        length: 2,
        label: '仪表电量 SOC',
        ok: true,
        elapsedMs: 15,
        rawHex: '5800',
        rawBytes: u16(88),
        decoded: '88%',
      },
      {
        id: 'dis_volt_33',
        group: 'dis' as const,
        module: 0x01,
        index: 0x33,
        length: 2,
        label: '仪表实时总压 (母线)',
        ok: true,
        elapsedMs: 15,
        rawHex: '4414',
        rawBytes: u16(5188),
        decoded: '51.88 V',
      },
      {
        id: 'bms22_soc',
        group: 'bms' as const,
        module: 0x22,
        index: 0x32,
        length: 2,
        label: 'BMS 电量 SOC',
        ok: true,
        elapsedMs: 15,
        rawHex: '5800',
        rawBytes: u16(88),
        decoded: '88%',
      },
      {
        id: 'bms22_volt_34',
        group: 'bms' as const,
        module: 0x22,
        index: 0x34,
        length: 2,
        label: 'BMS 实时总压',
        ok: true,
        elapsedMs: 15,
        rawHex: '4e14',
        rawBytes: u16(5198),
        decoded: '51.98 V',
      },
      {
        id: 'bms22_design_cap',
        group: 'bms' as const,
        module: 0x22,
        index: 0x18,
        length: 2,
        label: 'BMS 工厂设计容量',
        ok: true,
        elapsedMs: 15,
        rawHex: 'a861',
        rawBytes: u16(25000),
        decoded: '25000 mAh',
      },
    ]

    const { summary, findings } = analyzeBatteryDiag(entries)
    expect(summary.bfgPresent).toBe(false)
    expect(findings.some((f) => f.title.includes('未检测到铅酸计量板'))).toBe(true)
    expect(findings.some((f) => f.title.includes('SOC 一致'))).toBe(true)
    expect(findings.some((f) => f.title.includes('电压一致'))).toBe(true)
  })
})

describe('NinebotBleClient A35+ 扩展边界', () => {
  it('支持切换握手目标板模式并在未连接时安全返回 probeRegister', async () => {
    const c = new NinebotBleClient({}) as unknown as {
      getAuthBoardMode(): string
      setAuthBoardMode(mode: string): void
      probeRegister(m: number, i: number, l: number): Promise<ProbeReadResult>
    }
    expect(c.getAuthBoardMode()).toBe('auto')
    c.setAuthBoardMode('0x09')
    expect(c.getAuthBoardMode()).toBe('0x09')
    c.setAuthBoardMode('invalid')
    expect(c.getAuthBoardMode()).toBe('auto')

    const res = await c.probeRegister(0x22, 0x32, 2)
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('disconnected')
  })

  it('识别 A35+ 实机确认前缀 NADB（仅使用合成 SN）', () => {
    const syntheticSn = 'NADB0000000001'
    expect(looksLikeNinebot(syntheticSn)).toBe(true)
    expect(detectModel(syntheticSn)).toEqual({
      prefix: 'NADB',
      modelId: null,
      displayName: 'A35+',
    })
  })

  it('按扫描筛选模式构造 requestDevice 过滤器与广播过滤规则', () => {
    const svcs = ['6e400001-b5a3-f393-e0a9-e50e24dcca9e']
    const syntheticA35 = 'NADB0000000001'

    expect(buildDeviceRequestOptions('a35', svcs)).toEqual({
      filters: [{ namePrefix: 'NADB' }],
      optionalServices: svcs,
    })
    expect(matchesScanFilter(syntheticA35, 'a35')).toBe(true)
    expect(matchesScanFilter('2PDE0000000001', 'a35')).toBe(false)
    expect(matchesScanFilter('MI Band 8', 'a35')).toBe(false)

    expect(buildDeviceRequestOptions('last', svcs, syntheticA35)).toEqual({
      filters: [{ name: syntheticA35 }],
      optionalServices: svcs,
    })
    expect(matchesScanFilter(syntheticA35, 'last', syntheticA35)).toBe(true)
    expect(matchesScanFilter('NADB0000000002', 'last', syntheticA35)).toBe(false)
    // 无上次记录时安全回退到 NADB 前缀
    expect(buildDeviceRequestOptions('last', svcs, '')).toEqual({
      filters: [{ namePrefix: 'NADB' }],
      optionalServices: svcs,
    })
    expect(matchesScanFilter(syntheticA35, 'last', '')).toBe(true)

    const ninebotOpts = buildDeviceRequestOptions('ninebot', svcs)
    expect('filters' in ninebotOpts && ninebotOpts.filters.length).toBeGreaterThan(10)
    expect(matchesScanFilter('2PDE0000000001', 'ninebot')).toBe(true)
    expect(matchesScanFilter('RandomBLE', 'ninebot')).toBe(false)

    expect(buildDeviceRequestOptions('all', svcs)).toEqual({
      acceptAllDevices: true,
      optionalServices: svcs,
    })
    expect(matchesScanFilter('RandomBLE', 'all')).toBe(true)
    expect(matchesScanFilter(undefined, 'all')).toBe(true)
  })

  it('useClient 导出实例不覆盖原型方法，调用不会栈溢出', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v))
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
      clear: () => store.clear(),
    })
    try {
      const { client } = await import('../src/composables/useClient')
      client.setAuthBoardMode('0x04')
      expect(client.getAuthBoardMode()).toBe('0x04')
      client.setAuthBoardMode('auto')
      expect(client.getAuthBoardMode()).toBe('auto')
      expect(client.getGattSummary()).toBeNull()
      const res = await client.probeRegister(0x22, 0x32, 2)
      expect(res.ok).toBe(false)
      expect(res.reason).toBe('disconnected')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('v0.9.9 A35+ 实机兼容、隐藏扫描与 99% 充电监测', () => {
  it('真实 A35+ 92% 口径：0x35/0x36/0x3B 解码、反推 1200Wh、双重 FCC 告警与 0x09:0x28 脱敏', async () => {
    const synthEcuPn = 'ECUPN000000001'
    const rawEcuHex = Array.from(synthEcuPn, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')
    const synthBmsSn = 'VLAU0000000001'

    expect(isPlausibleDualTemp(new Uint8Array([0x27, 0x28]))).toBe(true)
    expect(isPlausibleDualTemp(new Uint8Array([0x5f, 0x00]))).toBe(false)
    expect(isPlausibleSoh07(new Uint8Array([0x5f, 0x00]))).toBe(true)

    const { prober } = makeProber({
      '01:b5': u16(92),
      '01:33': u16(4990),
      '01:1e': u16(1104),
      '07:32': u16(92),
      '07:34': u16(4990),
      '07:18': u16(25000),
      '07:19': u16(16250),
      '07:31': u16(14875),
      '07:35': new Uint8Array([0x5f, 0x00]),
      '07:36': new Uint8Array([0x27, 0x28]),
      '07:3b': u16(14875),
      '07:1b': u16(134),
      '07:10': ascii(synthBmsSn),
      '09:28': ascii(synthEcuPn),
    })

    const report = await runBatteryDiag(
      prober,
      { serial: 'NADB0000000001', modelName: 'A35+', authBoard: 0x04, appVersion: '0.9.9' },
      { paceMs: 0 },
    )

    expect(report.summary.bmsSoh).toBe(95)
    expect(report.summary.bmsTempC).toEqual([19, 20])
    expect(report.summary.bmsBalanceMask).toBeNull()
    expect(report.summary.disInferredFullWh).toBe(1200)
    expect(
      report.findings.some(
        (f) => f.level === 'warn' && f.title === '仪表标称能量与 BMS 满充容量口径不一致',
      ),
    ).toBe(true)
    expect(
      report.findings.some((f) => f.level === 'warn' && f.title === 'BMS 满充学习容量 (FCC) 明显偏低'),
    ).toBe(true)

    const text = formatDiagReportText(report)
    expect(text).toContain('(反推满电 1200Wh)')
    expect(text).toContain('[0x09:0x28] OK')
    expect(text).toContain('hex=[masked]')
    expect(text).toContain('ECUP****00001')
    expect(text).not.toContain(synthEcuPn)
    expect(text).not.toContain(rawEcuHex)
    expect(text).not.toContain(synthBmsSn)
  })

  it('0x07 偶发超时自动重试一次且不重复生成 DiagEntry', async () => {
    const counts = new Map<string, number>()
    const prober = async (m: number, i: number, l: number): Promise<ProbeReadResult> => {
      const k = keyOf(m, i)
      const kl = keyOf(m, i, l)
      const n = (counts.get(kl) ?? 0) + 1
      counts.set(kl, n)
      if (k === '01:b5') return { ok: true, data: u16(92), elapsedMs: 10 }
      if (k === '07:32') return { ok: true, data: u16(92), elapsedMs: 12 }
      if (k === '07:34') return { ok: true, data: u16(4990), elapsedMs: 12 }
      if (k === '07:1a') {
        return n === 1
          ? { ok: false, data: null, reason: 'timeout', error: 'TIMEOUT', elapsedMs: 20 }
          : { ok: true, data: u16(4800), elapsedMs: 15 }
      }
      if (k === '07:33') {
        return n === 1
          ? { ok: false, data: null, reason: 'timeout', error: 'TIMEOUT', elapsedMs: 20 }
          : { ok: true, data: u16(-250 & 0xffff), elapsedMs: 15 }
      }
      return { ok: false, data: null, reason: 'timeout', error: 'TIMEOUT', elapsedMs: 10 }
    }

    const report = await runBatteryDiag(prober, {}, { paceMs: 0, bmsRetries: 1 })
    expect(report.summary.bmsDesignVoltageV).toBeCloseTo(48.0, 2)
    expect(report.summary.bmsCurrentA).toBeCloseTo(-2.5, 2)
    expect(report.entries.filter((e) => e.module === 0x07 && e.index === 0x1a)).toHaveLength(1)
    expect(report.entries.filter((e) => e.module === 0x07 && e.index === 0x33)).toHaveLength(1)
  })

  it('0x40 超时后自动探测备选电芯基址 0x60 并读取 15 串', async () => {
    const c13 = Array.from({ length: 13 }, () => 3330)
    const { callsWithLen, prober } = makeProber({
      '01:b5': u16(100),
      '01:33': u16(4995),
      '07:32': u16(100),
      '07:34': u16(4995),
      '07:19': u16(25000),
      '07:60:2': u16(3330),
      '07:60:26': cellsBytes(c13),
      '07:6d:2': u16(3330),
      '07:6e:2': u16(3330),
    })

    const report = await runBatteryDiag(prober, {}, { paceMs: 0 })
    expect(callsWithLen).toContain('07:40:2')
    expect(callsWithLen).toContain('07:60:2')
    expect(callsWithLen).toContain('07:60:26')
    expect(report.summary.bmsCellsMv).toHaveLength(15)
    expect(report.summary.cellDeltaMv).toBe(0)
  })

  it('scanBmsRegisters 跳过 0x10、命中电芯首地址后自动展开 16 串并支持手动停止', async () => {
    const map: Record<string, Uint8Array | 'timeout'> = {
      '07:3c': new Uint8Array([42, 44]), // 22℃ / 24℃
      '07:60': u16(3820),
    }
    for (let i = 1; i <= 12; i++) {
      map[keyOf(0x07, 0x60 + i)] = u16(3820 + i)
    }

    const { calls, prober } = makeProber(map)
    const report = await scanBmsRegisters(
      prober,
      0x07,
      { serial: 'NADB0000000001', appVersion: '0.9.9' },
      { paceMs: 0 },
    )

    expect(calls).not.toContain('07:10')
    for (let idx = 0x10; idx <= 0x16; idx++) {
      expect(BMS_HIDDEN_SCAN_INDICES).not.toContain(idx)
      expect(calls).not.toContain(`07:${idx.toString(16).padStart(2, '0')}`)
    }
    expect(calls).toContain('07:61')
    expect(calls).toContain('07:6f')
    expect(report.aborted).toBe(false)
    expect(report.hits.some((h) => h.index === 0x60 && h.looksLikeCellMv)).toBe(true)
    expect(report.hits.some((h) => h.index === 0x6c && h.looksLikeCellMv)).toBe(true)
    expect(report.hits.some((h) => h.index === 0x3c && h.looksLikeTemp)).toBe(true)

    const text = formatBmsScanReportText(report)
    expect(text).toContain('[疑似电芯电压 3.820V]')
    expect(text).toContain('[疑似双温 22℃/24℃]')
    expect(text).toContain('NADB****00001')
    expect(text).not.toContain('NADB0000000001')

    let seenCalls = 0
    const stopped = await scanBmsRegisters(
      async (m, i, l) => {
        seenCalls++
        return prober(m, i, l)
      },
      0x07,
      {},
      { paceMs: 0, shouldStop: () => seenCalls >= 3 },
    )
    expect(stopped.aborted).toBe(true)
    expect(stopped.probedCount).toBe(3)
  })

  it('readChargingSample 与 formatChargeLogText 正确解析充电电流/剩余满充时间与断连停止', async () => {
    const { prober } = makeProber({
      '01:b5': u16(99),
      '01:33': u16(5410),
      '01:39': u16(45),
      '07:32': u16(99),
      '07:34': u16(5412),
      '07:33': u16(320),
      '07:31': u16(16100),
      '07:19': u16(16250),
      '07:36': new Uint8Array([41, 42]),
    })

    const sample = await readChargingSample(prober, 0x07, 500, 0)
    expect(sample.disconnected).toBe(false)
    expect(sample.disSoc).toBe(99)
    expect(sample.bmsSoc).toBe(99)
    expect(sample.disVoltV).toBeCloseTo(54.1, 2)
    expect(sample.bmsVoltV).toBeCloseTo(54.12, 2)
    expect(sample.bmsCurrentA).toBeCloseTo(3.2, 2)
    expect(sample.disTimeFullMin).toBe(45)
    expect(sample.bmsRemMah).toBe(16100)
    expect(sample.bmsFullMah).toBe(16250)
    expect(sample.bmsTempC).toEqual([21, 22])

    const logText = formatChargeLogText([sample], { serial: 'NADB0000000001', appVersion: '0.9.9' })
    expect(logText).toContain('3.20A')
    expect(logText).toContain('45min')
    expect(logText).toContain('21/22℃')
    expect(logText).toContain('NADB****00001')
    expect(logText).not.toContain('NADB0000000001')

    const { calls: discCalls, prober: discProber } = makeProber({
      '01:b5': u16(99),
      '01:33': u16(5410),
      '01:39': u16(45),
      '07:32': 'disconnected',
      '07:34': u16(5412),
    })
    const discSample = await readChargingSample(discProber, 0x07, 500, 0)
    expect(discSample.disconnected).toBe(true)
    expect(discCalls).not.toContain('07:34')
  })
})

describe('v0.9.10 A35+ FW 0x0916 0x41..0x4F 15串铁锂读取与 SN 切片隔离', () => {
  it('0x40 超时后从 0x41..0x4F 读出 15 串磷酸铁锂（覆盖块读与 2B 逐串回退，检出单串离群压差）', async () => {
    const first13 = [...Array.from({ length: 12 }, () => 3329), 3180]
    const { callsWithLen, prober } = makeProber({
      '01:b5': u16(100),
      '01:33': u16(4979),
      '07:32': u16(100),
      '07:34': u16(4979),
      '07:19': u16(16250),
      '07:41:2': u16(3329),
      '07:41:26': cellsBytes(first13),
      '07:4e:2': u16(3329),
      '07:4f:2': u16(3329),
    })

    const blkReport = await runBatteryDiag(
      prober,
      { serial: 'NADB0000000001', modelName: 'A35+', appVersion: '0.9.10' },
      { paceMs: 0 },
    )
    expect(callsWithLen).toContain('07:40:2')
    expect(callsWithLen).toContain('07:41:2')
    expect(callsWithLen).toContain('07:41:26')
    expect(blkReport.summary.bmsCellsMv).toHaveLength(15)
    expect(blkReport.summary.cellMinMv).toBe(3180)
    expect(blkReport.summary.cellMaxMv).toBe(3329)
    expect(blkReport.summary.cellDeltaMv).toBe(149)
    expect(
      blkReport.findings.some((f) => f.level === 'ok' && f.title === '15 串磷酸铁锂满电静置电压正常'),
    ).toBe(true)
    expect(
      blkReport.findings.some((f) => f.level === 'warn' && f.title.includes('电芯单体压差偏大 (149 mV)')),
    ).toBe(true)

    const seqCells = [...Array.from({ length: 13 }, (_, i) => 3325 + (i % 3)), 3180, 3329]
    const seqMap: Record<string, Uint8Array | 'timeout'> = {
      '01:b5': u16(100),
      '01:33': u16(4980),
      '07:32': u16(100),
      '07:34': u16(4980),
      '07:41:2': u16(seqCells[0]!),
      '07:41:26': 'timeout',
    }
    for (let i = 1; i < 15; i++) {
      seqMap[keyOf(0x07, 0x41 + i, 2)] = u16(seqCells[i]!)
    }
    const { callsWithLen: seqCalls, prober: seqProber } = makeProber(seqMap)
    const seqReport = await runBatteryDiag(seqProber, { appVersion: '0.9.10' }, { paceMs: 0 })
    expect(seqCalls).toContain('07:41:26')
    expect(seqCalls).toContain('07:4f:2')
    expect(seqReport.summary.bmsCellsMv).toEqual(seqCells)
    expect(seqReport.summary.cellMinMv).toBe(3180)
  })

  it('scanBmsRegisters 跳过 0x10..0x16 SN 切片并在 0x41 命中电芯电压时自动展开 0x42..0x50', async () => {
    const map: Record<string, Uint8Array | 'timeout'> = {}
    for (let idx = 0x41; idx <= 0x4f; idx++) {
      map[keyOf(0x07, idx)] = u16(3329)
    }
    const { calls, prober } = makeProber(map)
    const report = await scanBmsRegisters(
      prober,
      0x07,
      { serial: 'NADB0000000001', appVersion: '0.9.10' },
      { paceMs: 0 },
    )

    for (let idx = 0x10; idx <= 0x16; idx++) {
      expect(calls).not.toContain(`07:${idx.toString(16).padStart(2, '0')}`)
    }
    for (let idx = 0x43; idx <= 0x4f; idx++) {
      expect(calls).toContain(`07:${idx.toString(16).padStart(2, '0')}`)
    }
    expect(calls).toContain('07:50')
    expect(report.hits.filter((h) => h.looksLikeCellMv)).toHaveLength(15)
  })
})

describe('v0.9.12 低电量剩余容量单位修正与 0x07 超时回退保护', () => {
  it('detectCapacityScale 与 normalizeRemainingCapacityMah 区分 1mAh 与 ×10mAh 协议', () => {
    // 1 mAh 协议（如 25Ah / 16.25Ah）
    expect(detectCapacityScale(16250, 25000)).toBe(1)
    expect(normalizeRemainingCapacityMah(3600, 16250, 25000)).toBe(3600)
    expect(normalizeRemainingCapacityMah(800, 16250, 25000)).toBe(800)
    expect(normalizeRemainingCapacityMah(0, 16250, 25000)).toBe(0)

    // 无参考满容/设计容时默认按 1mAh 解释，不盲目 ×10
    expect(detectCapacityScale(null, null)).toBe(1)
    expect(normalizeRemainingCapacityMah(3600, null, null)).toBe(3600)
    expect(normalizeRemainingCapacityMah(450, null, null)).toBe(450)

    // 老款 ×10 mAh 协议（如 24Ah / 25Ah 写作 2400 / 2500）
    expect(detectCapacityScale(2400, 2500)).toBe(10)
    expect(normalizeRemainingCapacityMah(480, 2400, 2500)).toBe(4800)
    expect(normalizeRemainingCapacityMah(0, 2400, 2500)).toBe(0)
  })

  it('低电量 19% 全景诊断正确显示 3600mAh (3.60Ah / 22%) 且不误报 222%', async () => {
    const c13 = [3276, 3278, 3276, 3273, 3275, 3278, 3275, 3278, 3276, 3278, 3271, 3278, 3272]
    const { prober } = makeProber({
      '01:b5': u16(19),
      '01:33': u16(4913),
      '01:1e': u16(228),
      '07:32': u16(19),
      '07:34': u16(4913),
      '07:18': u16(25000),
      '07:19': u16(16250),
      '07:31': u16(3600),
      '07:3b': u16(3600),
      '07:10': ascii('VLAU0000000001'),
      '07:41:2': u16(3276),
      '07:41:26': cellsBytes(c13),
      '07:4e:2': u16(3272),
      '07:4f:2': u16(3274),
    })

    const report = await runBatteryDiag(
      prober,
      { serial: 'NADB0000000001', modelName: 'A35+', authBoard: 0x04, appVersion: '0.9.12' },
      { paceMs: 0 },
    )

    expect(report.summary.bmsRemMah).toBe(3600)
    const fccFinding = report.findings.find((f) => f.title === 'BMS 满充学习容量 (FCC) 明显偏低')
    expect(fccFinding).toBeDefined()
    expect(fccFinding!.detail).toContain('当前剩余 3.60 Ah ÷ 16.25 Ah ≈ 22%')
    expect(fccFinding!.detail).not.toContain('222%')

    const text = formatDiagReportText(report)
    expect(text).toContain('BMS剩余=3600mAh')
    expect(text).toContain('[0x07:0x31] OK')
    expect(text).toContain('3600 mAh (3.60 Ah)')
    expect(text).not.toContain('@×10mAh')
  })

  it('readChargingSample 低电量时按 0x19 满充单位解析剩余容量 800mAh', async () => {
    const { prober } = makeProber({
      '01:b5': u16(5),
      '01:33': u16(4720),
      '07:32': u16(5),
      '07:34': u16(4720),
      '07:33': u16(200),
      '07:31': u16(800),
      '07:19': u16(16250),
    })
    const sample = await readChargingSample(prober, 0x07, 500, 0)
    expect(sample.bmsFullMah).toBe(16250)
    expect(sample.bmsRemMah).toBe(800)
  })

  it('0x07:0x34 超时时优先用单体电压之和而非标称 48.00V，且 0x07:0x1b 超时不把 0x59=0 误报为 0 次循环', async () => {
    const first13 = Array.from({ length: 13 }, () => 3260)
    const { prober } = makeProber({
      '01:b5': u16(39),
      '01:33': u16(4889),
      '07:32': u16(39),
      '07:34': 'timeout',
      '07:1a': u16(4800),
      '07:18': u16(25000),
      '07:19': u16(16250),
      '07:31': u16(6622),
      '07:1b': 'timeout',
      '07:59': u16(0),
      '07:41:2': u16(3260),
      '07:41:26': cellsBytes(first13),
      '07:4e:2': u16(3260),
      '07:4f:2': u16(3260),
    })

    const report = await runBatteryDiag(
      prober,
      { serial: 'NADB0000000001', modelName: 'A35+', authBoard: 0x04, appVersion: '0.9.12' },
      { paceMs: 0 },
    )

    expect(report.summary.bmsVoltageV).toBeCloseTo(48.9, 2)
    expect(report.summary.bmsDesignVoltageV).toBeCloseTo(48.0, 2)
    expect(report.summary.bmsCycles).toBeNull()
    const bmsFinding = report.findings.find((f) => f.title === '已读到原厂锂电 BMS 遥测')
    expect(bmsFinding!.detail).toContain('总压 48.90V')
    expect(bmsFinding!.detail).not.toContain('循环 0 次')
  })
})

