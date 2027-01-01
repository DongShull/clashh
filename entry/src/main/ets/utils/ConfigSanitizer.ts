/**
 * 订阅只能决定代理与规则，不能决定宿主机的监听面。
 * 入站端口、隧道、认证与监听器字段全部清空；Go 侧 handleUpdateConfig 会做同样的兜底。
 */
export function sanitizeSubscriptionConfig(
  rawConfig: Record<string, Object | undefined>,
  mixedPort: number,
  profileId: string = ''
): void {
  rawConfig['allow-lan'] = false;
  rawConfig['bind-address'] = '127.0.0.1';
  // 空数组不是“不限制”：mihomo 的入站白名单在显式清空时会拒绝所有来源，
  // 连同一台设备上的本地客户端也会在握手前被断开。宿主只监听回环地址，
  // 这里显式仅放行 IPv4/IPv6 回环，不继承订阅的白名单，也不开放局域网来源。
  rawConfig['lan-allowed-ips'] = ['127.0.0.1/32', '::1/128'];
  rawConfig['lan-disallowed-ips'] = [];
  rawConfig['port'] = 0;
  rawConfig['socks-port'] = 0;
  rawConfig['redir-port'] = 0;
  rawConfig['tproxy-port'] = 0;
  rawConfig['listeners'] = undefined;
  rawConfig['tunnels'] = undefined;
  rawConfig['ss-config'] = '';
  rawConfig['vmess-config'] = '';
  rawConfig['tuic-server'] = undefined;
  rawConfig['authentication'] = [];
  rawConfig['skip-auth-prefixes'] = [];
  // 订阅不能启用额外的控制面或触发 external-ui 自动下载；这些键在运行时配置中必须不存在。
  // 仅作为 ArkTS 入口的补充防线；预编译内核是否启用这些字段不由本函数证明。
  const controlPlaneKeys: string[] = [
    'external-controller', 'external-controller-tls', 'external-controller-unix',
    'external-controller-pipe', 'external-controller-cors', 'external-controller-routing-mark',
    'external-controller-code', 'secret', 'external-ui', 'external-ui-url', 'external-ui-name'
  ];
  for (const key of controlPlaneKeys) {
    rawConfig[key] = undefined;
  }
  rawConfig['mixed-port'] = mixedPort >= 1024 && mixedPort <= 65535 ? mixedPort : 7890;
  // 供应商同样只能读取客户端选定的缓存位置或安全的相对本地文件，
  // 不能借 path 读取应用配置/账本或写穿 homeDir。
  const namespace: string = typeof profileId === 'string' && profileId.length > 0 ? profileId : '__default__';
  sanitizeProviderMap(rawConfig, 'proxy-providers', 'proxy', namespace);
  sanitizeProviderMap(rawConfig, 'rule-providers', 'rule', namespace);
}

const PROTECTED_PROVIDER_ROOTS: string[] = ['profiles', 'provider-cache', 'geo', '.cache', 'desktop-drafts'];
const PROTECTED_PROVIDER_FILES: string[] = [
  'vpn_session.json', 'per_app_proxy.json', 'per_app_proxy.json.tmp', 'traffic_sessions.json', 'traffic_session_anchor.json', 'traffic_monthly.json',
  'card_inverse_color.json', 'desktop_traffic_ledger.json', 'desktop_traffic_ledger.db',
  'desktop_traffic_ledger.db-wal', 'desktop_traffic_ledger.db-shm', 'desktop_traffic_ledger.db-journal',
  'clashh_desktop_language.mirror', 'profile-parsed.cache', 'profile-display.cache',
  'geoip.dat', 'geosite.dat', 'geoip.metadb', 'geoip.db', 'geosite.db', 'asn.mmdb', 'country.mmdb',
  'geolite2-asn.mmdb', 'geolite2-country.mmdb'
];

/** 向字节数组追加一个低 8 位有效的字节。 */
function appendUtf8Byte(bytes: number[], byte: number): void {
  bytes.push(byte & 0xff);
}

/**
 * 将 JS 字符串编码为 WTF-8 风格字节序列：合法代理对按 UTF-8 编码，
 * 未配对代理项保留自身 3 字节形式（而非折叠为 U+FFFD），避免不同名称哈希碰撞。
 */
function utf8Bytes(value: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    let code: number = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next: number = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) {
      appendUtf8Byte(bytes, code);
    } else if (code < 0x800) {
      appendUtf8Byte(bytes, 0xc0 | (code >> 6));
      appendUtf8Byte(bytes, 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      appendUtf8Byte(bytes, 0xe0 | (code >> 12));
      appendUtf8Byte(bytes, 0x80 | ((code >> 6) & 0x3f));
      appendUtf8Byte(bytes, 0x80 | (code & 0x3f));
    } else {
      appendUtf8Byte(bytes, 0xf0 | (code >> 18));
      appendUtf8Byte(bytes, 0x80 | ((code >> 12) & 0x3f));
      appendUtf8Byte(bytes, 0x80 | ((code >> 6) & 0x3f));
      appendUtf8Byte(bytes, 0x80 | (code & 0x3f));
    }
  }
  return bytes;
}

function avalanche32(value: number): number {
  let x: number = value >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function hex32(value: number): string {
  return ('00000000' + (value >>> 0).toString(16)).slice(-8);
}

/**
 * 纯 JS 的确定性 128 位混合摘要（4 条独立 32 位 FNV-1a/混合车道），
 * 不依赖 Node crypto 或 ArkTS 专有 API；输出固定 32 位小写十六进制，可直接作为路径单段。
 */
function stableHash(value: string): string {
  const bytes: number[] = utf8Bytes(value);
  let h1: number = 0x811c9dc5;
  let h2: number = 0x9e3779b9;
  let h3: number = 0x85ebca6b;
  let h4: number = 0xc2b2ae35;
  for (let i = 0; i < bytes.length; i++) {
    const b: number = bytes[i];
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (b + 0x9e), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ ((b + i) & 0xff), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ b, 0x27d4eb2d) >>> 0;
  }
  const length: number = bytes.length >>> 0;
  h1 = avalanche32(Math.imul(h1 ^ length, 0x01000193));
  h2 = avalanche32(Math.imul(h2 ^ length, 0x85ebca6b));
  h3 = avalanche32(Math.imul(h3 ^ length, 0xc2b2ae35));
  h4 = avalanche32(Math.imul(h4 ^ length, 0x27d4eb2d));
  return hex32(h1) + hex32(h2) + hex32(h3) + hex32(h4);
}

/**
 * HTTP provider 的缓存路径只由客户端输入决定，完全忽略订阅给出的 path：
 * provider-cache/<kind>/p-<namespace hash>/n-<name hash>/<url hash>.yaml
 * 每段均为有界安全字符；profileId 为空时以 __default__ 隔离旧调用。
 */
function buildProviderCachePath(kind: string, namespace: string, providerName: string, urlText: string): string {
  const namespaceSegment: string = 'p-' + stableHash('namespace\u0000' + namespace);
  const nameSegment: string = 'n-' + stableHash('name\u0000' + providerName);
  const urlSegment: string = stableHash('url\u0000' + urlText);
  return 'provider-cache/' + kind + '/' + namespaceSegment + '/' + nameSegment + '/' + urlSegment + '.yaml';
}

function isProtectedProviderSegment(segmentLower: string): boolean {
  if (PROTECTED_PROVIDER_ROOTS.indexOf(segmentLower) >= 0) return true;
  if (segmentLower === 'config.yaml' || segmentLower.startsWith('config.yaml.')) return true;
  if (segmentLower.startsWith('cache.db')) return true;
  return PROTECTED_PROVIDER_FILES.indexOf(segmentLower) >= 0;
}

/**
 * file provider 只允许 homeDir 下的普通相对文件；不解析符号链接（由 Go 内核侧再校验）。
 * 只做校验不改写：合法路径（含 ./fixture.yaml、sub/a.yaml）原样保留。
 */
function isSafeLocalProviderPath(path: string): boolean {
  if (path.length === 0 || path.length > 4096) return false;
  for (let i = 0; i < path.length; i++) {
    const code: number = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (path.indexOf('\\') >= 0) return false;
  if (path.charAt(0) === '/') return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  const rawSegments: string[] = path.split('/');
  const normalized: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const segment: string = rawSegments[i];
    if (segment.length === 0) return false;
    if (segment === '.') {
      if (i === rawSegments.length - 1) return false;
      continue;
    }
    if (segment === '..') return false;
    normalized.push(segment);
  }
  if (normalized.length === 0) return false;
  const firstLower: string = normalized[0].toLowerCase();
  return !isProtectedProviderSegment(firstLower);
}

function sanitizeProviderMap(
  rawConfig: Record<string, Object | undefined>,
  providersKey: string,
  kind: string,
  namespace: string
): void {
  if (Object.keys(rawConfig).indexOf(providersKey) < 0) return;
  const rawProviders: Object | undefined = rawConfig[providersKey];
  if (rawProviders === undefined || rawProviders === null) return;
  if (typeof rawProviders !== 'object' || Array.isArray(rawProviders)) return;
  const providers: Record<string, Object | undefined> = rawProviders as Record<string, Object | undefined>;
  const names: string[] = Object.keys(providers);
  for (const name of names) {
    const rawProvider: Object | undefined = providers[name];
    if (rawProvider === undefined || rawProvider === null) continue;
    if (typeof rawProvider !== 'object' || Array.isArray(rawProvider)) continue;
    const provider: Record<string, Object | undefined> = rawProvider as Record<string, Object | undefined>;
    const rawTypeValue: Object | undefined = provider['type'];
    const rawType: string = typeof rawTypeValue === 'string' ? rawTypeValue : '';
    if (rawType.length === 0) continue;
    if (rawType === 'http') {
      const rawUrl: Object | undefined = provider['url'];
      const urlText: string = typeof rawUrl === 'string' ? rawUrl : '';
      provider['path'] = buildProviderCachePath(kind, namespace, name, urlText);
    } else if (rawType === 'file') {
      const rawPath: Object | undefined = provider['path'];
      // 非字符串 path 交给内核报错；合法相对路径原样保留。
      if (typeof rawPath !== 'string') continue;
      if (!isSafeLocalProviderPath(rawPath)) throw new Error('PROVIDER_FILE_PATH_UNSAFE');
    }
  }
}
