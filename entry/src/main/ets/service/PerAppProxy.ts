/** 系统 VPN 按包名分流，权限和兼容性见 docs/per-app-vpn.md。 */
export type PerAppProxyMode = 'all' | 'bypass' | 'allow';

export interface PerAppProxyConfig {
  mode: PerAppProxyMode;
  bundles: string[];
}

export interface PerAppPresetEntry {
  bundleName: string;
  zh: string;
  en: string;
}

export interface PerAppVpnConfigTarget {
  trustedApplications?: Array<string>;
  blockedApplications?: Array<string>;
}

export interface PerAppBundleParseResult {
  valid: string[];
  invalid: string[];
}

/** API 23+ HarmonyOS VpnConfig 单列表包名上限（API 23 之前为 64）。 */
export const PER_APP_MAX_BUNDLES: number = 256;
/** HarmonyOS bundleName 规范：长度 7–128，至少两段，以字母开头。 */
export const PER_APP_MIN_BUNDLE_LENGTH: number = 7;
export const PER_APP_MAX_BUNDLE_LENGTH: number = 128;
export const PER_APP_STORE_FILE: string = 'per_app_proxy.json';

const BUNDLE_NAME_PATTERN: RegExp = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;

/** 常用 HarmonyOS NEXT 原生应用包名目录，方便在无系统应用列表权限时一键勾选。 */
export const COMMON_HARMONY_APPS: PerAppPresetEntry[] = [
  { bundleName: 'com.tencent.wechat', zh: '微信', en: 'WeChat' },
  { bundleName: 'com.tencent.mqq', zh: 'QQ', en: 'QQ' },
  { bundleName: 'com.alipay.mobile.client', zh: '支付宝', en: 'Alipay' },
  { bundleName: 'com.taobao.taobao4hmos', zh: '淘宝', en: 'Taobao' },
  { bundleName: 'com.jd.hm.mall', zh: '京东', en: 'JD.com' },
  { bundleName: 'com.sankuai.hmeituan', zh: '美团', en: 'Meituan' },
  { bundleName: 'com.amap.hmapp', zh: '高德地图', en: 'Amap' },
  { bundleName: 'com.ss.hm.ugc.aweme', zh: '抖音', en: 'Douyin' },
  { bundleName: 'com.xingin.xhs_hos', zh: '小红书', en: 'Xiaohongshu' },
  { bundleName: 'com.tencent.videohm', zh: '腾讯视频', en: 'Tencent Video' },
  { bundleName: 'com.tencent.mtthm', zh: 'QQ 浏览器', en: 'QQ Browser' },
  { bundleName: 'cn.wps.mobileoffice.hap', zh: 'WPS 移动版', en: 'WPS Office' },
  { bundleName: 'com.baidu.netdisk.hmos', zh: '百度网盘', en: 'Baidu Netdisk' }
];

export function defaultPerAppProxyConfig(): PerAppProxyConfig {
  return { mode: 'all', bundles: [] };
}

export function isValidPerAppMode(value: Object | undefined | null): boolean {
  return value === 'all' || value === 'bypass' || value === 'allow';
}

export function isValidBundleName(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed: string = raw.trim();
  if (trimmed.length < PER_APP_MIN_BUNDLE_LENGTH || trimmed.length > PER_APP_MAX_BUNDLE_LENGTH) {
    return false;
  }
  return BUNDLE_NAME_PATTERN.test(trimmed);
}

/** 去重、校验并截断至 256 个合法包名，保持原顺序。 */
export function sanitizeBundleList(input: Object | undefined | null): string[] {
  if (!Array.isArray(input)) return [];
  const items: Object[] = input as Object[];
  const result: string[] = [];
  const seen: Set<string> = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const raw: Object = items[i];
    if (typeof raw !== 'string') continue;
    const trimmed: string = (raw as string).trim();
    if (!isValidBundleName(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= PER_APP_MAX_BUNDLES) break;
  }
  return result;
}

/** 解析用户输入的一行或多行包名（支持换行、逗号、分号、空格分隔）。 */
export function parseBundleInput(raw: string): PerAppBundleParseResult {
  const valid: string[] = [];
  const invalid: string[] = [];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { valid, invalid };
  }
  const seenValid: Set<string> = new Set<string>();
  const seenInvalid: Set<string> = new Set<string>();
  const tokens: string[] = raw.split(/[\s,;，；]+/);
  for (let i = 0; i < tokens.length; i++) {
    const token: string = tokens[i].trim();
    if (token.length === 0) continue;
    if (isValidBundleName(token)) {
      if (!seenValid.has(token)) {
        seenValid.add(token);
        valid.push(token);
      }
    } else if (!seenInvalid.has(token)) {
      seenInvalid.add(token);
      invalid.push(token);
    }
  }
  return { valid, invalid };
}

/** 从持久化 JSON 恢复配置；任何非法或损坏内容安全回落。 */
export function normalizePerAppProxyConfig(raw: Object | undefined | null): PerAppProxyConfig {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaultPerAppProxyConfig();
  }
  const record = raw as Record<string, Object | undefined>;
  const rawMode = record['mode'];
  const mode: PerAppProxyMode = isValidPerAppMode(rawMode) ? rawMode as PerAppProxyMode : 'all';
  const bundles: string[] = sanitizeBundleList(record['bundles']);
  return { mode, bundles };
}

/**
 * 校验用户即将保存的分应用代理配置。
 * - 两种过滤模式至少需要 1 个合法包名，避免下发空 trustedApplications 导致歧义或系统报错；
 * - 包名数量不能超过 API 23+ 上限 256。
 * 返回空字符串表示合法，否则返回稳定错误码。
 */
export function validatePerAppProxyForSave(config: PerAppProxyConfig): string {
  if (!isValidPerAppMode(config.mode)) return 'PER_APP_MODE_INVALID';
  if (!Array.isArray(config.bundles)) return 'PER_APP_BUNDLES_INVALID';
  if (config.bundles.length > PER_APP_MAX_BUNDLES) return 'PER_APP_TOO_MANY_BUNDLES';
  for (let i = 0; i < config.bundles.length; i++) {
    if (!isValidBundleName(config.bundles[i])) return 'PER_APP_BUNDLE_INVALID';
  }
  if (config.mode !== 'all' && config.bundles.length === 0) {
    return 'PER_APP_EMPTY';
  }
  return '';
}

/**
 * 计算要写入 vpnExtension.VpnConfig 的互斥过滤字段。
 * 严格保证：
 * - mode === 'all' 或有效列表为空时，不设置任何过滤数组；
 * - mode === 'bypass' 仅设置 blockedApplications；
 * - mode === 'allow' 仅设置 trustedApplications；
 * - 绝不同时设置 trustedApplications 与 blockedApplications。
 */
export function resolveVpnAppFilter(config: PerAppProxyConfig | undefined | null): PerAppVpnConfigTarget {
  if (config === undefined || config === null) {
    return {};
  }
  const normalized: PerAppProxyConfig = normalizePerAppProxyConfig(config as Object);
  if (normalized.mode === 'all' || normalized.bundles.length === 0) {
    return {};
  }
  if (normalized.mode === 'bypass') {
    return { blockedApplications: normalized.bundles.slice() };
  }
  return { trustedApplications: normalized.bundles.slice() };
}

/** 将分应用代理策略应用到系统 VpnConfig；先清空两端再按互斥规则写入。 */
export function applyPerAppToVpnConfig(target: PerAppVpnConfigTarget,
  config: PerAppProxyConfig | undefined | null): PerAppVpnConfigTarget {
  if (target.trustedApplications !== undefined) target.trustedApplications = undefined;
  if (target.blockedApplications !== undefined) target.blockedApplications = undefined;
  const filter: PerAppVpnConfigTarget = resolveVpnAppFilter(config);
  if (filter.trustedApplications !== undefined) {
    target.trustedApplications = filter.trustedApplications;
  } else if (filter.blockedApplications !== undefined) {
    target.blockedApplications = filter.blockedApplications;
  }
  return target;
}
