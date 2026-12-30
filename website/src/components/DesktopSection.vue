<script setup>
import { shallowRef } from 'vue';
import { DESKTOP } from '../data/content.js';
import AppIcon from './AppIcon.vue';

const views = [
  ['概览', '01-overview', '同屏查看连接状态、当前配置和实时速率。'],
  ['代理', '02-proxy', '挑选出口，逐个或整组测试节点延迟。'],
  ['配置', '03-config', '编辑 YAML、管理订阅，应用前先看配置差异。'],
  ['监控', '04-monitor', '检查连接与日志，在本机查看运行诊断。'],
  ['流量', '05-traffic', '按时间和出口核对流量，历史账本保存在本机。'],
  ['设置', '06-settings', '调整网络选项、快捷键和桌面外观。'],
];
const current = shallowRef(views[0]);
const image = (view) => '/previews/desktop/' + view[1] + '.jpeg?v=0.4.1-ui';
</script>

<template>
  <section id="desktop" class="desktop on-dark" aria-labelledby="desktop-title">
    <div class="container">
      <div class="showcase">
        <div class="intro">
          <p class="kicker kicker--light">鸿蒙电脑 · 真机邀测</p>
          <h2 id="desktop-title" class="section-title">鸿蒙电脑，<br />邀你一起实测。</h2>
          <p class="summary">在电脑和二合一设备上，左侧切换代理、配置与监控，右侧查看连接详情。用本地代理接入指定应用，或测试系统级 TUN。</p>
          <p class="device"><AppIcon name="monitor" :size="19" /> HarmonyOS 7（API 26）· ARM64</p>
          <div class="actions">
            <a class="btn btn--light" :href="DESKTOP.release">获取 {{ DESKTOP.version }} 统一版 <AppIcon name="arrow-up-right" :size="16" /></a>
            <a class="guide" :href="DESKTOP.guide">查看真机清单 →</a>
          </div>
          <p class="version">Build {{ DESKTOP.build }} · 电脑真机邀测 · 未签名，需自行签名</p>
        </div>
        <figure>
          <a class="preview" :href="image(current)" target="_blank" rel="noopener noreferrer" :aria-label="'打开' + current[0] + '模拟器原图'">
            <img :src="image(current)" width="3120" height="2080" loading="lazy" :alt="'ClashBorbo 鸿蒙电脑模拟器 · ' + current[0]" />
          </a>
          <div class="switch" role="group" aria-label="切换电脑界面截图">
            <button v-for="view in views" :key="view[1]" type="button" :aria-pressed="view === current" @click="current = view">{{ view[0] }}</button>
          </div>
          <figcaption aria-live="polite">v0.4.1 模拟器实拍 · {{ current[2] }}</figcaption>
        </figure>
      </div>
      <ol class="steps">
        <li><h3>准备测试设备</h3>统一版包含手机、平板和电脑适配，亦可从 main 自行构建。与手机版共用包名，请备份并独立测试，避免降级覆盖。<a :href="DESKTOP.install">构建和签名指南 ↗</a></li>
        <li><h3>试试日常场景</h3>模拟器已验证部分窗口交互与本地代理。请在真机上测试 TUN 授权和路由、休眠唤醒、切换网络以及断开后的恢复。<a :href="DESKTOP.source">查看统一主线 ↗</a></li>
        <li><h3>告诉我们结果</h3>请注明设备型号、系统版本、构建号和复现步骤。GitHub 反馈公开可见，请勿提交订阅、真实 IP、凭据或原始日志。<a :href="DESKTOP.feedback">提交真机反馈 ↗</a></li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
.desktop { color: white; padding: clamp(56px, 7vw, 104px) 0; background: radial-gradient(ellipse at 78% 32%, #234b96, transparent 49%), linear-gradient(130deg, #07142f, #102857); }
.showcase { display: grid; grid-template-columns: 0.88fr 1.12fr; align-items: center; gap: clamp(26px, 4vw, 66px); }
.section-title { font-size: clamp(34px, 3.65vw, 54px); line-height: 1.23; }
.summary { margin: 22px 0; color: #d9e7ff; font-size: 17px; line-height: 1.9; max-width: 34em; }
.device, .actions, .switch { display: flex; align-items: center; }
.device { font: 650 15px var(--font-latin); gap: 8px; }
.actions { margin: 28px 0 14px; flex-wrap: wrap; gap: 16px 24px; }
.guide, .steps a { color: #b8dcff; font-size: 15px; font-weight: 650; }
.guide:hover, .steps a:hover { text-decoration: underline; }
.version, figcaption { color: #b8cae8; font-size: 13px; }
figure { min-width: 0; margin: 0; text-align: center; }
.preview { display: block; cursor: zoom-in; }
img { width: 100%; height: auto; display: block; border-radius: 13px; box-shadow: 0 24px 52px #030c234f; }
.switch { justify-content: center; margin: 18px auto 8px; gap: 4px; }
.switch button { color: #d9e7ff; font-size: 14px; font-weight: 600; border-radius: 28px; padding: 8px 15px; min-height: 40px; }
.switch button:hover { background: #ffffff18; }
.switch button[aria-pressed=true] { color: #102857; background: white; }
.steps { display: grid; grid-template-columns: repeat(3, 1fr); gap: 44px; list-style: none; margin: 46px 0 0; padding: 32px 0 0; border-top: 1px solid #ffffff38; counter-reset: stage; }
.steps li { display: flex; flex-direction: column; align-items: start; font-size: 14px; color: #c4d4ef; line-height: 1.85; counter-increment: stage; }
.steps h3 { display: flex; align-items: center; gap: 10px; font-size: 18px; margin: 0 0 10px; color: white; }
.steps h3::before { content: '0' counter(stage); font: 700 15px var(--font-latin); color: #80dfce; }
.steps a { margin-top: auto; padding-top: 12px; }
@media (max-width: 940px) {
  .showcase { grid-template-columns: 1fr; }
  .steps { gap: 22px; }
  .section-title { font-size: clamp(30px, 8vw, 46px); }
}
@media (max-width: 700px) {
  .steps { grid-template-columns: 1fr; }
  .switch button { flex: 1; padding-inline: 0; font-size: 13px; }
  .summary { font-size: 16px; }
  .actions { gap: 14px; }
  .device { font-size: 14px; }
  figcaption { min-height: 44px; }
}
</style>
