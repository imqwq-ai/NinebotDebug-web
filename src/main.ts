import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router'
import './styles/base.css'
import './styles/sections.css'
import './styles/cockpit.css'

createApp(App).use(router).mount('#app')
