import { common } from '@kit.AbilityKit';
import { checkAppRelease, ignoreReleaseTag, setReleaseAutoCheck } from '../service/AppReleaseCheck';
import { I18n } from 'proxy_core';
import { showClashToast } from '../common/ClashPopup';
import { DesktopPalette, L, palette } from '../desktop/DesktopKit';

export function releaseNoticeVisible(newTag: string, ignoredTag: string, controls: boolean): boolean {
  return newTag.length > 0 && (controls || newTag !== ignoredTag);
}

export function releaseNoticeFontSize(base: number, fontScale: number): number {
  const validScale = typeof fontScale === 'number' && Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return Math.round(base * validScale);
}

export function releaseNoticeCopy(lang: string, key: string): string {
  if (key === 'auto') return L(lang, '自动检查更新', 'Automatically check for updates');
  if (key === 'autoHint') {
    return L(lang, '每天检查一次 GitHub 正式版。',
      'Checks GitHub stable releases at most once a day.');
  }
  if (key === 'checkNow') return L(lang, '检查更新', 'Check for updates');
  if (key === 'checking') return L(lang, '正在检查…', 'Checking…');
  if (key === 'current') return L(lang, '已是最新正式版', 'You have the latest stable release');
  if (key === 'failed') return L(lang, '检查失败，稍后可重试', 'Check failed; try again later');
  if (key === 'view') return L(lang, '查看', 'View');
  if (key === 'ignore') return L(lang, '忽略本版本', 'Ignore this version');
  if (key === 'linkFailed') {
    return L(lang, '无法打开链接，请在浏览器中访问 ClashBorbo 源码仓库。',
      'Could not open the link. Visit the ClashBorbo repository in your browser.');
  }
  return '';
}

export function releaseNoticeAvailable(lang: string, tag: string): string {
  return L(lang, '新版本 ' + tag + ' 可用', 'New version ' + tag + ' available');
}

@Component
export struct AppReleaseNotice {
  @Prop controls: boolean = false;
  @Prop desktop: boolean = false;
  @Prop lang: string = 'zh';
  @Prop dark: boolean = false;
  @Prop fontScale: number = 1.0;
  @StorageProp('ClashH.releaseAutoCheck') automatic: boolean = false;
  @StorageProp('ClashH.newReleaseTag') newTag: string = '';
  @StorageProp('ClashH.ignoredReleaseTag') ignored: string = '';

  private showNotice(): boolean {
    return releaseNoticeVisible(this.newTag, this.ignored, this.controls);
  }

  private desktopPalette(): DesktopPalette { return palette(this.dark); }
  private desktopFont(base: number): number { return releaseNoticeFontSize(base, this.fontScale); }

  private async openRelease(): Promise<void> {
    const tag = this.newTag;
    if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag)) return;
    try {
      await (this.getUIContext().getHostContext() as common.UIAbilityContext)
        .openLink('https://github.com/LanceC417/clashh/releases/tag/' + tag, { appLinkingOnly: false });
    } catch (_) {
      const message = this.desktop
        ? releaseNoticeCopy(this.lang, 'linkFailed')
        : I18n.t('experience_link_failed');
      showClashToast(this.getUIContext(), message);
    }
  }

  @Builder private desktopNotice() {
    Column({ space: this.desktopFont(6) }) {
      if (this.controls) {
        Row({ space: this.desktopFont(10) }) {
          Text(releaseNoticeCopy(this.lang, 'auto'))
            .fontSize(this.desktopFont(15)).fontColor(this.desktopPalette().text).layoutWeight(1)
          Toggle({ type: ToggleType.Switch, isOn: this.automatic })
            .selectedColor(this.desktopPalette().accent)
            .onChange((value: boolean) => {
              setReleaseAutoCheck(value);
              if (value) void checkAppRelease(false);
            })
        }.width('100%')
      }
      if (this.showNotice()) {
        Row({ space: this.desktopFont(8) }) {
          Text(releaseNoticeAvailable(this.lang, this.newTag))
            .fontSize(this.desktopFont(13)).fontColor(this.desktopPalette().accentStrong).layoutWeight(1)
          Button(releaseNoticeCopy(this.lang, 'view')).buttonStyle(ButtonStyleMode.TEXTUAL)
            .fontSize(this.desktopFont(13)).fontColor(this.desktopPalette().accent)
            .onClick(() => { void this.openRelease(); })
          if (!this.controls) {
            Button() {
              SymbolGlyph($r('sys.symbol.xmark'))
                .fontSize(this.desktopFont(12)).fontColor([this.desktopPalette().secondary])
            }.width(this.desktopFont(28)).height(this.desktopFont(28))
              .borderRadius(this.desktopFont(8)).backgroundColor(Color.Transparent)
              .accessibilityText(releaseNoticeCopy(this.lang, 'ignore'))
              .onClick(() => { ignoreReleaseTag(this.newTag); })
          }
        }.width('100%').alignItems(VerticalAlign.Center)
      }
    }.width('100%').padding(this.controls || this.showNotice() ? this.desktopFont(12) : 0)
      .backgroundColor(this.controls ? Color.Transparent : this.desktopPalette().accentSoft).borderRadius(this.desktopFont(12))
  }

  @Builder private mobileNotice() {
    Column({ space: this.controls ? 0 : 6 }) {
      if (this.controls) {
        Row({ space: 12 }) {
          SymbolGlyph($r('sys.symbol.gearshape_fill')).fontSize(21).fontColor([$r('app.color.brand')])
          Text($r('app.string.release_auto')).fontSize(15).fontColor($r('sys.color.font_primary')).layoutWeight(1)
          Toggle({ type: ToggleType.Switch, isOn: this.automatic })
            .accessibilityText($r('app.string.release_auto')).onChange((value: boolean) => {
              setReleaseAutoCheck(value);
              if (value) void checkAppRelease(false);
            })
        }.width('100%').padding(14)
      }
      if (this.showNotice()) {
        Row({ space: 8 }) {
          Text($r('app.string.release_available', this.newTag)).fontSize(13).fontColor($r('app.color.brand_text')).layoutWeight(1)
          Button($r('app.string.release_view')).buttonStyle(ButtonStyleMode.TEXTUAL).onClick(() => { void this.openRelease(); })
          if (!this.controls) {
            Button() { SymbolGlyph($r('sys.symbol.xmark')).fontSize(12) }.width(28).height(28)
              .backgroundColor(Color.Transparent).accessibilityText($r('app.string.release_ignore'))
              .onClick(() => { ignoreReleaseTag(this.newTag); })
          }
        }.width('100%').padding(this.controls ? 14 : 0)
      }
    }.width('100%').padding(!this.controls && this.showNotice() ? 12 : 0)
      .backgroundColor($r('sys.color.comp_background_primary')).borderRadius(12)
  }

  build() {
    Column() {
      if (this.desktop) {
        this.desktopNotice()
      } else {
        this.mobileNotice()
      }
    }.width('100%')
  }
}
