/**
 * 屏幕常亮 (Screen Wake Lock API + Bluefy 原生 setScreenDimEnabled 兜底) 封装
 * 骑行 HUD 或充电监测时保持屏幕常亮，切回前台时自动重新申请。
 */

import { onBeforeUnmount, onMounted, ref } from 'vue'

interface WakeLockSentinelLike {
  released: boolean
  release(): Promise<void>
  addEventListener(type: 'release', listener: () => void): void
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>
  }
  bluetooth?: {
    setScreenDimEnabled?(enabled: boolean): Promise<void> | void
  }
}

export function useWakeLock() {
  const nav = typeof navigator !== 'undefined' ? (navigator as unknown as NavigatorWithWakeLock) : null
  const hasBluefyDim = typeof nav?.bluetooth?.setScreenDimEnabled === 'function'
  const wakeSupported = !!nav?.wakeLock?.request || hasBluefyDim
  const wakeActive = ref(false)
  const wakeWanted = ref(false)

  let sentinel: WakeLockSentinelLike | null = null
  let usingBluefyDim = false

  async function acquire(): Promise<boolean> {
    if (!wakeSupported || !nav) return false
    if (nav.wakeLock?.request) {
      try {
        if (sentinel && !sentinel.released) return true
        sentinel = await nav.wakeLock.request('screen')
        wakeActive.value = true
        usingBluefyDim = false
        sentinel.addEventListener('release', () => {
          if (!usingBluefyDim) wakeActive.value = false
        })
        return true
      } catch {
        /* fallback to Bluefy dim control if available */
      }
    }
    if (hasBluefyDim && nav.bluetooth?.setScreenDimEnabled) {
      try {
        await nav.bluetooth.setScreenDimEnabled(false)
        usingBluefyDim = true
        wakeActive.value = true
        return true
      } catch {
        usingBluefyDim = false
      }
    }
    wakeActive.value = false
    return false
  }

  async function release(): Promise<void> {
    wakeWanted.value = false
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release()
      } catch {
        /* ignore */
      }
    }
    sentinel = null
    if (usingBluefyDim && nav?.bluetooth?.setScreenDimEnabled) {
      try {
        await nav.bluetooth.setScreenDimEnabled(true)
      } catch {
        /* ignore */
      }
    }
    usingBluefyDim = false
    wakeActive.value = false
  }

  async function setWakeLock(on: boolean): Promise<boolean> {
    if (on) {
      wakeWanted.value = true
      return acquire()
    }
    await release()
    return true
  }

  async function toggleWakeLock(): Promise<boolean> {
    return setWakeLock(!wakeWanted.value)
  }

  function onVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && wakeWanted.value) {
      void acquire()
    }
  }

  onMounted(() => {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
  })

  onBeforeUnmount(() => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    void release()
  })

  return {
    wakeSupported,
    wakeActive,
    wakeWanted,
    setWakeLock,
    toggleWakeLock,
    release,
  }
}
