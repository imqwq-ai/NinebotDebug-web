import { describe, expect, it, vi } from 'vitest'
import {
  BMS07_FALLBACK_PROBES,
  BMS22_PROBES,
  BFG_HEAD_PROBES,
  BFG_TAIL_PROBES,
  DIS_PROBES,
  VCU_MCU_PROBES,
  analyzeBatteryDiag,
  decodeAscii,
  decodeRegisterPreview,
  formatDiagReportText,
  normalizeCapacityMah,
  readInt16LE,
  readUintLE,
  runBatteryDiag,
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

const keyOf = (mod: number, idx: number): string =>
  `${mod.toString(16).padStart(2, '0')}:${idx.toString(16).padStart(2, '0')}`

function makeProber(
  map: Record<string, Uint8Array | 'timeout' | 'disconnected'>,
): {
  calls: string[]
  prober: (m: number, i: number, l: number, t?: number) => Promise<ProbeReadResult>
} {
  const calls: string[] = []
  const prober = async (m: number, i: number): Promise<ProbeReadResult> => {
    const k = keyOf(m, i)
    calls.push(k)
    const spec = map[k]
    if (!spec || spec === 'timeout') {
      return { ok: false, data: null, reason: 'timeout', error: 'TIMEOUT', elapsedMs: 12 }
    }
    if (spec === 'disconnected') {
      return { ok: false, data: null, reason: 'disconnected', error: '断开', elapsedMs: 5 }
    }
    return { ok: true, data: spec, elapsedMs: 18 }
  }
  return { calls, prober }
}

describe('battery-diag 解码辅助', () => {
  it('正确解析小端无符号与有符号整数', () => {
    expect(readUintLE(new Uint8Array([0x82]))).toBe(0x82)
    expect(readUintLE(u16(25000))).toBe(25000)
    expect(readUintLE(u32(123456))).toBe(123456)
    expect(readInt16LE(new Uint8Array([0x9c, 0xff]))).toBe(-100) // -1.00 A
    expect(readInt16LE(u16(320))).toBe(320)
  })

  it('正确解析 ASCII、容量单位归一化与通用预览', () => {
    expect(decodeAscii(ascii('NBAT2500123456'))).toBe('NBAT2500123456')
    expect(normalizeCapacityMah(25000)).toBe(25000)
    expect(normalizeCapacityMah(2500)).toBe(25000) // x10 mAh 协议兼容
    expect(normalizeCapacityMah(0)).toBeNull()
    expect(decodeRegisterPreview(u16(5120))).toContain('u=5120')
  })

  it('各模块探测定义内置解码正常', () => {
    const socDef = DIS_PROBES.find((d) => d.index === 0xb5)!
    expect(socDef.decode(u16(85))).toBe('85%')

    const voltDef = DIS_PROBES.find((d) => d.index === 0xb1)!
    expect(voltDef.decode(u16(5142))).toBe('51.42 V (raw 5142)')

    const cfgDef = DIS_PROBES.find((d) => d.index === 0x92)!
    expect(cfgDef.decode(u16(0x0003))).toContain('48V')

    const odoDef = DIS_PROBES.find((d) => d.index === 0xb7)!
    expect(odoDef.decode(u32(1234560))).toBe('1234.56 km')

    const tempDef = BMS22_PROBES.find((d) => d.index === 0x35)!
    expect(tempDef.decode(new Uint8Array([45, 48]))).toBe('25℃ / 28℃ (raw 45, 48)')

    const bfgProfDef = BFG_HEAD_PROBES.find((d) => d.index === 0x00)!
    expect(bfgProfDef.decode(new Uint8Array([0x82]))).toContain('48V · 13.0 Ah')
  })
})

describe('runBatteryDiag 编排逻辑', () => {
  it('0x22 有应答时不触发 0x07 兜底；0x10 头部无应答时自动短路跳过', async () => {
    const { calls, prober } = makeProber({
      '01:b5': u16(90),
      '01:b1': u16(5210),
      '22:32': u16(90),
      '22:1a': u16(5220),
      '22:18': u16(25000),
      '22:19': u16(24800),
      '22:10': ascii('NB25A123456789'),
    })
    const report = await runBatteryDiag(
      prober,
      { serial: 'A35P2301A12345', modelName: '未知车型', authBoard: 0x09, appVersion: '0.9.7' },
      { paceMs: 0 },
    )

    expect(report.abortedDisconnected).toBe(false)
    expect(report.summary.bmsModule).toBe(0x22)
    expect(report.summary.bfgPresent).toBe(false)
    // 不应探测 0x07 和 BFG 尾部 0x1c/0x0e/0x0f
    expect(calls.some((c) => c.startsWith('07:'))).toBe(false)
    expect(calls).not.toContain('10:1c')
    expect(calls).toHaveLength(
      DIS_PROBES.length + BMS22_PROBES.length + BFG_HEAD_PROBES.length + VCU_MCU_PROBES.length,
    )
    // 超时不中断，继续跑完 VCU/MCU
    expect(calls).toContain('09:03')
    expect(calls).toContain('20:10')
  })

  it('0x22 全超时时触发 0x07 兜底，且 0x10 有应答时继续读 BFG 尾部寄存器', async () => {
    const { calls, prober } = makeProber({
      '01:b5': u16(70),
      '07:32': u16(70),
      '07:1a': u16(5100),
      '10:00': new Uint8Array([0x82]),
      '10:02': new Uint8Array([70]),
      '10:1c': u16(13000),
    })
    const report = await runBatteryDiag(prober, {}, { paceMs: 0 })

    expect(report.summary.bmsModule).toBe(0x07)
    expect(report.summary.bfgPresent).toBe(true)
    expect(report.summary.bfgCapMah).toBe(13000)
    expect(calls).toContain('07:32')
    expect(calls).toContain('10:1c')
    expect(calls).toHaveLength(
      DIS_PROBES.length +
        BMS22_PROBES.length +
        BMS07_FALLBACK_PROBES.length +
        BFG_HEAD_PROBES.length +
        BFG_TAIL_PROBES.length +
        VCU_MCU_PROBES.length,
    )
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
  it('识别「4813 仪表口径 vs 4825 锂电 BMS」打架与 SOC 偏差', async () => {
    const { prober } = makeProber({
      '01:b5': u16(50),
      '01:b1': u16(5010),
      '01:44': u16(6500), // 50% 时剩余 6500mAh => 反推满容 13000mAh
      '22:32': u16(65), // 与仪表 50% 相差 15%
      '22:1a': u16(5020),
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
        appVersion: '0.9.7',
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
        id: 'dis_volt_b1',
        group: 'dis' as const,
        module: 0x01,
        index: 0xb1,
        length: 2,
        label: '仪表实时电压',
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
        id: 'bms22_volt_1a',
        group: 'bms' as const,
        module: 0x22,
        index: 0x1a,
        length: 2,
        label: 'BMS 电压 A',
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
        label: 'BMS 设计容量',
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
