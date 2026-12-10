/**
 * PWA：注册 Service Worker + 捕获「添加到主屏幕」安装事件
 */

import { onBeforeUnmount, onMounted, ref } from 'vue'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const deferred = ref<BeforeInstallPromptEvent | null>(null)
const installed = ref(false)
const offlineReady = ref(false)

let bound = false

/**
 * Web Bluetooth 类套壳浏览器（Bluefy / WebBLE 等 WKWebView）对 Service Worker 支持不稳定，
 * 注册后容易出现「页面一直转圈 / 白屏」。这些环境直接跳过 SW，纯静态资源照常加载。
 * 另外支持 ?nosw=1 手动关闭，方便排查缓存问题。
 */
const UA = navigator.userAgent
const isWebViewBrowser = /Bluefy|WebBLE|WebView|wv\)/i.test(UA)
const swDisabledByQuery = /[?&]nosw=1/.test(location.search)
const canUseSw =
  'serviceWorker' in navigator && !isWebViewBrowser && !swDisabledByQuery && location.protocol === 'https:'

function bind(): void {
  if (bound) return
  bound = true

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    deferred.value = event as BeforeInstallPromptEvent
  })
  window.addEventListener('appinstalled', () => {
    installed.value = true
    deferred.value = null
  })

  if (window.matchMedia('(display-mode: standalone)').matches) installed.value = true

  if (canUseSw) {
    // 3 秒内没注册成功就不再等，避免个别 WebView 卡住
    Promise.race([
      navigator.serviceWorker.register('./sw.js').then(() => {
        offlineReady.value = true
      }),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]).catch(() => {
      /* 注册失败不影响使用 */
    })
  } else if ('serviceWorker' in navigator) {
    // 套壳浏览器：把可能残留的旧 SW 注销掉，避免它接管请求
    navigator.serviceWorker
      .getRegistrations?.()
      .then((list) => list.forEach((r) => r.unregister()))
      .catch(() => {
        /* ignore */
      })
  }
}

export function usePwa() {
  onMounted(bind)
  onBeforeUnmount(() => {
    /* 事件绑定常驻，无需解绑 */
  })

  return {
    canInstall: () => !!deferred.value,
    installed,
    offlineReady,
    async install(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
      const evt = deferred.value
      if (!evt) return 'unavailable'
      await evt.prompt()
      const { outcome } = await evt.userChoice
      if (outcome === 'accepted') {
        installed.value = true
        deferred.value = null
      }
      return outcome
    },
  }
}
