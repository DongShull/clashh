import { I18n } from 'proxy_core';
import { DesktopPalette, L } from '../desktop/DesktopKit';

const LEVELS: string[] = ['', 'silent', 'error', 'warning', 'info', 'debug'];
const DELAYS: string[] = ['', 'on', 'off'];

/** Desktop uses its own language preference. Mobile follows the app resource manager. */
@Component
export struct ProfileParameterFields {
  @Link parameterLog: string;
  @Link parameterDelay: string;
  @Prop lang: string;
  @Prop fieldFontSize: number;
  @Prop editable: boolean;
  @Prop colors: DesktopPalette;

  private label(key: string, zh: string, en: string): string {
    return this.lang ? L(this.lang, zh, en) : I18n.t(key);
  }

  private option(value: string): string {
    if (value === 'on') return this.label('config_editor_param_on', '开启', 'On');
    if (value === 'off') return this.label('config_editor_param_off', '关闭', 'Off');
    return value || this.label('config_editor_param_inherit', '沿用原配置', 'Inherit source');
  }

  @Builder private field(title: string, choices: string[], value: string, log: boolean) {
    Row({ space: 8 }) {
      Text(title).fontSize(this.fieldFontSize).fontColor(this.colors.text).layoutWeight(1)
      Select(choices.map((key: string): SelectOption => ({ value: this.option(key) })))
        .value(this.option(value)).font({ size: this.fieldFontSize }).height(this.lang ? 36 : 46)
        .backgroundColor(this.colors.input).fontColor(this.colors.text)
        .menuBackgroundColor(this.colors.surface).optionBgColor(this.colors.surface)
        .optionFontColor(this.colors.text).enabled(this.editable)
        .onSelect((index: number) => {
          if (log) this.parameterLog = choices[index];
          else this.parameterDelay = choices[index];
        })
    }.width('100%')
  }

  build() {
    Column({ space: 8 }) {
      this.field(this.label('config_editor_param_log_level', '日志级别', 'Log level'), LEVELS, this.parameterLog, true)
      this.field(this.label('config_editor_param_unified_delay', '统一延迟', 'Unified delay'), DELAYS, this.parameterDelay, false)
    }.width('100%')
  }
}
