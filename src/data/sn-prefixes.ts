/**
 * 九号支持机型的序列号前缀
 *
 * 除下列取自上游 NinebotDebug 的 MODEL_ENTRIES（20 条 / 19 个唯一前缀）外，另含实机验证新增：
 *   2PDE MzMIX 2025 · 2PDA MzMAX 2025 / MMAX2 110P · 0WDA MzMIX 2024
 *   2PDD Mz110 · 2VDA MMAX110 Mk2 · 1RDA MMAX2 110P · 1RDF MMAX2 110P EVA
 *   N4DE Dz110P · N4DI Dz110P Mk2 · 1PDB Kz110 · 0KDK F2z110 MAX
 *   0MDA Cz90 · 26DA Fz1 60 · 36DB Fz3 110 · 36DC Fz3 30 · 3QDB Fz5 110
 *   4LDA Mz3 30 · 4LDB Mz3 30 闪骑 · 2HDC N3 70c
 *   实机验证新增：NADB A35+
 *
 * 用途：Web Bluetooth 的 requestDevice 只支持 namePrefix / name / 服务 UUID 过滤，
 * 用这些前缀把系统选择器里的设备收窄到九号车辆。
 */

export interface SnPrefixInfo {
  prefix: string
  model: string
}

export const SN_PREFIXES: SnPrefixInfo[] = [
  { prefix: '2PDE', model: 'MzMIX 2025' },
  { prefix: '2PDA', model: 'MzMAX 2025 / MMAX2 110P' },
  { prefix: '0WDA', model: 'MzMIX 2024' },
  { prefix: '2PDD', model: 'Mz110' },
  { prefix: '2VDA', model: 'MMAX110 Mk2' },
  { prefix: '1RDA', model: 'MMAX2 110P' },
  { prefix: '1RDF', model: 'MMAX2 110P EVA' },
  { prefix: 'N4DE', model: 'Dz110P' },
  { prefix: 'N4DI', model: 'Dz110P Mk2' },
  { prefix: '1PDB', model: 'Kz110' },
  { prefix: '0KDK', model: 'F2z110 MAX' },
  { prefix: '0MDA', model: 'Cz90' },
  { prefix: '26DA', model: 'Fz1 60' },
  { prefix: '36DB', model: 'Fz3 110' },
  { prefix: '36DC', model: 'Fz3 30' },
  { prefix: '3QDB', model: 'Fz5 110' },
  { prefix: '4LDA', model: 'Mz3 30' },
  { prefix: '4LDB', model: 'Mz3 30 闪骑' },
  { prefix: '2HDC', model: 'N3 70c' },
  { prefix: 'NADB', model: 'A35+' },
]

/** 供 UI 展示的一行说明 */
export const SN_PREFIX_LABEL = SN_PREFIXES.map((p) => p.prefix).join(' / ')

/** 名字是否像九号的序列号（前缀命中即认为像） */
export function looksLikeNinebot(name: string | null | undefined): boolean {
  if (!name) return false
  const upper = name.trim().toUpperCase()
  return SN_PREFIXES.some((p) => upper.startsWith(p.prefix))
}

/** Web Bluetooth 的 filters 参数 */
export function snFilters(): Array<{ namePrefix: string }> {
  return SN_PREFIXES.map((p) => ({ namePrefix: p.prefix }))
}

/** 当前实机适配的九号 A35+ 默认序列号前缀 */
export const A35_PREFIX = 'NADB'

export type ScanFilterMode = 'a35' | 'last' | 'ninebot' | 'all'

/** 按当前扫描筛选模式判断广播名是否保留 */
export function matchesScanFilter(
  name: string | null | undefined,
  mode: ScanFilterMode,
  lastDeviceName?: string,
): boolean {
  if (mode === 'all') return true
  if (!name) return false
  const upper = name.trim().toUpperCase()
  if (mode === 'last') {
    const target = (lastDeviceName ?? '').trim().toUpperCase()
    return target ? upper === target : upper.startsWith(A35_PREFIX)
  }
  if (mode === 'a35') return upper.startsWith(A35_PREFIX)
  return looksLikeNinebot(name)
}

/** 构造 Web Bluetooth requestDevice 选项 */
export function buildDeviceRequestOptions(
  mode: ScanFilterMode,
  optionalServices: string[],
  lastDeviceName?: string,
):
  | { acceptAllDevices: true; optionalServices: string[] }
  | { filters: Array<{ name: string } | { namePrefix: string }>; optionalServices: string[] } {
  if (mode === 'all') {
    return { acceptAllDevices: true, optionalServices }
  }
  if (mode === 'last') {
    const target = (lastDeviceName ?? '').trim()
    if (target) {
      return { filters: [{ name: target }], optionalServices }
    }
    return { filters: [{ namePrefix: A35_PREFIX }], optionalServices }
  }
  if (mode === 'a35') {
    return { filters: [{ namePrefix: A35_PREFIX }], optionalServices }
  }
  return { filters: snFilters(), optionalServices }
}
