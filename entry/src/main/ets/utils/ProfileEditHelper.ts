import { desktopConfigDiff, redactDesktopConfig } from './DesktopConfigPreview';

/** 保留原始换行符。页边界固定，编辑时只替换当前片段，校验时才拼接。 */
export const PAGE_CHARS: number = 16384;

export function editorPages(text: string): string[] {
  const pages: string[] = [];
  let start = 0;
  let newline = text.indexOf('\n');
  while (start < text.length) {
    const limit = Math.min(text.length, start + PAGE_CHARS);
    let end = start;
    for (let i = 0; i < 200 && end < limit; i++) {
      if (newline < 0 || newline >= limit) {
        if (end === start) end = limit;
        break;
      }
      end = newline + 1;
      newline = text.indexOf('\n', end);
    }
    if (end < text.length && /[\uD800-\uDBFF\r]/.test(text.charAt(end - 1)) && end === limit) end--;
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages.length > 0 ? pages : [''];
}

export function ruleTargets(root: Record<string, Object | undefined>): string[] {
  const targets = new Set<string>(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS']);
  for (const key of ['proxies', 'proxy-groups']) {
    const entries = root[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries as Record<string, Object | undefined>[]) {
      const name = entry?.['name'];
      if (typeof name === 'string' && name.length > 0) targets.add(name);
    }
  }
  return Array.from(targets);
}

export function safeConfigDiff(before: Record<string, Object | undefined>,
  after: Record<string, Object | undefined>): string {
  // 大列表按位置比较，避免末尾的单条修改被未变的前几万条挤出预览。
  const left = redactDesktopConfig(before) as Record<string, Object | undefined>;
  const right = redactDesktopConfig(after) as Record<string, Object | undefined>;
  const details: string[] = [];
  for (const key of ['rules', 'proxies', 'proxy-groups']) {
    const a = left[key];
    const b = right[key];
    if (!Array.isArray(a) || !Array.isArray(b) || Math.max(a.length, b.length) < 100) continue;
    const oldRows = a as Object[];
    const newRows = b as Object[];
    let changed = 0;
    for (let i = 0; i < Math.max(oldRows.length, newRows.length); i++) {
      const oldValue = JSON.stringify(oldRows[i]);
      const newValue = JSON.stringify(newRows[i]);
      if (oldValue === newValue) continue;
      if (changed === 0) details.push('[' + key + '] ' + oldRows.length + ' → ' + newRows.length);
      if (++changed > 200) { details.push('…'); break; }
      details.push('#' + (i + 1) + '\n- ' + (oldValue ?? '').slice(0, 1024) + '\n+ ' + (newValue ?? '').slice(0, 1024));
    }
    left[key] = undefined;
    right[key] = undefined;
  }
  const diff = desktopConfigDiff(left, right);
  if (!details.length) return diff;
  if (diff !== '(no visible differences)') details.unshift(diff);
  return details.join('\n');
}

/** 将稳定错误码归一为安全的 i18n key，不向界面暴露原始节点凭据或订阅地址。 */
export function classifyProfileEditErrorKey(error: Object | null | undefined): string {
  let raw = '';
  if (error !== null && error !== undefined) {
    try {
      const msg = (error as Error).message;
      raw = typeof msg === 'string' ? msg : String(error);
    } catch (_) {
      raw = '';
    }
  }
  if (raw.indexOf('DESKTOP_DRAFT_CONFLICT') >= 0) return 'config_editor_err_conflict';
  if (raw.indexOf('DESKTOP_YAML_CORE_INVALID') >= 0) return 'config_editor_err_core_invalid';
  if (raw.indexOf('DESKTOP_PROFILE_NAME_INVALID') >= 0) return 'config_editor_err_name_invalid';
  if (raw.indexOf('DESKTOP_LOCAL_PROFILE_REQUIRED') >= 0) return 'config_editor_err_local_only';
  if (raw.indexOf('DESKTOP_RULE_PROFILE_UNAVAILABLE') >= 0) return 'config_editor_err_profile_unavailable';
  if (raw.indexOf('DESKTOP_LOCAL_ROLLBACK_FAILED') >= 0 ||
    raw.indexOf('DESKTOP_RULE_ROLLBACK_FAILED') >= 0 ||
    raw.indexOf('DESKTOP_CONFIG_ROLLBACK_FAILED') >= 0) return 'config_editor_err_rollback_failed';
  if (raw.indexOf('DESKTOP_RULE_TARGET_INVALID') >= 0) return 'config_editor_err_rule_target';
  if (raw.indexOf('DESKTOP_RULE_VALUE_INVALID') >= 0) return 'config_editor_err_rule_value';
  if (raw.indexOf('DESKTOP_RULE_PORT_INVALID') >= 0) return 'config_editor_err_rule_port';
  if (raw.indexOf('DESKTOP_RULE_DUPLICATE') >= 0) return 'config_editor_err_rule_duplicate';
  if (raw.indexOf('DESKTOP_RULE_LIMIT') >= 0) return 'config_editor_err_rule_limit';
  if (raw.indexOf('DESKTOP_RULE_OVERRIDE_INVALID') >= 0) return 'config_editor_err_rule_invalid';
  if (raw.indexOf('DESKTOP_CONFIG_OVERRIDE_INVALID') >= 0) return 'config_editor_err_param_invalid';
  if (raw.indexOf('DESKTOP_PREVIEW_TOO_LARGE') >= 0) return 'config_editor_err_preview_too_large';
  if (raw.indexOf('DESKTOP_DRAFT_TOO_LARGE') >= 0 || raw.indexOf('profile_repo_too_large') >= 0) return 'config_editor_err_too_large';
  if (raw.indexOf('PROVIDER_FILE_PATH_UNSAFE') >= 0) return 'config_editor_err_provider_path';
  if (raw.indexOf('backup_requires_offline') >= 0) return 'config_editor_err_requires_offline';
  if (raw.indexOf('subscription_operation_busy') >= 0) return 'subscription_operation_busy';
  return '';
}
