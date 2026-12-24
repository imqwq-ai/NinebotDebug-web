/**
 * 手机 GPS 真实时速与里程追踪（纯前端 Geolocation API）
 *
 * 用于破除九号原厂仪表 25 km/h 显示封顶，与蓝牙读取的 0x01:0x26 轮速同屏对比。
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

export function useGpsSpeed() {
  const gpsSupported =
    typeof navigator !== 'undefined' && typeof navigator.geolocation?.watchPosition === 'function'
  const gpsActive = ref(false)
  const gpsSpeedKmh = ref<number | null>(null)
  const gpsMaxSpeedKmh = ref(0)
  const gpsAccuracyM = ref<number | null>(null)
  const gpsDistanceKm = ref(0)
  const gpsError = ref('')

  let watchId: number | null = null
  let prevFix: { lat: number; lon: number; ts: number } | null = null
  let smoothedSpeed = 0

  function resetStats(): void {
    gpsMaxSpeedKmh.value = 0
    gpsDistanceKm.value = 0
    prevFix = null
  }

  function startGps(): void {
    if (!gpsSupported) {
      gpsError.value = '当前浏览器不支持 GPS 定位'
      return
    }
    if (watchId !== null) return
    gpsError.value = ''
    gpsActive.value = true
    prevFix = null

    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, accuracy, speed } = pos.coords
        const ts = pos.timestamp || Date.now()
        gpsAccuracyM.value = Number.isFinite(accuracy) ? Math.round(accuracy) : null

        let rawKmh: number | null = null
        if (speed !== null && Number.isFinite(speed) && speed >= 0) {
          rawKmh = speed * 3.6
        }

        if (prevFix && Number.isFinite(accuracy) && accuracy <= 35) {
          const dtSec = (ts - prevFix.ts) / 1000
          const distM = haversineMeters(prevFix.lat, prevFix.lon, latitude, longitude)
          if (dtSec >= 0.4 && dtSec <= 20 && distM >= 2 && distM < 400) {
            gpsDistanceKm.value = Math.round((gpsDistanceKm.value + distM / 1000) * 1000) / 1000
            if (rawKmh === null) {
              rawKmh = (distM / dtSec) * 3.6
            }
          }
          if (dtSec >= 0.4) {
            prevFix = { lat: latitude, lon: longitude, ts }
          }
        } else if (!prevFix || (Number.isFinite(accuracy) && accuracy <= 35)) {
          prevFix = { lat: latitude, lon: longitude, ts }
        }

        if (rawKmh !== null && Number.isFinite(rawKmh) && rawKmh <= 120) {
          const cleaned = rawKmh < 0.7 ? 0 : rawKmh
          smoothedSpeed = cleaned === 0 ? 0 : 0.65 * smoothedSpeed + 0.35 * cleaned
          const out = Math.round(smoothedSpeed * 10) / 10
          gpsSpeedKmh.value = out
          if (out > gpsMaxSpeedKmh.value) gpsMaxSpeedKmh.value = out
        }
      },
      (err) => {
        if (err.code === 1) {
          gpsError.value = '定位权限被拒绝'
          stopGps()
        } else if (err.code === 2) {
          gpsError.value = 'GPS 信号弱或不可用'
        } else {
          gpsError.value = 'GPS 获取超时，重试中…'
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 1000,
        timeout: 8000,
      },
    )
  }

  function stopGps(): void {
    if (watchId !== null && gpsSupported) {
      navigator.geolocation.clearWatch(watchId)
      watchId = null
    }
    gpsActive.value = false
    gpsSpeedKmh.value = null
    smoothedSpeed = 0
    prevFix = null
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
    gpsError,
    startGps,
    stopGps,
    resetStats,
  }
}
