/**
 * 路由：目前只有单页（所有功能在一屏内）。
 * 将来要拆页时在这里加路由，MainPage 的结构可直接复用。
 */

import { createRouter, createWebHashHistory } from 'vue-router'
import MainPage from './pages/MainPage.vue'

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', name: 'main', component: MainPage },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

router.afterEach(() => {
  document.title = '九号极客座舱'
})
