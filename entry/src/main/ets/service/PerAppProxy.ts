/**
 * 分应用代理（Per-App VPN）策略模型、校验与 VpnConfig 映射。
 *
 * HarmonyOS 约束与机制：
 * - 普通三方应用无法免 ACL 枚举全机已安装应用（bundleManager.getInstalledBundleList 需
 *   API 26 2in1 企业权限 ENTERPRISE_GET_INSTALLED_BUNDLE_LIST；GET_INSTALLED_BUNDLE_LIST 仅限系统应用）；
 * - 系统 VPN 接口 @ohos.net.vpnExtension.VpnConfig 原生提供 trustedApplications / blockedApplications，
 *   接收应用包名（bundleName）数组，由系统 netmanager_ext 服务端内部完成包名到 UID 的映射并下发内核策略，
 *   无需三方应用自身获取 UID，也不需要额外系统/ACL 权限；
 * - API 23 起单列表上限 256 个包名，且 trustedApplications 与 blockedApplications 互斥，不能同时设置；
 * - 仅对系统 VPN / TUN 模式生效，且修改后需断开并重连 VPN 才能应用到新的 VpnConfig。
 */

export type PerAppProxyMode = 'all' | 'bypass' | 'allow';

export interface PerAppProxyConfig {
  mode: PerAppProxyMode;
  bundles: string[];
}

export interface PerAppPresetEntry {
  bundleName: string;
  zh: string;
  en: string;
  category: 'social' | 'finance' | 'media' | 'work' | 'system';
}

export interface PerAppVpnFilter {
  trustedApplications?: string[];
  blockedApplications?: string[];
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
  { bundleName: 'com.tencent.wechat', zh: '微信', en: 'WeChat', category: 'social' },
  { bundleName: 'com.tencent.mqq', zh: 'QQ', en: 'QQ', category: 'social' },
  { bundleName: 'com.xingin.xhs_hos', zh: '小红书', en: 'Xiaohongshu', category: 'social' },
  { bundleName: 'com.alipay.mobile.client', zh: '支付宝', en: 'Alipay', category: 'finance' },
  { bundleName: 'com.taobao.taobao4hmos', zh: '淘宝', en: 'Taobao', category: 'finance' },
  { bundleName: 'com.jd.hm.mall', zh: '京东', en: 'JD.com', category: 'finance' },
  { bundleName: 'com.sankuai.hmeituan', zh: '美团', en: 'Meituan', category: 'finance' },
  { bundleName: 'com.amap.hmapp', zh: '高德地图', en: 'Amap', category: 'finance' },
  { bundleName: 'com.ss.hm.ugc.aweme', zh: '抖音', en: 'Douyin', category: 'media' },
  { bundleName: 'yylx.danmaku.bili', zh: '哔哩哔哩', en: 'Bilibili', category: 'media' },
  { bundleName: 'com.netease.cloudmusic.hm', zh: '网易云音乐', en: 'NetEase Cloud Music', category: 'media' },
  { bundleName: 'com.dingtalk.hmos', zh: '钉钉', en: 'DingTalk', category: 'work' },
  { bundleName: 'com.ss.hm.lark', zh: '飞书', en: 'Feishu / Lark', category: 'work' },
  { bundleName: 'com.tencent.wework.hmos', zh: '企业微信', en: 'WeCom', category: 'work' },
  { bundleName: 'com.huawei.hmos.browser', zh: '华为浏览器', en: 'Huawei Browser', category: 'system' },
  { bundleName: 'com.huawei.hmsapp.appgallery', zh: '华为应用市场', en: 'AppGallery', category: 'system' }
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
 * - 仅代理（白名单）模式至少需要 1 个合法包名，避免下发空 trustedApplications 导致歧义或系统报错；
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
  if (config.mode === 'allow' && config.bundles.length === 0) {
    return 'PER_APP_ALLOW_EMPTY';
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
export function resolveVpnAppFilter(config: PerAppProxyConfig | undefined | null): PerAppVpnFilter {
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
  target.trustedApplications = undefined;
  target.blockedApplications = undefined;
  const filter: PerAppVpnFilter = resolveVpnAppFilter(config);
  if (filter.trustedApplications !== undefined) {
    target.trustedApplications = filter.trustedApplications;
  } else if (filter.blockedApplications !== undefined) {
    target.blockedApplications = filter.blockedApplications;
  }
  return target;
}

export function perAppPolicyEqual(a: PerAppProxyConfig, b: PerAppProxyConfig): boolean {
  if (a.mode !== b.mode || a.bundles.length !== b.bundles.length) return false;
  for (let i = 0; i < a.bundles.length; i++) {
    if (a.bundles[i] !== b.bundles[i]) return false;
  }
  return true;
}

export function findPresetByBundle(bundleName: string): PerAppPresetEntry | undefined {
  for (let i = 0; i < COMMON_HARMONY_APPS.length; i++) {
    if (COMMON_HARMONY_APPS[i].bundleName === bundleName) {
      return COMMON_HARMONY_APPS[i];
    }
  }
  return undefined;
}
