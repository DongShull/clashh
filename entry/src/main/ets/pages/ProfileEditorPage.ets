import { common } from '@kit.AbilityKit';
import { fileIo } from '@kit.CoreFileKit';
import { I18n, Profile, ProfileType } from 'proxy_core';
import { showClashDialog, showClashToast } from '../common/ClashPopup';
import { ProfileParameterFields } from '../components/ProfileParameterFields';
import { DesktopConfigDraftStore, loadDesktopDraftMixedPort } from '../desktop/DesktopConfigDraft';
import { palette } from '../desktop/DesktopKit';
import { ProfileRepository } from '../service/ProfileRepository';
import { parseConfigContentAsync } from '../service/ProfileInput';
import { previewDesktopProfile, queryDesktopAppliedProfile } from '../service/CoreSession';
import { isOwnVpnActive } from '../service/VpnNetworkStatus';
import { applyDesktopConfigOverride } from '../utils/DesktopConfigOverride';
import { redactDesktopConfig } from '../utils/DesktopConfigPreview';
import { applyDesktopRuleOverride } from '../utils/DesktopRuleOverride';
import { sanitizeSubscriptionConfig } from '../utils/ConfigSanitizer';
import { buildDesktopRule, DESKTOP_RULE_TYPES, moveDesktopRule, parseDesktopEditableRule,
  replaceDesktopRule, splitDesktopRules } from '../utils/DesktopRuleEditor';
import { classifyProfileEditErrorKey, editorPages, ruleTargets, safeConfigDiff } from '../utils/ProfileEditHelper';

interface RuleRow { index: number; text: string; }
type ConfigRoot = Record<string, Object | undefined>;

@Component
export struct ProfileEditorPage {
  mode: string = '';
  uid: string = '';
  leave: () => void = () => {};
  finished: (title: string) => void = () => {};
  private context = this.getUIContext().getHostContext() as common.UIAbilityContext;
  private repo = new ProfileRepository(this.context);
  private drafts = new DesktopConfigDraftStore(this.context);
  private profile?: Profile;
  private source: string = '';
  private baseline: string = '';
  private pages: string[] = [''];
  private saved: string = '';
  private savedName: string = '';
  private targets: string[] = [];
  private scroller: Scroller = new Scroller();
  @State private busy: boolean = false;
  @State private ready: boolean = false;
  @State private status: string = '';
  @State private title: string = '';
  @State private page: number = 0;
  @State private fragment: string = '';
  @State private count: number = 1;
  @State private search: string = '';
  @State private review: boolean = false;
  @State private output: string[] = [''];
  @State private outputPage: number = 0;
  @State private copySource: boolean = false;
  @State private revealed: boolean = false;
  @State private logLevel: string = '';
  @State private delay: string = '';
  @State private inherit: boolean = false;
  @State private structured: boolean = false;
  @State private filter: string = '';
  @State private rows: RuleRow[] = [];
  @State private kind: string = 'DOMAIN-SUFFIX';
  @State private target: string = 'DIRECT';
  @State private match: string = '';
  @State private index: number = -1;

  aboutToAppear(): void { void this.run('load'); }

  private remote(): boolean {
    return this.mode === 'yaml' && this.profile?.type !== ProfileType.Local && !this.copySource;
  }

  private draftKey(): string {
    if (this.mode === 'rules') return 'rules-' + this.uid;
    return this.mode === 'new' || this.copySource ? 'new' : 'source-' + this.uid;
  }

  private setText(text: string): void {
    this.pages = editorPages(text);
    this.count = this.pages.length;
    this.turn(0);
  }

  private turn(page: number): void {
    this.page = page;
    this.fragment = this.pages[page];
  }

  private find(): void {
    const query = this.search.trim().toLowerCase();
    if (!query) return;
    for (let i = 1; i <= this.count; i++) {
      const n = (this.page + i) % this.count;
      if (this.pages[n].toLowerCase().includes(query)) {
        this.turn(n);
        return;
      }
    }
    showClashToast(this.getUIContext(), I18n.t('config_editor_search_empty'));
  }

  private display(text: string): void {
    this.outputPage = 0;
    this.output = editorPages(text.length > 200000 ? text.slice(0, 200000) + '\n…' : text);
    this.scroller.scrollEdge(Edge.Top);
  }

  private async confirm(key: string): Promise<boolean> {
    const choice = await showClashDialog(this.getUIContext(), {
      title: I18n.t('config_editor_section_title'), message: I18n.t(key),
      buttons: [{ text: I18n.t('common_cancel'), color: $r('sys.color.font_secondary') },
        { text: I18n.t('common_confirm'), color: $r('app.color.brand') }]
    }).catch(() => null);
    return choice?.index === 1;
  }

  private async load(): Promise<void> {
    this.ready = false;
    this.search = '';
    this.structured = false;
    this.resetForm();
    this.inherit = false;
    this.revealed = false;
    if (this.mode !== 'new' && !this.uid) throw new Error('DESKTOP_RULE_PROFILE_UNAVAILABLE');
    if (this.uid) {
      const profile = (await this.repo.list()).profiles.find((item: Profile): boolean => item.uid === this.uid);
      if (!profile || !/^[A-Za-z0-9_-]+$/.test(this.uid)) throw new Error('DESKTOP_RULE_PROFILE_UNAVAILABLE');
      this.profile = profile;
      const path = this.context.filesDir + '/profiles/' + this.uid + '.yaml';
      if ((await fileIo.stat(path)).size > 10 * 1024 * 1024) throw new Error('profile_repo_too_large');
      this.source = await fileIo.readText(path);
    }
    if (this.mode === 'preview') {
      this.ready = true;
      await this.preview('prepared');
      return;
    }
    if (this.remote()) {
      this.setText(JSON.stringify(redactDesktopConfig(await parseConfigContentAsync(this.source)), null, 2));
    } else if (this.mode === 'params') {
      const cfg = this.profile?.desktopConfigOverride;
      this.logLevel = (cfg?.['log-level'] as string) ?? '';
      this.delay = cfg?.['unified-delay'] === undefined ? '' : cfg['unified-delay'] ? 'on' : 'off';
      this.saved = JSON.stringify([this.logLevel, this.delay]);
    } else {
      const draft = await this.drafts.read(this.draftKey());
      this.baseline = draft?.baseline ?? this.source;
      this.title = draft?.name ?? this.profile?.name ?? '';
      let body = this.source;
      if (this.mode === 'rules') {
        const root = await parseConfigContentAsync(this.source);
        this.targets = ruleTargets(root);
        const rules = root['rules'];
        body = (this.profile?.desktopRuleOverride ?? (Array.isArray(rules) ? rules as string[] : [])).join('\n');
      }
      this.saved = draft?.body ?? body;
      this.savedName = this.title;
      this.setText(this.saved);
      if (draft) this.status = I18n.t('config_editor_draft_restored');
    }
    this.ready = true;
  }

  private async preview(kind: string): Promise<void> {
    this.display('');
    if (kind === 'applied') {
      const applied = await queryDesktopAppliedProfile(this.context);
      this.display(applied.profileId === this.uid && applied.request !== null ?
        JSON.stringify(redactDesktopConfig(applied), null, 2) : I18n.t('config_editor_preview_no_applied'));
      return;
    }
    const original = await parseConfigContentAsync(this.source);
    let candidate: ConfigRoot;
    try {
      const prepared = await previewDesktopProfile(this.context, this.uid);
      if (!prepared.request) throw new Error('DESKTOP_PREVIEW_EMPTY');
      candidate = prepared.request['config'] as ConfigRoot;
    } catch (e) {
      if (!(e as Error).message.includes('DESKTOP_PREVIEW_TOO_LARGE')) throw e as Error;
      candidate = await parseConfigContentAsync(this.source);
      applyDesktopRuleOverride(candidate, this.profile?.desktopRuleOverride);
      applyDesktopConfigOverride(candidate, this.profile?.desktopConfigOverride);
      sanitizeSubscriptionConfig(candidate, await loadDesktopDraftMixedPort(this.context), this.uid);
      this.status = I18n.t('config_editor_preview_fallback_note');
    }
    this.display(kind === 'diff' ? this.diff(original, candidate) : JSON.stringify(redactDesktopConfig(candidate), null, 2));
  }

  private diff(before: ConfigRoot, after: ConfigRoot): string {
    const diff = safeConfigDiff(before, after);
    return diff === '(no visible differences)' ? I18n.t('config_editor_diff_empty') : diff;
  }

  private parameters(): ConfigRoot | undefined {
    const result: ConfigRoot = {};
    if (this.logLevel) result['log-level'] = this.logLevel;
    if (this.delay) result['unified-delay'] = this.delay === 'on';
    return Object.keys(result).length ? result : undefined;
  }

  private async validate(body: string, rules: string[] | undefined, params: ConfigRoot | undefined): Promise<void> {
    const override = this.mode === 'params' || this.mode === 'rules';
    const content = override ? this.source : body;
    if (!override && !this.title.trim()) throw new Error('DESKTOP_PROFILE_NAME_INVALID');
    await this.repo.checkDesktopContent(content, rules, params);
    const before: ConfigRoot = this.source ? await parseConfigContentAsync(this.source) : {};
    const after = await parseConfigContentAsync(content);
    if (override) {
      applyDesktopRuleOverride(before, this.profile?.desktopRuleOverride);
      applyDesktopConfigOverride(before, this.profile?.desktopConfigOverride);
      applyDesktopRuleOverride(after, rules);
      applyDesktopConfigOverride(after, params);
    }
    const rename = !override && this.title !== (this.profile?.name ?? '') ?
      I18n.t('config_detail_name') + ': ' + (this.profile?.name ?? '') + ' → ' + this.title + '\n' : '';
    this.display(rename + this.diff(before, after));
    this.review = true;
  }

  private async save(body: string, rules: string[] | undefined, params: ConfigRoot | undefined): Promise<void> {
    let message = 'config_editor_create_ok';
    let name = '';
    if (this.mode === 'rules') {
      if (!await this.confirm(this.inherit ? 'config_editor_rule_inherit_confirm' : 'config_editor_rule_apply_confirm')) return;
      await this.repo.applyDesktopRules(this.uid, rules, this.profile, this.source);
      message = this.inherit ? 'config_editor_rule_inherit_ok' : 'config_editor_rule_apply_ok';
    } else if (this.mode === 'params') {
      if (!await this.confirm('config_editor_param_apply_confirm')) return;
      await this.repo.applyDesktopConfigOverrides(this.uid, params, this.profile, this.source);
      message = 'config_editor_param_apply_ok';
    } else if (this.draftKey() === 'new') {
      await this.repo.createDesktopLocal(this.title, body);
    } else {
      if (!await this.confirm('config_editor_save_source_confirm')) return;
      const updated = await this.repo.updateDesktopLocal(this.uid, this.title, body, this.baseline,
        async (): Promise<void> => {
          if (await isOwnVpnActive() !== false) throw new Error('backup_requires_offline');
        }, this.profile);
      name = updated.name;
      message = 'config_editor_save_source_ok';
    }
    if (this.mode !== 'params') {
      try { await this.drafts.remove(this.draftKey()); } catch (_) { /* already committed */ }
    }
    this.finished(name);
    showClashToast(this.getUIContext(), I18n.t(message));
    this.leave();
  }

  private async run(action: string): Promise<void> {
    if (this.busy || (action === 'save' && !this.review)) return;
    this.busy = true;
    this.status = '';
    try {
      if (action === 'load') return await this.load();
      if (action === 'leave') {
        if (await this.confirm('config_editor_unsaved_confirm')) this.leave();
        return;
      }
      if (this.mode === 'preview') return await this.preview(action);
      if (action === 'discard') {
        if (!await this.confirm('config_editor_discard_confirm')) return;
        await this.drafts.remove(this.draftKey());
        this.copySource = false;
        return await this.load();
      }
      if (action === 'copy' || action === 'reveal') {
        if (!this.revealed && !await this.confirm('config_editor_reveal_confirm')) return;
        if (action === 'copy') {
          if (await this.drafts.read('new') && !await this.confirm('config_editor_replace_draft')) return;
          this.copySource = true;
          this.title = ((this.profile?.name ?? '') + I18n.t('config_editor_yaml_copy_suffix')).slice(0, 80);
        } else this.revealed = !this.revealed;
        if (!this.copySource && !this.revealed) return await this.load();
        this.setText(this.source);
        return;
      }
      const body = this.pages.join('');
      if ((action === 'check' || action === 'draft') && this.structured && !this.inherit &&
        (this.index >= 0 || this.match.length > 0)) {
        this.status = I18n.t('config_editor_rule_pending');
        this.scroller.scrollEdge(Edge.Top);
        return;
      }
      if (action === 'draft') {
        await this.drafts.write(this.draftKey(), { schema: 1, uid: this.draftKey() === 'new' ? '' : this.uid,
          name: this.title, body: body, baseline: this.draftKey().startsWith('source-') ? this.baseline : '', savedAt: Date.now() });
        this.saved = body;
        this.savedName = this.title;
        this.status = I18n.t('config_editor_draft_saved');
        return;
      }
      const rules = this.mode === 'rules' ? (this.inherit ? undefined : splitDesktopRules(body)) :
        this.copySource ? undefined : this.profile?.desktopRuleOverride;
      const params = this.mode === 'params' ? this.parameters() : this.copySource ? undefined : this.profile?.desktopConfigOverride;
      if (action === 'check') await this.validate(body, rules, params);
      if (action === 'save' && this.review) await this.save(body, rules, params);
    } catch (e) {
      const error = e as Error;
      let key = classifyProfileEditErrorKey(error);
      if (error.message === I18n.t('backup_requires_offline')) key = 'config_editor_err_requires_offline';
      if (error.message === I18n.t('profile_repo_too_large')) key = 'config_editor_err_too_large';
      this.status = I18n.t(key || (action === 'check' ? 'config_editor_err_core_invalid' : 'config_editor_failed'));
      this.scroller.scrollEdge(Edge.Top);
    } finally { this.busy = false; }
  }

  private back(): boolean {
    if (this.busy) return true;
    if (this.review) {
      this.review = false;
      this.output = [''];
      this.status = '';
      return true;
    }
    if (!this.ready || this.remote() || this.mode === 'preview') return false;
    const dirty = this.mode === 'params' ? JSON.stringify([this.logLevel, this.delay]) !== this.saved :
      this.saved !== this.pages.join('') || this.title !== this.savedName || this.match.length > 0;
    if (dirty) void this.run('leave');
    return dirty;
  }

  private resetForm(): void {
    this.kind = 'DOMAIN-SUFFIX';
    this.target = 'DIRECT';
    this.match = '';
    this.index = -1;
  }

  private listRules(): void {
    const lines = splitDesktopRules(this.pages.join(''));
    const filter = this.filter.trim().toLowerCase();
    const rows: RuleRow[] = [];
    for (let i = 0; i < lines.length && rows.length < 100; i++) {
      if (lines[i].toLowerCase().includes(filter)) rows.push({ index: i, text: lines[i] });
    }
    this.rows = rows;
  }

  private changeRule(action: string, index: number): void {
    try {
      let lines = splitDesktopRules(this.pages.join(''));
      if (action === 'edit') {
        const parsed = parseDesktopEditableRule(lines[index]);
        if (!parsed) {
          showClashToast(this.getUIContext(), I18n.t('config_editor_rule_advanced_hint'));
          return;
        }
        this.kind = parsed.type;
        this.target = parsed.target;
        this.match = parsed.value;
        this.index = index;
        this.scroller.scrollEdge(Edge.Top);
        return;
      }
      if (action === 'write') {
        const rule = buildDesktopRule(this.kind, this.match, this.target, this.targets);
        lines = replaceDesktopRule(lines, index, rule);
      } else if (action === 'delete') {
        lines.splice(index, 1);
      } else {
        const delta = action === 'up' ? -1 : 1;
        if (index + delta < 0 || index + delta >= lines.length) return;
        lines = moveDesktopRule(lines, index, delta);
      }
      this.setText(lines.join('\n'));
      this.resetForm();
      this.listRules();
    } catch (e) {
      showClashToast(this.getUIContext(), I18n.t(classifyProfileEditErrorKey(e as Error) || 'config_editor_err_rule_invalid'));
    }
  }

  @Builder private pager(current: number, total: number, readOnly: boolean) {
    if (total > 1) {
      Row({ space: 6 }) {
        Button($r('app.string.config_editor_page_prev')).layoutWeight(1).height(44).enabled(current > 0)
          .onClick(() => { if (readOnly) this.outputPage--; else this.turn(current - 1); })
        Text(String(current + 1) + ' / ' + total).fontSize(13)
        Button($r('app.string.config_editor_page_next')).layoutWeight(1).height(44).enabled(current + 1 < total)
          .onClick(() => { if (readOnly) this.outputPage++; else this.turn(current + 1); })
      }.width('100%')
    }
  }

  @Builder private editor() {
    if (this.count > 1) {
      Row({ space: 6 }) {
        TextInput({ text: this.search, placeholder: $r('app.string.config_editor_search_placeholder') })
          .layoutWeight(1).onChange((value: string) => { this.search = value; })
        Button($r('app.string.config_editor_search_action')).height(44).onClick(() => this.find())
      }
      this.pager(this.page, this.count, false)
    }
    if (this.remote()) {
      Text(this.fragment).width('100%').fontFamily('monospace').fontSize(13).copyOption(CopyOptions.LocalDevice)
    } else {
      TextArea({ text: this.fragment, placeholder: $r('app.string.config_editor_yaml_placeholder') })
        .fontFamily('monospace').fontSize(14).height(320).width('100%')
        .onChange((value: string) => {
          this.status = '';
          if (value.length > 32768) {
            const parts = editorPages(value);
            this.pages = this.pages.slice(0, this.page).concat(parts, this.pages.slice(this.page + 1));
            this.count = this.pages.length;
            this.turn(this.page);
          } else {
            this.fragment = value;
            this.pages[this.page] = value;
          }
        })
    }
  }

  @Builder private ruleForm() {
    Select(DESKTOP_RULE_TYPES.map((value: string): SelectOption => ({ value: value })))
      .value(this.kind).width('100%').height(44).accessibilityText($r('app.string.config_editor_rule_type'))
      .onSelect((i: number) => { this.kind = DESKTOP_RULE_TYPES[i]; })
    if (this.kind !== 'MATCH') {
      TextInput({ text: this.match, placeholder: $r('app.string.config_editor_rule_value_placeholder') })
        .onChange((value: string) => { this.match = value; })
    }
    Select(this.targets.map((value: string): SelectOption => ({ value: value })))
      .value(this.target).width('100%').height(44).accessibilityText($r('app.string.config_editor_rule_target'))
      .onSelect((i: number) => { this.target = this.targets[i]; })
    Row({ space: 6 }) {
      Button(this.index < 0 ? $r('app.string.config_editor_rule_add') : $r('app.string.config_editor_rule_update'))
        .height(44).layoutWeight(1).onClick(() => this.changeRule('write', this.index))
      if (this.index >= 0 || this.match.length > 0) {
        Button($r('app.string.common_cancel')).height(44).onClick(() => this.resetForm())
      }
    }
    TextInput({ text: this.filter, placeholder: $r('app.string.config_editor_rule_filter_placeholder') })
      .onChange((value: string) => { this.filter = value; this.listRules(); })
    ForEach(this.rows, (row: RuleRow) => {
      Column({ space: 4 }) {
        Text(String(row.index + 1) + '. ' + row.text).width('100%').maxLines(3).fontSize(14)
        Row() {
          Button($r('app.string.config_edit')).layoutWeight(1).height(44).buttonStyle(ButtonStyleMode.TEXTUAL)
            .onClick(() => this.changeRule('edit', row.index))
          Button('↑').accessibilityText($r('app.string.config_editor_rule_move_up')).width(44).height(44)
            .buttonStyle(ButtonStyleMode.TEXTUAL).onClick(() => this.changeRule('up', row.index))
          Button('↓').accessibilityText($r('app.string.config_editor_rule_move_down')).width(44).height(44)
            .buttonStyle(ButtonStyleMode.TEXTUAL).onClick(() => this.changeRule('down', row.index))
          Button($r('app.string.config_delete')).layoutWeight(1).height(44).buttonStyle(ButtonStyleMode.TEXTUAL)
            .onClick(() => this.changeRule('delete', row.index))
        }
      }.padding(8).backgroundColor($r('sys.color.comp_background_primary')).borderRadius(12)
    }, (row: RuleRow) => String(row.index) + ':' + row.text)
  }

  @Builder private action(label: Resource, action: string) {
    Button(label).width('100%').height(44).buttonStyle(ButtonStyleMode.NORMAL)
      .onClick(() => { void this.run(action); })
  }

  @Builder private content() {
    if (this.profile && this.mode !== 'new') {
      Text(this.profile.name).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).fontWeight(FontWeight.Medium)
    }
    if (this.mode === 'preview' || this.review) {
      if (this.review) {
        Text($r('app.string.config_editor_validate_ok')).fontSize(14)
        Text($r('app.string.config_editor_diff_title')).fontWeight(FontWeight.Medium)
        if (this.mode === 'rules' && this.inherit) { Text($r('app.string.config_editor_rules_inherit')) }
      } else {
        Text($r('app.string.config_editor_preview_note')).fontSize(14)
        this.action($r('app.string.config_editor_preview_tab_prepared'), 'prepared')
        this.action($r('app.string.config_editor_preview_tab_diff'), 'diff')
        this.action($r('app.string.config_editor_preview_tab_applied'), 'applied')
      }
      this.pager(this.outputPage, this.output.length, true)
      Text(this.output[this.outputPage]).fontSize(13).fontFamily('monospace').width('100%').copyOption(CopyOptions.LocalDevice)
    } else if (this.mode === 'params') {
      Text($r('app.string.config_editor_params_hint')).fontSize(14)
      ProfileParameterFields({ parameterLog: $logLevel, parameterDelay: $delay, lang: '',
        colors: palette(this.context.config.colorMode === 0), fieldFontSize: 15, editable: !this.busy })
      Button($r('app.string.config_editor_param_reset')).height(44).buttonStyle(ButtonStyleMode.TEXTUAL)
        .onClick(() => { this.logLevel = ''; this.delay = ''; })
    } else if (this.remote()) {
      Text($r('app.string.config_editor_yaml_view_subtitle')).fontSize(14)
      this.action(this.revealed ? $r('app.string.config_editor_hide_sensitive') : $r('app.string.config_editor_reveal_sensitive'), 'reveal')
      this.action($r('app.string.config_editor_yaml_copy_action'), 'copy')
      this.editor()
    } else {
      if (this.mode === 'rules') {
        Text(this.profile?.desktopRuleOverride === undefined ? I18n.t('config_editor_rules_inherit') :
          I18n.t('config_editor_rules_count', this.profile?.desktopRuleOverride?.length ?? 0)).fontWeight(FontWeight.Medium)
        Text($r('app.string.config_editor_rules_hint')).fontSize(14)
        Row() {
          Text($r('app.string.config_editor_rule_inherit_action')).layoutWeight(1)
          Toggle({ type: ToggleType.Switch, isOn: this.inherit }).onChange((value: boolean) => { this.inherit = value; })
        }.height(44)
        if (!this.inherit) {
          Button(this.structured ? $r('app.string.config_editor_rules_mode_text') : $r('app.string.config_editor_rules_mode_structured'))
            .width('100%').height(44).buttonStyle(ButtonStyleMode.NORMAL).onClick(() => {
              this.structured = !this.structured;
              this.resetForm();
              if (this.structured) this.listRules();
            })
          if (this.structured) { this.ruleForm() } else { this.editor() }
        }
      } else {
        Text($r('app.string.config_editor_yaml_warning')).fontSize(14)
        TextInput({ text: this.title, placeholder: $r('app.string.config_name_placeholder') }).maxLength(80)
          .onChange((value: string) => { this.title = value; })
        this.editor()
      }
      if (!this.inherit) {
        this.action($r('app.string.config_editor_save_draft'), 'draft')
        this.action($r('app.string.config_editor_discard_draft'), 'discard')
      }
    }
  }

  build() {
    NavDestination() {
      Column({ space: 8 }) {
        if (this.busy) { LoadingProgress().width(32).height(32) }
        if (this.status.length > 0) { Text(this.status).fontSize(14).padding(8) }
        Scroll(this.scroller) {
          Column({ space: 12 }) {
            if (this.ready) { this.content() }
          }.width('100%').padding(12).enabled(!this.busy)
        }.layoutWeight(1).width('100%').align(Alignment.Top)
        if (this.ready && !this.remote() && this.mode !== 'preview') {
          if (this.review) {
            Row({ space: 8 }) {
              Button($r('app.string.config_edit')).buttonStyle(ButtonStyleMode.NORMAL).height(46)
                .enabled(!this.busy).onClick(() => { this.back(); })
              Button(this.mode === 'rules' || this.mode === 'params' ? $r('app.string.config_editor_rule_apply') :
                $r('app.string.common_save')).height(46).layoutWeight(1).enabled(!this.busy)
                .onClick(() => { void this.run('save'); })
            }.padding(12)
          } else {
            Button($r('app.string.config_editor_preview_diff')).width('92%').height(46).enabled(!this.busy)
              .onClick(() => { void this.run('check'); })
          }
        }
      }.width('100%').height('100%').constraintSize({ maxWidth: 720 }).padding({ bottom: 12 })
    }.title(this.mode === 'new' ? $r('app.string.config_editor_yaml_new_title') :
      this.mode === 'rules' ? $r('app.string.config_editor_rules_title') :
      this.mode === 'params' ? $r('app.string.config_editor_params_title') :
      this.mode === 'preview' ? $r('app.string.config_editor_preview_title') : $r('app.string.config_editor_section_title'))
    .backgroundColor($r('sys.color.background_secondary')).onBackPressed(() => this.back())
  }
}
