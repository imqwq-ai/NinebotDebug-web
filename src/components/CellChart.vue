<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  cellsMv: number[]
  minMv: number | null
  maxMv: number | null
  deltaMv: number | null
}>()

const selectedIdx = ref<number | null>(null)

watch(
  () => props.cellsMv.length,
  (len) => {
    if (selectedIdx.value !== null && selectedIdx.value >= len) {
      selectedIdx.value = null
    }
  },
)

const avgMv = computed(() => {
  if (props.cellsMv.length === 0) return null
  const sum = props.cellsMv.reduce((acc, v) => acc + v, 0)
  return Math.round(sum / props.cellsMv.length)
})

const scale = computed(() => {
  const lo = (props.minMv ?? 3200) - 18
  const hi = (props.maxMv ?? 3400) + 18
  return { lo, hi, span: Math.max(20, hi - lo) }
})

const avgLinePct = computed(() => {
  if (avgMv.value === null) return 50
  const pct = ((avgMv.value - scale.value.lo) / scale.value.span) * 100
  return Math.min(96, Math.max(4, pct))
})

function barHeightPct(mv: number): number {
  const pct = ((mv - scale.value.lo) / scale.value.span) * 100
  return Math.min(100, Math.max(8, pct))
}

function barClass(mv: number): string {
  if (props.maxMv !== null && mv === props.maxMv && (props.deltaMv ?? 0) >= 5) return 'is-max'
  if (props.minMv !== null && mv === props.minMv && (props.deltaMv ?? 0) >= 5) {
    return (props.deltaMv ?? 0) >= 50 ? 'is-min-warn' : 'is-min'
  }
  return 'is-mid'
}

const activeCell = computed(() => {
  const idx = selectedIdx.value
  if (idx === null || idx < 0 || idx >= props.cellsMv.length) {
    if (props.cellsMv.length === 0 || props.minMv === null) return null
    const minIdx = props.cellsMv.indexOf(props.minMv)
    return { index: minIdx + 1, mv: props.minMv, tag: '最低串' }
  }
  const mv = props.cellsMv[idx]!
  const tag =
    props.maxMv !== null && mv === props.maxMv
      ? '最高串'
      : props.minMv !== null && mv === props.minMv
        ? '最低串'
        : '点击选串'
  return { index: idx + 1, mv, tag }
})
</script>

<template>
  <div v-if="cellsMv.length > 0" class="cell-chart">
    <div class="cell-chart-hd">
      <div>
        <div class="cell-chart-title">{{ cellsMv.length }} 串电芯一致性</div>
        <div class="cell-chart-sub tabular">
          均值 {{ avgMv !== null ? (avgMv / 1000).toFixed(3) : '—' }}V · 压差
          <b :class="{ 'txt-warn': (deltaMv ?? 0) >= 80, 'txt-ok': (deltaMv ?? 0) < 40 }">
            {{ deltaMv ?? '—' }} mV
          </b>
        </div>
      </div>
      <div v-if="activeCell" class="cell-focus tabular">
        <span class="cell-focus-k">#{{ activeCell.index }} · {{ activeCell.tag }}</span>
        <span class="cell-focus-v">{{ (activeCell.mv / 1000).toFixed(3) }}V</span>
      </div>
    </div>

    <div class="cell-bars-wrap">
      <div class="cell-avg-line" :style="{ bottom: avgLinePct + '%' }" aria-hidden="true" />
      <div
        class="cell-bars"
        :style="{ gridTemplateColumns: `repeat(${cellsMv.length}, minmax(0, 1fr))` }"
      >
        <button
          v-for="(mv, i) in cellsMv"
          :key="i"
          type="button"
          class="cell-col"
          :class="{ selected: selectedIdx === i }"
          :aria-label="`电芯 ${i + 1} 号 ${mv} 毫伏`"
          @click="selectedIdx = selectedIdx === i ? null : i"
        >
          <span class="cell-bar-track">
            <i class="cell-bar-fill" :class="barClass(mv)" :style="{ height: barHeightPct(mv) + '%' }" />
          </span>
          <span class="cell-idx tabular">{{ i + 1 }}</span>
        </button>
      </div>
    </div>

    <div class="cell-legend tabular">
      <span><i class="lg-dot max" />最高 {{ maxMv !== null ? (maxMv / 1000).toFixed(3) : '—' }}V</span>
      <span><i class="lg-dot min" :class="{ warn: (deltaMv ?? 0) >= 50 }" />最低 {{ minMv !== null ? (minMv / 1000).toFixed(3) : '—' }}V</span>
      <span><i class="lg-line" />均值虚线</span>
    </div>
  </div>
</template>
