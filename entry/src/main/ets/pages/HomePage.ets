import { AppReleaseNotice } from '../components/AppReleaseNotice';
import { showClashToast } from '../common/ClashPopup';
// HomePage：首页（仪表盘）
// 连接总览（状态、实时流量、快捷诊断）→ 本月流量统计 → 代理模式与节点。

import { HomeViewModel, HomeState } from '../viewmodel/HomeViewModel';
import { EdgeToEdgeScroll, ScrollInsets } from '../common/EdgeToEdgeScroll';
import { immersiveRootTitle, ROOT_TITLE_HEIGHT } from '../common/ImmersiveDestinationTitle';
import { BreakpointFunction2D } from '../common/breakpoint/BreakPointSystem2D';
import { ExitChecker, ExitCheckState } from '../service/ExitIp';
import { IpCheck } from '../components/IpCheck';
import { HomeProxySection } from '../components/HomeProxySection';
import { HomeQuickProbeState } from '../viewmodel/HomeQuickProbe';
import { nodeDelayColor } from '../common/DelayPresentation';
import { ProfileMonthlyTrafficSection } from '../components/ProfileMonthlyTrafficCard';
import { common } from '@kit.AbilityKit';
import { backgroundKeeper } from '../service/BackgroundKeeper';
import { recoverVpnIfNeeded } from '../service/VpnRecovery';
import { VpnControlService } from '../service/VpnControlService';
import { refreshAllCards } from '../service/CardStateStore';
import { warmUpCore } from '../service/CoreSession';
import { ProfileRepository } from '../service/ProfileRepository';
import { SessionTrafficState, TrafficSessionService } from '../service/TrafficSessionService';
import { HOME_TRAFFIC_POINTS, LiveTrafficPoint } from '../common/LiveTrafficTrend';
import { I18n } from 'proxy_core';
import { isOwnVpnActive } from '../service/VpnNetworkStatus';
import { sanitizeLogPayload } from '../service/DiagSanitize';

// 系统/扩展拒绝 Promise 时不一定给 Error：只读取真实非空 message，空值/读取异常回退，绝不让错误处理再次抛错。
function safeErrorMessage(error: Object | null | undefined, fallback: string): string {
  try {
    const message: string = (error as Error).message;
    return typeof message === 'string' && message.length > 0 ? message : fallback;
  } catch (_) {
    return fallback;
  }
}

// 首页内容宽度：窄屏满宽，宽屏居中限宽
const PageWidth = BreakpointFunction2D<string>({
  ['xs']: { ['hsm']: '100%', ['hmd']: '100%', ['hlg']: '100%' },
  ['sm']: { ['hsm']: '100%', ['hmd']: '100%', ['hlg']: '100%' },
  ['wide']: { ['hsm']: '100%', ['hmd']: '100%', ['hlg']: '100%' },
  ['md']: { ['hsm']: '100%', ['hmd']: '100%', ['hlg']: '100%' },
  ['lg']: { ['hsm']: '720vp', ['hmd']: '720vp', ['hlg']: '720vp' },
  ['xl']: { ['hsm']: '840vp', ['hmd']: '840vp', ['hlg']: '840vp' },
});

@Component
export struct HomePage {
  @StorageLink('currentWidthBreakpoint') widthBp: number = 1;
  @StorageLink('currentHeightBreakpoint') heightBp: number = 1;
  @StorageLink('ClashH.foregroundEpoch') @Watch('onForegroundEpoch') foregroundEpoch: number = 0;
  @StorageLink('ClashH.appForeground') @Watch('onAppForegroundChanged') appForeground: boolean = true;
  @StorageLink('ClashH.profileChangeEpoch') @Watch('onProfileChanged') profileChangeEpoch: number = 0;
  @StorageLink('ClashH.proxyModeEpoch') @Watch('onProxyModeChanged') proxyModeEpoch: number = 0;
  @StorageLink('ClashH.networkLossEpoch') @Watch('onNetworkLoss') networkLossEpoch: number = 0;
  @Prop @Watch('onActiveChanged') active: boolean = true;
  @State private scrollInsets: ScrollInsets = { top: 0, bottom: 0 };
  private readonly edgeToEdge = new EdgeToEdgeScroll((insets: ScrollInsets): void => { this.scrollInsets = insets; });
  @Prop dockClearance: number = 0;
  @Prop desktopSplit: boolean = false;
  @Prop desktopOverviewWidth: number = 300;
  @Prop desktopProxyWidth: number = 480;
  @Prop desktopRail: boolean = false;
  private readonly rootTitle: NavigationTitleOptions = immersiveRootTitle();
  /** 跳配置页（无配置 CTA / 订阅行用），由 Index 传入并切换 Tab。 */
  onGoConfig: () => void = () => {};

  private readonly trafficService: TrafficSessionService = TrafficSessionService.getInstance();
  @State private traffic: SessionTrafficState = this.trafficService.currentState();
  private readonly receiveTraffic: (value: SessionTrafficState) => void = (value: SessionTrafficState): void => {
    this.traffic = value;
  };

  @StorageProp('ClashH.newReleaseTag') private updateTag: string = '';
  @StorageProp('ClashH.ignoredReleaseTag') private ignoredUpdateTag: string = '';
  @State private routeExit: string = '';
  @State private routeMode: string = 'rule';
  private routeKey: string = '';
  @StorageProp('ClashH.autoCheckExitIp') @Watch('onAutoCheckChanged') autoCheckExitIp: boolean = false;
  private checker: ExitChecker = new ExitChecker();
  @State private ipResult: ExitCheckState = new ExitCheckState();
  private routeUpdateSeq: number = 0;
  private isMounted: boolean = false;
  @State private ipExpanded: boolean = false;
  @State private quickProbe: HomeQuickProbeState = { key: '', name: '', group: '', state: 'unknown', value: -1 };
  private runQuickProbe: (key: string) => void = () => {};
  private vm: HomeViewModel = new HomeViewModel();
  /** 普通核对只在后台执行，只有实际重连才占用连接按钮。 */
  private recoveryCheckInFlight: boolean = false;
  /** 模式在首页不可见时切换过：回到可见状态后必须强制对齐真实出口。 */
  private proxyModeRefreshPending: boolean = false;
  @State private reconnecting: boolean = false;
  @State private connectError: string = '';
  // Cold-start recovery must get the profile lease before any preview load.
  @State private previewReady: boolean = false;
  private warmUpStarted: boolean = false;
  private lastRecoveryAttempt: number = 0;
  @State state: HomeState = {
    // 首帧还没有任何证据：先显示「状态核对中」，不能假装「未连接」。
    connected: false, connecting: false, checking: true,
    up: 0, down: 0, upTotal: 0, downTotal: 0,
    currentNode: '', currentProfile: '', version: ''
  };

  aboutToAppear(): void {
    this.isMounted = true;
    this.checker.onChange = (result: ExitCheckState) => {
      if (!this.isMounted) return;
      const bothIdle = !result.busy && !result.failed && result.info === undefined &&
        result.checked.length === 0 && !result.backup && !this.ipResult.busy && !this.ipResult.failed &&
        this.ipResult.info === undefined && this.ipResult.checked.length === 0 && !this.ipResult.backup;
      if (bothIdle) return;
      this.ipResult = result;
      // 检测开始时展开，出口重置时收起。结果返回时保留用户刚选择的展开状态。
      if (result.busy) this.ipExpanded = true;
      else if (!result.info && !result.failed) this.ipExpanded = false;
    };
    this.checker.reset();
    this.vm.onStateChange = (s: HomeState) => {
      if (s.connected !== this.state.connected) this.checker.reset();
      // 错误属于发起连接时的配置；删除/切换后不能继续显示旧配置的失败。
      if (s.connected || s.currentProfile !== this.state.currentProfile || s.currentProfile.length === 0) this.connectError = '';
      const nextChecking = s.checking ?? false;
      if (s.connected === this.state.connected &&
        nextChecking === this.state.checking &&
        s.currentProfile === this.state.currentProfile &&
        s.currentNode === this.state.currentNode &&
        s.version === this.state.version && s.up === this.state.up && s.down === this.state.down &&
        s.upTotal === this.state.upTotal && s.downTotal === this.state.downTotal) {
        return;
      }
      this.state = {
        connected: s.connected, connecting: this.state.connecting,
        // 未知/核对中必须一路透传：不能把 checking 丢掉后显示成「已连接」或「未连接」。
        checking: nextChecking,
        up: s.up, down: s.down, upTotal: s.upTotal, downTotal: s.downTotal,
        currentNode: s.currentNode, currentProfile: s.currentProfile, version: s.version
      };
    };
    if (this.active && this.appForeground) {
      this.startVisibleUpdates();
    }
    if (this.appForeground) {
      this.recoverIfNeeded();
    }
  }

  /**
   * 首页一出现就在后台预热内核（拉扩展 + 连 Socket + 应用配置），
   * 用户点「连接」时就只剩建 TUN 一步。失败无副作用，连接流程会自己重来。
   */
  private warmUpCoreInBackground(): void {
    if (this.warmUpStarted) {
      return;
    }
    this.warmUpStarted = true;
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    void (async (): Promise<void> => {
      try {
        const store = await new ProfileRepository(context).list();
        if (store.current.length > 0) {
          warmUpCore(context, store.current);
        }
      } catch (error) {
        console.warn('[HomePage] 预热读取配置失败: ' + safeErrorMessage(error, 'unknown'));
      }
    })();
  }

  onActiveChanged(): void {
    if (this.active && this.appForeground) {
      this.startVisibleUpdates();
      this.refreshProxyModeDisplay();
      this.recoverIfNeeded();
      if (this.previewReady) this.refreshWarmUp();
    } else {
      this.stopVisibleUpdates();
    }
  }

  /**
   * 断开后回到前台时重新预热一次。
   * 一次进程内只预热一次（warmUpCore 内部幂等），断开时会 resetWarmUp，
   * 所以这里可以在每次「重新可见且未连接」时安全地再触发一次。
   */
  private refreshWarmUp(): void {
    if (this.state.connected) {
      return;
    }
    this.warmUpStarted = false;
    this.warmUpCoreInBackground();
  }

  private onAutoCheckChanged(): void {
    if (!this.autoCheckExitIp) this.checker.reset();
  }

  aboutToDisappear(): void {
    this.isMounted = false;
    this.routeUpdateSeq++;
    this.checker.reset();
    this.vm.onStateChange = null;
    this.stopVisibleUpdates();
  }

  private startVisibleUpdates(): void {
    this.traffic = this.trafficService.currentState();
    this.trafficService.subscribe(this.receiveTraffic);
    this.vm.start(this.getUIContext().getHostContext() as common.UIAbilityContext);
  }

  private stopVisibleUpdates(): void {
    this.trafficService.unsubscribe(this.receiveTraffic);
    this.vm.stop();
  }

  onProfileChanged(): void {
    this.connectError = '';
    if (this.active && this.appForeground) void this.vm.refreshNow();
  }

  /** 模式切换成功后立即刷新真实出口与卡片；页面不可见时留到恢复可见再强制刷新。 */
  onProxyModeChanged(): void {
    this.proxyModeRefreshPending = true;
    this.refreshProxyModeDisplay();
  }

  private refreshProxyModeDisplay(): void {
    if (!this.proxyModeRefreshPending || !this.active || !this.appForeground) {
      return;
    }
    this.proxyModeRefreshPending = false;
    // refreshNow 绕过节流，不沿用切换前缓存的出口名。
    void this.vm.refreshNow();
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    void refreshAllCards(context, false);
  }

  onForegroundEpoch(): void {
    if (this.appForeground) {
      this.recoverIfNeeded();
    }
  }

  onAppForegroundChanged(): void {
    if (this.appForeground) {
      if (this.active) {
        this.startVisibleUpdates();
        this.refreshProxyModeDisplay();
      }
      this.recoverIfNeeded();
    } else {
      this.stopVisibleUpdates();
    }
  }

  onNetworkLoss(): void {
    this.recoverIfNeeded();
  }

  /** 回到 App 后先核对系统 VPN，再依据上次用户意图自动恢复。 */
  private async recoverIfNeeded(): Promise<void> {
    if (this.recoveryCheckInFlight || this.state.connecting) {
      return;
    }
    this.recoveryCheckInFlight = true;
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      await this.vm.refreshNow();
      // 首页会保留一次采样丢失前的连接态。唤醒时用系统网卡复核，再决定能否跳过恢复。
      if (this.state.connected && await isOwnVpnActive() === true) {
        await backgroundKeeper.start(context);
        return;
      }
      if (Date.now() - this.lastRecoveryAttempt < (this.appForeground ? 5000 : 30000)) {
        return;
      }
      this.lastRecoveryAttempt = Date.now();
      // 与 netLost / continuousTaskCancel / 冷启动共用同一入口：
      // 先推「恢复中…」，恢复失败才让卡片落到「已断开 · 点此恢复」。
      await recoverVpnIfNeeded(context, (running: boolean): void => {
        this.reconnecting = running;
      });
      await this.vm.refreshNow();
    } catch (error) {
      console.error('[HomePage] 自动恢复检查失败: ' + safeErrorMessage(error, 'unknown'));
    } finally {
      this.recoveryCheckInFlight = false;
      if (!this.previewReady && this.appForeground) {
        this.previewReady = true;
        if (!this.state.connected && !this.state.connecting && this.active) this.warmUpCoreInBackground();
      }
    }
  }

  async onToggleConnect(): Promise<void> {
    if (this.reconnecting || this.state.connecting || VpnControlService.isConnecting()) {
      return;
    }
    // 已连接优先走断开，不让任何新手引导吞掉用户的停止操作。
    if (this.state.connected) {
      await this.stopVpn();
      return;
    }
    if (this.needsConfig()) {
      this.onGoConfig();
      return;
    }
    await this.startVpn();
  }

  // 连接/断开的完整流程收敛到 VpnControlService，桌面卡片 call 事件复用同一套语义。
  private async startVpn(automatic: boolean = false): Promise<void> {
    if (!automatic) this.connectError = '';
    this.updateConnecting(true);
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    try {
      await VpnControlService.start(context, automatic);
      this.connectError = '';
      await this.vm.refreshNow();
    } catch (e) {
      // 配置仍在操作时连接尚未启动。只给临时提示，避免留下错误的授权引导。
      // 拒绝值可能为空；先安全取真实消息，保证后续刷新/恢复路径仍能执行。
      const reason = safeErrorMessage(e, '');
      if (reason === I18n.t('subscription_operation_busy') || reason === I18n.t('vpn_busy')) {
        if (!automatic) this.toast(reason);
        return;
      }
      if (!automatic) {
        const safe = sanitizeLogPayload(reason || I18n.t('common_try_again'));
        const detail: string = safe.split('\n')[0].trim().substring(0, 100);
        this.connectError = I18n.t('home_connect_failed', detail);
        this.toast(this.connectError);
      } else {
        console.error('[HomePage] 自动恢复失败: ' + (reason || 'unknown'));
      }
      // 只在系统明确确认网卡消失时发布断开；同时作废开始于清理前的旧轮询，防止闪回已连接。
      if ((await isOwnVpnActive()) === false) this.vm.confirmStopped();
      else await this.vm.refreshNow();
    } finally {
      this.updateConnecting(false);
      void refreshAllCards(context, false);
    }
  }

  private async stopVpn(): Promise<void> {
    this.connectError = '';
    this.updateConnecting(true);
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    try {
      const result = await VpnControlService.stop(context);
      if (result.confirmed) {
        this.vm.confirmStopped();
      } else {
        // The system has not yet confirmed teardown; don't flash a false state.
        await this.vm.refreshNow();
      }
      result.warnings.forEach((warning: string) => this.toast(warning));
    } catch (e) {
      this.toast(safeErrorMessage(e, I18n.t('common_try_again')));
    } finally {
      this.updateConnecting(false);
      void refreshAllCards(context, false);
    }
  }

  private updateConnecting(connecting: boolean): void {
    this.state = {
      connected: this.state.connected,
      connecting, checking: this.state.checking,
      up: this.state.up,
      down: this.state.down,
      upTotal: this.state.upTotal,
      downTotal: this.state.downTotal,
      currentNode: this.state.currentNode,
      currentProfile: this.state.currentProfile,
      version: this.state.version
    };
  }

  private needsConfig(): boolean {
    return !this.state.checking && !this.state.connected && this.state.currentProfile.length === 0;
  }

  /** 状态行优先级：连接中 > 证据未知 > 已连接 > 未连接。 */
  private connectionStatus(): ResourceStr {
    if (this.state.connecting || this.reconnecting) {
      return $r('app.string.home_connecting');
    }
    if (this.state.checking) {
      return $r('app.string.home_checking');
    }
    return this.state.connected ? $r('app.string.home_connected') : $r('app.string.home_disconnected');
  }

  private connectionIndicatorColor(): ResourceColor {
    if (this.state.connecting || this.reconnecting || this.state.checking) return $r('app.color.warning');
    return this.state.connected ? $r('app.color.success') : $r('sys.color.font_tertiary');
  }

  private toast(message: string): void {
    try {
      showClashToast(this.getUIContext(), message);
    } catch (error) {
      console.warn('[HomePage] 显示提示失败: ' + safeErrorMessage(error, 'unknown'));
    }
  }

  formatSpeed(b: number): string {
    if (b < 1024) return b.toFixed(0) + ' B/s';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB/s';
    if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB/s';
    return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB/s';
  }

  formatBytes(b: number): string {
    if (b < 1024) return b.toFixed(0) + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
    return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  @Builder
  private BrandTitle() {
    Row({ space: 10 }) {
      if (!this.desktopRail) {
        Image($r('app.media.clashh_logo')).width(44).height(44).objectFit(ImageFit.Contain)
      }
      Column({ space: 4 }) {
        Text(this.desktopRail ? $r('app.string.tab_home') : 'ClashBorbo').fontSize(22).fontWeight(FontWeight.Bold).fontColor($r('sys.color.font_primary'))
        Text(this.state.currentProfile || $r('app.string.home_no_profile')).fontSize(13)
          .fontColor($r('sys.color.font_secondary')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
      }.alignItems(HorizontalAlign.Start).layoutWeight(1)
    }
    .width(this.desktopRail ? '100%' : PageWidth(this.widthBp, this.heightBp)).constraintSize({ maxWidth: this.desktopRail ? 1440 : 840 })
    .padding({ left: 16, right: 16 })
    .height(ROOT_TITLE_HEIGHT)
    .alignItems(VerticalAlign.Center)
  }

  build() {
    Navigation() {
      this.HomeRoot()
    }
    .mode(NavigationMode.Stack)
    .title({ builder: this.BrandTitle, height: ROOT_TITLE_HEIGHT }, this.rootTitle)
    .titleMode(NavigationTitleMode.Mini)
    .hideBackButton(true)
    .hideToolBar(true)
    .width('100%').height('100%')
    .backgroundColor($r('sys.color.background_secondary'))
  }

  @Builder
  private HomeRoot() {
    Stack({ alignContent: Alignment.Top }) {
      HomeProxySection({
        active: this.active && this.appForeground && this.previewReady,
        previewPending: !this.previewReady,
        currentProfile: this.state.currentProfile,
        onGoConfig: () => this.onGoConfig(),
        onSelected: () => {
          // syncViewState publishes the route first. Schedule the check after its queued
          // state mutation, otherwise that route's checker.reset() cancels our own timer.
          const seq: number = this.routeUpdateSeq;
          Promise.resolve().then((): void => {
            if (!this.isMounted || seq !== this.routeUpdateSeq) return;
            if (this.state.connected && !this.state.connecting && !this.reconnecting) {
              this.checker.onNodeChanged(this.autoCheckExitIp, I18n.t('ip_lang') === 'en');
            }
          });
        },
        onRoute: (exit: string, mode: string, key: string) => {
          const seq: number = ++this.routeUpdateSeq;
          // HomeProxySection.aboutToAppear/onActiveChanged 会同步触发 onRoute；
          // 推迟到微任务更新 @State 与重置 ipResult，避免渲染期修改状态触发 ArkUI 报错。
          Promise.resolve().then((): void => {
            if (!this.isMounted || seq !== this.routeUpdateSeq) return;
            backgroundKeeper.setExit(exit);
            if (this.routeKey !== key) this.checker.reset();
            this.routeExit = exit;
            this.routeMode = mode;
            this.routeKey = key;
          });
        },
        onQuickProbeChange: (probe: HomeQuickProbeState, run: (key: string) => void) => {
          this.quickProbe = probe;
          this.runQuickProbe = run;
        },
        overview: () => { this.HomeOverview(); },
        contentWidth: this.desktopRail ? '100%' : PageWidth(this.widthBp, this.heightBp),
        splitOverview: this.desktopSplit,
        overviewWidth: this.desktopOverviewWidth,
        proxyPaneWidth: this.desktopProxyWidth,
        desktopRail: this.desktopRail,
        topInset: ROOT_TITLE_HEIGHT + this.scrollInsets.top + 8,
        bottomInset: this.dockClearance + this.scrollInsets.bottom,
        onViewportChange: (area: Area) => { this.edgeToEdge.measureScroll(area); }
      })
    }
    .width('100%').height('100%').backgroundColor($r('sys.color.background_secondary'))
    .onAreaChange((_: Area, area: Area) => { this.edgeToEdge.measureSafe(area); })
  }

  private quickProbeAvailable(): boolean {
    return this.active && this.appForeground && this.state.connected && !this.state.checking &&
      !this.state.connecting && !this.reconnecting && this.quickProbe.key.length > 0 &&
      this.quickProbe.state !== 'testing';
  }

  private quickProbeLabel(): ResourceStr {
    if (!this.state.connected || this.state.checking || !this.quickProbe.key) return '—';
    if (this.quickProbe.state === 'testing') return $r('app.string.proxy_latency_testing');
    if (this.quickProbe.state === 'timeout') return $r('app.string.home_delay_timeout');
    if (this.quickProbe.state === 'error') return $r('app.string.home_delay_failed');
    if (this.quickProbe.state === 'fresh' || this.quickProbe.state === 'stale') {
      return this.quickProbe.value + ' ms' + (this.quickProbe.state === 'stale' ? I18n.t('home_delay_stale') : '');
    }
    return '—';
  }

  private showQuickProbeStatus(): boolean {
    return this.state.connected && !this.state.checking && !this.state.connecting && !this.reconnecting &&
      this.quickProbe.key.length > 0 && this.quickProbe.state !== 'unknown';
  }

  private toggleIpCheck(): void {
    if (this.ipExpanded) {
      this.ipExpanded = false;
      return;
    }
    this.ipExpanded = true;
    if (!this.ipResult.info && !this.ipResult.busy && !this.ipResult.failed) {
      void this.checker.run(false, I18n.t('ip_lang') === 'en');
    }
  }

  @Builder
  private HomeOverview() {
    Column({ space: 12 }) {
      if (this.updateTag.length > 0 && this.updateTag !== this.ignoredUpdateTag) { AppReleaseNotice() }
      this.ConnectionOverviewCard()
      this.MonthlyTrafficCard()
    }.width('100%')
  }

  @Builder
  private ConnectionOverviewCard() {
    Column({ space: 12 }) {
      Row() {
        Column({ space: 4 }) {
          Text(this.state.connected ? (this.routeExit || $r('app.string.home_connected')) :
            (this.state.currentProfile || $r('app.string.home_no_profile'))).fontSize(15).fontWeight(FontWeight.Medium)
            .fontColor($r('sys.color.font_primary')).maxLines(this.desktopSplit ? 2 : 1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Row({ space: 5 }) {
            Row().width(7).height(7).borderRadius(4).backgroundColor(this.connectionIndicatorColor())
            Text(this.connectionStatus()).fontSize(11).fontColor($r('sys.color.font_secondary'))
            if (this.showQuickProbeStatus()) {
              if (this.quickProbe.state === 'testing') {
                LoadingProgress().width(12).height(12)
              } else {
                Text(this.quickProbeLabel()).fontSize(11).fontWeight(FontWeight.Medium)
                  .fontColor(nodeDelayColor(this.quickProbe.state, this.quickProbe.value)).maxLines(1)
              }
            }
          }.alignItems(VerticalAlign.Center)
          if (!this.state.connected && !this.state.connecting && this.connectError.length > 0) {
            Text(this.connectError).fontSize(11).fontColor($r('app.color.error'))
              .maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
            Text($r('app.string.experience_connect_next')).fontSize(11).fontColor($r('sys.color.font_secondary'))
          }
        }.layoutWeight(1).alignItems(HorizontalAlign.Start).justifyContent(FlexAlign.Center)
        Button((this.state.connecting || this.reconnecting) ? $r('app.string.home_connecting') :
          (this.needsConfig() ? $r('app.string.home_go_config') :
            (this.state.connected ? $r('app.string.home_disconnect') : $r('app.string.home_connect'))))
          .type(ButtonType.Capsule).height(36).fontSize(14).fontWeight(FontWeight.Medium)
          .backgroundColor(this.state.connected ? $r('app.color.error') : $r('app.color.brand'))
          .fontColor(Color.White).padding({ left: 20, right: 20 })
          .enabled(!this.state.connecting && !this.reconnecting)
          .onClick(() => this.onToggleConnect())
      }.width('100%').alignItems(VerticalAlign.Center)
      if (this.needsConfig() && !this.state.connecting && !this.reconnecting) {
        Text($r('app.string.experience_start_steps')).fontSize(12).fontColor($r('sys.color.font_secondary')).width('100%')
      }
      Divider().color($r('sys.color.comp_divider')).strokeWidth(1)
      Row({ space: 8 }) {
        this.LiveTraffic()
        this.QuickActions()
      }.width('100%').alignItems(VerticalAlign.Center)
      if (this.ipExpanded) {
        IpCheck({ embedded: true, mode: this.routeMode, result: this.ipResult,
          check: (backup: boolean) => { void this.checker.run(backup, I18n.t('ip_lang') === 'en'); } })
      }
    }.padding(16).width('100%').backgroundColor($r('sys.color.comp_background_primary'))
      .borderRadius(16).alignItems(HorizontalAlign.Start)
  }

  @Builder
  private QuickActions() {
    Column({ space: 6 }) {
      Button($r('app.string.home_quick_latency'))
        .type(ButtonType.Normal).width('100%').height(34).borderRadius(9).fontSize(11).fontWeight(FontWeight.Medium)
        .fontColor($r('app.color.brand_text')).padding({ left: 4, right: 4 })
        .backgroundColor($r('app.color.button_container_background'))
        .enabled(this.quickProbeAvailable())
        .accessibilityText(I18n.t('home_quick_latency') + ' ' + this.quickProbe.name)
        .onClick(() => { if (this.quickProbeAvailable()) this.runQuickProbe(this.quickProbe.key); })
      Button(this.ipExpanded ? $r('app.string.home_ip_hide') : $r('app.string.ip_check'))
        .type(ButtonType.Normal).width('100%').height(34).borderRadius(9).fontSize(11).fontWeight(FontWeight.Medium)
        .fontColor($r('app.color.brand_text')).backgroundColor($r('app.color.button_container_background'))
        .padding({ left: 4, right: 4 }).onClick(() => this.toggleIpCheck())
    }.layoutWeight(1).constraintSize({ minWidth: 64 }).alignItems(HorizontalAlign.End)
  }

  @Builder
  private LiveTraffic() {
    Column({ space: 4 }) {
      // One horizontal header with three independently constrained metrics; narrow screens cannot overlap columns.
      Row({ space: 4 }) {
        Column({ space: 2 }) {
          Text($r('app.string.home_traffic')).fontSize(10).minFontSize(8).maxFontSize(10)
            .fontColor($r('sys.color.font_secondary')).maxLines(1).width('100%')
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(this.formatBytes(this.state.connected && this.traffic.connected ? this.traffic.sessionUp + this.traffic.sessionDown : 0))
            .fontSize(14).minFontSize(9).maxFontSize(14).fontWeight(FontWeight.Medium)
            .fontColor($r('sys.color.font_primary')).maxLines(1).width('100%')
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .accessibilityText(I18n.t('home_session_total') + ' ' + this.formatBytes(this.state.connected && this.traffic.connected ? this.traffic.sessionUp + this.traffic.sessionDown : 0))
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        Column({ space: 2 }) {
          Text($r('app.string.home_upload')).fontSize(10).minFontSize(8).maxFontSize(10)
            .fontColor($r('sys.color.font_secondary')).maxLines(1).width('100%')
            .textOverflow({ overflow: TextOverflow.Ellipsis }).textAlign(TextAlign.Center)
          Text(this.formatSpeed(this.state.connected ? this.traffic.up : 0)).fontSize(14).minFontSize(9).maxFontSize(14)
            .fontWeight(FontWeight.Bold).fontColor($r('app.color.speed_up_icon')).maxLines(1).width('100%')
            .textOverflow({ overflow: TextOverflow.Ellipsis }).textAlign(TextAlign.Center)
        }.layoutWeight(1).alignItems(HorizontalAlign.Center)
        Column({ space: 2 }) {
          Text($r('app.string.home_download')).fontSize(10).minFontSize(8).maxFontSize(10)
            .fontColor($r('sys.color.font_secondary')).maxLines(1).width('100%')
            .textOverflow({ overflow: TextOverflow.Ellipsis }).textAlign(TextAlign.End)
          Text(this.formatSpeed(this.state.connected ? this.traffic.down : 0)).fontSize(14).minFontSize(9).maxFontSize(14)
            .fontWeight(FontWeight.Bold).fontColor($r('app.color.speed_down_icon')).maxLines(1).width('100%')
            .textOverflow({ overflow: TextOverflow.Ellipsis }).textAlign(TextAlign.End)
        }.layoutWeight(1).alignItems(HorizontalAlign.End)
      }.width('100%')
      HomeTrafficChart({ points: this.state.connected && this.traffic.connected ? this.traffic.liveTrend ?? [] : [] })
    }.layoutWeight(3).alignItems(HorizontalAlign.Start)
  }

  @Builder
  private MonthlyTrafficCard() {
    Column() {
      ProfileMonthlyTrafficSection({
        active: this.active && this.appForeground,
        month: this.traffic.trafficMonth,
        monthly: this.traffic.monthlyTraffic,
        gaps: this.traffic.monthlyGaps
      })
    }.padding(16).width('100%').backgroundColor($r('sys.color.comp_background_primary'))
      .borderRadius(16).alignItems(HorizontalAlign.Start)
  }
}

// Shared bottom-up scale, with a 4vp visual baseline offset so equal/idle rates remain distinguishable.
function homeTrafficY(upload: boolean, rate: number, max: number, h: number): number {
  const excursion = Math.max(0, h - 10) * rate / Math.max(1, max);
  return h - (upload ? 3 : 7) - excursion;
}

// Small two-series sparkline, drawn at the existing sample cadence and fixed to a 30-sample horizontal window.
@Component
struct HomeTrafficChart {
  @Prop @Watch('draw') points: LiveTrafficPoint[] = [];
  private settings: RenderingContextSettings = new RenderingContextSettings(true);
  private ctx: CanvasRenderingContext2D = new CanvasRenderingContext2D(this.settings);
  private ready: boolean = false;

  private draw(): void {
    if (!this.ready) return;
    const w = this.ctx.width;
    const h = this.ctx.height;
    if (w < 6 || h < 8) return;
    this.ctx.clearRect(0, 0, w, h);
    this.ctx.lineWidth = 1;
    this.ctx.strokeStyle = 'rgba(127,127,127,0.16)';
    for (let i = 0; i <= 2; i++) {
      const y = 3 + i * (h - 6) / 2;
      this.ctx.beginPath(); this.ctx.moveTo(2, y); this.ctx.lineTo(w - 2, y); this.ctx.stroke();
    }
    let max = 1;
    for (const point of this.points) max = Math.max(max, point.up, point.down);
    this.plot(false, '#759BF5', max, w, h);
    this.plot(true, '#F7980A', max, w, h);
  }

  private plot(upload: boolean, color: string, max: number, w: number, h: number): void {
    if (this.points.length === 0) return;
    this.ctx.strokeStyle = color;
    this.ctx.lineWidth = 1.8;
    this.ctx.lineJoin = 'round';
    this.ctx.lineCap = 'round';
    this.ctx.beginPath();
    for (let i = 0; i < this.points.length; i++) {
      const point = this.points[i];
      const x = w - 2 - (this.points.length - 1 - i) * (w - 4) / (HOME_TRAFFIC_POINTS - 1);
      const y = homeTrafficY(upload, upload ? point.up : point.down, max, h);
      if (i === 0 || point.at - this.points[i - 1].at > 2500) {
        this.ctx.moveTo(x, y);
        if (i === this.points.length - 1 || this.points[i + 1].at - point.at > 2500) {
          this.ctx.lineTo(x - 0.5, y);
        }
      } else this.ctx.lineTo(x, y);
    }
    this.ctx.stroke();
  }

  build() {
    Canvas(this.ctx).width('100%').height(48)
      .onReady((): void => { this.ready = true; this.draw(); })
      .onAreaChange((): void => { this.draw(); })
      .accessibilityText($r('app.string.home_traffic'))
  }
}
