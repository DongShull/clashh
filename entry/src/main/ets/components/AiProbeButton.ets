import { I18n } from 'proxy_core';
import { L } from '../desktop/DesktopKit';
import { AiResult, AiSnapshot, aiColor, aiExit, aiExpired, aiVerdict } from '../service/AiProbe';
import { ProxyViewModel } from '../viewmodel/ProxyViewModel';

@Component
export struct AiProbeButton {
  vm?: ProxyViewModel;
  @Prop lang: string = '';
  @Prop target: string;
  @Prop group: string = '';
  onTap: () => void = () => {};
  @State open: boolean = false;

  @Builder
  panel() {
    AiProbePanel({ lang: this.lang, vm: this.vm, target: this.target, group: this.group })
  }

  build() {
    Button('AI')
      .height(26).fontSize(11).type(ButtonType.Capsule)
      .padding({ left: 8, right: 8 }).margin({ left: 4 })
      .backgroundColor($r('app.color.button_container_background'))
      .fontColor($r('sys.color.font_primary'))
      .onClick(() => {
        this.onTap();
        this.open = true;
      })
      .bindSheet($$this.open, this.panel(), {
        preferType: SheetType.CENTER, width: 460, height: 640, showClose: true,
        title: { title: this.target }, dragBar: false
      })
  }
}

@Component
struct AiProbePanel {
  vm?: ProxyViewModel;
  lang: string = '';
  target: string = '';
  group: string = '';
  @State rows: AiResult[] = [];
  @State leafName: string = '';
  @State statusKey: string = 'ai_running';
  @State checkedAt: string = '';
  @State running: boolean = false;
  @State expired: boolean = false;
  private cancelled: boolean = false;
  private stamp: string = '';
  private watchTimer: number = -1;

  private labelOf(code: string): string {
    if (!this.lang) return I18n.t(code);
    switch (code) {
      case 'ai_running': return L(this.lang, '检测中', 'Checking');
      case 'ai_done': return L(this.lang, '完成', 'Completed');
      case 'ai_error': return L(this.lang, '失败', 'Failed');
      case 'ai_busy': return L(this.lang, '失败，已有任务运行中', 'Failed, probe busy');
      case 'ai_direct': return L(this.lang, '失败，请选择代理节点', 'Failed, select a proxy node');
      case 'ai_cancelled': return L(this.lang, '已取消', 'Cancelled');
      case 'ai_retry': return L(this.lang, '重新检测', 'Check again');
      case 'ai_cancel': return L(this.lang, '取消', 'Cancel');
      case 'ai_stale': return L(this.lang, '结果已过期，请重新检测', 'Outdated result. Check again.');
      case 'ai_exit': return L(this.lang, '出口 IP', 'Exit IP');
      case 'ai_risk': return L(this.lang, '第三方数据库判断，仅供参考', 'Third-party estimates for reference');
      case 'ai_dc': return L(this.lang, '机房', 'Datacenter');
      case 'ai_proxy': return L(this.lang, '代理', 'Proxy');
      case 'ai_mobile': return L(this.lang, '移动网络', 'Mobile');
      case 'ai_score': return L(this.lang, '风险分', 'Risk score');
      case 'ai_unknown': return L(this.lang, '未知', 'Unknown');
      case 'ai_pending': return L(this.lang, '等待中', 'Pending');
      case 'ai_trace': return L(this.lang, '仅连通', 'Reachable only');
      case 'ai_key': return L(this.lang, '网络层通过（需 Key）', 'Network accepted (key required)');
      case 'ai_region': return L(this.lang, '地区受限', 'Region restricted');
      case 'ai_denied': return L(this.lang, '被拒绝（地区或网络环境）', 'Denied (region or network)');
      case 'ai_failed': return L(this.lang, '请求失败', 'Request failed');
      case 'ai_note': return L(this.lang, '检测仅反映该节点出口本次请求在网络层是否被接受，不代表账号可用。第三方数据库标签仅供参考。各服务会看到本次请求的出口 IP，不同请求的出口可能不同。', 'Results only show network acceptance for this request, not account access. Third-party labels are estimates. Each service sees the exit IP, which can vary by request.');
      default: return I18n.t(code);
    }
  }

  aboutToAppear(): void {
    void this.startProbe();
    this.watchTimer = setInterval(() => {
      if (this.vm && aiExpired(this.stamp, this.vm.aiProbeStamp(this.target, this.group))) {
        this.expired = true;
        this.cancelled = true;
      }
    }, 500);
  }

  aboutToDisappear(): void {
    this.cancelled = true;
    clearInterval(this.watchTimer);
  }

  private async startProbe(): Promise<void> {
    if (this.running) return;
    this.cancelled = false;
    this.expired = false;
    this.stamp = '';
    this.rows = [];
    this.leafName = '';
    this.running = true;
    this.checkedAt = new Date().toLocaleString();
    this.statusKey = 'ai_running';
    try {
      if (!this.vm) throw new Error('missing');
      await this.vm.testAiProbe(this.target, this.group, () => this.cancelled, (sample: AiSnapshot) => {
        if (!this.stamp && this.vm) this.stamp = this.vm.aiProbeStamp(this.target, this.group);
        this.rows = sample.results;
        this.leafName = sample.leaf;
        this.statusKey = sample.failure === 'direct_not_allowed' ? 'ai_direct' :
          sample.failure === 'busy' ? 'ai_busy' : 'ai_' + sample.state;
      });
    } catch (error) {
      this.statusKey = this.cancelled || (error as Error).message === 'cancelled' ? 'ai_cancelled' : 'ai_error';
    } finally {
      this.running = false;
    }
  }

  private markRisk(value: boolean | null): string {
    return value === true ? ' ✓  ' : value === false ? ' ×  ' : ' ?  ';
  }

  private riskInfo(): string {
    const row = this.rows.find((item: AiResult) => item.name === 'ipquery');
    if (!row || !row.risk) return this.labelOf('ai_unknown');
    const risk = row.risk;
    return 'IPQuery · ' + row.ip + '\n' + this.labelOf('ai_dc') + this.markRisk(risk.is_datacenter) +
      'VPN' + this.markRisk(risk.is_vpn) + this.labelOf('ai_proxy') + this.markRisk(risk.is_proxy) +
      'Tor' + this.markRisk(risk.is_tor) + this.labelOf('ai_mobile') + this.markRisk(risk.is_mobile) +
      this.labelOf('ai_score') + ' ' + String(risk.risk_score ?? '—');
  }

  private serviceDetail(item: AiResult): string {
    if (item.verdict === 'pending' || item.verdict === 'cancelled') return '—';
    let detail = 'HTTP ' + (item.status || '—') + ' · ' + item.elapsedMs + ' ms';
    if (item.failure) detail += ' · ' + item.failure;
    if (item.phase) detail += ' / ' + item.phase;
    if (item.ip) detail += '\nloc ' + item.loc + ' · ' + item.ip + ' · warp ' + (item.warp || '—');
    return detail;
  }

  private serviceRows(): AiResult[] {
    return this.rows.filter((item: AiResult) =>
      item.name !== 'ipwho' && item.name !== 'ipquery' && item.name !== 'checkip');
  }

  @Builder
  serviceRow(item: AiResult) {
    Column({ space: 5 }) {
      Row({ space: 6 }) {
        Text(item.name).fontSize(14).fontWeight(FontWeight.Medium)
        Blank()
        Text(this.labelOf(aiVerdict(item.verdict))).fontSize(12).fontColor(Color.White)
          .backgroundColor(aiColor(item.verdict)).borderRadius(8).padding(5).constraintSize({ maxWidth: '62%' })
      }.width('100%')
      Text(this.serviceDetail(item)).fontSize(12).fontColor($r('sys.color.font_secondary'))
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

  build() {
    Scroll() {
      Column({ space: 12 }) {
        if (this.leafName && this.leafName !== this.target) {
          Text(this.leafName).fontWeight(FontWeight.Medium)
        }
        Text(this.checkedAt).fontSize(12).fontColor($r('sys.color.font_secondary'))
        Row({ space: 6 }) {
          Text(this.labelOf(this.statusKey)).fontSize(14).layoutWeight(1)
          Button(this.labelOf('ai_retry')).enabled(!this.running).fontSize(13)
            .onClick(() => { void this.startProbe(); })
          Button(this.labelOf('ai_cancel')).enabled(this.running).fontSize(13)
            .onClick(() => { this.cancelled = true; })
        }.width('100%')
        if (this.expired) {
          Text(this.labelOf('ai_stale')).fontColor('#D97706')
        }
        Divider()
        Text(this.labelOf('ai_exit')).fontWeight(FontWeight.Medium)
        Text(aiExit(this.rows)).fontSize(14)
        Text(this.labelOf('ai_risk')).fontSize(13).fontColor($r('sys.color.font_secondary'))
        Text(this.riskInfo()).fontSize(13)
        ForEach(this.serviceRows(), (item: AiResult) => {
          Divider()
          this.serviceRow(item)
        }, (item: AiResult) => JSON.stringify(item))
        Text(this.labelOf('ai_note')).fontSize(12).fontColor($r('sys.color.font_secondary'))
      }.width('100%').padding(18).alignItems(HorizontalAlign.Start)
    }.width('100%')
  }
}
