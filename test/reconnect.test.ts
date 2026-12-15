import { afterEach, describe, expect, it, vi } from 'vitest'
import { NinebotBleClient } from '../src/protocol/vendor/client'
import { Encryption2 } from '../src/protocol/vendor/encryption2'
import { UUID_RX_NORDIC, UUID_SERVICE_NORDIC, UUID_TX_NORDIC } from '../src/protocol/vendor/constants'

type ListenerFn = (event: any) => void

class MockEmitter {
  private listeners = new Map<string, Set<ListenerFn>>()

  addEventListener(type: string, fn: ListenerFn): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(fn)
  }

  removeEventListener(type: string, fn: ListenerFn): void {
    this.listeners.get(type)?.delete(fn)
  }

  emit(type: string, event: any): void {
    const set = this.listeners.get(type)
    if (!set) return
    for (const fn of [...set]) {
      fn(event)
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

interface MockScooterOptions {
  name?: string
  serial?: string
  board?: number
  savedKey?: boolean
  vehicleSecret?: Uint8Array
  authMode?: 'ok' | 'timeout' | 'wrong-key-reply'
  chunkSize?: number
}

function createMockScooter(opts: MockScooterOptions = {}) {
  const name = opts.name ?? 'NADB0000000001'
  const serial = opts.serial ?? name
  const board = opts.board ?? 0x04
  const savedKey = opts.savedKey ?? true
  const vehicleSecret =
    opts.vehicleSecret ??
    new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
  const authParam = new Uint8Array(16).fill(0x42)

  let authMode = opts.authMode ?? 'ok'
  let chunkSize = opts.chunkSize ?? 0
  let precommCount = 0
  let authCount = 0
  let connectCount = 0
  let disconnectCount = 0
  let stopNotificationsCount = 0

  const deviceEmitter = new MockEmitter()
  const rxEmitter = new MockEmitter()

  let encPromise: Promise<any> | null = null
  const getEnc = () => {
    if (!encPromise) encPromise = Encryption2.create(name)
    return encPromise
  }

  const pushWire = (wire: Uint8Array) => {
    const step = chunkSize > 0 ? chunkSize : wire.length
    for (let offset = 0; offset < wire.length; offset += step) {
      const slice = wire.slice(offset, Math.min(offset + step, wire.length))
      const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength)
      queueMicrotask(() => {
        rxEmitter.emit('characteristicvaluechanged', { target: { value: view } })
      })
    }
  }

  const rxChar = {
    uuid: UUID_RX_NORDIC,
    properties: { notify: true },
    addEventListener: (t: string, fn: ListenerFn) => rxEmitter.addEventListener(t, fn),
    removeEventListener: (t: string, fn: ListenerFn) => rxEmitter.removeEventListener(t, fn),
    startNotifications: async () => {},
    stopNotifications: async () => {
      stopNotificationsCount++
    },
    listenerCount: (t: string) => rxEmitter.listenerCount(t),
  }

  const txChar = {
    uuid: UUID_TX_NORDIC,
    properties: { write: true, writeWithoutResponse: true },
    writeValueWithResponse: async (bytes: Uint8Array) => {
      const enc = await getEnc()
      const wire = new Uint8Array(bytes)

      // Check initial 0x5B precomm frame
      const maybeInitial = enc.decryptInitial(wire)
      if (maybeInitial.length >= 7 && maybeInitial[0] === 0x5a && maybeInitial[1] === 0xa5 && maybeInitial[5] === 0x5b) {
        if (maybeInitial[4] !== board) return
        precommCount++
        const plain = new Uint8Array(37)
        plain.set([0x5a, 0xa5, 0x1e, board, 0x3e, 0x5b, savedKey ? 1 : 0], 0)
        plain.set(authParam, 7)
        const snBytes = new TextEncoder().encode(serial.padEnd(14, '\0').slice(0, 14))
        plain.set(snBytes, 23)
        pushWire(enc.encryptInitial(plain))
        return
      }

      // Otherwise check session 0x5D auth frame
      authCount++
      if (authMode === 'timeout') {
        return
      }
      await enc.establish(vehicleSecret, authParam)
      if (authMode === 'wrong-key-reply') {
        const counter = ((wire[wire.length - 2]! & 0xff) << 8) | (wire[wire.length - 1]! & 0xff)
        const replyPlain = new Uint8Array([0x5a, 0xa5, 0x00, board, 0x3e, 0x5d, 0x01])
        const replyWire = await enc.encryptFrame(counter, replyPlain)
        pushWire(replyWire)
        return
      }
      const decoded = await enc.decryptFrame(wire)
      if (!decoded.valid) {
        return
      }
      if (decoded.plain[5] === 0x5d) {
        const replyPlain = new Uint8Array([0x5a, 0xa5, 0x00, board, 0x3e, 0x5d, 0x01])
        const replyWire = await enc.encryptFrame(decoded.counter, replyPlain)
        pushWire(replyWire)
      }
    },
  }

  const service = {
    uuid: UUID_SERVICE_NORDIC,
    getCharacteristic: async (uuid: string) => {
      if (uuid === UUID_TX_NORDIC) return txChar
      if (uuid === UUID_RX_NORDIC) return rxChar
      throw new Error(`Unexpected characteristic ${uuid}`)
    },
  }

  const gattServer = {
    connected: false,
    connect: async () => {
      connectCount++
      gattServer.connected = true
      return gattServer
    },
    disconnect: () => {
      if (!gattServer.connected) return
      gattServer.connected = false
      disconnectCount++
      deviceEmitter.emit('gattserverdisconnected', { target: device })
    },
    getPrimaryService: async (uuid: string) => {
      if (uuid === UUID_SERVICE_NORDIC) return service
      throw new Error(`Service ${uuid} not found`)
    },
  }

  const device = {
    id: `mock-${name}`,
    name,
    gatt: gattServer,
    addEventListener: (t: string, fn: ListenerFn) => deviceEmitter.addEventListener(t, fn),
    removeEventListener: (t: string, fn: ListenerFn) => deviceEmitter.removeEventListener(t, fn),
    listenerCount: (t: string) => deviceEmitter.listenerCount(t),
  }

  return {
    device,
    gattServer,
    rxChar,
    vehicleSecret,
    setAuthMode: (m: 'ok' | 'timeout' | 'wrong-key-reply') => {
      authMode = m
    },
    setChunkSize: (n: number) => {
      chunkSize = n
    },
    stats: () => ({
      precommCount,
      authCount,
      connectCount,
      disconnectCount,
      stopNotificationsCount,
      deviceListeners: deviceEmitter.listenerCount('gattserverdisconnected'),
      rxListeners: rxEmitter.listenerCount('characteristicvaluechanged'),
    }),
  }
}

function createClient(listener: Record<string, unknown> = {}) {
  return new NinebotBleClient(listener) as unknown as NinebotBleClient & {
    authenticated: boolean
    login(key: Uint8Array, options?: { disconnectOnFail?: boolean; timeoutMs?: number }): Promise<void>
  }
}

describe('BLE 重连死循环与监听器清理回归测试', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('connect() 后紧接着 login(validKey) 复用新鲜 identity，只发 1 次 0x5B 并完成认证', async () => {
    const scooter = createMockScooter()
    const client = createClient()

    await client.connect('', scooter.device as any)
    expect(scooter.stats().precommCount).toBe(1)

    await client.login(scooter.vehicleSecret)
    expect(scooter.stats().precommCount).toBe(1)
    expect(scooter.stats().authCount).toBe(1)
    expect(client.authenticated).toBe(true)
    expect(scooter.gattServer.connected).toBe(true)
  })

  it('login(wrongKey) 超时抛出认证超时，但保持 GATT 连接不断开且不触发 onDisconnected', async () => {
    const scooter = createMockScooter({ authMode: 'timeout' })
    const onDisconnected = vi.fn()
    const client = createClient({ onDisconnected })

    await client.connect('', scooter.device as any)
    const wrongKey = new Uint8Array(16).fill(0x99)

    await expect(client.login(wrongKey, { timeoutMs: 80 })).rejects.toThrow(/认证超时/)
    expect(scooter.gattServer.connected).toBe(true)
    expect(client.authenticated).toBe(false)
    expect(onDisconnected).not.toHaveBeenCalled()
  })

  it('login(wrongKey) 收到不同密钥加密的回复导致 MAC 校验失败时，保持 GATT 连接不断开', async () => {
    const scooter = createMockScooter({ authMode: 'wrong-key-reply' })
    const onDisconnected = vi.fn()
    const client = createClient({ onDisconnected })

    await client.connect('', scooter.device as any)
    const wrongKey = new Uint8Array(16).fill(0xaa)

    await expect(client.login(wrongKey, { timeoutMs: 200 })).rejects.toThrow(/MAC 校验失败/)
    expect(scooter.gattServer.connected).toBe(true)
    expect(client.authenticated).toBe(false)
    expect(onDisconnected).not.toHaveBeenCalled()
  })

  it('同一设备重连 3 次：disconnect 调用 stopNotifications 且不重复挂载监听器，第 3 次分片 20B 仍可正常解析 43B 0x5B', async () => {
    const scooter = createMockScooter()
    const client = createClient()

    await client.connect('', scooter.device as any)
    expect(scooter.stats().deviceListeners).toBe(1)
    expect(scooter.stats().rxListeners).toBe(1)
    client.disconnect('第 1 次断开')
    expect(scooter.stats().stopNotificationsCount).toBe(1)
    expect(scooter.stats().deviceListeners).toBe(0)
    expect(scooter.stats().rxListeners).toBe(0)

    await client.connect('', scooter.device as any)
    expect(scooter.stats().deviceListeners).toBe(1)
    expect(scooter.stats().rxListeners).toBe(1)
    client.disconnect('第 2 次断开')
    expect(scooter.stats().stopNotificationsCount).toBe(2)
    expect(scooter.stats().deviceListeners).toBe(0)
    expect(scooter.stats().rxListeners).toBe(0)

    scooter.setChunkSize(20)
    const identity = await client.connect('', scooter.device as any)
    expect(identity.serial).toBe('NADB0000000001')
    expect(scooter.stats().deviceListeners).toBe(1)
    expect(scooter.stats().rxListeners).toBe(1)
  })

  it('已连接时直接再次 connect() 会先断开旧设备并移除旧监听，再连接新设备', async () => {
    const scooter1 = createMockScooter({ name: 'NADB0000000001' })
    const scooter2 = createMockScooter({ name: 'NADB0000000002' })
    const client = createClient()

    await client.connect('', scooter1.device as any)
    expect(scooter1.gattServer.connected).toBe(true)
    expect(scooter1.stats().deviceListeners).toBe(1)
    expect(scooter1.stats().rxListeners).toBe(1)

    const id2 = await client.connect('', scooter2.device as any)
    expect(id2.serial).toBe('NADB0000000002')
    expect(scooter1.gattServer.connected).toBe(false)
    expect(scooter1.stats().stopNotificationsCount).toBe(1)
    expect(scooter1.stats().deviceListeners).toBe(0)
    expect(scooter1.stats().rxListeners).toBe(0)

    expect(scooter2.gattServer.connected).toBe(true)
    expect(scooter2.stats().deviceListeners).toBe(1)
    expect(scooter2.stats().rxListeners).toBe(1)
  })

  it('storage deleteSecret / clearSecrets 与 useClient 响应式密钥管理一致', async () => {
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

    const storage = await import('../src/services/storage')
    const { useClient } = await import('../src/composables/useClient')
    const uc = useClient()

    storage.saveSecret('NADB0000000001', '00'.repeat(16))
    storage.saveSecret('NADB0000000002', '11'.repeat(16))
    // 同步一次 secretsVersion，验证响应式计数与单条删除/全清
    uc.forgetSecret('NON_EXISTENT')
    expect(uc.savedSecretCount.value).toBe(2)
    expect(uc.hasSavedSecret('NADB0000000001')).toBe(true)
    expect(uc.hasSavedSecret('NADB0000000002')).toBe(true)

    uc.forgetSecret('NADB0000000001')
    expect(uc.savedSecretCount.value).toBe(1)
    expect(uc.hasSavedSecret('NADB0000000001')).toBe(false)
    expect(uc.hasSavedSecret('NADB0000000002')).toBe(true)
    expect(storage.loadSecrets()).toEqual({ NADB0000000002: '11'.repeat(16) })

    storage.deleteSecret('NADB0000000002')
    expect(storage.loadSecrets()).toEqual({})

    storage.saveSecret('NADB0000000003', '22'.repeat(16))
    uc.forgetAllSecrets()
    expect(uc.savedSecretCount.value).toBe(0)
    expect(uc.hasSavedSecret('NADB0000000003')).toBe(false)
    expect(storage.loadSecrets()).toEqual({})
  })
})
