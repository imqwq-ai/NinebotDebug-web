/**
 * 屏幕常亮 (Screen Wake Lock API) 封装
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
}

export function useWakeLock() {
  const nav = typeof navigator !== 'undefined' ? (navigator as unknown as NavigatorWithWakeLock) : null
  const wakeSupported = !!nav?.wakeLock?.request
  const wakeActive = ref(false)
  const wakeWanted = ref(false)

  let sentinel: WakeLockSentinelLike | null = null

  async function acquire(): Promise<boolean> {
    if (!wakeSupported || !nav?.wakeLock) return false
    try {
      if (sentinel && !sentinel.released) return true
      sentinel = await nav.wakeLock.request('screen')
      wakeActive.value = true
      sentinel.addEventListener('release', () => {
        wakeActive.value = false
      })
      return true
    } catch {
      wakeActive.value = false
      return false
    }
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
