<script setup>
import { ref, reactive, computed, onBeforeUnmount } from 'vue';
import AppIcon from './AppIcon.vue';

const KB = 1024;
const MB = 1024 * 1024;

const modes = [
  { id: 'rule', label: '规则', hint: '规则模式：以下为各分组的选中节点，非全局出口' },
  { id: 'global', label: '全局', hint: '全局模式：以 GLOBAL 组的选中节点作为出口' },
  { id: 'direct', label: '直连', hint: '直连模式：不走代理节点，也不会断开系统 VPN' },
];

const mode = ref('rule');
const status = ref('idle');
const selectedNodeId = ref('hk');
const testing = ref(false);
const quickTesting = ref(false);
const quickDelay = ref(null);
const ipExpanded = ref(false);
const monthlyExpanded = ref(false);
const nodesExpanded = ref(false);
const trend = ref([]);
let quickTimer = null;
const toast = ref('');

const nodes = reactive([
  { id: 'hk', name: '香港 01', delay: 32 },
  { id: 'sg', name: '新加坡 01', delay: 58 },
  { id: 'jp', name: '日本 01', delay: 76 },
]);

const monthlyBytes = ref(128 * MB);
const sessionBytes = ref(0);
const rates = reactive({ up: 0, down: 0 });

let simTimer = null;
let connectTimer = null;
let toastTimer = null;
const delayTimers = new Set();

const isConnected = computed(() => status.value === 'connected');
const selectedNode = computed(() => nodes.find((node) => node.id === selectedNodeId.value) || nodes[0]);
const currentGroup = computed(() => (mode.value === 'global' ? 'GLOBAL' : '节点选择'));
const modeHint = computed(() => modes.find((item) => item.id === mode.value).hint);

const statusText = computed(() => {
  if (status.value === 'connecting') return '连接中…';
  if (status.value === 'connected') return '已连接';
  return '未连接';
});

const buttonText = computed(() => {
  if (status.value === 'connecting') return '连接中';
  return isConnected.value ? '断开' : '连接';
});

function formatBytes(bytes) {
  if (bytes >= 1024 * MB) return `${(bytes / (1024 * MB)).toFixed(2)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes >= KB) return `${(bytes / KB).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatRate(bytesPerSecond) {
  if (bytesPerSecond <= 0) return '0 B/s';
  if (bytesPerSecond >= MB) return `${(bytesPerSecond / MB).toFixed(2)} MB/s`;
  if (bytesPerSecond >= KB) return `${Math.round(bytesPerSecond / KB)} KB/s`;
  return `${Math.round(bytesPerSecond)} B/s`;
}

const sessionText = computed(() => formatBytes(sessionBytes.value));
const monthlyText = computed(() => formatBytes(monthlyBytes.value));
const upRateText = computed(() => formatRate(rates.up));
const downRateText = computed(() => formatRate(rates.down));
const chartMax = computed(() => Math.max(1, ...trend.value.flatMap(point => [point.up, point.down])));
function chartPoints(key) {
  const baseline = key === 'up' ? 52 : 48;
  const series = Array.from({ length: 30 - trend.value.length }, () => ({ up: 0, down: 0 })).concat(trend.value);
  return series.map((point, index) => {
    const x = 198 - (series.length - 1 - index) * 196 / 29;
    const y = baseline - 42 * point[key] / chartMax.value;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
}
function resetQuickTest() {
  clearTimeout(quickTimer);
  quickTesting.value = false;
  quickDelay.value = null;
}
function testCurrentNode() {
  if (!isConnected.value || quickTesting.value || mode.value === 'direct') return;
  quickTesting.value = true;
  const node = selectedNode.value;
  quickTimer = setTimeout(() => {
    quickDelay.value = 24 + Math.round(Math.random() * 64);
    node.delay = quickDelay.value;
    quickTesting.value = false;
  }, 550);
}

function simulateTick() {
  const down = MB * (0.55 + Math.random() * 2.1);
  const up = KB * (80 + Math.random() * 240);
  const elapsed = 0.9;
  rates.down = down;
  rates.up = up;
  trend.value = [...trend.value, { up, down }].slice(-30);
  const delta = (down + up) * elapsed;
  sessionBytes.value += delta;
  monthlyBytes.value += delta;
}

function stopSimulation() {
  if (simTimer) {
    clearInterval(simTimer);
    simTimer = null;
  }
}

function disconnect() {
  stopSimulation();
  status.value = 'idle';
  rates.up = 0;
  rates.down = 0;
  sessionBytes.value = 0;
  trend.value = [];
  ipExpanded.value = false;
  resetQuickTest();
}

function toggleConnection() {
  if (status.value === 'connecting') return;
  if (status.value === 'connected') {
    disconnect();
    return;
  }

  status.value = 'connecting';
  clearTimeout(connectTimer);
  connectTimer = setTimeout(() => {
    status.value = 'connected';
    simulateTick();
    stopSimulation();
    simTimer = setInterval(simulateTick, 900);
  }, 820);
}

function setMode(nextMode) {
  mode.value = nextMode;
  resetQuickTest();
}

function testNodes() {
  if (testing.value || mode.value === 'direct') return;
  testing.value = true;
  nodes.forEach((node) => {
    node.delay = null;
  });

  nodes.forEach((node, index) => {
    const timer = setTimeout(() => {
      node.delay = 24 + Math.round(Math.random() * 64);
      delayTimers.delete(timer);
      if (index === nodes.length - 1) testing.value = false;
    }, 420 + index * 280);
    delayTimers.add(timer);
  });
}

function selectNode(node) {
  if (mode.value === 'direct' || node.delay === null) return;
  selectedNodeId.value = node.id;
  resetQuickTest();
}

function onNavClick(label) {
  toast.value = `演示台聚焦首页；${label}页的实机界面在下方「界面实景」`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = '';
  }, 2800);
}

onBeforeUnmount(() => {
  stopSimulation();
  clearTimeout(connectTimer);
  clearTimeout(toastTimer);
  clearTimeout(quickTimer);
  delayTimers.forEach((timer) => clearTimeout(timer));
  delayTimers.clear();
});
</script>

<template>
  <div class="demo">
    <div class="phone" :class="`is-${status}`">
      <span class="phone__btn phone__btn--mute" aria-hidden="true"></span>
      <span class="phone__btn phone__btn--vol" aria-hidden="true"></span>
      <span class="phone__btn phone__btn--power" aria-hidden="true"></span>

      <div class="phone__screen">
        <div class="phone__status" aria-hidden="true">
          <span class="phone__time latin">09:41</span>
          <span class="phone__cam"></span>
          <span class="phone__indicators">
            <svg class="phone__wifi" viewBox="0 0 16 12" fill="none">
              <path d="M1.5 4.2a9.4 9.4 0 0 1 13 0" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
              <path d="M4 6.8a5.9 5.9 0 0 1 8 0" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
              <circle cx="8" cy="9.8" r="1.3" fill="currentColor" />
            </svg>
            <i class="sig"><b></b><b></b><b></b><b></b></i>
            <span class="batt"><b class="batt__fill"></b><em class="latin">37</em></span>
          </span>
        </div>

        <div class="phone__scroll">
          <header class="phone__head">
            <span class="phone__app">
              <img src="/brand/clashh-logo.png" alt="" width="38" height="38" />
            </span>
            <div>
              <p class="phone__title latin">ClashBorbo</p>
              <p class="phone__sub">示例配置</p>
            </div>
          </header>

          <div class="pcard pcard--overview">
            <div class="pcard--conn">
              <div class="conn__copy">
                <p class="pcard__name">{{ isConnected ? (mode === 'direct' ? 'DIRECT' : selectedNode.name) : '示例配置' }}</p>
                <p class="conn__state" :aria-live="status === 'connecting' ? 'polite' : 'off'">
                  <i class="state-dot" aria-hidden="true"></i>
                  {{ statusText }}
                  <span v-if="quickTesting">测速中…</span>
                  <b v-else-if="quickDelay !== null" class="quick-delay">{{ quickDelay }} ms</b>
                </p>
              </div>
              <button
                class="connect-btn"
                :class="{ 'is-on': isConnected, 'is-busy': status === 'connecting' }"
                type="button"
                :aria-pressed="isConnected"
                @click="toggleConnection"
              >
                <span v-if="status === 'connecting'" class="spinner" aria-hidden="true"></span>
                {{ buttonText }}
              </button>
            </div>
            <div class="overview__metrics">
              <div class="overview__trend">
                <div class="traffic__rates">
                  <div><span>实时流量</span><p class="rate latin">{{ sessionText }}</p></div>
                  <div><span>上行</span><p class="rate rate--up latin">{{ upRateText }}</p></div>
                  <div><span>下行</span><p class="rate rate--down latin">{{ downRateText }}</p></div>
                </div>
                <svg class="traffic__chart" viewBox="0 0 200 56" preserveAspectRatio="none" role="img" aria-label="模拟上下行实时流量趋势">
                  <path d="M2 4H198 M2 28H198 M2 52H198" class="chart-grid"/>
                  <polyline :points="chartPoints('up')" class="chart-up"/>
                  <polyline :points="chartPoints('down')" class="chart-down"/>
                </svg>
              </div>
              <div class="overview__actions">
                <button type="button" :disabled="!isConnected || quickTesting || mode === 'direct'" @click="testCurrentNode">{{ quickTesting ? '测速中' : '节点测试' }}</button>
                <button type="button" :aria-expanded="ipExpanded" @click="ipExpanded = !ipExpanded">{{ ipExpanded ? '收起 IP' : 'IP 检测' }}</button>
              </div>
            </div>
            <div v-if="ipExpanded" class="ip-preview">
              <span>出口 IP（演示）</span><b>{{ isConnected ? '203.0.113.8' : '未连接' }}</b>
            </div>
          </div>

          <div class="pcard pcard--traffic">
            <button class="traffic__month" type="button" :aria-expanded="monthlyExpanded" @click="monthlyExpanded = !monthlyExpanded">
              <span class="traffic__label">流量统计</span>
              <span class="traffic__amount"><b class="traffic__total latin">{{ monthlyText }}</b><AppIcon name="chevron" :size="12" :class="{ 'is-expanded': monthlyExpanded }" /></span>
            </button>
            <template v-if="monthlyExpanded">
              <div class="traffic__rows">
                <div><span>示例配置</span><b class="latin">{{ monthlyText }}</b></div>
                <div><span>示例订阅</span><b class="latin">0 B</b></div>
              </div>
              <p class="traffic__footnote">每月 1 日 00:00 按设备本地时间更新</p>
            </template>
          </div>

          <div class="pcard pcard--policy">
            <div class="modes" role="group" aria-label="分流模式">
              <button
                v-for="item in modes"
                :key="item.id"
                type="button"
                :class="{ 'is-active': mode === item.id }"
                :aria-pressed="mode === item.id"
                @click="setMode(item.id)"
              >
                {{ item.label }}
              </button>
            </div>
            <p class="mode-hint" aria-live="polite">{{ modeHint }}</p>

            <div class="pcard--nodes" :class="{ 'is-muted': mode === 'direct' }">
              <div class="nodes__sub">
                <span>当前订阅</span>
                <b>示例配置</b>
                <AppIcon name="chevron" :size="11" />
              </div>
              <p class="nodes__main">主代理组</p>
              <div class="nodes__group">
                <button type="button" class="nodes__summary" :aria-expanded="nodesExpanded" @click="nodesExpanded = !nodesExpanded">
                  <span class="nodes__group-name">{{ currentGroup }}</span>
                  <b class="nodes__current">{{ mode === 'direct' ? 'DIRECT' : selectedNode.name }}</b>
                </button>
                <button
                  class="test-btn"
                  type="button"
                  :disabled="mode === 'direct' || testing"
                  @click="testNodes"
                >
                  {{ testing ? '测速中' : '延迟测试' }}
                </button>
                <button class="nodes__more" type="button" aria-label="展开或收起代理组" :aria-expanded="nodesExpanded" @click="nodesExpanded = !nodesExpanded"><AppIcon name="chevron" :size="11" :class="{ 'is-expanded': nodesExpanded }" /></button>
              </div>
              <div v-if="nodesExpanded" class="nodes__list">
                <button
                  v-for="node in nodes"
                  :key="node.id"
                  class="node"
                  :class="{ 'is-selected': selectedNodeId === node.id && mode !== 'direct' }"
                  type="button"
                  :disabled="mode === 'direct' || node.delay === null"
                  :aria-pressed="selectedNodeId === node.id && mode !== 'direct'"
                  @click="selectNode(node)"
                >
                  <span class="node__name">{{ node.name }}</span>
                  <span class="node__delay latin">{{ node.delay === null ? '···' : `${node.delay} ms` }}</span>
                </button>
              </div>
              <p v-if="mode === 'direct'" class="nodes__blocked">直连模式不经过代理节点</p>
            </div>

          </div>
        </div>

        <div class="phone__toast" :class="{ 'is-visible': !!toast }" role="status">{{ toast }}</div>

        <nav class="pnav" aria-label="应用页面演示">
          <button type="button" class="is-active" aria-current="page">
            <AppIcon name="home" :size="19" :stroke-width="1.9" />
            <span>首页</span>
          </button>
          <button type="button" @click="onNavClick('配置')">
            <AppIcon name="config" :size="19" :stroke-width="1.9" />
            <span>配置</span>
          </button>
          <button type="button" @click="onNavClick('工具')">
            <AppIcon name="tools" :size="19" :stroke-width="1.9" />
            <span>工具</span>
          </button>
        </nav>
        <span class="phone__homebar" aria-hidden="true"></span>
      </div>
    </div>
    <p class="demo__note">界面交互演示 · 数据为模拟，不建立真实 VPN 连接或传输数据</p>
  </div>
</template>

<style scoped>
.demo {
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 15px;
}

.phone {
  position: relative;
  width: min(332px, calc(100vw - 44px));
  min-height: 0;
  aspect-ratio: 332 / 648;
  padding: 7px;
  border-radius: 50px;
  background: linear-gradient(148deg, #d7dbe3 0%, #6d7381 14%, #2b2f39 36%, #1a1d25 56%, #4a505d 80%, #c9ced7 100%);
  box-shadow:
    0 54px 90px -38px rgba(9, 29, 84, 0.62),
    0 22px 38px -20px rgba(9, 29, 84, 0.35),
    inset 0 0 0 1px rgba(255, 255, 255, 0.35);
}

.phone__btn {
  position: absolute;
  display: block;
  border-radius: 2px;
  background: linear-gradient(180deg, #9ea4b1, #3d424e 45%, #8f95a2);
}

.phone__btn--mute {
  left: -2px;
  top: 98px;
  width: 3px;
  height: 22px;
}

.phone__btn--vol {
  left: -2px;
  top: 132px;
  width: 3px;
  height: 46px;
}

.phone__btn--power {
  right: -2px;
  top: 150px;
  width: 3px;
  height: 62px;
}

.phone__screen {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  border-radius: 43px;
  background:
    radial-gradient(64% 36% at 88% 4%, rgba(196, 216, 255, 0.42), transparent 70%),
    linear-gradient(180deg, #f5f6f9 0%, #eef1f6 46%, #e9edf5 100%);
  color: #0d1526;
  isolation: isolate;
}

.phone__status {
  position: relative;
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  height: 34px;
  padding: 8px 20px 0;
  line-height: 1;
}

.phone__time {
  font-size: 12px;
  font-weight: 800;
  letter-spacing: -0.01em;
}

.phone__cam {
  position: absolute;
  left: 50%;
  top: 10px;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: radial-gradient(circle at 36% 32%, #2c3f63 0%, #0b1220 42%, #03060c 100%);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1);
  transform: translateX(-50%);
}

.phone__indicators {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 9px;
  font-weight: 800;
}

.phone__wifi {
  width: 13px;
  height: 10px;
}

.sig {
  display: flex;
  align-items: flex-end;
  gap: 1.5px;
  height: 9px;
}

.sig b {
  display: block;
  width: 2px;
  border-radius: 1px;
  background: #0d1526;
}

.sig b:nth-child(1) { height: 3px; }
.sig b:nth-child(2) { height: 5px; }
.sig b:nth-child(3) { height: 7px; }
.sig b:nth-child(4) { height: 9px; }

.batt {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 23px;
  height: 11px;
  border: 1.2px solid rgba(13, 21, 38, 0.55);
  border-radius: 3.5px;
}

.batt::after {
  content: '';
  position: absolute;
  right: -3px;
  top: 3px;
  width: 1.5px;
  height: 4px;
  border-radius: 0 1px 1px 0;
  background: rgba(13, 21, 38, 0.55);
}

.batt__fill {
  position: absolute;
  left: 1px;
  top: 1px;
  bottom: 1px;
  width: 46%;
  border-radius: 1.5px;
  background: #0d1526;
}

.batt em {
  position: relative;
  z-index: 1;
  font-size: 6.5px;
  font-style: normal;
  font-weight: 800;
  line-height: 1;
}

.phone__scroll {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 3px 13px 78px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
}

.phone__scroll::-webkit-scrollbar {
  display: none;
}

.phone__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  padding: 1px 3px 2px;
}

.phone__title {
  font-size: 23px;
  font-weight: 800;
  letter-spacing: -0.045em;
  line-height: 1.1;
}

.phone__sub {
  margin-top: 3px;
  color: #808a9e;
  font-size: 11.5px;
  line-height: 1.25;
}

.phone__app {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  overflow: hidden;
  border-radius: 50%;
  background: linear-gradient(160deg, #ffffff 0%, #eef3fb 100%);
  box-shadow:
    0 5px 14px -6px rgba(22, 44, 94, 0.32),
    inset 0 0 0 1px rgba(255, 255, 255, 0.9);
}

.phone__app img {
  width: 31px;
  height: 31px;
  object-fit: contain;
}

.pcard {
  position: relative;
  flex-shrink: 0;
  border-radius: 20px;
  background: #fff;
  box-shadow:
    0 1px 2px rgba(16, 36, 84, 0.04),
    0 10px 24px -18px rgba(16, 36, 84, 0.3);
}

.pcard--conn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 10px 10px 14px;
}

.conn__copy {
  min-width: 0;
}

.pcard__name {
  font-size: 14.5px;
  font-weight: 700;
  line-height: 1.3;
  letter-spacing: -0.01em;
}

.conn__state {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 4px;
  color: #828ca0;
  font-size: 10.5px;
  line-height: 1.25;
}

.state-dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #c2cad9;
  transition: background-color 0.25s ease, box-shadow 0.25s ease;
}

.is-connected .state-dot {
  background: #1bbf8f;
  box-shadow: 0 0 0 3px rgba(27, 191, 143, 0.14);
}

.is-connected .conn__state {
  color: #0f9d78;
}

.is-connecting .state-dot {
  background: var(--amber);
  animation: pulse-dot 1s ease-in-out infinite;
}

.connect-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  flex-shrink: 0;
  min-width: 74px;
  height: 36px;
  padding: 0 17px;
  border-radius: 999px;
  background: #3474ff;
  color: #fff;
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
  box-shadow: 0 10px 18px -10px rgba(52, 116, 255, 0.9);
  transition:
    background-color 0.25s ease,
    transform 0.2s ease,
    box-shadow 0.25s ease;
}

.connect-btn:hover {
  background: #2563f0;
  transform: translateY(-1px);
}

.connect-btn.is-on {
  background: #101a30;
  box-shadow: 0 10px 18px -10px rgba(16, 26, 48, 0.6);
}

.connect-btn.is-on:hover {
  background: #22304d;
}

.connect-btn.is-busy {
  opacity: 0.84;
}

.spinner {
  width: 10px;
  height: 10px;
  border: 1.5px solid rgba(255, 255, 255, 0.4);
  border-top-color: #fff;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}

.pcard--traffic {
  padding: 13px 14px 12px;
}

.pcard__title {
  font-size: 15px;
  font-weight: 800;
  line-height: 1.3;
  letter-spacing: -0.01em;
}

.traffic__rates {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-top: 7px;
}

.traffic__rates > div {
  min-width: 0;
}

.rate {
  font-size: 25px;
  font-weight: 800;
  line-height: 1.15;
  letter-spacing: -0.035em;
  white-space: nowrap;
}

.rate--up { color: #ff9a1f; }
.rate--down { color: #3f73ff; }

.traffic__rates span {
  display: block;
  margin-top: 2px;
  color: #8b94a8;
  font-size: 10.5px;
  line-height: 1.25;
}

.traffic__month {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 8px;
  margin-top: 9px;
  padding-top: 9px;
  border-top: 1px solid #edf0f6;
}

.traffic__label {
  font-size: 14px;
  font-weight: 700;
  line-height: 1.3;
  letter-spacing: -0.01em;
}

.traffic__total {
  color: #3474ff;
  font-size: 22px;
  font-weight: 800;
  line-height: 1.1;
  letter-spacing: -0.035em;
  white-space: nowrap;
}

.traffic__rows {
  display: grid;
  gap: 4px;
  margin-top: 9px;
}

.traffic__rows > div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: #44506a;
  font-size: 11.5px;
  line-height: 1.35;
}

.traffic__rows b {
  color: #182238;
  font-weight: 700;
}

.traffic__footnote {
  margin-top: 8px;
  color: #a0a8b9;
  font-size: 9px;
  line-height: 1.35;
}

.modes {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 7px;
  flex-shrink: 0;
  margin-top: 2px;
}

.modes button {
  height: 42px;
  border-radius: 14px;
  background: #fff;
  color: #1b263e;
  font-size: 14px;
  font-weight: 700;
  line-height: 1;
  box-shadow:
    0 1px 2px rgba(16, 36, 84, 0.04),
    0 8px 18px -14px rgba(16, 36, 84, 0.32);
  transition:
    background-color 0.25s ease,
    color 0.25s ease,
    transform 0.2s ease,
    box-shadow 0.25s ease;
}

.modes button:hover {
  transform: translateY(-1px);
}

.modes button.is-active {
  background: #3474ff;
  color: #fff;
  box-shadow: 0 10px 18px -10px rgba(52, 116, 255, 0.9);
}

.mode-hint {
  min-height: 12px;
  margin: -2px 3px 0;
  overflow: hidden;
  color: #8b94a8;
  font-size: 9.5px;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
}

.pcard--nodes {
  padding: 9px 11px 11px;
  overflow: hidden;
}

.nodes__sub {
  display: flex;
  align-items: center;
  gap: 5px;
  padding-bottom: 8px;
  border-bottom: 1px solid #f0f2f7;
  color: #8b94a8;
  font-size: 10px;
  line-height: 1.3;
}

.nodes__sub b {
  color: #4d5a73;
  font-weight: 600;
}

.nodes__sub svg {
  color: #aab2c3;
}

.nodes__group {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 9px 0 8px;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 700;
  white-space: nowrap;
}

.nodes__group-name {
  letter-spacing: -0.01em;
}

.nodes__current {
  margin-left: 2px;
  overflow: hidden;
  color: #8b94a8;
  font-size: 10px;
  font-weight: 600;
  text-overflow: ellipsis;
}

.test-btn {
  flex-shrink: 0;
  height: 25px;
  margin-left: auto;
  padding: 0 10px;
  border-radius: 999px;
  background: #f0f2f7;
  color: #33405a;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1;
  transition:
    background-color 0.2s ease,
    color 0.2s ease,
    opacity 0.2s ease;
}

.test-btn:hover:not(:disabled) {
  background: #e4edff;
  color: #2f5bff;
}

.nodes__more {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  color: #aab2c3;
}

.nodes__list {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  transition: opacity 0.25s ease;
}

.node {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  min-width: 0;
  padding: 7px 8px;
  border: 1px solid #eef1f6;
  border-radius: 12px;
  background: #f7f9fd;
  text-align: left;
  transition:
    border-color 0.2s ease,
    background-color 0.2s ease,
    box-shadow 0.2s ease,
    opacity 0.2s ease;
}

.node:hover:not(:disabled) {
  border-color: #c7d6ff;
  background: #f1f5ff;
}

.node.is-selected {
  border-color: #3474ff;
  background: #eef4ff;
  box-shadow: inset 0 0 0 1px #3474ff;
}

.node:disabled {
  opacity: 0.45;
}

.node__name {
  max-width: 100%;
  overflow: hidden;
  font-size: 10px;
  font-weight: 700;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.node__delay {
  color: #8b94a8;
  font-size: 9px;
  font-weight: 700;
  line-height: 1.3;
  white-space: nowrap;
}

.node.is-selected .node__delay {
  color: #2f5bff;
}

.pcard--nodes.is-muted .nodes__list,
.pcard--nodes.is-muted .test-btn {
  opacity: 0.45;
}

.nodes__blocked {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  border-radius: inherit;
  background: rgba(255, 255, 255, 0.72);
  color: #34415e;
  font-size: 11px;
  font-weight: 700;
  backdrop-filter: blur(1.5px);
  pointer-events: none;
}

.phone__toast {
  position: absolute;
  right: 18px;
  bottom: 88px;
  left: 18px;
  z-index: 9;
  padding: 9px 12px;
  border-radius: 14px;
  background: rgba(13, 21, 38, 0.9);
  color: #fff;
  font-size: 10.5px;
  line-height: 1.45;
  text-align: center;
  pointer-events: none;
  opacity: 0;
  transform: translateY(6px);
  transition:
    opacity 0.25s ease,
    transform 0.25s ease;
}

.phone__toast.is-visible {
  opacity: 1;
  transform: none;
}

/* 悬浮光感胶囊：与真机底部 Dock 一致，内容从下方滚过并被毛玻璃虚化 */
.pnav {
  position: absolute;
  left: 50%;
  bottom: 24px;
  z-index: 8;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  align-items: center;
  width: 62%;
  min-width: 190px;
  height: 54px;
  padding: 4px 7px;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.82);
  border-radius: 999px;
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.83) 0%, rgba(246, 249, 255, 0.64) 100%);
  box-shadow:
    0 16px 32px -14px rgba(31, 56, 124, 0.42),
    0 4px 10px -5px rgba(31, 56, 124, 0.18),
    inset 0 1px 1px rgba(255, 255, 255, 0.98),
    inset 0 -1px 1px rgba(255, 255, 255, 0.5);
  backdrop-filter: blur(22px) saturate(190%);
  -webkit-backdrop-filter: blur(22px) saturate(190%);
  transform: translateX(-50%);
  isolation: isolate;
}

.pnav::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  border-radius: inherit;
  background:
    radial-gradient(58% 92% at 18% 0%, rgba(255, 255, 255, 0.9), transparent 62%),
    linear-gradient(112deg, transparent 34%, rgba(255, 255, 255, 0.38) 46%, transparent 58%);
  pointer-events: none;
}

.pnav button {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 44px;
  border-radius: 999px;
  color: #7f889c;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1;
  transition:
    color 0.2s ease,
    transform 0.2s ease;
}

.pnav button svg {
  width: 19px;
  height: 19px;
}

.pnav button:hover {
  color: #14203a;
}

.pnav button:active {
  transform: scale(0.94);
}

.pnav button.is-active {
  color: #2f6bff;
}

.phone__homebar {
  position: absolute;
  left: 50%;
  bottom: 7px;
  z-index: 9;
  width: 35%;
  height: 4px;
  border-radius: 999px;
  background: rgba(13, 21, 38, 0.26);
  transform: translateX(-50%);
}

.demo__note {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  padding: 6px 12px;
  border: 1px solid rgba(255, 255, 255, 0.9);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.64);
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.45;
  white-space: nowrap;
  backdrop-filter: blur(10px);
}

.demo__note::before {
  content: '';
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--mint);
  box-shadow: 0 0 0 3px rgba(22, 191, 164, 0.16);
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

@keyframes pulse-dot {
  50% { opacity: 0.45; }
}

@media (max-width: 360px) {
  .demo__note {
    font-size: 10px;
    white-space: normal;
    text-align: center;
  }
}

/* Match the v0.4.1 native homepage: three cards and shared bottom-up chart. */
.phone__head { justify-content: flex-start; gap: 9px; padding: 4px 3px 6px; }
.phone__app { flex-shrink: 0; background: transparent; box-shadow: none; border-radius: 0; }
.phone__title { font-size: 22px; }
.phone__screen { background: #f0f1f3; }
.pcard { box-shadow: none; border-radius: 16px; }
.pcard--overview { padding: 12px; }
.pcard--conn { padding: 0 0 11px; border-bottom: 1px solid #d9dce0; }
.connect-btn.is-on { background: #e53c22; box-shadow: none; }
.connect-btn.is-on:hover { background: #cc321b; }
.quick-delay { color: #16855e; }
.overview__metrics { display: grid; grid-template-columns: minmax(0, 3fr) minmax(64px, 1fr); gap: 8px; align-items: center; padding-top: 10px; }
.overview__trend { min-width: 0; }
.traffic__rates { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 3px; margin: 0; }
.traffic__rates > div:nth-child(2) { text-align: center; }
.traffic__rates > div:nth-child(3) { text-align: right; }
.traffic__rates span { font-size: 9px; margin: 0 0 3px; }
.rate { font-size: 12px; letter-spacing: -.04em; overflow: hidden; text-overflow: ellipsis; }
.rate--up { color: #e99c28; }
.rate--down { color: #487cf2; }
.traffic__chart { display: block; width: 100%; height: 42px; margin-top: 4px; overflow: hidden; }
.traffic__chart polyline { vector-effect: non-scaling-stroke; fill: none; stroke-width: 1.5; stroke-linejoin: round; stroke-linecap: round; }
.chart-grid { fill: none; stroke: #e3e5e8; stroke-width: .7; }
.chart-up { stroke: #e99c28; }
.chart-down { stroke: #487cf2; }
.overview__actions { display: flex; flex-direction: column; gap: 5px; }
.overview__actions button { height: 29px; padding: 0 3px; border-radius: 8px; background: #f0f1f3; color: #4072da; font-size: 10px; font-weight: 650; white-space: nowrap; }
.overview__actions button:disabled { opacity: .5; }
.ip-preview { display: flex; justify-content: space-between; padding-top: 10px; margin-top: 8px; border-top: 1px solid #e4e7eb; font-size: 10px; }
.pcard--traffic { padding: 13px 12px; }
.traffic__month { width: 100%; margin: 0; padding: 0; border: 0; align-items: center; text-align: left; }
.traffic__amount { display: inline-flex; align-items: center; gap: 6px; color: #89919c; }
.traffic__total { font-size: 20px; }
.is-expanded { transform: rotate(90deg); }
.pcard--policy { padding: 9px 10px 10px; }
.modes { margin: 0; gap: 7px; }
.modes button { height: 36px; border-radius: 10px; background: #f0f1f3; box-shadow: none; }
.modes button.is-active { background: #487cf2; box-shadow: none; }
.mode-hint { margin: 8px 0 0; white-space: normal; }
.pcard--nodes { padding: 8px 0 0; position: relative; }
.nodes__sub { padding-bottom: 9px; }
.nodes__sub svg { margin-left: auto; }
.nodes__main { color: #4072da; font-weight: 750; font-size: 11px; margin-top: 9px; }
.nodes__summary { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; min-width: 0; text-align: left; }
.nodes__current { color: #4072da; margin-left: 0; max-width: 100%; }
.nodes__more { width: 20px; height: 28px; }
.nodes__blocked { position: static; border-radius: 0; padding-top: 6px; background: none; backdrop-filter: none; font-size: 9px; }
.nodes__list { margin-top: 3px; }

</style>
