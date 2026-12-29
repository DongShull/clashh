// ProxyProvidersSection：配置页底部的代理供应商（proxy-providers）列表区块
// 样式与 ConfigurationPage 的原版 ProfileCard 保持一致：仅在当前配置包含外部供应商时显示。

import { ClashClient, ClashClientState, I18n, RpcMethod } from 'proxy_core';
import {
  ProxyProviderInfo,
  formatProviderBytes,
  formatProviderExpireDate,
  formatProviderUpdatedAt,
  isProviderUpdatable,
  providerRowKey,
  queryExternalProviders,
  runGuardedProviderUpdate
} from '../service/ExternalProvider';

@Component
export struct ProxyProvidersSection {
  @Prop @Watch('onActiveChanged') active: boolean = true;
  @Prop @Watch('onRefreshTrigger') refreshEpoch: number = 0;
  @Prop @Watch('onProfileChanged') currentProfileUid: string = '';
  onProvidersUpdated: () => void = () => {};
  onToast: (message: string) => void = () => {};

  @State private providers: ProxyProviderInfo[] = [];
  @State private updatingName: string = '';
  private client: ClashClient = ClashClient.getInstance();
  private loadSeq: number = 0;
  private updateSeq: number = 0;
  private alive: boolean = false;

  aboutToAppear(): void {
    this.alive = true;
    if (this.active) void this.loadProviders();
  }

  aboutToDisappear(): void {
    this.alive = false;
    ++this.loadSeq;
    ++this.updateSeq;
    this.updatingName = '';
  }

  onActiveChanged(): void {
    if (!this.active) {
      // 切走底部 Tab 或退到后台时，配置页仍挂载在 Stack 内，需主动撤销在途更新与旧刷新。
      ++this.loadSeq;
      ++this.updateSeq;
      this.updatingName = '';
      return;
    }
    if (this.alive) void this.loadProviders();
  }

  onRefreshTrigger(): void {
    if (this.alive && this.active) void this.loadProviders();
  }

  onProfileChanged(): void {
    // 切换配置后立即作废在途更新与旧列表请求，避免旧响应触发新配置的刷新或提示。
    ++this.updateSeq;
    this.updatingName = '';
    if (this.alive && this.active) void this.loadProviders();
  }

  private isUpdateCurrent(seq: number, startProfileUid: string): boolean {
    return this.alive &&
      this.active &&
      seq === this.updateSeq &&
      this.currentProfileUid === startProfileUid &&
      this.client.getState() === ClashClientState.Connected;
  }

  private async loadProviders(): Promise<void> {
    if (!this.active) return;
    const seq = ++this.loadSeq;
    const connected = this.client.getState() === ClashClientState.Connected;
    if (!connected) {
      ++this.updateSeq;
      this.updatingName = '';
    }
    const list = await queryExternalProviders(
      (method: number, params?: (string | number | boolean)[], timeoutMs?: number): Promise<string> =>
        this.client.request(method as RpcMethod, params ?? [], timeoutMs),
      connected,
      RpcMethod.QueryProviders
    );
    if (this.alive && this.active && seq === this.loadSeq) {
      this.providers = list;
    }
  }

  private async updateProvider(provider: ProxyProviderInfo): Promise<void> {
    if (!this.active || this.updatingName.length > 0) return;
    if (this.client.getState() !== ClashClientState.Connected) return;
    const seq = ++this.updateSeq;
    const startProfileUid = this.currentProfileUid;
    this.updatingName = provider.name;
    try {
      const outcome = await runGuardedProviderUpdate(
        (method: number, params?: (string | number | boolean)[], timeoutMs?: number): Promise<string> =>
          this.client.request(method as RpcMethod, params ?? [], timeoutMs),
        RpcMethod.UpdateProvider,
        provider.name,
        (): boolean => this.isUpdateCurrent(seq, startProfileUid),
        async (): Promise<void> => {
          this.onProvidersUpdated();
          await this.loadProviders();
        }
      );
      if (!outcome.applied) return;
      if (outcome.ok) {
        this.onToast(I18n.t('config_provider_updated', provider.name));
      } else {
        this.onToast(I18n.t('config_provider_update_failed', outcome.errorMessage));
      }
    } finally {
      if (seq === this.updateSeq) {
        this.updatingName = '';
      }
    }
  }

  private quotaLine(item: ProxyProviderInfo): string {
    const sub = item.subscriptionInfo;
    if (sub === null) return '';
    const used = sub.upload + sub.download;
    const parts: string[] = [];
    if (sub.total > 0) {
      parts.push(I18n.t('config_provider_quota', formatProviderBytes(used), formatProviderBytes(sub.total)));
    } else if (used > 0) {
      parts.push(I18n.t('config_provider_used_only', formatProviderBytes(used)));
    }
    if (sub.expire > 0) {
      parts.push(I18n.t('config_provider_expire', formatProviderExpireDate(sub.expire)));
    }
    return parts.join(' · ');
  }

  private metaLine(item: ProxyProviderInfo): string {
    const parts: string[] = [I18n.t('config_provider_nodes', item.nodeCount)];
    const updated = formatProviderUpdatedAt(item.updatedAt);
    if (updated.length > 0) {
      parts.push(I18n.t('config_provider_updated_at', updated));
    }
    return parts.join(' · ');
  }

  @Builder
  private ProviderCard(item: ProxyProviderInfo) {
    Row({ space: 10 }) {
      SymbolGlyph(isProviderUpdatable(item) ? $r('sys.symbol.link') : $r('sys.symbol.doc_text'))
        .fontSize(21)
        .fontColor([$r('app.color.brand')])
      Column({ space: 3 }) {
        Row({ space: 6 }) {
          Text(item.name)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('sys.color.font_primary'))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          if (item.vehicleType.length > 0) {
            Text(item.vehicleType)
              .fontSize(10)
              .fontColor($r('sys.color.font_secondary'))
              .padding({ left: 6, right: 6, top: 2, bottom: 2 })
              .backgroundColor($r('app.color.button_container_background'))
              .borderRadius(8)
          }
        }
        if (this.quotaLine(item).length > 0) {
          Text(this.quotaLine(item))
            .fontSize(11)
            .fontColor($r('sys.color.font_secondary'))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        Text(this.metaLine(item))
          .fontSize(10)
          .fontColor($r('sys.color.font_tertiary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      if (isProviderUpdatable(item)) {
        if (this.updatingName === item.name) {
          LoadingProgress().width(20).height(20)
        } else {
          Button() {
            SymbolGlyph($r('sys.symbol.arrow_clockwise'))
              .fontSize(16)
              .fontColor([$r('sys.color.font_primary')])
          }
          .width(34)
          .height(34)
          .type(ButtonType.Circle)
          .backgroundColor($r('app.color.button_container_background'))
          .enabled(this.updatingName.length === 0)
          .accessibilityText($r('app.string.config_provider_update_action'))
          .onClick(() => { void this.updateProvider(item); })
        }
      }
    }
    .padding(12)
    .width('100%')
    .backgroundColor($r('sys.color.comp_background_primary'))
    .borderRadius(14)
  }

  build() {
    if (this.providers.length > 0) {
      Column({ space: 8 }) {
        Text($r('app.string.config_providers_title'))
          .fontSize(12)
          .fontColor($r('sys.color.font_secondary'))
          .width('100%')
          .padding({ top: 6, left: 4 })
        ForEach(this.providers, (item: ProxyProviderInfo) => {
          this.ProviderCard(item)
        }, (item: ProxyProviderInfo) => providerRowKey(item))
      }
      .width('100%')
    }
  }
}
