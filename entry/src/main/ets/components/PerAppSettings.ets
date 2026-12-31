import { common } from '@kit.AbilityKit';
import { L } from '../desktop/DesktopKit';
import { COMMON_HARMONY_APPS, parseBundleInput, PerAppPresetEntry, PerAppProxyMode,
  PER_APP_MAX_BUNDLES } from '../service/PerAppProxy';
import { PerAppProxyStore } from '../service/PerAppProxyStore';

@Component
export struct PerAppSettings {
  @Prop lang: string = 'zh';
  @Prop foreground: ResourceColor = $r('sys.color.font_primary');
  @State private expanded: boolean = false;
  @State private busy: boolean = false;
  @State private mode: PerAppProxyMode = 'all';
  @State private input: string = '';
  @State private message: string = '';

  private store(): PerAppProxyStore {
    return new PerAppProxyStore(this.getUIContext().getHostContext() as common.UIAbilityContext);
  }

  private async open(): Promise<void> {
    this.busy = true;
    this.message = '';
    try {
      const config = await this.store().read();
      this.mode = config.mode;
      this.input = config.bundles.join('\n');
      this.expanded = true;
    } finally {
      this.busy = false;
    }
  }

  private select(name: string, checked: boolean): void {
    const tokens = this.input.split(/[\s,;，；]+/).filter((s: string) => s.length > 0 && s !== name);
    if (checked) tokens.push(name);
    this.input = tokens.join('\n');
    this.message = '';
  }

  private async save(): Promise<void> {
    const parsed = parseBundleInput(this.mode === 'all' ? '' : this.input);
    if (parsed.invalid.length > 0) {
      this.message = L(this.lang, '包名格式有误：', 'Invalid bundle name: ') + parsed.invalid[0];
      return;
    }
    if (parsed.valid.length > PER_APP_MAX_BUNDLES) {
      this.message = L(this.lang, '最多可选 256 个应用', 'Select up to 256 apps');
      return;
    }
    if (this.mode !== 'all' && parsed.valid.length === 0) {
      this.message = L(this.lang, '请至少选择一个应用', 'Select at least one app');
      return;
    }
    this.busy = true;
    try {
      await this.store().write({ mode: this.mode, bundles: parsed.valid });
      this.expanded = false;
      this.message = L(this.lang, '已保存，下次连接 VPN 时生效', 'Saved for the next VPN connection');
    } catch (_) {
      this.message = L(this.lang, '保存失败，请重试', 'Could not save. Try again.');
    } finally {
      this.busy = false;
    }
  }

  @Builder
  modeButton(value: PerAppProxyMode, label: string) {
    Button(label).fontSize(14).width('100%')
      .buttonStyle(this.mode === value ? ButtonStyleMode.EMPHASIZED : ButtonStyleMode.NORMAL)
      .onClick(() => {
        this.mode = value;
        this.message = '';
      })
  }

  build() {
    Column({ space: 10 }) {
      Row() {
        Text(L(this.lang, '分应用代理', 'Per-app VPN')).fontSize(15).fontColor(this.foreground).layoutWeight(1)
        Button(this.expanded ? L(this.lang, '取消', 'Cancel') : L(this.lang, '配置', 'Configure'))
          .buttonStyle(ButtonStyleMode.TEXTUAL)
          .onClick(() => {
            if (this.expanded) {
              this.expanded = false;
              this.message = '';
            } else {
              this.open();
            }
          })
      }.width('100%')
      if (this.expanded) {
        Text(L(this.lang, '仅影响系统 VPN，保存后请重连。进入 VPN 的流量仍按内核规则分流，绕过的应用不受 VPN 保护。本地代理不受影响。',
          'Reconnect after saving. VPN traffic still follows core rules. Apps outside the VPN are unprotected. Local proxy settings are unaffected.')).fontSize(13).fontColor(this.foreground)
        this.modeButton('all', L(this.lang, '全部应用进入 VPN（清空列表）', 'All apps use VPN (clear list)'))
        this.modeButton('allow', L(this.lang, '仅所选应用进入 VPN', 'Only selected apps use VPN'))
        this.modeButton('bypass', L(this.lang, '所选应用绕过 VPN', 'Selected apps bypass VPN'))
        if (this.mode !== 'all') {
          Text(L(this.lang, '常用应用（未检测安装状态）', 'Suggestions (installation not checked)')).fontSize(13).fontColor(this.foreground)
          ForEach(COMMON_HARMONY_APPS, (item: PerAppPresetEntry) => {
            Row() {
              Column() {
                Text(L(this.lang, item.zh, item.en)).fontSize(14).fontColor(this.foreground)
                Text(item.bundleName).fontSize(12).fontColor(this.foreground).opacity(0.7)
              }.alignItems(HorizontalAlign.Start).layoutWeight(1)
              Checkbox().select(parseBundleInput(this.input).valid.includes(item.bundleName))
                .accessibilityText(L(this.lang, item.zh, item.en))
                .onChange((checked: boolean) => this.select(item.bundleName, checked))
            }.width('100%')
          }, (item: PerAppPresetEntry) => item.bundleName)
          Text(L(this.lang, '所选包名（可编辑，每行一个）', 'Selected bundle names (edit one per line)') +
            ' · ' + parseBundleInput(this.input).valid.length + '/256').fontSize(13).fontColor(this.foreground)
          TextArea({ text: this.input, placeholder: 'com.example.app' }).height(112)
            .onChange((value: string) => {
              this.input = value;
              this.message = '';
            })
        }
        Button(L(this.lang, '保存分应用设置', 'Save per-app settings')).width('100%')
          .onClick(() => { this.save(); })
      }
      if (this.message.length > 0) {
        Text(this.message).fontSize(13).fontColor(this.foreground)
      }
    }.width('100%').alignItems(HorizontalAlign.Start).enabled(!this.busy)
  }
}
