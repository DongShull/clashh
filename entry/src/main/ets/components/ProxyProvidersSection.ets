// ProxyProvidersSection：配置页底部的代理供应商（proxy-providers）列表区块
// 样式与 ConfigurationPage 的原版 ProfileCard 保持一致：仅在当前配置包含外部供应商时显示。

import { ClashClient, ClashClientState, I18n, RpcMethod } from 'proxy_core';
import {
  ProviderRuntimeIdentity,
  ProxyProviderInfo,
  formatProviderBytes,
  formatProviderExpireDate,
  formatProviderUpdatedAt,
  isProviderUpdatable,
  providerRowKey,
  queryExternalProviders,
  queryProviderRuntimeIdentity,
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
  /** 每次成功发布列表时递增；每一行对象携带其所属发布的代次。 */
  private publicationToken: number = 0;
  private updatingPublicationToken: number = 0;
  /** 本次更新成功自身发起 onUpdated 重读后发布的新代次与完成标记。 */
  private updateReloadPublicationToken: number = -1;
  private updateReloadFinishedSeq: number = -1;
  /** Runtime identity captured together with the displayed provider list; null until a full match. */
  private providerRuntimeIdentity: ProviderRuntimeIdentity | null = null;
  private providerIdentityLoadSeq: number = -1;

  aboutToAppear(): void {
    this.alive = true;
    if (this.active) void this.loadProviders();
  }

  aboutToDisappear(): void {
    this.alive = false;
    this.revokeProviderDisplay();
    ++this.loadSeq;
    ++this.updateSeq;
    this.updatingName = '';
    this.updatingPublicationToken = 0;
  }

  onActiveChanged(): void {
    if (!this.active) {
      // 切走底部 Tab 或退到后台时，配置页仍挂载在 Stack 内，需主动撤销旧展示、绑定与在途更新/刷新。
      this.revokeProviderDisplay();
      ++this.loadSeq;
      ++this.updateSeq;
      this.updatingName = '';
      this.updatingPublicationToken = 0;
      return;
    }
    if (this.alive) void this.loadProviders();
  }

  onRefreshTrigger(): void {
    if (this.alive && this.active) void this.loadProviders();
  }

  onProfileChanged(): void {
    // 切换配置后立即撤销旧行展示与绑定，并作废在途更新与旧列表请求，避免旧响应触发新配置的刷新或提示。
    this.revokeProviderDisplay();
    ++this.loadSeq;
    ++this.updateSeq;
    this.updatingName = '';
    this.updatingPublicationToken = 0;
    if (this.alive && this.active) void this.loadProviders();
  }

  /** 同步撤销当前供应商行与操作权限；不得留下无身份绑定的可点击旧行。 */
  private revokeProviderDisplay(): void {
    this.providers = [];
    this.providerRuntimeIdentity = null;
    this.providerIdentityLoadSeq = -1;
  }

  private sameProviderIdentity(left: ProviderRuntimeIdentity | null,
    right: ProviderRuntimeIdentity | null): boolean {
    if (left === null || right === null) return false;
    return left.profileId === right.profileId && left.configVersion === right.configVersion &&
      left.configRevision === right.configRevision && left.runtimeToken === right.runtimeToken;
  }

  private isUpdateCurrent(seq: number, startProfileUid: string): boolean {
    return this.alive &&
      this.active &&
      seq === this.updateSeq &&
      this.currentProfileUid === startProfileUid &&
      this.client.getState() === ClashClientState.Connected;
  }

  private isLoadCurrent(seq: number, startProfileUid: string): boolean {
    return this.alive &&
      this.active &&
      seq === this.loadSeq &&
      this.currentProfileUid === startProfileUid &&
      this.client.getState() === ClashClientState.Connected;
  }

  private isProviderBindingCurrent(boundIdentity: ProviderRuntimeIdentity | null,
    boundSeq: number, startProfileUid: string): boolean {
    if (boundIdentity === undefined || boundIdentity === null ||
      typeof boundSeq !== 'number' || boundSeq !== this.loadSeq ||
      this.providerIdentityLoadSeq !== boundSeq ||
      startProfileUid.length === 0 || boundIdentity.profileId !== startProfileUid ||
      boundIdentity.profileId !== this.currentProfileUid ||
      typeof boundIdentity.configVersion !== 'string' || boundIdentity.configVersion.length === 0 ||
      typeof boundIdentity.runtimeToken !== 'string' || boundIdentity.runtimeToken.length === 0 ||
      typeof boundIdentity.configRevision !== 'number' || !Number.isFinite(boundIdentity.configRevision) ||
      boundIdentity.configRevision < 0) {
      return false;
    }
    return this.sameProviderIdentity(this.providerRuntimeIdentity, boundIdentity);
  }

  /** 当前已发布列表的代次；夹具未初始化新字段时按 0 处理。 */
  private currentPublicationToken(): number {
    const token = this.publicationToken;
    return typeof token === 'number' && Number.isFinite(token) && token > 0 ? token : 0;
  }

  private nextPublicationToken(): number {
    const token = this.currentPublicationToken() + 1;
    this.publicationToken = token;
    return token;
  }

  /** 行身份绑定：必须是当前代次发布且仍由当前列表持有的原始行对象，不能只凭同名。 */
  private isPublishedProviderRow(provider: ProxyProviderInfo, publicationToken: number): boolean {
    if (provider === undefined || provider === null || typeof provider.name !== 'string' ||
      provider.name.length === 0 || publicationToken <= 0) {
      return false;
    }
    if (provider.publicationToken !== publicationToken) return false;
    const rows = this.providers;
    if (!Array.isArray(rows)) return false;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i] === provider && rows[i].name === provider.name) return true;
    }
    return false;
  }

  private isProviderPublicationCurrent(seq: number, startProfileUid: string, boundSeq: number,
    boundToken: number, boundIdentity: ProviderRuntimeIdentity | null,
    provider: ProxyProviderInfo): boolean {
    if (!this.isUpdateCurrent(seq, startProfileUid)) return false;
    if (boundToken <= 0 || this.currentPublicationToken() !== boundToken) return false;
    if (!this.isProviderBindingCurrent(boundIdentity, boundSeq, startProfileUid)) return false;
    return this.isPublishedProviderRow(provider, boundToken);
  }

  /** 仅当仍是发起更新时的原始发布、同身份绑定与原始行对象时才允许撤销/提示。 */
  private isBoundPublicationCurrent(provider: ProxyProviderInfo, boundIdentity: ProviderRuntimeIdentity | null,
    boundSeq: number, boundToken: number, startProfileUid: string): boolean {
    if (boundToken <= 0 || this.currentPublicationToken() !== boundToken) return false;
    if (!this.isProviderBindingCurrent(boundIdentity, boundSeq, startProfileUid)) return false;
    return this.isPublishedProviderRow(provider, boundToken);
  }

  /** 更新成功自身 onUpdated 重读发布的新代次仍与本次更新绑定一致，且未被外部发布替换。 */
  private isUpdateReloadCommitted(seq: number, startProfileUid: string,
    boundIdentity: ProviderRuntimeIdentity | null): boolean {
    if (!this.isUpdateCurrent(seq, startProfileUid)) return false;
    if (this.updateReloadFinishedSeq !== seq) return false;
    const ownToken = this.updateReloadPublicationToken;
    if (typeof ownToken !== 'number' || !Number.isFinite(ownToken) || ownToken <= 0) return false;
    if (this.currentPublicationToken() !== ownToken) return false;
    if (this.providerRuntimeIdentity === null || this.providerIdentityLoadSeq <= 0 ||
      this.providerIdentityLoadSeq !== this.loadSeq) {
      return false;
    }
    return this.sameProviderIdentity(this.providerRuntimeIdentity, boundIdentity);
  }

  /** 传给 runGuardedProviderUpdate 的校验：重读前只接受原发布代次，重读后只接受自身发布代次。 */
  private isUpdateStillValid(seq: number, startProfileUid: string, boundToken: number,
    boundIdentity: ProviderRuntimeIdentity | null): boolean {
    if (!this.isUpdateCurrent(seq, startProfileUid)) return false;
    if (this.updateReloadFinishedSeq === seq) {
      return this.isUpdateReloadCommitted(seq, startProfileUid, boundIdentity);
    }
    return boundToken > 0 && this.currentPublicationToken() === boundToken;
  }

  /** 仅当仍是本页当前更新请求且已断连时撤销展示，不触碰已由更快请求发布的新结果。 */
  private revokeIfDisconnected(seq: number, startProfileUid: string): void {
    if (seq === this.updateSeq && this.currentProfileUid === startProfileUid &&
      this.client.getState() !== ClashClientState.Connected) {
      ++this.loadSeq;
      this.revokeProviderDisplay();
    }
  }

  private async loadProviders(): Promise<void> {
    if (!this.alive || !this.active) {
      ++this.loadSeq;
      ++this.updateSeq;
      this.revokeProviderDisplay();
      this.updatingName = '';
      this.updatingPublicationToken = 0;
      return;
    }
    const seq = ++this.loadSeq;
    const startProfileUid = this.currentProfileUid;
    // 在任何 RPC 之前撤销旧展示与绑定：身份和列表都未核验一致前，不得暴露其它配置/版本的旧行。
    this.revokeProviderDisplay();
    if (this.client.getState() !== ClashClientState.Connected) {
      ++this.updateSeq;
      this.updatingName = '';
      this.updatingPublicationToken = 0;
      return;
    }
    const requester = (method: number, params?: (string | number | boolean)[], timeoutMs?: number): Promise<string> =>
      this.client.request(method as RpcMethod, params ?? [], timeoutMs);
    const identity = await queryProviderRuntimeIdentity(requester, RpcMethod.QueryTunnelState);
    if (!this.isLoadCurrent(seq, startProfileUid)) return;
    if (identity === null || identity.profileId !== startProfileUid) return;
    const list = await queryExternalProviders(requester, true, RpcMethod.QueryProviders);
    if (!this.isLoadCurrent(seq, startProfileUid)) return;
    // QueryTunnelState 与 QueryProviders 是两次独立 RPC；列表返回后复核内核身份未在期间轮换/重载。
    const confirmed = await queryProviderRuntimeIdentity(requester, RpcMethod.QueryTunnelState);
    if (!this.isLoadCurrent(seq, startProfileUid)) return;
    if (confirmed === null || !this.sameProviderIdentity(identity, confirmed)) return;
    // 校验全部通过后，在同一同步回合内一起发布身份绑定与列表，避免错误行先上屏。
    const token = this.nextPublicationToken();
    for (let i = 0; i < list.length; i++) {
      list[i].publicationToken = token;
    }
    this.providerRuntimeIdentity = identity;
    this.providerIdentityLoadSeq = seq;
    this.providers = list;
  }

  private async updateProvider(provider: ProxyProviderInfo,
    expectedPublicationToken?: number): Promise<void> {
    if (!this.alive || !this.active || this.updatingName.length > 0) return;
    if (provider === undefined || provider === null || typeof provider.name !== 'string' ||
      provider.name.length === 0) return;
    if (expectedPublicationToken !== undefined &&
      (expectedPublicationToken <= 0 || expectedPublicationToken !== provider.publicationToken)) return;
    if (this.client.getState() !== ClashClientState.Connected) {
      ++this.loadSeq;
      ++this.updateSeq;
      this.revokeProviderDisplay();
      this.updatingName = '';
      this.updatingPublicationToken = 0;
      return;
    }
    // 更新只能绑定当前已发布列表的同一配置一致身份与有效绑定；未加载/过期页面一律不发送。
    const boundIdentity = this.providerRuntimeIdentity;
    const boundSeq = this.providerIdentityLoadSeq;
    const boundPublicationToken = this.currentPublicationToken();
    const startProfileUid = this.currentProfileUid;
    if (!this.isProviderBindingCurrent(boundIdentity, boundSeq, startProfileUid)) {
      this.revokeProviderDisplay();
      return;
    }
    // 只允许操作当前代次发布的原始行对象；旧发布/同名新行/伪造行都不得复用，也不得因此清掉新列表。
    if (boundPublicationToken <= 0 ||
      !this.isPublishedProviderRow(provider, boundPublicationToken)) {
      return;
    }
    const seq = ++this.updateSeq;
    this.updateReloadPublicationToken = -1;
    this.updateReloadFinishedSeq = -1;
    this.updatingPublicationToken = boundPublicationToken;
    this.updatingName = provider.name;
    try {
      const requester = (method: number, params?: (string | number | boolean)[], timeoutMs?: number): Promise<string> =>
        this.client.request(method as RpcMethod, params ?? [], timeoutMs);
      // 发送前重新确认内核仍具有与可见列表完全一致的身份。
      const current = await queryProviderRuntimeIdentity(requester, RpcMethod.QueryTunnelState);
      if (!this.isUpdateCurrent(seq, startProfileUid)) {
        this.revokeIfDisconnected(seq, startProfileUid);
        return;
      }
      // await 身份后复核当前发布代次、绑定与原始行对象；列表已刷新/移除/重发即静默中止。
      if (!this.isProviderPublicationCurrent(seq, startProfileUid, boundSeq,
        boundPublicationToken, boundIdentity, provider)) {
        return;
      }
      if (!this.sameProviderIdentity(current, boundIdentity)) {
        // 身份已轮换/重载或无法核验：及时撤销旧行展示与操作权限；若已有新的绑定则不得清掉新结果。
        if (this.isBoundPublicationCurrent(provider, boundIdentity, boundSeq,
          boundPublicationToken, startProfileUid)) {
          ++this.loadSeq;
          this.revokeProviderDisplay();
        }
        return;
      }
      const outcome = await runGuardedProviderUpdate(
        requester,
        RpcMethod.UpdateProvider,
        provider.name,
        (): boolean => this.isUpdateStillValid(seq, startProfileUid, boundPublicationToken, boundIdentity),
        async (): Promise<void> => {
          this.onProvidersUpdated();
          const ownLoadSeq = this.loadSeq + 1;
          const previousToken = this.currentPublicationToken();
          await this.loadProviders();
          const currentToken = this.currentPublicationToken();
          const ownPublished = this.providerIdentityLoadSeq === ownLoadSeq &&
            this.loadSeq === ownLoadSeq &&
            currentToken > previousToken &&
            this.sameProviderIdentity(this.providerRuntimeIdentity, boundIdentity);
          this.updateReloadPublicationToken = ownPublished ? currentToken : -1;
          this.updateReloadFinishedSeq = seq;
        },
        boundIdentity,
        RpcMethod.QueryTunnelState
      );
      if (!outcome.applied) {
        this.revokeIfDisconnected(seq, startProfileUid);
        return;
      }
      if (!this.isUpdateCurrent(seq, startProfileUid)) {
        this.revokeIfDisconnected(seq, startProfileUid);
        return;
      }
      if (outcome.ok) {
        // 重读后复核：只接受本次更新自身 onUpdated 重读发布且仍未被外部发布替换的代次。
        if (!this.isUpdateReloadCommitted(seq, startProfileUid, boundIdentity)) return;
        this.onToast(I18n.t('config_provider_updated', provider.name));
      } else {
        // 旧回调不得清除/提示到后来已发布的列表；仅原始发布仍有效时才处理失败。
        if (!this.isBoundPublicationCurrent(provider, boundIdentity, boundSeq,
          boundPublicationToken, startProfileUid)) {
          return;
        }
        if (outcome.errorMessage === 'CONFIG_IDENTITY_MISMATCH') {
          ++this.loadSeq;
          this.revokeProviderDisplay();
        }
        this.onToast(I18n.t('config_provider_update_failed', outcome.errorMessage));
      }
    } finally {
      if (seq === this.updateSeq) {
        this.updatingName = '';
        this.updatingPublicationToken = 0;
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
        if (this.updatingName === item.name &&
          this.updatingPublicationToken === (item.publicationToken ?? 0)) {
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
          .onClick(() => { void this.updateProvider(item, item.publicationToken ?? 0); })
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
