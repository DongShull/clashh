import { sanitizeSubscriptionConfig } from './ConfigSanitizer';
import { applyDesktopConfigOverride, validDesktopConfigOverride } from './DesktopConfigOverride';
import { desktopConfigDiff, redactDesktopConfig } from './DesktopConfigPreview';
import { applyDesktopRuleOverride, validDesktopRuleOverride } from './DesktopRuleOverride';

/** 配置正文读取/编辑硬上限，与 ProfileRepository 保持一致（10 MiB）。 */
export const YAML_MAX_FILE_BYTES: number = 10 * 1024 * 1024;
/** 移动端/平板端单次直接放进 TextArea 编辑的安全字符上限；超过后切换为分页片段编辑，防止卡顿。 */
export const YAML_INLINE_EDIT_MAX_CHARS: number = 128 * 1024;
/** 大文件分页查看/编辑时每页行数。 */
export const YAML_PAGE_LINES: number = 200;
/** 预览文本渲染字符上限，与 PC 端一致。 */
export const YAML_PREVIEW_MAX_CHARS: number = 200000;
/** 差异预览中单次最多展示的规则增删行。 */
export const RULE_DIFF_MAX_LINES: number = 200;

export interface YamlPageWindow {
  pageIndex: number;
  totalPages: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  content: string;
}

export interface YamlSearchMatch {
  lineNumber: number;
  pageIndex: number;
  preview: string;
}

export interface ParsedConfigSummary {
  topKeys: string[];
  topKeyCount: number;
  proxyCount: number;
  groupCount: number;
  ruleCount: number;
  ruleTargets: string[];
}

export interface RuleDiffResult {
  beforeCount: number;
  afterCount: number;
  addedCount: number;
  removedCount: number;
  changed: boolean;
  reorderedOnly: boolean;
  diffText: string;
}

export interface RuleOverrideDiffPreview {
  inheritsSource: boolean;
  summary: RuleDiffResult;
  topLevelDiff: string;
}

export interface ParameterOverrideDiffPreview {
  changed: boolean;
  diffText: string;
}

export function isLargeYaml(text: string): boolean {
  return text.length > YAML_INLINE_EDIT_MAX_CHARS;
}

export function truncatePreviewText(text: string, maxChars: number = YAML_PREVIEW_MAX_CHARS): string {
  const limit = maxChars > 0 ? maxChars : YAML_PREVIEW_MAX_CHARS;
  return text.length > limit ? text.slice(0, limit) + '\n…' : text;
}

/** 按行分页切片，保持 '\n' 无损拼接；大文件避免一次性渲染或编辑全部正文。 */
export function getYamlPage(text: string, pageIndex: number, pageSize: number = YAML_PAGE_LINES): YamlPageWindow {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : YAML_PAGE_LINES;
  const lines = text.split('\n');
  const totalLines = lines.length;
  const totalPages = Math.max(1, Math.ceil(totalLines / size));
  const safeIndex = Math.min(Math.max(0, Math.floor(pageIndex)), totalPages - 1);
  const start = safeIndex * size;
  const end = Math.min(totalLines, start + size);
  return {
    pageIndex: safeIndex,
    totalPages: totalPages,
    totalLines: totalLines,
    startLine: start + 1,
    endLine: end,
    content: lines.slice(start, end).join('\n')
  };
}

/** 将大文件某一页的编辑结果拼回完整文本；页码越界时抛错而非静默截断。 */
export function applyYamlPageEdit(fullText: string, pageIndex: number, editedPageText: string,
  pageSize: number = YAML_PAGE_LINES): string {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : YAML_PAGE_LINES;
  const lines = fullText.split('\n');
  const totalPages = Math.max(1, Math.ceil(lines.length / size));
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= totalPages) {
    throw new Error('YAML_PAGE_INDEX_INVALID');
  }
  const start = pageIndex * size;
  const end = Math.min(lines.length, start + size);
  const replacement = editedPageText.split('\n');
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  return before.concat(replacement, after).join('\n');
}

/** 在大文件内按关键词检索行号和所在页码，便于快速定位 rules/proxies 等区段。 */
export function searchYamlLines(text: string, query: string, pageSize: number = YAML_PAGE_LINES,
  limit: number = 50): YamlSearchMatch[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : YAML_PAGE_LINES;
  const maxItems = Number.isInteger(limit) && limit > 0 ? limit : 50;
  const lines = text.split('\n');
  const matches: YamlSearchMatch[] = [];
  for (let i = 0; i < lines.length && matches.length < maxItems; i++) {
    if (lines[i].toLowerCase().indexOf(needle) >= 0) {
      const trimmed = lines[i].trim();
      matches.push({
        lineNumber: i + 1,
        pageIndex: Math.floor(i / size),
        preview: trimmed.length > 120 ? trimmed.slice(0, 120) + '…' : trimmed
      });
    }
  }
  return matches;
}

/** 提取已解析配置的基础摘要与合法策略目标列表（与 PC 端规则编辑器一致）。 */
export function summarizeParsedConfig(root: Record<string, Object | undefined>): ParsedConfigSummary {
  const topKeys = Object.keys(root).sort();
  const proxiesVal = root['proxies'];
  const groupsVal = root['proxy-groups'];
  const rulesVal = root['rules'];
  const proxyCount = Array.isArray(proxiesVal) ? (proxiesVal as Object[]).length : 0;
  const groupCount = Array.isArray(groupsVal) ? (groupsVal as Object[]).length : 0;
  const ruleCount = Array.isArray(rulesVal) ? (rulesVal as Object[]).length : 0;
  const targets: string[] = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'];
  const sections: (Object | undefined)[] = [proxiesVal, groupsVal];
  for (const section of sections) {
    if (!Array.isArray(section)) continue;
    for (const entry of section as Object[]) {
      if (entry === null || entry === undefined || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const name = (entry as Record<string, Object | undefined>)['name'];
      if (typeof name === 'string' && name.length > 0 && targets.indexOf(name) < 0) {
        targets.push(name);
      }
    }
  }
  return {
    topKeys: topKeys,
    topKeyCount: topKeys.length,
    proxyCount: proxyCount,
    groupCount: groupCount,
    ruleCount: ruleCount,
    ruleTargets: targets
  };
}

/** 深拷贝解析后的配置根对象，避免预览/差异计算污染原始对象。 */
export function cloneConfigRoot(root: Record<string, Object | undefined>): Record<string, Object | undefined> {
  return JSON.parse(JSON.stringify(root)) as Record<string, Object | undefined>;
}

/**
 * 构造本地待生效配置副本（按真实加载顺序：参数覆写 -> 规则覆写 -> 安全策略清洗）。
 * 不修改入参对象，用于保存前校验预览或大文件本地差异兜底。
 */
export function buildEffectiveCandidateConfig(
  sourceRoot: Record<string, Object | undefined>,
  rulesOverride: string[] | undefined,
  configOverride: Record<string, Object | undefined> | undefined,
  mixedPort: number,
  profileId: string = ''
): Record<string, Object | undefined> {
  if (!validDesktopConfigOverride(configOverride)) throw new Error('DESKTOP_CONFIG_OVERRIDE_INVALID');
  if (!validDesktopRuleOverride(rulesOverride)) throw new Error('DESKTOP_RULE_OVERRIDE_INVALID');
  const candidate = cloneConfigRoot(sourceRoot);
  applyDesktopConfigOverride(candidate, configOverride);
  applyDesktopRuleOverride(candidate, rulesOverride);
  sanitizeSubscriptionConfig(candidate, mixedPort, profileId);
  return candidate;
}

/** 生成本地 YAML 编辑保存前的顶层差异（默认脱敏，不泄露节点凭据和 URL）。 */
export function buildYamlSaveDiff(
  baselineRoot: Record<string, Object | undefined>,
  candidateRoot: Record<string, Object | undefined>,
  reveal: boolean = false
): string {
  const left = reveal ? baselineRoot : redactDesktopConfig(baselineRoot) as Record<string, Object | undefined>;
  const right = reveal ? candidateRoot : redactDesktopConfig(candidateRoot) as Record<string, Object | undefined>;
  return desktopConfigDiff(left, right);
}

/** 计算规则列表的逐项差异摘要（新增、删除、重排），并限制输出行数防止大规则集卡顿。 */
export function buildRuleLineDiff(beforeRules: string[], afterRules: string[],
  maxLines: number = RULE_DIFF_MAX_LINES): RuleDiffResult {
  const beforeCounts: Map<string, number> = new Map<string, number>();
  const afterCounts: Map<string, number> = new Map<string, number>();
  for (const line of beforeRules) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  for (const line of afterRules) afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);

  const removed: string[] = [];
  const remainingAfter: Map<string, number> = new Map<string, number>(afterCounts);
  for (const line of beforeRules) {
    const left = remainingAfter.get(line) ?? 0;
    if (left > 0) remainingAfter.set(line, left - 1);
    else removed.push(line);
  }

  const added: string[] = [];
  const remainingBefore: Map<string, number> = new Map<string, number>(beforeCounts);
  for (const line of afterRules) {
    const left = remainingBefore.get(line) ?? 0;
    if (left > 0) remainingBefore.set(line, left - 1);
    else added.push(line);
  }

  let exactSame = beforeRules.length === afterRules.length;
  if (exactSame) {
    for (let i = 0; i < beforeRules.length; i++) {
      if (beforeRules[i] !== afterRules[i]) { exactSame = false; break; }
    }
  }
  const reorderedOnly = !exactSame && removed.length === 0 && added.length === 0;
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : RULE_DIFF_MAX_LINES;
  const lines: string[] = [];
  if (exactSame) {
    return {
      beforeCount: beforeRules.length,
      afterCount: afterRules.length,
      addedCount: 0,
      removedCount: 0,
      changed: false,
      reorderedOnly: false,
      diffText: '(no visible differences)'
    };
  }
  if (reorderedOnly) {
    for (let i = 0; i < afterRules.length && lines.length < limit; i++) {
      if (beforeRules[i] !== afterRules[i]) {
        lines.push('~ #' + (i + 1).toString() + ' ' + beforeRules[i] + ' -> ' + afterRules[i]);
      }
    }
  } else {
    for (let i = 0; i < removed.length && lines.length < limit; i++) {
      lines.push('- ' + removed[i]);
    }
    for (let i = 0; i < added.length && lines.length < limit; i++) {
      lines.push('+ ' + added[i]);
    }
  }
  const totalChanges = reorderedOnly ? lines.length : (removed.length + added.length);
  if (totalChanges > limit) {
    lines.push('… (' + (totalChanges - limit).toString() + ' more)');
  }
  return {
    beforeCount: beforeRules.length,
    afterCount: afterRules.length,
    addedCount: added.length,
    removedCount: removed.length,
    changed: true,
    reorderedOnly: reorderedOnly,
    diffText: lines.join('\n')
  };
}

function extractStringRules(root: Record<string, Object | undefined>): string[] {
  const raw = root['rules'];
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const item of raw as Object[]) {
    if (typeof item === 'string') result.push(item);
    else if (typeof item === 'number' || typeof item === 'boolean') result.push(String(item));
  }
  return result;
}

/** 构造规则覆写保存前差异预览（先校验规则合法性，再生成脱敏差异）。 */
export function buildRuleOverrideDiff(
  sourceRoot: Record<string, Object | undefined>,
  currentRules: string[] | undefined,
  candidateRules: string[] | undefined,
  currentConfigOverride: Record<string, Object | undefined> | undefined,
  reveal: boolean = false
): RuleOverrideDiffPreview {
  if (!validDesktopRuleOverride(candidateRules)) throw new Error('DESKTOP_RULE_OVERRIDE_INVALID');
  if (!validDesktopConfigOverride(currentConfigOverride)) throw new Error('DESKTOP_CONFIG_OVERRIDE_INVALID');
  const sourceRules = extractStringRules(sourceRoot);
  const beforeRules = currentRules !== undefined ? currentRules.slice() : sourceRules;
  const afterRules = candidateRules !== undefined ? candidateRules.slice() : sourceRules;
  const beforeObj = cloneConfigRoot(sourceRoot);
  const afterObj = cloneConfigRoot(sourceRoot);
  applyDesktopConfigOverride(beforeObj, currentConfigOverride);
  applyDesktopRuleOverride(beforeObj, currentRules);
  applyDesktopConfigOverride(afterObj, currentConfigOverride);
  applyDesktopRuleOverride(afterObj, candidateRules);
  return {
    inheritsSource: candidateRules === undefined,
    summary: buildRuleLineDiff(beforeRules, afterRules),
    topLevelDiff: buildYamlSaveDiff(beforeObj, afterObj, reveal)
  };
}

/** 构造独立参数覆写（log-level / unified-delay）保存前差异预览。 */
export function buildParameterOverrideDiff(
  sourceRoot: Record<string, Object | undefined>,
  currentOverride: Record<string, Object | undefined> | undefined,
  candidateOverride: Record<string, Object | undefined> | undefined,
  reveal: boolean = false
): ParameterOverrideDiffPreview {
  if (!validDesktopConfigOverride(candidateOverride)) throw new Error('DESKTOP_CONFIG_OVERRIDE_INVALID');
  const beforeObj = cloneConfigRoot(sourceRoot);
  const afterObj = cloneConfigRoot(sourceRoot);
  applyDesktopConfigOverride(beforeObj, currentOverride);
  applyDesktopConfigOverride(afterObj, candidateOverride);
  const diffText = buildYamlSaveDiff(beforeObj, afterObj, reveal);
  return {
    changed: diffText !== '(no visible differences)',
    diffText: diffText
  };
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
