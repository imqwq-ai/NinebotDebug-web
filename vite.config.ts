import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import basicSsl from '@vitejs/plugin-basic-ssl'

/**
 * 自签 HTTPS：手机通过局域网 IP 访问时，Chrome 才把页面当安全上下文，
 * 否则 navigator.bluetooth 不可用。
 * 首次打开会提示证书不受信任 —— 点「高级 → 继续前往」即可。
 */
export default defineConfig({
  base: './',
  plugins: [vue(), basicSsl()],
  server: {
    host: true,
    port: 5173,
    https: true,
    watch: {
      ignored: ['**/*.tmpdir/**', '**/.*.tmpdir/**', '**/*.tmp', '**/dist/**', '**/node_modules/**'],
    },
  },
  preview: { https: true, host: true, port: 4173 },
  build: { target: 'es2022', sourcemap: true },
})
