import { BandwidthButton } from '../components/BandwidthButton';
import { AiProbeButton } from '../components/AiProbeButton';
import { readProxyDisplay, saveProxyDisplay } from '../service/ProfileCache';
import { showClashToast } from '../common/ClashPopup';
// HomeProxySection：首页代理区
// 复用 ProxyViewModel（与原代理页同一套逻辑，不另起状态）：
// 模式切换（规则、全局、直连等宽）、当前订阅、代理组/选中节点、延迟动作。
// 页面打开只刷新列表，不自动全量测速；延迟分 loading/新鲜/陈旧/不可用/超时四态展示。
// 不使用 blur/不透明垫底冒充玻璃，仅用 container_background 卡片；无自建 timer 轮询。

import { ProxyViewModel } from '../viewmodel/ProxyViewModel';
import { HomeProxyListDataSource, HomeProxyListRow } from '../viewmodel/HomeProxyListDataSource';
import { mainProxyPlan, MainProxyPlan } from '../viewmodel/MainProxyPlan';
import { HomeQuickProbeState, resolveHomeQuickProbe } from '../viewmodel/HomeQuickProbe';
import { common } from '@kit.AbilityKit';
import { I18n, Proxy, ProxyGroup } from 'proxy_core';
import { DESKTOP_OVERVIEW_WIDTH } from '../common/DesktopLayout';
import { DESKTOP_DEVICE, desktopActivate } from '../common/DesktopDevice';
import { groupDisplayName } from '../service/ShareLinkModel';
import { nodeDelayColor } from '../common/DelayPresentation';

@Component
export struct HomeProxySection {
  @Prop @Watch('onActiveChanged') active: boolean = false;
  /** 冷启动预览尚不可用；离开 Tab 仅停止工作，不代表正在加载。 */
  @Prop previewPending: boolean = false;
  /** 当前订阅名（由首页 HomeViewModel 提供，本组件不再另读仓库）。 */
  @Prop currentProfile: string = '';
  /** 无配置 CTA / 订阅行点击：跳配置页，由 Index 传入并切换 Tab。 */
  onGoConfig: () => void = () => {};

  @BuilderParam overview: () => void = this.EmptyOverview;
  @Prop @Watch('onSplitOverviewChanged') splitOverview: boolean = false;
  @Prop desktopRail: boolean = false;
  @Prop overviewWidth: number = DESKTOP_OVERVIEW_WIDTH;
  @Prop proxyPaneWidth: number = 480;
  @Prop contentWidth: Length = '100%';
  @Prop topInset: number = 0;
  @Prop bottomInset: number = 0;
  onViewportChange: (area: Area) => void = () => {};
  private readonly rows: HomeProxyListDataSource = new HomeProxyListDataSource();
  onSelected: () => void = () => {};
  onRoute: (exit: string, mode: string, key: string) => void = () => {};
  onQuickProbeChange: (probe: HomeQuickProbeState, run: (key: string) => void) => void = () => {};
  private quickProbeSignature: string = '';
  private quickSelectionInFlight: number = 0;
  private routeProfileKey: string = '';
  private vm: ProxyViewModel = new ProxyViewModel();
  /** 内层按钮点击时刻（ClickEvent 无 stopPropagation，用时间窗抑制行冒泡）。 */
  private lastInnerClick: number = 0;

  private markInnerClick(): void {
    this.lastInnerClick = Date.now();
  }

  private rowToggle(name: string): void {
    if (Date.now() - this.lastInnerClick < 350) {
      return;
    }
    this.vm.toggleGroup(name);
  }

  private nodeSelect(group: string, name: string): void {
    if (Date.now() - this.lastInnerClick < 350) {
      return;
    }
    this.selectProxy(group, name);
  }
  private modes: string[] = ['rule', 'global', 'direct'];

  @State loading: boolean = false;
  @State waitingForCore: boolean = false;
  @State error: string = '';
  @State hasProfile: boolean = false;
  @State groupCount: number = 0;
  @State mode: string = 'rule';
  @State private switching: boolean = false;
  @State private preparingGlobal: boolean = false;
  private pickingGlobal: boolean = false;

  @State private showingSnapshot: boolean = false;
  @StorageProp('ClashH.profileChangeEpoch') @Watch('onProfileEpochChanged') profileEpoch: number = 0;
  private snapshotEpoch: number = 0;
  private lastSnapshot: string = '';
  private syncTimer: number = -1;
  private disposed: boolean = false;
  private refreshInFlight: boolean = false;
  private refreshQueued: boolean = false;
  private profileDirty: boolean = false;
  private refreshToken: number = 0;
  private lastRefreshFailed: boolean = false;
  private cachedPlan?: MainProxyPlan;
  private cachedGroups?: ProxyGroup[];
  private cachedProxies?: Record<string, Proxy>;
  private cachedRouteKey: string = '';
  private emittedRouteKey: string = '';
  private appearedAt: number = 0;
  private loggedLive: boolean = false;

  private clearPreview(): void {
    if (this.disposed) return;
    this.snapshotEpoch++;
    if (this.showingSnapshot) {
      this.showingSnapshot = false;
      if (this.active) this.syncViewState();
    }
  }

  /** 当前活动配置的内容变更：先让旧预览失效，再按页面可见性立即刷新或留待恢复可见补刷。 */
  private onProfileEpochChanged(): void {
    if (this.disposed) return;
    this.clearPreview();
    this.vm.cancelDelayTests();
    this.refreshToken++;
    this.publishQuickProbe({ key: '', name: '', group: '', state: 'unknown', value: -1 });
    if (!this.active) {
      this.profileDirty = true;
      return;
    }
    this.startRefresh(this.vm.groups.length > 0);
  }

  private async showPreview(): Promise<void> {
    const epoch = ++this.snapshotEpoch;
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const body = await readProxyDisplay(context);
      if (this.disposed || !body || epoch !== this.snapshotEpoch || this.vm.groups.length || this.vm.error || this.vm.waitingForCore) return;
      const mode = this.rows.preview(body);
      if (!mode) return;
      this.mode = mode;
      this.showingSnapshot = true;
      this.groupCount = this.rows.totalCount() - (this.splitOverview ? 2 : 3);
      console.info('[HomeProxy] snapshot +' + (Date.now() - this.appearedAt) + 'ms');
    } catch (_) {
      // Unavailable snapshots never block a live refresh.
    }
  }

  aboutToAppear(): void {
    this.disposed = false;
    this.refreshInFlight = false;
    this.refreshQueued = false;
    this.profileDirty = false;
    this.lastRefreshFailed = false;
    this.refreshToken++;
    this.snapshotEpoch++;
    this.showingSnapshot = false;
    this.rows.setSeparateOverview(this.splitOverview);
    this.appearedAt = Date.now();
    void this.showPreview();
    this.vm.onChange = () => { this.scheduleViewSync(); };
    if (this.active) {
      this.refresh();
    }
  }

  onSplitOverviewChanged(): void {
    this.rows.setSeparateOverview(this.splitOverview);
  }

  onActiveChanged(): void {
    if (this.disposed) return;
    if (this.active) {
      this.refresh();
    } else {
      // 离开首页时取消未执行的测速，并作废尚在等待租约的预览刷新。
      this.refreshToken++;
      this.refreshQueued = false;
      if (this.syncTimer !== -1) { clearTimeout(this.syncTimer); this.syncTimer = -1; }
      this.vm.cancelRefresh();
      this.vm.cancelDelayTests();
      this.publishQuickProbe({ key: '', name: '', group: '', state: 'unknown', value: -1 });
    }
  }

  aboutToDisappear(): void {
    this.disposed = true;
    this.refreshToken++;
    this.refreshQueued = false;
    this.profileDirty = false;
    this.snapshotEpoch++;
    if (this.syncTimer !== -1) { clearTimeout(this.syncTimer); this.syncTimer = -1; }
    this.vm.onChange = null;
    this.publishQuickProbe({ key: '', name: '', group: '', state: 'unknown', value: -1 });
    this.vm.cancelRefresh();
    this.vm.cancelDelayTests();
  }

  private refresh(): void {
    this.startRefresh(this.vm.groups.length > 0);
  }

  private retry(): void {
    this.startRefresh(false);
  }

  /** 单飞刷新：运行中只登记一次补刷，确保最后一次配置事件被处理且不会并发覆盖。 */
  private startRefresh(silent: boolean): void {
    if (this.disposed) return;
    if (!this.active) {
      this.profileDirty = true;
      return;
    }
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return;
    }
    void this.runRefresh(silent);
  }

  private async runRefresh(silent: boolean): Promise<void> {
    if (this.disposed || !this.active || this.refreshInFlight) return;
    this.refreshInFlight = true;
    this.publishQuickProbe({ key: '', name: '', group: '', state: 'unknown', value: -1 });
    this.refreshQueued = false;
    this.profileDirty = false;
    this.lastRefreshFailed = false;
    const token: number = ++this.refreshToken;
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      // 已有代理列表时静默刷新：切回本页不闪 loading，后台更新数据。
      await this.vm.refresh(context, silent);
    } catch (error) {
      this.lastRefreshFailed = true;
      console.warn('[HomeProxy] 刷新代理列表失败: ' + ((error as Error).message ?? ''));
    } finally {
      this.refreshInFlight = false;
      if (!this.disposed && this.active) {
        if (token === this.refreshToken) this.syncViewState();
        if (this.refreshQueued || this.profileDirty) {
          this.refreshQueued = false;
          this.startRefresh(this.vm.groups.length > 0);
        }
      }
    }
  }

  private scheduleViewSync(): void {
    if (this.disposed || this.syncTimer !== -1) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = -1;
      if (!this.disposed && this.active) this.syncViewState();
    }, 16);
  }

  private quickProbeState(plan: MainProxyPlan): HomeQuickProbeState {
    const empty: HomeQuickProbeState = { key: '', name: '', group: '', state: 'unknown', value: -1 };
    if (!this.active || this.disposed || this.showingSnapshot || this.switching || this.quickSelectionInFlight > 0 ||
      this.profileDirty || this.refreshQueued || this.refreshInFlight ||
      this.vm.loading || this.vm.waitingForCore || this.vm.error || !this.vm.profileCacheKey) return empty;
    const target = resolveHomeQuickProbe(this.vm.groups, plan.main, this.vm.mode,
      (name: string, group: string) => this.vm.proxyForGroup(name, group));
    if (target === undefined) return empty;
    const display = this.vm.delayDisplay(target.name, Date.now(), target.group);
    return {
      key: JSON.stringify([this.vm.profileKey, this.vm.profileCacheKey, this.profileEpoch, this.vm.mode,
        target.group, this.vm.storageKeyFor(target.name, target.group)]),
      name: target.name, group: target.group, state: display.state, value: display.value
    };
  }

  private publishQuickProbe(probe: HomeQuickProbeState): void {
    const signature = JSON.stringify(probe);
    if (signature === this.quickProbeSignature) return;
    this.quickProbeSignature = signature;
    // Revalidate the current target at click time, so switching routes between
    // a rendered button and click cannot test the old group or a same-name node.
    this.onQuickProbeChange(probe, (key: string) => { this.runQuickProbe(key); });
  }

  private runQuickProbe(key: string): void {
    const plan = mainProxyPlan(this.vm.groups, this.vm.proxies, this.vm.mode, '', this.vm.matchTarget,
      this.pickingGlobal, (name: string, group: string) => this.vm.proxyForGroup(name, group));
    const probe = this.quickProbeState(plan);
    if (key.length === 0 || probe.key !== key || probe.state === 'testing') return;
    void this.vm.testDelay(probe.name, probe.group);
  }

  private showProxyLoading(): boolean {
    return this.loading || this.previewPending || this.switching;
  }

  private syncViewState(): void {
    if (this.disposed) return;
    this.loading = this.vm.loading;
    this.error = this.vm.error;
    this.waitingForCore = this.vm.waitingForCore;
    this.hasProfile = this.vm.hasProfile;
    // While the core is loading, only the list may use the snapshot. Do not
    // publish stale exits to notifications or IP checks.
    if (this.showingSnapshot && this.vm.loading && !this.vm.groups.length) {
      this.publishQuickProbe({ key: '', name: '', group: '', state: 'unknown', value: -1 });
      return;
    }
    if (this.vm.groups.length || !this.vm.loading) this.snapshotEpoch++;
    this.showingSnapshot = false;
    if (this.routeProfileKey !== this.vm.profileKey) {
      this.pickingGlobal = false;
      this.routeProfileKey = this.vm.profileKey;
    }
    if (this.vm.mode !== 'direct') this.pickingGlobal = false;
    const choices = this.vm.groups.map((g: ProxyGroup) => JSON.stringify([g.name, g.now ?? ''])).sort();
    const routeKey = JSON.stringify([this.routeProfileKey, this.vm.mode, this.vm.matchTarget,
      this.pickingGlobal, ...choices]);
    let plan = this.cachedPlan;
    const planChanged = plan === undefined || this.cachedGroups !== this.vm.groups ||
      this.cachedProxies !== this.vm.proxies || this.cachedRouteKey !== routeKey;
    if (planChanged || plan === undefined) {
      plan = mainProxyPlan(this.vm.groups, this.vm.proxies, this.vm.mode, '', this.vm.matchTarget,
        this.pickingGlobal, (name: string, group: string) => this.vm.proxyForGroup(name, group));
      this.cachedPlan = plan;
      this.cachedGroups = this.vm.groups;
      this.cachedProxies = this.vm.proxies;
      this.cachedRouteKey = routeKey;
    }
    this.preparingGlobal = this.vm.mode !== 'global' && plan.groups[0]?.name === 'GLOBAL';
    this.groupCount = plan.groups.length;
    const root = plan.routes.get(plan.main);
    const exit = this.vm.mode === 'direct' ? 'DIRECT' : (root?.exit ?? '');
    const publishedKey = JSON.stringify([this.routeProfileKey, this.vm.profileCacheKey, this.vm.mode, exit, ...choices]);
    if (publishedKey !== this.emittedRouteKey || planChanged) {
      this.emittedRouteKey = publishedKey;
      this.onRoute(exit, this.vm.mode, publishedKey);
    }
    this.mode = this.vm.mode;
    this.publishQuickProbe(this.quickProbeState(plan));
    const now = Date.now();
    this.rows.update(plan.groups, this.vm.proxies, this.vm.expanded, this.vm.testingGroups,
      (name: string, groupName?: string) => this.vm.delayDisplay(name, now, groupName ?? ''), plan.routes,
      (name: string, groupName: string) => this.vm.storageKeyFor(name, groupName));
    if (this.vm.groups.length && !this.loggedLive) {
      this.loggedLive = true;
      console.info('[HomeProxy] live +' + (Date.now() - this.appearedAt) + 'ms');
    }
    // 只缓存当前页活着的、无降级/异常的真实快照；刷新在途、失败或加载中的旧列表绝不覆盖缓存。
    if (planChanged && !this.lastRefreshFailed && !this.showingSnapshot && this.active &&
      this.vm.profileCacheKey && this.vm.groups.length && !this.error && !this.vm.error &&
      !this.vm.loading && !this.vm.waitingForCore && !this.refreshInFlight) {
      const body = this.rows.snapshot(this.mode);
      const stamp = this.vm.profileCacheKey + body;
      if (stamp !== this.lastSnapshot) {
        this.lastSnapshot = stamp;
        const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
        saveProxyDisplay(ctx.cacheDir, this.vm.profileCacheKey, body);
      }
    }
  }

  private testGroup(name: string): void {
    if (this.error.length > 0) return;
    const group = this.vm.groups.find((item) => item.name === name);
    if (group !== undefined) void this.vm.testGroup(group);
  }

  private async selectProxy(groupName: string, proxyName: string): Promise<void> {
    if (this.switching || this.error.length > 0) return;
    const preparing = this.preparingGlobal && groupName === 'GLOBAL';
    if (preparing) this.switching = true;
    this.quickSelectionInFlight++;
    this.publishQuickProbe({ key: '', name: '', group: '', state: 'unknown', value: -1 });
    try {
      const profile = this.vm.profileKey;
      const before = this.vm.groups.find((g) => g.name === groupName)?.now;
      if (!(await this.vm.selectProxy(groupName, proxyName))) return;
      const after = this.vm.groups.find((g) => g.name === groupName)?.now;
      if (profile !== this.vm.profileKey) return;
      if (!preparing && this.active && before !== after && after === proxyName) {
        // 先发布新路由并使旧 IP 失效，再安排本次自动检测，避免下一帧取消它。
        this.syncViewState();
        this.onSelected();
      }
      this.toast(I18n.t(preparing ? 'global_choice_saved' : 'proxy_selected', proxyName));
    } catch (error) {
      this.toast(I18n.t('proxy_switch_failed', (error as Error).message));
    } finally {
      if (preparing) this.switching = false;
      this.quickSelectionInFlight--;
      this.scheduleViewSync();
    }
  }

  /** 失败必须提示并保留原模式；成功由内核确认后再通知首页刷新真实出口。 */
  private async setMode(mode: string): Promise<void> {
    if (this.switching || mode === this.mode) return;
    if (mode === 'global' && this.vm.needsGlobalChoice()) {
      this.pickingGlobal = true;
      if (!this.vm.expanded.has('GLOBAL')) this.vm.toggleGroup('GLOBAL');
      else this.syncViewState();
      this.toast(I18n.t('global_choice_hint'));
      return;
    }
    this.switching = true;
    this.publishQuickProbe({ key: '', name: '', group: '', state: 'unknown', value: -1 });
    try {
      await this.vm.setMode(mode);
    } catch (error) {
      this.toast(I18n.t('proxy_switch_failed', (error as Error).message));
    } finally {
      this.switching = false;
      this.scheduleViewSync();
    }
  }

  private toast(message: string): void {
    try {
      showClashToast(this.getUIContext(), message);
    } catch (error) {
      console.warn('[HomeProxySection] 显示提示失败: ' + (error as Error).message);
    }
  }

  private delayText(row: HomeProxyListRow): string {
    if (row.delayState === 'unknown') return '--';
    if (row.delayState === 'timeout') return this.getStr('app.string.home_delay_timeout');
    if (row.delayState === 'error') return this.getStr('app.string.home_delay_failed');
    return row.delay + 'ms' + (row.delayState === 'stale' ? this.getStr('app.string.home_delay_stale') : '');
  }

  /** 节点图标（按类型，与原代理页一致）。 */
  nodeIcon(type: string): string {
    const map: Record<string, string> = {
      'Shadowsocks': '🛰️',
      'Vmess': '🔮',
      'Vless': '💠',
      'Trojan': '🐴',
      'Hysteria': '🌀',
      'Hysteria2': '🌀',
      'Tuic': '⚡',
      'WireGuard': '🔒',
      'Direct': '🌐',
      'Reject': '🚫'
    };
    return map[type] ?? '📡';
  }

  /** 模式文案（复用代理页文案资源）。 */
  modeLabel(mode: string): string {
    if (mode === 'rule') {
      return this.getStr('app.string.proxy_mode_rule');
    }
    if (mode === 'global') {
      return this.getStr('app.string.proxy_mode_global');
    }
    return this.getStr('app.string.proxy_mode_direct');
  }

  /**
   * 模式注解：规则模式下各组独立选择（组头显示的是该组的选中，而非全局出口）；
   * 全局模式下突出出口节点；直连模式下流量不经过代理。
   */
  modeHint(): Resource {
    if (this.preparingGlobal && !this.showingSnapshot) return $r('app.string.global_choice_hint');
    if (this.mode === 'global') {
      return $r('app.string.home_mode_hint_global');
    }
    if (this.mode === 'direct') {
      return $r('app.string.home_mode_hint_direct');
    }
    return $r('app.string.home_mode_hint_rule');
  }

  getStr(key: string): string {
    try {
      return (this.getUIContext().getHostContext() as common.UIAbilityContext)
        .resourceManager.getStringByNameSync(key.split('.').pop() as string);
    } catch (error) {
      console.warn('[HomeProxySection] 读取文案失败: ' + (error as Error).message);
      return key;
    }
  }

  @Builder
  private EmptyOverview() { Column() {} }

  build() {
    Row({ space: this.splitOverview ? 16 : 0 }) {
      if (this.splitOverview) {
        Scroll() {
          Column() {
            this.overview()
          }
          .width('100%').padding({ top: this.topInset, bottom: this.bottomInset })
        }
        .width(this.overviewWidth).height(LayoutPolicy.matchParent)
        .align(Alignment.Top).scrollBar(BarState.Auto)
        .clipContent(ContentClipMode.BOUNDARY)
        .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM], [LayoutSafeAreaEdge.TOP, LayoutSafeAreaEdge.BOTTOM])
      }
      List() {
        LazyForEach(this.rows, (row: HomeProxyListRow) => {
          ListItem() {
            if (row.kind === 'overview') {
              this.overview()
            } else if (row.kind === 'mode') {
              this.ModeRow()
            } else if (row.kind === 'intro') {
              this.ProxyIntro()
            } else if (row.kind === 'group') {
              this.GroupHeader(row)
            } else {
              this.NodeRow(row)
            }
          }
          .width('100%')
          .enabled(!this.showingSnapshot || row.kind === 'intro' || row.kind === 'overview')
          .padding({ top: row.kind === 'overview' || (this.splitOverview && row.kind === 'mode') ? this.topInset : 0,
            bottom: row.kind === 'overview' ? 12 : 0 })
          .backgroundColor(row.kind === 'overview' || row.kind === 'mode' ? Color.Transparent :
            $r('sys.color.comp_background_primary'))
          .borderRadius({ topLeft: 0, topRight: 0,
            bottomLeft: row.last || (row.kind === 'intro' && this.groupCount === 0) ? 16 : 0,
            bottomRight: row.last || (row.kind === 'intro' && this.groupCount === 0) ? 16 : 0 })
          .clip(true)
        }, (row: HomeProxyListRow) => row.id + ':' + row.revision)
      }
      .width(this.splitOverview ? this.proxyPaneWidth : this.contentWidth).constraintSize({ maxWidth: this.desktopRail ? 1440 : 840 }).height(LayoutPolicy.matchParent)
      .padding({ left: this.splitOverview ? 0 : 16, right: this.splitOverview ? 0 : 16 })
      .contentEndOffset(this.bottomInset)
      .cachedCount(3)
      .scrollBar(DESKTOP_DEVICE ? BarState.Auto : BarState.Off)
      .clipContent(ContentClipMode.BOUNDARY)
      .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM], [LayoutSafeAreaEdge.TOP, LayoutSafeAreaEdge.BOTTOM])
      .onAreaChange((_: Area, area: Area) => this.onViewportChange(area))
    }
    .width('100%').constraintSize({ maxWidth: this.desktopRail ? 1440 : undefined }).height('100%')
    .padding({ left: this.splitOverview ? 20 : 0, right: this.splitOverview ? 20 : 0 })
    .justifyContent(this.splitOverview ? FlexAlign.Start : FlexAlign.Center)
    .alignItems(VerticalAlign.Top)
  }

  @Builder
  private ProxyIntro() {
    Column() {
      Text(this.modeHint())
        .fontSize(11)
        .fontColor($r('sys.color.font_secondary'))
        .width('100%')
        .padding({ left: 16, right: 16, top: 14 })

      // 当前订阅行，点击跳配置页管理。
      Row({ space: 8 }) {
        Text($r('app.string.home_profile'))
          .fontSize(12)
          .fontColor($r('sys.color.font_secondary'))
        Text(this.currentProfile || $r('app.string.home_no_profile'))
          .fontSize(13)
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .fontColor($r('sys.color.font_secondary'))
        SymbolGlyph($r('sys.symbol.chevron_right'))
          .fontSize(14)
          .fontColor([$r('sys.color.font_secondary')])
      }
      .width('100%').padding({ left: 16, right: 16, top: 8, bottom: 12 })
      .focusable(DESKTOP_DEVICE)
      .onKeyEvent((event: KeyEvent): boolean => desktopActivate(event, () => { this.onGoConfig(); }))
      .onClick(() => this.onGoConfig())

      Divider().color($r('sys.color.font_tertiary')).opacity(0.18).strokeWidth(1).margin({ left: 14, right: 14 })
      if (this.showingSnapshot) {
        Text($r('app.string.proxy_cached_preview'))
          .fontSize(12).fontColor($r('sys.color.font_secondary')).padding(10)
      } else if (this.showProxyLoading()) {
        Row({ space: 10 }) {
          LoadingProgress().width(20).height(20)
          Text($r('app.string.home_proxy_loading'))
            .fontSize(13)
            .fontColor($r('sys.color.font_secondary'))
        }
        .padding(16)
        .width('100%')
        .justifyContent(FlexAlign.Center)
      } else if (this.groupCount === 0 && (this.waitingForCore || this.error.length > 0)) {
        Column({ space: 10 }) {
          Text(this.waitingForCore ? $r('app.string.home_proxy_waiting') : $r('app.string.home_proxy_load_failed'))
            .fontSize(13)
            .fontColor($r('sys.color.font_secondary'))
            .textAlign(TextAlign.Center)
          Button($r('app.string.home_proxy_retry'))
            .height(32)
            .fontSize(12)
            .type(ButtonType.Capsule)
            .onClick(() => this.retry())
        }
        .padding(16)
        .width('100%')
        .alignItems(HorizontalAlign.Center)
      } else if (!this.hasProfile) {
        Column({ space: 10 }) {
          Text($r('app.string.home_no_profile'))
            .fontSize(13)
            .fontColor($r('sys.color.font_secondary'))
          Button($r('app.string.home_go_config'))
            .height(34)
            .fontSize(13)
            .type(ButtonType.Capsule)
            .onClick(() => this.onGoConfig())
        }
        .padding(16)
        .width('100%')
        .alignItems(HorizontalAlign.Center)
      } else if (this.groupCount === 0 && this.mode !== 'direct') {
        Column({ space: 10 }) {
          Text($r('app.string.home_proxy_empty'))
            .fontSize(13)
            .fontColor($r('sys.color.font_secondary'))
        }
        .padding(16)
        .width('100%')
        .alignItems(HorizontalAlign.Center)
      }
    }
  }

  @Builder
  private ModeRow() {
    Row({ space: 10 }) {
      ForEach(this.modes, (mode: string) => {
        Button(this.modeLabel(mode), { type: ButtonType.Normal })
          .layoutWeight(1)
          .height(48)
          .borderRadius(14)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.mode === mode ? Color.White : $r('sys.color.font_primary'))
          .backgroundColor(this.mode === mode ? $r('app.color.brand') : $r('app.color.button_container_background'))
          .accessibilityChecked(this.mode === mode)
          .enabled(!this.switching && this.hasProfile && this.active)
          .onClick(() => { this.setMode(mode); })
      }, (m: string) => m)
    }
    .width('100%')
    .padding({ left: 12, right: 12, top: 12 })
    .backgroundColor($r('sys.color.comp_background_primary'))
    .borderRadius({ topLeft: 16, topRight: 16, bottomLeft: 0, bottomRight: 0 })
    .alignItems(VerticalAlign.Center)
  }

  @Builder
  private GroupHeader(row: HomeProxyListRow) {
    Column() {
      if (!row.first) {
        Divider().color($r('sys.color.font_tertiary')).opacity(0.18).strokeWidth(1).margin({ left: 14, right: 14 })
      }
      if (row.route?.main) {
        Row({ space: 8 }) {
          Text(this.mode === 'global' ? $r('app.string.proxy_global_exit') : $r('app.string.proxy_main'))
            .fontSize(13).fontWeight(FontWeight.Bold).fontColor($r('app.color.brand_text'))
          Blank()
          if (this.mode === 'rule' && (row.route?.followers ?? 0) > 0) {
            Text($r('app.string.proxy_followers', row.route?.followers ?? 0))
              .fontSize(11).fontColor($r('sys.color.font_secondary'))
          }
        }.width('100%').padding({ left: 14, right: 14, top: 12 })
      }
      // 组头（点击展开/收起）
      Row() {
        Column({ space: 4 }) {
          Text(groupDisplayName(row.group))
            .fontSize(row.route?.main ? 16 : 14).fontWeight(FontWeight.Medium)
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          Row({ space: 4 }) {
            if (row.route?.follows) {
              Text($r('app.string.proxy_following')).fontSize(11).fontColor($r('app.color.brand_text'))
            }
            if (row.current !== '--' && row.current !== row.route?.exit && row.current !== 'undefined') {
              Text(row.current + ' →').fontSize(11).fontColor($r('sys.color.font_secondary'))
                .constraintSize({ maxWidth: '42%' }).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            Text(row.route?.dynamic ? $r('app.string.proxy_dynamic') : (row.route?.exit || '—'))
              .fontSize(row.route?.main ? 14 : 12)
              .fontColor(row.route?.main ? $r('app.color.brand_text') : $r('sys.color.font_secondary'))
              .layoutWeight(1).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
          }.width('100%')
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
          .focusable(DESKTOP_DEVICE)
          .onKeyEvent((event: KeyEvent): boolean => desktopActivate(event, () => { this.rowToggle(row.group); }))
        // 测速按钮：批量测速进行中时显示转圈（内层点击不触发组展开）。
        if (row.testing) {
          Row({ space: 5 }) {
            LoadingProgress().width(14).height(14)
              .color($r('sys.color.font_primary'))
            Text($r('app.string.proxy_latency_testing'))
              .fontSize(11)
              .fontColor($r('sys.color.font_secondary'))
          }
          .height(26)
          .padding({ left: 10, right: 10 })
          .borderRadius(13)
          .backgroundColor($r('app.color.button_container_background'))
          .onClick(() => {
            this.markInnerClick();
          })
        } else {
          Button($r('app.string.proxy_latency_test'))
            .height(26)
            .fontSize(11)
            .type(ButtonType.Capsule)
            .backgroundColor($r('app.color.button_container_background'))
            .fontColor($r('sys.color.font_primary'))
            .onClick(() => {
              this.markInnerClick();
              this.testGroup(row.group);
            })
        }
        BandwidthButton({ vm: this.vm, target: row.group, onTap: () => { this.markInnerClick(); } })
        AiProbeButton({ vm: this.vm, target: row.group, onTap: () => { this.markInnerClick(); } })
        // 展开箭头
        Text(row.expanded ? '▾' : '▸')
          .fontSize(14)
          .fontColor($r('sys.color.font_secondary'))
          .margin({ left: 6 })
      }
      .width('100%')
      .padding(12)
      .onClick(() => this.rowToggle(row.group))

    }.width('100%').backgroundColor(Color.Transparent)
  }

  /** 节点行：点行切换节点；点延迟只测该单个节点（不触发切换）。 */
  @Builder
  NodeRow(row: HomeProxyListRow) {
    Row({ space: 8 }) {
      Text(this.nodeIcon(row.icon))
        .fontSize(14)
      Text(row.name)
        .fontSize(13)
        .layoutWeight(1)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .fontColor((row.selected) ? $r('app.color.brand') : $r('sys.color.font_primary'))
        .focusable(DESKTOP_DEVICE)
        .onKeyEvent((event: KeyEvent): boolean => desktopActivate(event, () => { this.nodeSelect(row.group, row.name); }))
      if (row.testing) {
        LoadingProgress().width(14).height(14)
      } else {
        Text(this.delayText(row))
          .fontSize(11)
          .fontColor(this.delayColor(row))
          .focusable(DESKTOP_DEVICE)
          .onKeyEvent((event: KeyEvent): boolean => desktopActivate(event, () => {
            this.markInnerClick();
            this.vm.testDelay(row.name, row.group);
          }))
          .onClick(() => {
            this.markInnerClick();
            this.vm.testDelay(row.name, row.group);
          })
      }
      BandwidthButton({ vm: this.vm, target: row.name, group: row.group, onTap: () => { this.markInnerClick(); } })
      AiProbeButton({ vm: this.vm, target: row.name, group: row.group, onTap: () => { this.markInnerClick(); } })
      if (row.selected) {
        SymbolGlyph($r('sys.symbol.checkmark'))
          .fontSize(15)
          .fontColor([$r('app.color.brand')])
      }
    }
    .width('100%')
    .padding({ left: 12, right: 12, top: 9, bottom: 9 })
    .backgroundColor((row.selected) ? $r('app.color.selected_background') : Color.Transparent)
    .onClick(() => {
      this.nodeSelect(row.group, row.name);
    })
  }

  /** 延迟颜色：不可用灰 / 超时红 / 陈旧弱化 / 新鲜按阈值绿黄红。 */
  delayColor(row: HomeProxyListRow): ResourceColor {
    return nodeDelayColor(row.delayState, row.delay);
  }
}
