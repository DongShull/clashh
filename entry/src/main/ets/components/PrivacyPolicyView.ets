// First launch and About/Settings always show the same complete local policy.
import { deviceInfo } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { i18n } from '@kit.LocalizationKit';
import { acceptPrivacy, hasAcceptedPrivacy, PRIVACY_ACCEPTED_EVENT } from '../common/FirstLaunchPrivacy';

@Component
export struct PrivacyPolicyView {
  @Prop consent: boolean = false;
  @Prop embedded: boolean = false;
  @Prop localeOverride: string = '';
  @State policyLanguage: string = 'en';
  @State policyBody: string = '';
  @State saving: boolean = false;
  @State declined: boolean = false;
  @State failed: boolean = false;

  aboutToAppear(): void {
    let lang = this.localeOverride;
    if (lang !== 'zh' && lang !== 'en') {
      try { lang = i18n.System.getSystemLanguage().toLowerCase().startsWith('zh') ? 'zh' : 'en'; }
      catch (_) { lang = 'en'; }
    }
    this.selectLanguage(lang);
  }

  private selectLanguage(lang: string): void {
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const manager = context.resourceManager;
      const config = manager.getOverrideConfiguration();
      config.locale = lang === 'zh' ? 'zh-CN' : 'en-US';
      const body = manager.getOverrideResourceManager(config).getStringByNameSync('privacy_policy_body');
      if (body.length > 0) {
        this.policyLanguage = lang;
        this.policyBody = body;
      }
    } catch (_) {
      this.policyBody = '';
    }
  }

  private async agree(): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    this.declined = false;
    this.failed = false;
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const router = this.getUIContext().getRouter();
      await acceptPrivacy(context);
      if (!hasAcceptedPrivacy(context)) throw new Error('Privacy consent could not be verified');
      context.eventHub.emit(PRIVACY_ACCEPTED_EVENT);
      await router.replaceUrl({ url: deviceInfo.deviceType === '2in1' ? 'pages/DesktopShell' : 'pages/Index' });
    } catch (err) {
      this.failed = true;
    } finally {
      this.saving = false;
    }
  }

  build() {
    Column({ space: 12 }) {
      Column({ space: 8 }) {
        if (this.consent) {
          Text($r('app.string.privacy_welcome'))
            .fontSize(23).fontWeight(FontWeight.Bold).fontColor($r('app.color.privacy_text'))
        }
        if (!this.embedded) {
        Row() {
          if (!this.consent) {
            Button($r('app.string.privacy_back'), { type: ButtonType.Capsule })
              .fontSize(14).fontColor($r('app.color.privacy_text'))
              .backgroundColor($r('app.color.privacy_outline')).height(40)
              .onClick(() => { this.getUIContext().getRouter().back(); })
          }
          Text($r('app.string.privacy_title'))
            .fontSize(19).fontWeight(FontWeight.Bold).fontColor($r('app.color.privacy_text'))
            .layoutWeight(1).textAlign(this.consent ? TextAlign.Center : TextAlign.Start)
            .padding({ left: this.consent ? 0 : 12 })
        }.width('100%')
        }
        if (this.consent) {
          Text($r('app.string.privacy_prompt')).fontSize(14).fontColor($r('app.color.privacy_secondary'))
            .textAlign(TextAlign.Center)
        }
      }.width('100%').padding({ left: 20, right: 20, top: 16 })

      Row({ space: 8 }) {
        Button('简体中文').type(ButtonType.Capsule).height(36)
          .backgroundColor(this.policyLanguage === 'zh' ? $r('app.color.privacy_action') : $r('app.color.privacy_outline'))
          .fontColor(this.policyLanguage === 'zh' ? $r('app.color.privacy_on_action') : $r('app.color.privacy_text'))
          .onClick(() => { this.selectLanguage('zh'); })
        Button('English').type(ButtonType.Capsule).height(36)
          .backgroundColor(this.policyLanguage === 'en' ? $r('app.color.privacy_action') : $r('app.color.privacy_outline'))
          .fontColor(this.policyLanguage === 'en' ? $r('app.color.privacy_on_action') : $r('app.color.privacy_text'))
          .onClick(() => { this.selectLanguage('en'); })
      }.width('100%').justifyContent(FlexAlign.Center)
      // 一张完整阅读卡片：只让正文滚动，操作始终留在系统安全区内。
      Column({ space: 0 }) {
        Scroll() {
          Text(this.policyBody.length > 0 ? this.policyBody : $r('app.string.privacy_policy_body'))
            .fontSize(14).lineHeight(24).fontColor($r('app.color.privacy_text')).width('100%').padding(20)
        }.width('100%').layoutWeight(1).constraintSize({ minHeight: 0 })
          .align(Alignment.Top).scrollBar(BarState.Auto).edgeEffect(EdgeEffect.Spring)
        if (this.consent) {
          Divider().color($r('sys.color.comp_divider')).margin({ left: 20, right: 20 })
          if (this.declined || this.failed) {
            Text(this.failed ? $r('app.string.privacy_retry') : $r('app.string.privacy_declined'))
              .fontSize(13).fontColor($r('app.color.privacy_secondary')).textAlign(TextAlign.Center)
              .padding({ left: 20, right: 20, top: 10 })
          }
          Row({ space: 12 }) {
            Button($r('app.string.privacy_decline'), { type: ButtonType.Capsule }).height(44).layoutWeight(1)
              .fontColor($r('sys.color.font_primary')).backgroundColor($r('app.color.button_container_background'))
              .enabled(!this.saving).onClick(() => { this.declined = true; this.failed = false; })
            Button(this.saving ? $r('app.string.privacy_saving') : $r('app.string.privacy_agree'),
              { type: ButtonType.Capsule })
              .height(44).layoutWeight(1).fontColor($r('app.color.privacy_on_action'))
              .backgroundColor($r('app.color.brand')).enabled(!this.saving)
              .onClick(() => { void this.agree(); })
          }.width('100%').padding({ left: 16, right: 16, top: 12, bottom: 16 })
        }
      }.width('100%').layoutWeight(1).constraintSize({ minHeight: 0 })
        .backgroundColor($r('app.color.privacy_panel')).borderRadius(18).clip(true)

    }
    .width('100%').height('100%').constraintSize({ maxWidth: 760 })
    .padding({ left: 16, right: 16, bottom: 16 })
    .backgroundColor($r('app.color.privacy_bg'))
  }
}

@Component
export struct PrivacyPolicyLink {
  build() {
    Row({ space: 12 }) {
      Text($r('app.string.privacy_title')).fontSize(15).fontColor($r('sys.color.font_primary')).layoutWeight(1)
      SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(15).fontColor([$r('sys.color.font_secondary')])
    }.width('100%').constraintSize({ minHeight: 48 }).padding({ left: 14, right: 14 })
      .accessibilityText($r('app.string.privacy_title'))
      .onClick(() => { this.getUIContext().getRouter().pushUrl({ url: 'pages/PrivacyPolicy' }).catch(() => {}); })
  }
}
