/**
 * 手机 GPS 真实时速与里程追踪（纯前端 Geolocation API）
 *
 * 用于破除九号原厂仪表 25 km/h 显示封顶，与蓝牙读取的 0x01:0x26 轮速同屏对比。
 * 针对 iOS Bluefy / WKWebView 增加了 getCurrentPosition 首帧触发、定时兜底轮询与权限排查状态提示。
 */

import { onBeforeUnmount, ref } from 'vue'

const EARTH_RADIUS_M = 6371000
const toRad = (deg: number): number => (deg * Math.PI) / 180

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2)
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

export type GpsLogFn = (msg: string, level?: 'info' | 'ok' | 'warn' | 'error') => void

export function useGpsSpeed(onLog?: GpsLogFn) {
  const gpsSupported =
    typeof navigator !== 'undefined' && typeof navigator.geolocation?.watchPosition === 'function'
  const gpsActive = ref(false)
  const gpsSpeedKmh = ref<number | null>(null)
  const gpsMaxSpeedKmh = ref(0)
  const gpsAccuracyM = ref<number | null>(null)
  const gpsDistanceKm = ref(0)
  const gpsFixCount = ref(0)
  const gpsStatus = ref('')
  const gpsError = ref('')

  let watchId: number | null = null
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null
  let fallbackPollTimer: ReturnType<typeof setInterval> | null = null
  let prevFix: { lat: number; lon: number; ts: number } | null = null
  let smoothedSpeed = 0
  let watchDeliveredFix = false

  function clearFallbackTimers(): void {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer)
      watchdogTimer = null
    }
    if (fallbackPollTimer) {
      clearInterval(fallbackPollTimer)
      fallbackPollTimer = null
    }
  }

  function resetStats(): void {
    gpsMaxSpeedKmh.value = 0
    gpsDistanceKm.value = 0
    prevFix = null
  }

  function handlePosition(pos: GeolocationPosition, fromWatch: boolean): void {
    if (!gpsActive.value) return
    const { latitude, longitude, accuracy, speed } = pos.coords
    const ts = pos.timestamp || Date.now()
    gpsFixCount.value++
    gpsError.value = ''
    gpsStatus.value = ''

    if (fromWatch) {
      watchDeliveredFix = true
      clearFallbackTimers()
    }

    gpsAccuracyM.value = Number.isFinite(accuracy) ? Math.round(accuracy) : null

    const hasDoppler = speed !== null && Number.isFinite(speed) && speed >= 0
    if (gpsFixCount.value === 1) {
      onLog?.(
        `[gps] 已获取首次定位：精度 ±${gpsAccuracyM.value ?? '?'}m · 多普勒速度=${hasDoppler ? '有' : '无(将使用坐标差兜底)'}`,
        'ok',
      )
    }

    let rawKmh: number | null = hasDoppler ? speed! * 3.6 : null

    if (prevFix && Number.isFinite(accuracy) && accuracy <= 80) {
      const dtSec = (ts - prevFix.ts) / 1000
      const distM = haversineMeters(prevFix.lat, prevFix.lon, latitude, longitude)
      if (dtSec >= 0.4 && dtSec <= 20 && distM >= 1.5 && distM < 400) {
        gpsDistanceKm.value = Math.round((gpsDistanceKm.value + distM / 1000) * 1000) / 1000
        if (rawKmh === null) {
          rawKmh = (distM / dtSec) * 3.6
        }
      }
      if (dtSec >= 0.4) {
        prevFix = { lat: latitude, lon: longitude, ts }
      }
    } else if (!prevFix || (Number.isFinite(accuracy) && accuracy <= 80)) {
      prevFix = { lat: latitude, lon: longitude, ts }
    }

    if (rawKmh !== null && Number.isFinite(rawKmh) && rawKmh <= 120) {
      const cleaned = rawKmh < 0.7 ? 0 : rawKmh
      smoothedSpeed = cleaned === 0 ? 0 : 0.65 * smoothedSpeed + 0.35 * cleaned
      const out = Math.round(smoothedSpeed * 10) / 10
      gpsSpeedKmh.value = out
      if (out > gpsMaxSpeedKmh.value) gpsMaxSpeedKmh.value = out
    } else if (gpsSpeedKmh.value === null) {
      // 首帧定位无速度时先落到 0.0，明确区分「定位中」与「已定位静止」
      gpsSpeedKmh.value = 0
    }
  }

  function handleError(err: GeolocationPositionError): void {
    if (!gpsActive.value) return
    if (err.code === 1) {
      gpsError.value = '定位权限被拒绝，请在系统设置中允许当前浏览器使用定位与精确位置'
      gpsStatus.value = ''
      onLog?.('[gps] 定位权限被拒绝 (code=1)', 'warn')
      stopGps()
    } else if (err.code === 2) {
      gpsError.value = 'GPS 信号弱或定位服务未开启'
      onLog?.('[gps] 位置不可用 (code=2)', 'warn')
    } else {
      gpsError.value = 'GPS 获取超时，重试中…'
    }
  }

  function startGps(): void {
    if (!gpsSupported) {
      gpsError.value = '当前浏览器不支持 GPS 定位'
      return
    }
    if (watchId !== null) return
    gpsError.value = ''
    gpsStatus.value = '正在请求定位权限/搜星…'
    gpsFixCount.value = 0
    watchDeliveredFix = false
    gpsActive.value = true
    prevFix = null

    // 主动触发一次 getCurrentPosition，确保 iOS Bluefy / WKWebView 及时弹出权限框或返回首帧
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => handlePosition(pos, false),
        handleError,
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 8000 },
      )
    } catch {
      /* ignore synchronous error and rely on watchPosition */
    }

    watchId = navigator.geolocation.watchPosition(
      (pos) => handlePosition(pos, true),
      handleError,
      {
        enableHighAccuracy: true,
        maximumAge: 1000,
        timeout: 10000,
      },
    )

    // 4.5s 内仍未收到任何回调时，启用定时 getCurrentPosition 兜底并提示检查 Bluefy 定位权限
    watchdogTimer = setTimeout(() => {
      if (!gpsActive.value) return
      if (gpsFixCount.value === 0) {
        gpsStatus.value =
          '暂未收到 GPS 定位：iPhone/Bluefy 请检查「设置 → 隐私与安全性 → 定位服务 → Bluefy → 使用App期间 + 精确位置」，并确保在室外开阔处'
        onLog?.('[gps] 4.5 秒内未收到定位回调，已启动定时轮询兜底', 'warn')
      }
      if (!watchDeliveredFix && !fallbackPollTimer) {
        fallbackPollTimer = setInterval(() => {
          if (!gpsActive.value || watchDeliveredFix) {
            if (fallbackPollTimer) {
              clearInterval(fallbackPollTimer)
              fallbackPollTimer = null
            }
            return
          }
          try {
            navigator.geolocation.getCurrentPosition(
              (pos) => handlePosition(pos, false),
              handleError,
              { enableHighAccuracy: true, maximumAge: 1000, timeout: 6000 },
            )
          } catch {
            /* ignore */
          }
        }, 1500)
      }
    }, 4500)
  }

  function stopGps(): void {
    clearFallbackTimers()
    if (watchId !== null && gpsSupported) {
      navigator.geolocation.clearWatch(watchId)
      watchId = null
    }
    gpsActive.value = false
    gpsSpeedKmh.value = null
    gpsStatus.value = ''
    smoothedSpeed = 0
    prevFix = null
    watchDeliveredFix = false
  }

  onBeforeUnmount(() => {
    stopGps()
  })

  return {
    gpsSupported,
    gpsActive,
    gpsSpeedKmh,
    gpsMaxSpeedKmh,
    gpsAccuracyM,
    gpsDistanceKm,
    gpsFixCount,
    gpsStatus,
    gpsError,
    startGps,
    stopGps,
    resetStats,
  }
}
