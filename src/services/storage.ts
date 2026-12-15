/** localStorage 的类型化封装：所有持久化都走这里，方便将来换 IndexedDB */

const PREFIX = 'nb.'

export const loadJson = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(PREFIX + key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

export const saveJson = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value))
  } catch {
    /* 隐私模式 / 配额满，忽略 */
  }
}

export const loadText = (key: string, fallback = ''): string => {
  try {
    return localStorage.getItem(PREFIX + key) ?? fallback
  } catch {
    return fallback
  }
}

export const saveText = (key: string, value: string): void => {
  try {
    localStorage.setItem(PREFIX + key, value)
  } catch {
    /* ignore */
  }
}

/** 已配对车辆的 secret（key = SN） */
export type SecretMap = Record<string, string>
export const loadSecrets = (): SecretMap => loadJson<SecretMap>('secrets', {})
export const saveSecret = (serial: string, hex: string): void =>
  saveJson('secrets', { ...loadSecrets(), [serial]: hex })
export const deleteSecret = (serial: string): void => {
  const all = loadSecrets()
  if (serial in all) {
    delete all[serial]
    saveJson('secrets', all)
  }
}
export const clearSecrets = (): void => saveJson('secrets', {})

/** BGF profile 原值备份（key = SN） */
export type ProfileBackup = Record<string, number>
export const loadBackups = (): ProfileBackup => loadJson<ProfileBackup>('bfgBackup', {})
export const saveBackup = (serial: string, profile: number): void => {
  const all = loadBackups()
  if (all[serial] === undefined) saveJson('bfgBackup', { ...all, [serial]: profile })
}