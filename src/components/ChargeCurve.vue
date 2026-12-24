<script setup lang="ts">
import { computed } from 'vue'
import type { ChargeSample } from '../services/battery-diag'
import { analyzeChargeSession } from '../services/charge-integrator'

const props = defineProps<{
  samples: ChargeSample[]
}>()

const stats = computed(() => analyzeChargeSession(props.samples))
</script>

<template>
  <div v-if="samples.length > 0" class="charge-curve">
    <div class="metric-strip">
      <div class="metric-cell">
        <span class="mk">实时功率</span>
        <span class="mv tabular">
          {{ stats.latestPowerW !== null ? `${stats.latestPowerW.toFixed(0)}W` : '—' }}
        </span>
      </div>
      <div class="metric-cell">
        <span class="mk">积分实充</span>
        <span class="mv tabular">
          {{ stats.chargedMah > 0 ? `+${stats.chargedMah}` : '0' }}<small> mAh</small>
        </span>
      </div>
      <div class="metric-cell">
        <span class="mk">积分能量</span>
        <span class="mv tabular">
          {{ stats.chargedWh > 0 ? `+${stats.chargedWh.toFixed(1)}` : '0.0' }}<small> Wh</small>
        </span>
      </div>
      <div class="metric-cell">
        <span class="mk">峰值电流</span>
        <span class="mv tabular">
          {{ stats.peakCurrentA !== null ? `${stats.peakCurrentA.toFixed(2)}` : '—' }}<small> A</small>
        </span>
      </div>
    </div>

    <div v-if="stats.chargerVerdict" class="charge-verdict tabular">
      {{ stats.chargerVerdict }}
      <span v-if="stats.durationMin > 0"> · 已监测 {{ stats.durationMin }} 分钟</span>
      <span v-if="stats.deltaRemMah !== null && stats.deltaRemMah !== 0">
        · BMS 表读 {{ stats.deltaRemMah > 0 ? '+' : '' }}{{ stats.deltaRemMah }} mAh
      </span>
    </div>

    <div v-if="stats.hasPowerCurve || stats.hasVoltCurve" class="svg-chart-box">
      <svg viewBox="0 0 320 110" class="svg-chart" role="img" aria-label="充电功率与总电压趋势曲线">
        <defs>
          <linearGradient id="chgPwrFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="rgba(46, 224, 138, 0.28)" />
            <stop offset="100%" stop-color="rgba(46, 224, 138, 0.02)" />
          </linearGradient>
        </defs>
        <line x1="6" y1="32" x2="314" y2="32" class="svg-grid" />
        <line x1="6" y1="64" x2="314" y2="64" class="svg-grid" />
        <line x1="6" y1="96" x2="314" y2="96" class="svg-grid" />
        <polygon v-if="stats.hasPowerCurve && stats.powerAreaPoints" :points="stats.powerAreaPoints" fill="url(#chgPwrFill)" />
        <polyline v-if="stats.hasPowerCurve" :points="stats.powerPoints" class="svg-line-pwr" />
        <polyline v-if="stats.hasVoltCurve" :points="stats.voltPoints" class="svg-line-volt" />
      </svg>
      <div class="svg-legend tabular">
        <span><i class="lg-seg pwr" />功率 W (峰值 {{ stats.peakPowerW !== null ? stats.peakPowerW.toFixed(0) : '—' }}W)</span>
        <span><i class="lg-seg volt" />电压 V ({{ stats.minVoltV.toFixed(1) }}–{{ stats.maxVoltV.toFixed(1) }}V)</span>
      </div>
    </div>
    <p v-else class="muted" style="margin: 6px 0 0">
      继续采样 2 次以上即可绘制功率与电压实时曲线。
    </p>
  </div>
</template>
