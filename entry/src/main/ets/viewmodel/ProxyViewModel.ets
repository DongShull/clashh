import { AiSnapshot } from '../service/AiProbe';
// ProxyViewModel：代理页 / 工具页数据模型
// 负责获取代理组、切换节点、延迟（测速，不是健康检查）以及请求记录/连接列表的状态归并。
//
// 本文件后半部分导出可直接本地单测的纯逻辑（parseChangeProxyResult、readDelayValue、
// readBatchDelayValues、batchHealthCheckTimeoutMs、DelayTestBook、resolveDelayDisplay、
// RequestHistoryStore、ConnectionListStore）。页面只做渲染与用户操作入口，避免把
// 分页/上限/错误保留/返回值解析等规则散落在 @Component 里而无法测试。

import { I18n, ClashClient, ConnectionInfo, RpcMethod, ProxyGroup, Proxy, isProxyGroup } from 'proxy_core';
import { common } from '@kit.AbilityKit';
import { ProfileRepository, ProfileStoreData, ProxySelectionIdentity } from '../service/ProfileRepository';
import { ensureCoreProfile } from '../service/CoreSession';
import { beginSelectionCommit, waitForPreviewReadLease, acquireProfileLeaseWait, ownsProfileLease, releaseProfileLease, beginDelayProbeUse, endDelayProbeUse } from '../service/ProfileOperationLease';
import { saveRuntimeMode } from '../service/RuntimeSettings';
import { standaloneGlobal } from './MainProxyPlan';
import { notifyProxyModeChanged } from '../service/ProxyModeEvents';

/** /proxies 响应结构 */
interface ProxiesResponse {
  profileCacheKey?: string;
  profileId?: string;
  configVersion?: string;
  configRevision?: number;
  runtimeToken?: string;
  ambiguousProxyNames?: string[];
  scopedProxies?: Record<string, Record<string, Proxy>>;
  proxies?: Record<string, Proxy>;
  mode?: string;
  matchTarget?: string;
}

const BUILTIN_EXIT_NAMES: string[] = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'PASS-RULE', 'COMPATIBLE'];
const BUILTIN_EXIT_TYPES: string[] = ['Direct', 'Reject', 'RejectDrop', 'Pass', 'PassRule', 'Compatible', 'Dns'];

function isBuiltinPolicyProxy(name: string, proxy: Proxy | undefined): boolean {
  if (BUILTIN_EXIT_NAMES.indexOf(name) >= 0) return true;
  if (proxy === undefined || proxy === null || typeof proxy.type !== 'string') return false;
  return BUILTIN_EXIT_TYPES.indexOf(proxy.type) >= 0;
}

/**
 * A runtime proxy snapshot is usable when it contains a real proxy group or a real leaf node,
 * or the legal minimal standalone GLOBAL containing only DIRECT. A GLOBAL containing only
 * built-in policy exits (DIRECT/REJECT/PASS/DNS...) is the degenerate fallback and must not
 * replace a previously valid snapshot. Hidden groups and provider-backed nodes remain real.
 */
export function isUsableProxySnapshot(groups: ProxyGroup[], proxies: Record<string, Proxy>): boolean {
  if (!Array.isArray(groups)) return false;
  const table: Record<string, Proxy> = proxies !== null && typeof proxies === 'object' ? proxies : {};
  let hasRealNonGlobalGroup = false;
  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.all)) continue;
    if (group.name !== 'GLOBAL' && group.all.length > 0) hasRealNonGlobalGroup = true;
    for (const member of group.all) {
      if (typeof member !== 'string' || member.length === 0) continue;
      if (!isBuiltinPolicyProxy(member, table[member])) return true;
    }
  }
  if (hasRealNonGlobalGroup) return true;
  // Real leaf proxies (including provider nodes, hidden/inner and special transport types)
  // can exist even when the kernel had to synthesize only GLOBAL. Groups are not leaves.
  for (const name of Object.keys(table)) {
    const proxy = table[name];
    if (proxy === null || typeof proxy !== 'object' || typeof proxy.type !== 'string') continue;
    if (isProxyGroup(proxy.type)) continue;
    if (proxy.type === 'Unknown' || proxy.type === '') continue;
    if (!isBuiltinPolicyProxy(name, proxy) && !isBuiltinPolicyProxy(proxy.type, proxy)) return true;
  }
  const global = groups.find((group: ProxyGroup) => group && group.name === 'GLOBAL');
  return groups.length === 1 && global !== undefined && Array.isArray(global.all) &&
    global.all.length === 1 && global.all[0] === 'DIRECT';
}

/** 延迟测速响应（内核返回 {"name":..,"value":..} 或 {"delay":..}，单位毫秒） */
interface DelayResponse {
  name?: string;
  value?: number;
  delay?: number;
  failure?: string;
}

/** ChangeProxy 返回值（VpnAbility 成功时返回 {"status":"ok"}，内核本身成功返回空串） */
interface ChangeProxyResponse {
  status?: string;
  error?: string;
  message?: string;
}

/** 共享同一批测速的宿主身份和成员索引。 */
export interface BandwidthSnapshot {
  taskId: string;
  state: string;
  phase: string;
  failure: string;
  downloadCurrentMbps: number;
  downloadAvgMbps: number;
  uploadCurrentMbps: number;
  uploadAvgMbps: number;
  downloadBytes: number;
  uploadBytes: number;
}

interface AiRequest {
  identity: ProxySelectionIdentity | null;
  'proxy-name': string;
  'group-name': string;
}

interface BandwidthRequest {
  identity: ProxySelectionIdentity | null;
  'proxy-name': string;
  'group-name': string;
  'download-url': string;
  'upload-url': string;
  'download-bytes': number;
  'upload-bytes': number;
}

interface ProbeSession {
  client: ClashClient;
  identity: ProxySelectionIdentity | null;
  switchEpoch: number | undefined;
  members: Map<string, Set<string>>;
}

/** UpdateProvider 返回值：只有内核明确返回 status="ok" 才算更新成功。 */
interface UpdateProviderResponse {
  status?: string;
  error?: string;
  message?: string;
}

/** 连接列表响应（mihomo /connections 结构） */
interface ConnectionsPayload {
  connections?: ConnectionInfo[] | null;
  uploadTotal?: number;
  downloadTotal?: number;
}

// ===== 可测纯逻辑：常量 =====

/** 内核请求记录上限（proxy_core/src/flclash/hub.go maxRequestList=1000，超出裁掉最旧）。 */
export const REQUEST_HISTORY_KERNEL_LIMIT: number = 1000;
/** 请求记录每页展示条数：内核最多 1000 条，客户端分页避免一次渲染上千行。 */
export const REQUEST_HISTORY_PAGE_SIZE: number = 100;
/** 单节点测速时内核超时：VpnAbility testDelay 固定传 timeout:5000。 */
export const KERNEL_DELAY_TIMEOUT_MS: number = 5000;
/** 内核批量测速每轮节点数：VpnAbility testDelayBatch 固定 batchSize=8。 */
export const KERNEL_DELAY_BATCH_SIZE: number = 8;
/** All mobile views share the same six in-flight native probes; no queued RPC timer. */
export const DELAY_PROBE_CONCURRENCY: number = 6;
const DELAY_PROBE_ERROR: number = -2;

class DelayProbeSlots {
  private active: number = 0;
  private waiters: Array<() => void> = [];

  async acquire(): Promise<void> {
    if (this.active < DELAY_PROBE_CONCURRENCY) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve: () => void) => { this.waiters.push(resolve); });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) next();
    else this.active--;
  }
}

const delayProbeSlots: DelayProbeSlots = new DelayProbeSlots();
/** 延迟结果新鲜期，与首页 HomeProxySection 的 5 分钟一致。 */
export const DELAY_STALE_AFTER_MS: number = 5 * 60 * 1000;
/** 延迟着色阈值（ms），与 HomeProxySection 一致；本文件导出给代理页复用。 */
export const DELAY_GOOD_MS: number = 280;
export const DELAY_FAIR_MS: number = 660;
/** UpdateProvider 同步拉取订阅的客户端等待上限；不提前把仍在下载的内核请求误报为失败。 */
export const PROVIDER_UPDATE_TIMEOUT_MS: number = 120000;

/** 按代理组区分节点测速归属键：不同供应商出现同名节点时，测速结果和加载态按组隔离。 */
export function delayScopeKey(name: string, groupName: string = ''): string {
  return groupName.length > 0 ? groupName + '\0' + name : name;
}

/** 延迟展示状态：测速中 / 新鲜 / 陈旧 / 超时 / RPC 失败 / 从未测过。 */
export type DelayDisplayState = 'testing' | 'fresh' | 'stale' | 'timeout' | 'error' | 'unknown';

/** 延迟展示结果：state 决定文案与着色，value 仅在 fresh/stale 时表示毫秒数。 */
export interface DelayDisplay {
  state: DelayDisplayState;
  value: number;
}

/** resolveDelayDisplay 的输入。 */
export interface DelayStateInput {
  /** 该节点当前是否在测速。 */
  testing: boolean;
  /** 本次会话最近一次本地测速结果（-1/0 表示内核探测失败，-2 表示 RPC 失败）。 */
  localDelay?: number;
  /** 本地测速结果时间戳（毫秒）。 */
  localAt?: number;
  /** 内核 history 最后一条的延迟（毫秒，-1 表示超时）。 */
  historyDelay?: number;
  /** 内核 history 最后一条的时间戳（毫秒）。 */
  historyTime?: number | string;
  /** 当前时间（毫秒）。 */
  now: number;
}

/**
 * 单节点测速（延迟探测，不是健康检查）的客户端超时：必须比内核实际超时宽，
 * 否则会先于内核误报超时。内核 5s + RPC/排队余量 3s。
 */
export function singleDelayProbeTimeoutMs(): number {
  return KERNEL_DELAY_TIMEOUT_MS + 3000;
}

/**
 * 批量测速客户端超时：VpnAbility 每 8 个一批串行执行，每批最坏 5s，
 * 因此超时 = 批次数 * (5s + 批内开销 1.5s) + 固定 RPC 余量 3s。
 * 节点越多批次越多；不能沿用固定的 30s+ 假设，否则会提前超时。
 */
export function batchHealthCheckTimeoutMs(nodeCount: number): number {
  const count = nodeCount > 0 ? nodeCount : 1;
  const rounds = Math.ceil(count / KERNEL_DELAY_BATCH_SIZE);
  return rounds * (KERNEL_DELAY_TIMEOUT_MS + 1500) + 3000;
}

/**
 * 校验 ChangeProxy 的返回值。
 * 契约：内核成功返回空串；VpnAbility 将其转成 {"status":"ok"}；失败时 VpnAbility 直接抛错。
 * 这里再兜一层，只有明确的 ok/success 或空串算成功，避免“失败也写本地 selection”。
 */
export function parseChangeProxyResult(raw: string): void {
  const text = raw.trim();
  if (text.length === 0) return;
  if (text === 'ok' || text === 'success') return;
  let parsed: Object | null | undefined = undefined;
  try {
    parsed = JSON.parse(text) as Object | null;
  } catch (error) {
    throw new Error(I18n.t('proxy_switch_failed', I18n.t('proxy_switch_unparseable')));
  }
  if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
    throw new Error(I18n.t('proxy_switch_failed', I18n.t('proxy_switch_abnormal')));
  }
  const data = parsed as ChangeProxyResponse;
  const status = typeof data.status === 'string' ? data.status : '';
  if (status === 'ok' || status === 'success') return;
  let detail = '';
  if (typeof data.error === 'string') {
    detail = data.error;
  } else if (typeof data.message === 'string') {
    detail = data.message;
  }
  if (detail.length === 0) {
    detail = I18n.t('proxy_switch_unconfirmed');
  }
  throw new Error(detail);
}

/**
 * 严格校验 UpdateProvider 返回值。
 * 契约：内核完成真实拉取后返回 {"status":"ok"}；失败由 RPC 抛真实错误。
 * 空串、无法解析、缺少明确 ok 的返回都不算成功，优先保留内核 error/message 原文。
 */
export function parseUpdateProviderResult(raw: string): void {
  const text = raw.trim();
  let parsed: Object | null | undefined = undefined;
  try {
    parsed = JSON.parse(text) as Object | null;
  } catch (error) {
    throw new Error('供应商更新未确认：内核返回了无法解析的结果');
  }
  if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
    throw new Error('供应商更新未确认：内核返回了异常结果');
  }
  const data = parsed as UpdateProviderResponse;
  if (data.status === 'ok') return;
  let detail = '';
  if (typeof data.error === 'string') {
    detail = data.error;
  } else if (typeof data.message === 'string') {
    detail = data.message;
  }
  if (detail.trim().length > 0) throw new Error(detail);
  throw new Error('供应商更新未确认：内核未返回 ok 状态');
}


/**
 * 解析单节点测速响应：非正数/无法解析一律按超时 -1。
 * 旧内核字段为 delay，ClashBox 为 value，两者都兼容。
 */
export function readDelayValue(raw: string): number {
  try {
    const data = JSON.parse(raw) as DelayResponse;
    return normalizeDelay(data.value, data.delay);
  } catch (error) {
    return -1;
  }
}

/** RPC/protocol failure is not evidence that the proxy could not reach the test URL. */
export function readProbeDelay(raw: string): number {
  try {
    const data = JSON.parse(raw) as DelayResponse | null;
    if (data === null || typeof data !== 'object') return DELAY_PROBE_ERROR;
    if (typeof data.failure === 'string' && data.failure !== 'ok') return data.failure === 'timeout' ? -1 : DELAY_PROBE_ERROR;
    if (typeof data.value === 'number' && Number.isFinite(data.value) && data.value > 0) return data.value;
    if (typeof data.delay === 'number' && Number.isFinite(data.delay)) return data.delay > 0 ? data.delay : -1;
    if (typeof data.value === 'number' && Number.isFinite(data.value)) return -1;
  } catch (_) {
    // A malformed response is an RPC/protocol error, not a node timeout.
  }
  return DELAY_PROBE_ERROR;
}

function normalizeDelay(value: number | undefined, delay: number | undefined): number {
  const resolved = typeof value === 'number' && value > 0 ? value
    : (typeof delay === 'number' ? delay : -1);
  return resolved > 0 ? resolved : -1;
}

/**
 * 解析批量测速响应：按请求顺序返回，长度固定为 expectedCount。
 * 元素可能是 {"value":..} / {"delay":..} / 数字 / JSON 字符串（VpnAbility 原样透传），
 * 缺失或非法一律 -1（超时），绝不能把 undefined 当成有效延迟。
 */
export function readBatchDelayValues(raw: string, expectedCount: number): number[] {
  const count = expectedCount > 0 ? expectedCount : 0;
  const values: number[] = [];
  for (let i = 0; i < count; i++) {
    values.push(-1);
  }
  let list: DelayResponse[] = [];
  try {
    list = JSON.parse(raw) as DelayResponse[];
  } catch (error) {
    return values;
  }
  if (!Array.isArray(list)) {
    return values;
  }
  const size = Math.min(count, list.length);
  for (let i = 0; i < size; i++) {
    values[i] = readBatchItem(list[i]);
  }
  return values;
}

/**
 * 批量结果元素可能被 VpnAbility 原样透传为 JSON 字符串（数组元素是字符串），
 * 也可能是 {"value":..}/{"delay":..} 对象；两种都要解析，缺失/非法一律 -1（超时）。
 */
function readBatchItem(item: DelayResponse | number | null | undefined): number {
  if (item === null || item === undefined) {
    return -1;
  }
  if (typeof item === 'number') {
    return Number.isFinite(item) && item > 0 ? item : -1;
  }
  const value = typeof item.value === 'number' ? item.value : -1;
  const delay = typeof item.delay === 'number' ? item.delay : -1;
  const resolved = value > 0 ? value : delay;
  if (resolved > 0) {
    return resolved;
  }
  // 字符串元素走到这里：String() 还原原始 JSON 文本；对象元素得到 "[object Object]"。
  const text = String(item);
  if (text.length > 1 && text.charAt(0) === '{') {
    return readDelayValue(text);
  }
  return -1;
}


/**
 * 延迟展示状态归并。
 * 优先级与首页 HomeProxySection 保持一致：测速中 > 最近一次可确认时间的测速结果。
 * 本地结果超过新鲜期时 state=stale（旧值仍显示，但不能伪装成新结果）。
 */
/** Go mihomo 的 time.Time 经 JSON 序列化为 RFC3339 字符串，旧内核也可能返回毫秒。 */
export function historyTimestamp(value: number | string | undefined): number {
  const at = typeof value === 'string' ? Date.parse(value) : (value ?? 0);
  return Number.isFinite(at) && at > 0 ? at : 0;
}

export function resolveDelayDisplay(input: DelayStateInput): DelayDisplay {
  if (input.testing) {
    return { state: 'testing', value: -1 };
  }
  const historyAt = historyTimestamp(input.historyTime);
  const localAt = typeof input.localAt === 'number' ? input.localAt : input.now;
  // 卡片或其他页面也可以测速；内核有更晚的历史结果时，不应让旧本地值遮住它。
  const preferHistory = typeof input.historyDelay === 'number' && historyAt > localAt;
  if (typeof input.localDelay === 'number' && !preferHistory) {
    const local = input.localDelay;
    if (local > 0) {
      const stale = input.now - localAt > DELAY_STALE_AFTER_MS;
      return { state: stale ? 'stale' : 'fresh', value: local };
    }
    return { state: local === DELAY_PROBE_ERROR ? 'error' : 'timeout', value: local };
  }
  if (typeof input.historyDelay === 'number') {
    const history = input.historyDelay;
    if (history > 0) {
      const stale = historyAt <= 0 || input.now - historyAt > DELAY_STALE_AFTER_MS;
      return { state: stale ? 'stale' : 'fresh', value: history };
    }
    return { state: 'timeout', value: history };
  }
  return { state: 'unknown', value: -1 };
}

/**
 * 测速请求守卫：同一节点可能有并发/晚到响应，旧结果不能覆盖新结果，
 * 也不能提前结束新请求的“测速中”状态。
 */
export class DelayTestBook {
  private sequence: number = 0;
  /** key -> 进行中的 token（0 表示无）。 */
  private pendingToken: Record<string, number> = {};
  /** key -> 已采纳的 token（0 表示无）。 */
  private appliedToken: Record<string, number> = {};
  /** key -> 最近采纳的延迟（毫秒，-1 表示超时）。 */
  private lastValues: Record<string, number> = {};

  /** 开始一次单节点测速，返回本次 token。 */
  begin(key: string): number {
    this.sequence += 1;
    this.pendingToken[key] = this.sequence;
    return this.sequence;
  }

  /** 开始一次批量测速，整批共用同一个 token。 */
  beginMany(keys: string[]): number {
    this.sequence += 1;
    for (let i = 0; i < keys.length; i++) {
      this.pendingToken[keys[i]] = this.sequence;
    }
    return this.sequence;
  }

  isTesting(key: string): boolean {
    return this.tokenOf(this.pendingToken[key]) > 0;
  }

  testingKeys(): string[] {
    const keys = Object.keys(this.pendingToken);
    const testing: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      if (this.tokenOf(this.pendingToken[keys[i]]) > 0) {
        testing.push(keys[i]);
      }
    }
    return testing;
  }

  /**
   * 提交一次测速结果；返回 true 表示该结果已采纳。
   * 若同一节点有更新的测速仍在进行，或已采纳过更新的结果，则丢弃（旧值不能当新结果）。
   */
  finish(key: string, token: number, delay: number): boolean {
    const pending = this.tokenOf(this.pendingToken[key]);
    // Completion must still own the pending slot; reset/cancel invalidates late responses.
    if (pending !== token || token <= 0) return false;
    this.pendingToken[key] = 0;
    const applied = this.tokenOf(this.appliedToken[key]);
    if (applied > token) {
      return false;
    }
    this.appliedToken[key] = token;
    this.lastValues[key] = delay > 0 || delay === DELAY_PROBE_ERROR ? delay : -1;
    return true;
  }

  completedToken(key: string): number { return this.tokenOf(this.appliedToken[key]); }

  lastValue(key: string): number {
    return typeof this.lastValues[key] === 'number' ? this.lastValues[key] : -1;
  }

  isPending(key: string, token: number): boolean {
    return token > 0 && this.tokenOf(this.pendingToken[key]) === token;
  }

  cancelPending(): void {
    this.pendingToken = {};
  }

  reset(): void {
    this.pendingToken = {};
    this.appliedToken = {};
    this.lastValues = {};
  }

  private tokenOf(value: number | undefined): number {
    return typeof value === 'number' && value > 0 ? value : 0;
  }
}

/** 请求记录页面状态。 */
export interface RequestHistoryState {
  /** 展示用记录：最新在前。 */
  records: ConnectionInfo[];
  /** 内核当前保存条数（不超过 1000）。 */
  total: number;
  /** 当前允许展示的条数（分页）。 */
  visible: number;
  /** 是否至少成功加载过一次。 */
  loaded: boolean;
  loading: boolean;
  /** 本次刷新失败但保留了上次数据。 */
  stale: boolean;
  error: string;
  lastSuccessAt: number;
}

/**
 * 请求记录状态归并：
 * - 成功加载：保留最新在前、按内核上限截断，并重置分页到第一页（保留用户已展开的页数）；
 * - 失败/短错：保留上次数据并标记 stale，绝不清空成“无记录”；
 * - 清空只由用户显式触发（markCleared）。
 */
export class RequestHistoryStore {
  state: RequestHistoryState = {
    records: [], total: 0, visible: REQUEST_HISTORY_PAGE_SIZE,
    loaded: false, loading: false, stale: false, error: '', lastSuccessAt: 0
  };

  beginLoad(): boolean {
    if (this.state.loading) {
      return false;
    }
    this.state.loading = true;
    this.state.error = '';
    return true;
  }

  /** 应用一次成功响应；解析失败会抛错（调用方转 failLoad，旧数据保持不变）。 */
  applyLoad(raw: string, now: number): void {
    const records = parseRequestHistory(raw);
    const visible = Math.min(
      Math.max(this.state.visible, REQUEST_HISTORY_PAGE_SIZE),
      records.length
    );
    this.state.records = records;
    this.state.total = records.length;
    this.state.visible = visible;
    this.state.loaded = true;
    this.state.loading = false;
    this.state.stale = false;
    this.state.error = '';
    this.state.lastSuccessAt = now;
  }

  failLoad(message: string): void {
    this.state.loading = false;
    this.state.error = message;
    // 已有数据时只是“上次结果”，不能因为刷新失败把列表当成空。
    this.state.stale = this.state.loaded;
  }

  /** 用户显式清空成功：立即清空本地，不等待下一次刷新。 */
  markCleared(now: number): void {
    this.state.records = [];
    this.state.total = 0;
    this.state.visible = REQUEST_HISTORY_PAGE_SIZE;
    this.state.loaded = true;
    this.state.loading = false;
    this.state.stale = false;
    this.state.error = '';
    this.state.lastSuccessAt = now;
  }

  showMore(): void {
    this.state.visible = Math.min(this.state.visible + REQUEST_HISTORY_PAGE_SIZE, this.state.records.length);
  }

  hasMore(): boolean {
    return this.state.records.length > this.state.visible;
  }

  visibleRecords(): ConnectionInfo[] {
    return this.state.records.slice(0, this.state.visible);
  }

  reset(): void {
    this.state = {
      records: [], total: 0, visible: REQUEST_HISTORY_PAGE_SIZE,
      loaded: false, loading: false, stale: false, error: '', lastSuccessAt: 0
    };
  }
}

/**
 * 解析内核请求记录（JSON 数组，追加顺序：旧 -> 新），返回最新在前的展示顺序。
 * 超过内核上限（1000）时只保留最新 1000 条，与内核裁剪规则一致。
 */
export function parseRequestHistory(raw: string): ConnectionInfo[] {
  const text = raw.trim();
  if (text.length === 0 || text === 'EOF') {
    throw new Error(I18n.t('requests_no_response'));
  }
  let parsed: Object | null | undefined = undefined;
  try {
    parsed = JSON.parse(text) as Object | null;
  } catch (error) {
    throw new Error(I18n.t('requests_bad_format'));
  }
  if (parsed === undefined || parsed === null || !Array.isArray(parsed)) {
    throw new Error(I18n.t('requests_not_array'));
  }
  const list = parsed as ConnectionInfo[];
  const kept = list.length > REQUEST_HISTORY_KERNEL_LIMIT
    ? list.slice(list.length - REQUEST_HISTORY_KERNEL_LIMIT)
    : list;
  const records: ConnectionInfo[] = [];
  for (let i = kept.length - 1; i >= 0; i--) {
    records.push(kept[i]);
  }
  return records;
}


/** 连接列表快照（保留内核 totals，错误时用于“保留上次数据”）。 */
export interface ConnectionSnapshot {
  connections: ConnectionInfo[];
  uploadTotal: number;
  downloadTotal: number;
}

/** 连接列表页面状态。 */
export interface ConnectionListState {
  connections: ConnectionInfo[];
  uploadTotal: number;
  downloadTotal: number;
  loaded: boolean;
  loading: boolean;
  stale: boolean;
  error: string;
  lastSuccessAt: number;
}

/**
 * 连接列表状态归并：
 * - 成功：整体替换为内核快照；
 * - 失败/内核未连接：保留上次列表与计数，标记 stale，绝不清空、不把连接数归零；
 * - 关闭单条/全部成功时才由调用方显式收缩本地列表。
 */
export class ConnectionListStore {
  state: ConnectionListState = {
    connections: [], uploadTotal: 0, downloadTotal: 0,
    loaded: false, loading: false, stale: false, error: '', lastSuccessAt: 0
  };

  beginLoad(): boolean {
    if (this.state.loading) {
      return false;
    }
    this.state.loading = true;
    this.state.error = '';
    return true;
  }

  applySnapshot(raw: string, now: number): void {
    const snapshot = parseConnections(raw);
    this.state.connections = snapshot.connections;
    this.state.uploadTotal = snapshot.uploadTotal;
    this.state.downloadTotal = snapshot.downloadTotal;
    this.state.loaded = true;
    this.state.loading = false;
    this.state.stale = false;
    this.state.error = '';
    this.state.lastSuccessAt = now;
  }

  failLoad(message: string): void {
    this.state.loading = false;
    this.state.error = message;
    // 保留上次数据；只有从未成功加载时才没有可展示内容。
    this.state.stale = this.state.loaded;
  }

  /** 用户显式关闭全部成功。 */
  markCleared(now: number): void {
    this.state.connections = [];
    this.state.uploadTotal = 0;
    this.state.downloadTotal = 0;
    this.state.loaded = true;
    this.state.loading = false;
    this.state.stale = false;
    this.state.error = '';
    this.state.lastSuccessAt = now;
  }

  /** 单条关闭成功：只移除该条，其余列表与计数保持不变。 */
  removeOne(id: string): boolean {
    const next: ConnectionInfo[] = [];
    let removed = false;
    for (let i = 0; i < this.state.connections.length; i++) {
      const item = this.state.connections[i];
      if (item.id === id) {
        removed = true;
        continue;
      }
      next.push(item);
    }
    if (removed) {
      this.state.connections = next;
    }
    return removed;
  }

  connectionCount(): number {
    return this.state.connections.length;
  }

  reset(): void {
    this.state = {
      connections: [], uploadTotal: 0, downloadTotal: 0,
      loaded: false, loading: false, stale: false, error: '', lastSuccessAt: 0
    };
  }
}

/**
 * 解析内核连接列表：标准结构为 {connections:[], uploadTotal, downloadTotal}；
 * 也容忍直接返回数组（旧内核/简化实现），此时 totals 记为 0。
 */
export function parseConnections(raw: string): ConnectionSnapshot {
  const text = raw.trim();
  if (text.length === 0 || text === 'EOF') {
    throw new Error(I18n.t('connections_no_response'));
  }
  let parsed: Object | null | undefined = undefined;
  try {
    parsed = JSON.parse(text) as Object | null;
  } catch (error) {
    throw new Error(I18n.t('connections_bad_format'));
  }
  if (parsed === undefined || parsed === null) {
    throw new Error(I18n.t('connections_bad_format_generic'));
  }
  if (Array.isArray(parsed)) {
    return { connections: parsed as ConnectionInfo[], uploadTotal: 0, downloadTotal: 0 };
  }
  if (typeof parsed !== 'object') {
    throw new Error(I18n.t('connections_not_object'));
  }
  const response = parsed as ConnectionsPayload;
  // An idle mihomo tracker has a nil slice. Only explicit null means zero
  // connections. A missing or malformed list must preserve the previous snapshot.
  const connections: ConnectionInfo[] | undefined = response.connections === null ? [] : response.connections;
  if (!Array.isArray(connections)) {
    throw new Error(I18n.t('connections_missing_list'));
  }
  const uploadTotal = typeof response.uploadTotal === 'number' ? response.uploadTotal : 0;
  const downloadTotal = typeof response.downloadTotal === 'number' ? response.downloadTotal : 0;
  return { connections, uploadTotal, downloadTotal };
}


// ===== 以下为带 UI 状态的数据模型 =====

// 内核单节点测速超时见 KERNEL_DELAY_TIMEOUT_MS（VpnAbility 传 timeout:5000）。
// 扩展启动可能等待系统许可；首页不能一直显示加载动画。
const GROUP_LOADING_DISPLAY_MS = 5000;

// 手机首页、桌面概览和代理页共享内核及模式偏好，只有内核确认成功才推进代次。
let confirmedModeEpoch: number = 0;

export class ProxyViewModel {
  private client: ClashClient;
  private repository: ProfileRepository | null = null;
  private profileUid: string = '';
  private savedGlobal: string = '';

  needsGlobalChoice(): boolean {
    const selector = standaloneGlobal(this.groups, this.proxies);
    return selector !== undefined && (!this.savedGlobal || !selector.all.includes(this.savedGlobal));
  }

  profileCacheKey: string = '';
  matchTarget: string = '';
  private runtimeToken: string = '';
  private configRevision: number = -1;
  get profileKey(): string { return this.profileUid; }
  private context: common.Context | null = null;

  /** 代理组列表 */
  groups: ProxyGroup[] = [];
  /** 全部代理（含节点） */
  proxies: Record<string, Proxy> = {};
  private ambiguousProxyNames: Set<string> = new Set();
  private scopedProxies: Record<string, Record<string, Proxy>> = {};
  /**
   * 本次会话最近一次测速结果（毫秒，-1 表示探测失败、-2 表示 RPC 失败）。
   * 内核 /proxies 的 history 由测速协程异步写入，测速刚结束时可能还查不到；
   * 这里直接用 RPC 返回值兜底，保证 loading 一结束就能看到数字。
   */
  delays: Record<string, number> = {};
  /** 本地测速结果的时间戳（毫秒）：用于把超过新鲜期的旧结果标记为 stale。 */
  private delayAt: Record<string, number> = {};
  /** 测速请求守卫：晚到的旧结果不得覆盖新结果。 */
  private delayBook: DelayTestBook = new DelayTestBook();
  /** 当前模式 */
  mode: string = 'rule';
  /** 搜索关键字 */
  keyword: string = '';
  /** 实际待测的节点身份；相同节点的展示与结果共享。 */
  testing: Set<string> = new Set();
  /** 组标题反馈与正在排队的节点请求分开管理。 */
  testingGroups: Set<string> = new Set();
  private activeGroupMembers: Map<string, Set<string>> = new Map();
  private probeTasks: Map<string, Promise<number>> = new Map();
  private probeClientPromise: Promise<ProbeSession> | null = null;
  /** 展开的组 */
  expanded: Set<string> = new Set();
  /** 页面加载状态与可展示错误。 */
  loading: boolean = false;
  error: string = '';
  hasProfile: boolean = false;
  waitingForCore: boolean = false;
  private refreshEpoch: number = 0;
  private groupQuerySeq: number = 0;
  private publishedGroupSeq: number = 0;
  /** Per-group user selection order: latest request wins only after the kernel accepts it. */
  private selectionRequestSeq: Map<string, number> = new Map();
  private selectionKernelSeq: Map<string, number> = new Map();
  /** Serialize only ChangeProxy RPCs per group so kernel order matches click order. */
  private selectionChains: Map<string, Promise<void>> = new Map();

  /** 数据变化回调 */
  onChange: (() => void) | null = null;

  /** Distinguishes a cancelled/old group from a new group using the same name. */
  private delayGroupRun: number = 0;

  constructor() {
    this.client = ClashClient.getInstance();
  }

  /** Runtime identity of the loaded configuration; legacy kernels without tokens return null. */
  private runtimeIdentity(): ProxySelectionIdentity | null {
    if (typeof this.profileUid !== 'string' || this.profileUid.length === 0 ||
      typeof this.profileCacheKey !== 'string' || this.profileCacheKey.length === 0 ||
      typeof this.runtimeToken !== 'string' || this.runtimeToken.length === 0 ||
      typeof this.configRevision !== 'number' || !Number.isFinite(this.configRevision) || this.configRevision < 0) {
      return null;
    }
    return {
      profileId: this.profileUid,
      configVersion: this.profileCacheKey,
      configRevision: this.configRevision,
      runtimeToken: this.runtimeToken
    };
  }

  private sameRuntimeIdentity(left: ProxySelectionIdentity | null, right: ProxySelectionIdentity | null): boolean {
    if (left === null || right === null) return left === right;
    return left.profileId === right.profileId && left.configVersion === right.configVersion &&
      left.configRevision === right.configRevision && left.runtimeToken === right.runtimeToken;
  }

  private identityStillCurrent(expected: ProxySelectionIdentity | null, epoch: number, uid: string): boolean {
    if (epoch !== this.refreshEpoch || uid !== this.profileUid) return false;
    if (expected === null) return this.runtimeIdentity() === null;
    return this.sameRuntimeIdentity(this.runtimeIdentity(), expected);
  }

  private switchEpoch(): number | undefined {
    return this.repository !== null && typeof this.repository.selectionSwitchEpoch === 'function' ?
      this.repository.selectionSwitchEpoch() : undefined;
  }

  /** Read the active kernel identity after a mutation; unchanged legacy kernels rely on local fields. */
  private async confirmRuntimeIdentity(expected: ProxySelectionIdentity | null, epoch: number, uid: string): Promise<boolean> {
    if (!this.identityStillCurrent(expected, epoch, uid)) return false;
    if (expected === null) return true;
    let raw = '';
    try {
      raw = await this.client.request(RpcMethod.QueryTunnelState, [], 5000);
    } catch (_) {
      return false;
    }
    if (!this.identityStillCurrent(expected, epoch, uid)) return false;
    let state: ProxiesResponse;
    try {
      state = JSON.parse(raw) as ProxiesResponse;
    } catch (_) {
      return false;
    }
    if (state === null || typeof state !== 'object') return false;
    const profileId = typeof state.profileId === 'string' ? state.profileId : '';
    const configVersion = typeof state.configVersion === 'string' ? state.configVersion : '';
    const runtimeToken = typeof state.runtimeToken === 'string' ? state.runtimeToken : '';
    const hasSignal = profileId.length > 0 || configVersion.length > 0 || runtimeToken.length > 0 ||
      typeof state.configRevision === 'number';
    if (!hasSignal || profileId !== expected.profileId || configVersion !== expected.configVersion ||
      runtimeToken.length === 0 || runtimeToken !== expected.runtimeToken) {
      return false;
    }
    if (typeof state.configRevision === 'number' && state.configRevision >= 0 &&
      state.configRevision !== expected.configRevision) {
      return false;
    }
    return true;
  }

  /** A SetOptionState reload keeps profile/content version but rotates runtime token and revision. */
  private async adoptReloadedRuntimeIdentity(expected: ProxySelectionIdentity, client: ClashClient,
    switchEpoch: number | undefined): Promise<boolean> {
    // RPC 已被内核接受。离页只取消展示，不撤销同一正文的提交。持有租约时仍核对宿主身份。
    let state: ProxiesResponse;
    try {
      const raw = await client.request(RpcMethod.QueryTunnelState, ['core-only'], 5000);
      state = JSON.parse(raw) as ProxiesResponse;
    } catch (_) {
      return false;
    }
    if (!state || client !== this.client || switchEpoch !== this.switchEpoch() ||
      !this.sameRuntimeIdentity(expected, this.runtimeIdentity()) ||
      state.profileId !== expected.profileId || state.configVersion !== expected.configVersion ||
      typeof state.runtimeToken !== 'string' || !state.runtimeToken ||
      typeof state.configRevision !== 'number' || !Number.isSafeInteger(state.configRevision) ||
      state.configRevision < 0) return false;
    this.runtimeToken = state.runtimeToken;
    this.configRevision = state.configRevision;
    return true;
  }

  private clearProfileSnapshot(clearContextual: boolean): void {
    this.delays = {};
    this.delayAt = {};
    this.cancelDelayTests();
    this.delayBook.reset();
    this.groups = [];
    this.proxies = {};
    this.ambiguousProxyNames.clear();
    this.scopedProxies = {};
    this.expanded.clear();
    this.profileCacheKey = '';
    this.runtimeToken = '';
    this.configRevision = -1;
    if (clearContextual) this.matchTarget = '';
  }

  /** 退出当前页面时作废等候中的列表刷新，不让后台旧请求重新预热已释放的内核。 */
  cancelRefresh(): void {
    ++this.refreshEpoch;
    this.loading = false;
    this.waitingForCore = false;
  }

  /** 刷新代理列表；silent=true 时已有旧数据，不进 loading，后台静默更新。 */
  async refresh(context: common.UIAbilityContext, silent: boolean = false, allowRetry: boolean = true): Promise<void> {
    const epoch = ++this.refreshEpoch;
    this.context = context;
    this.loading = !silent && this.groups.length === 0;
    this.error = '';
    this.waitingForCore = false;
    this.notify();
    const loadingTimer = setTimeout(() => {
      if (epoch === this.refreshEpoch) {
        this.loading = false;
        this.waitingForCore = this.groups.length === 0;
        this.notify();
      }
    }, GROUP_LOADING_DISPLAY_MS);
    let lease = 0;
    try {
      // 预热或后台内核清理合法占用共享租约时等待，不能将 busy 当成列表加载失败。
      // 等待发生在仓库队列之外，且配置索引在获得租约后重新读取。
      lease = await waitForPreviewReadLease((): boolean => epoch === this.refreshEpoch);
      if (epoch !== this.refreshEpoch) return;
      if (lease === 0) throw new Error(I18n.t('subscription_operation_busy'));
      const repository = new ProfileRepository(context);
      const store: ProfileStoreData = await repository.list();
      if (epoch !== this.refreshEpoch) {
        return;
      }
      this.repository = repository;
      this.hasProfile = store.current.length > 0;
      const current = store.profiles.find((profile) => profile.uid === store.current);
      this.savedGlobal = current?.proxySelected?.['GLOBAL'] ?? '';
      if (store.current !== this.profileUid) {
        // 配置切换后旧配置的节点/测速结果全部失效，避免显示上一份配置的旧值。
        this.clearProfileSnapshot(true);
        this.profileUid = store.current;
        this.notify();
      }
      if (!this.hasProfile) {
        return;
      }
      // 内容版本来自当前已提交正文；同 UID 订阅正文更新后必须让内核重载，不能只比较 UID。
      let expectedVersion = '';
      if (typeof repository.profileContentVersion === 'function') {
        try {
          const version = await repository.profileContentVersion(store.current);
          expectedVersion = typeof version === 'string' ? version : '';
        } catch (error) {
          console.warn('[ProxyViewModel] 读取配置内容版本失败: ' + (error as Error).message);
        }
      }
      if (epoch !== this.refreshEpoch) {
        return;
      }
      const previousCacheKey = this.profileCacheKey;
      const samePriorContent = expectedVersion.length === 0 || previousCacheKey.length === 0 || expectedVersion === previousCacheKey;
      const expectedRuntimeToken = samePriorContent ? this.runtimeToken : '';
      const expectedRevision = samePriorContent ? this.configRevision : -1;
      if (!samePriorContent) {
        // 正文版本真正变化（同一 UID 的订阅更新）时旧节点/测速必须立即失效；新内容加载失败也不能显示旧节点。
        this.clearProfileSnapshot(true);
        this.notify();
      }
      const client = await ensureCoreProfile(context, store.current, false, false, lease, expectedVersion);
      if (epoch !== this.refreshEpoch) {
        return;
      }
      // 租约覆盖加载、代理组查询与结果身份确认；异常/取消由 finally 归还未完成的租约。
      const knownVersion = expectedVersion.length > 0 ? expectedVersion : this.profileCacheKey;
      let activeRuntimeToken = expectedRuntimeToken;
      let activeRevision = expectedRevision;
      if (RpcMethod.QueryTunnelState !== undefined) {
        // Read the identity of the configuration actually active in the kernel after ensureCoreProfile.
        // A same-profile SetOption reload may rotate token/revision; a profile/content switch is rejected.
        const rawState = await client.request(RpcMethod.QueryTunnelState, [], 5000);
        if (epoch !== this.refreshEpoch) return;
        if (typeof ownsProfileLease === 'function' && !ownsProfileLease(lease)) {
          throw new Error(I18n.t('subscription_operation_busy'));
        }
        let state: ProxiesResponse;
        try {
          state = JSON.parse(rawState) as ProxiesResponse;
        } catch (_) {
          throw new Error('CONFIG_IDENTITY_MISMATCH');
        }
        if (state === null || typeof state !== 'object' || Array.isArray(state)) {
          throw new Error('CONFIG_IDENTITY_MISMATCH');
        }
        const liveUid = typeof state.profileId === 'string' ? state.profileId : '';
        const liveVersion = typeof state.configVersion === 'string' ? state.configVersion : '';
        const liveToken = typeof state.runtimeToken === 'string' ? state.runtimeToken : '';
        const liveRevision = typeof state.configRevision === 'number' && Number.isFinite(state.configRevision) &&
          state.configRevision >= 0 ? state.configRevision : -1;
        const hasSignal = liveUid.length > 0 || liveVersion.length > 0 || liveToken.length > 0 ||
          typeof state.configRevision === 'number';
        if (hasSignal) {
          if (liveUid !== store.current || liveUid !== this.profileUid || liveVersion.length === 0 ||
            (knownVersion.length > 0 && liveVersion !== knownVersion) || liveToken.length === 0 ||
            liveRevision < 0) {
            throw new Error('CONFIG_IDENTITY_MISMATCH');
          }
          if (epoch !== this.refreshEpoch || this.profileUid !== store.current) {
            if (epoch !== this.refreshEpoch) return;
            throw new Error('CONFIG_IDENTITY_MISMATCH');
          }
          // Controlled adoption: only the runtime token/revision of the expected profile+content
          // may rotate (e.g. after a mode reload). Both epoch and lease are still held here.
          this.runtimeToken = liveToken;
          this.configRevision = liveRevision;
          activeRuntimeToken = liveToken;
          activeRevision = liveRevision;
        } else if (expectedRuntimeToken.length > 0 || expectedRevision >= 0) {
          throw new Error('CONFIG_IDENTITY_MISMATCH');
        }
      }
      if (epoch !== this.refreshEpoch) return;
      await this.queryGroups(epoch, client, store.current, knownVersion, activeRuntimeToken, activeRevision);
      if (epoch === this.refreshEpoch) {
        this.client = client;
      }
    } catch (e) {
      if (epoch === this.refreshEpoch) {
        const message = (e as Error).message;
        if (allowRetry && this.retryablePreviewError(message)) {
          if (lease !== 0) {
            releaseProfileLease(lease);
            lease = 0;
          }
          clearTimeout(loadingTimer);
          // 短暂 Socket/预览状态转换后，只重试一次只读刷新；不重启真实 VPN 或循环重试。
          this.waitingForCore = this.groups.length === 0;
          this.loading = false;
          this.notify();
          await new Promise<void>((resolve: () => void) => setTimeout(resolve, 350));
          if (epoch === this.refreshEpoch) await this.refresh(context, silent, false);
        } else {
          this.error = message;
          console.error('[ProxyViewModel] 刷新失败:', this.error);
          // 已确认是同一配置时保留已加载的代理组。
        }
      }
    } finally {
      if (lease !== 0) releaseProfileLease(lease);
      clearTimeout(loadingTimer);
      if (epoch === this.refreshEpoch) {
        this.loading = false;
        this.waitingForCore = false;
        this.notify();
      }
    }
  }

  private retryablePreviewError(message: string): boolean {
    return message === I18n.t('rpc_disconnected') ||
      message === I18n.t('rpc_not_connected') ||
      message === I18n.t('rpc_connection_closed') ||
      message === I18n.t('core_preview_timeout') ||
      message === I18n.t('core_service_not_ready') ||
      message === I18n.t('rpc_request_timeout', RpcMethod[RpcMethod.QueryProxyGroup]);
  }

  /** Offline preview may have been released while the page remains visible. Reacquire only the
   * exact profile/content selected by the user, under a preview lease; never bind to another profile.
   */
  private async wakeInteractiveCore(): Promise<boolean> {
    const identity = this.runtimeIdentity();
    const uid = this.profileUid;
    const version = this.profileCacheKey;
    const epoch = this.refreshEpoch;
    const switchEpoch = this.switchEpoch();
    const modeEpoch = confirmedModeEpoch;
    if (identity === null || !this.context || !this.repository) return false;
    const context = this.context as common.UIAbilityContext;
    const repository = this.repository;
    const current = (): boolean => epoch === this.refreshEpoch && uid === this.profileUid &&
      version === this.profileCacheKey && switchEpoch === this.switchEpoch() &&
      modeEpoch === confirmedModeEpoch && this.sameRuntimeIdentity(identity, this.runtimeIdentity());
    const lease = await waitForPreviewReadLease(current);
    if (lease === 0) return false;
    try {
      const store = await repository.list();
      if (!current() || store.current !== uid || await repository.profileContentVersion(uid) !== version || !current()) return false;
      let loaded = false;
      const client = await ensureCoreProfile(context, uid, false, false, lease, version, (): void => { loaded = true; });
      if (!current()) return false;
      const state = JSON.parse(await client.request(RpcMethod.QueryTunnelState, [], 5000)) as ProxiesResponse;
      if (!current() || !state || state.profileId !== uid || state.configVersion !== version ||
        typeof state.runtimeToken !== 'string' || !state.runtimeToken ||
        typeof state.configRevision !== 'number' || !Number.isSafeInteger(state.configRevision) ||
        state.configRevision < 0 || (!loaded && (state.runtimeToken !== identity.runtimeToken ||
          state.configRevision !== identity.configRevision))) return false;
      await this.queryGroups(epoch, client, uid, version, state.runtimeToken, state.configRevision, current);
      const live = this.runtimeIdentity();
      if (epoch !== this.refreshEpoch || switchEpoch !== this.switchEpoch() || modeEpoch !== confirmedModeEpoch ||
        live === null || live.profileId !== uid || live.configVersion !== version ||
        live.runtimeToken !== state.runtimeToken || live.configRevision !== state.configRevision) return false;
      this.client = client;
      return true;
    } finally {
      releaseProfileLease(lease);
    }
  }

  /**
   * 切换 mihomo 运行模式。
   * 失败语义：内核拒绝（例如全局模式没有可用出口）时抛错，且不改本地 mode、不保存选择；
   * 切换成功后的列表刷新与持久化是 best-effort，失败只记录告警，不能误报“切换失败”。
   */
  async setMode(mode: string): Promise<boolean> {
    if (typeof this.client.getState === 'function' && this.client.getState() !== 'connected') {
      if (!(await this.wakeInteractiveCore())) return false;
    }
    // Capture the caller's intent before waiting for the exclusive lease. A refresh or
    // profile switch during the wait may rotate the kernel identity; the queued mode
    // request must never be re-bound to that newer configuration.
    const client = this.client;
    const expectedIdentity = this.runtimeIdentity();
    const identityEpoch = this.refreshEpoch;
    const identityUid = this.profileUid;
    const switchEpoch = this.switchEpoch();
    // 模式重载会轮换内核运行身份。等待并持有独占配置租约，确保节点选择
    // 的最终身份确认与保存期间不会插入模式切换；选择提交期间到达的模式切换
    // 在此等待，提交完成后仍须匹配调用时的身份和切换代次。
    const invokedModeEpoch = confirmedModeEpoch;
    let modeLease = 0;
    if (typeof acquireProfileLeaseWait === 'function') {
      modeLease = await acquireProfileLeaseWait(30000, true);
      if (modeLease === 0) throw new Error(I18n.t('rpc_request_timeout'));
    }
    let modeEpoch: number = 0;
    let epoch = identityEpoch;
    const context = this.context;
    try {
      if (expectedIdentity === null || invokedModeEpoch !== confirmedModeEpoch ||
        switchEpoch !== this.switchEpoch() || client !== this.client ||
        !this.identityStillCurrent(expectedIdentity, identityEpoch, identityUid)) {
        // Never authorize a mode write without the full current profile/content/runtime identity.
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      this.cancelDelayTests();
      await client.request(RpcMethod.SetOptionState,
        [JSON.stringify({ mode }), false, JSON.stringify(expectedIdentity)], 35000);
      // Mode changes may reload the same profile with a new runtime token/revision; it may never switch profile/content.
      if (!(await this.adoptReloadedRuntimeIdentity(expectedIdentity, client, switchEpoch))) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      modeEpoch = ++confirmedModeEpoch;
      this.mode = mode;
      if (identityEpoch === this.refreshEpoch) {
        epoch = ++this.refreshEpoch;
        this.loading = false;
        this.waitingForCore = false;
        this.error = '';
        this.notify();
      }
      // 连接、桌面设置及其回滚都从同一租约进入，必须先提交偏好再放行下一次读取。
      try {
        if (context) {
          await saveRuntimeMode(context, mode);
        } else {
          console.warn('[ProxyViewModel] context 未就绪，模式切换未持久化，重启后将回到旧模式');
        }
      } catch (error) {
        console.warn('[ProxyViewModel] 模式持久化失败（内核已切换）: ' + (error as Error).message);
      }
    } finally {
      if (modeLease !== 0 && typeof releaseProfileLease === 'function') releaseProfileLease(modeLease);
    }
    // 列表读回不阻塞后续操作。已经离页时只通知其他页面，不再请求列表。
    if (epoch === this.refreshEpoch) {
      try {
        await this.queryGroups(epoch, client);
      } catch (error) {
        console.warn('[ProxyViewModel] 模式切换后刷新代理组失败: ' + (error as Error).message);
      }
    }
    if (modeEpoch !== confirmedModeEpoch) return false;
    notifyProxyModeChanged();
    if (epoch !== this.refreshEpoch) return false;
    this.notify();
    return true;
  }

  /**
   * 切换节点。
   * 失败语义：内核/VpnAbility 明确失败时抛错，且不写本地 selection（页面仍显示旧节点）；
   * 当前出口切换成功后的持久化与刷新失败只记录告警。预选 GLOBAL 则必须落盘才能供全局重载使用。
   */
  async selectProxy(groupName: string, proxyName: string): Promise<boolean> {
    if (typeof this.client.getState === 'function' && this.client.getState() !== 'connected') {
      if (!(await this.wakeInteractiveCore())) return false;
    }
    const uid = this.profileUid;
    const repository = this.repository;
    const client = this.client;
    const expectedIdentity = this.runtimeIdentity();
    const epoch = this.refreshEpoch;
    const switchEpoch = this.switchEpoch();
    const modeEpoch = confirmedModeEpoch;
    const ownerIsCurrent = (): boolean => client === this.client && modeEpoch === confirmedModeEpoch &&
      switchEpoch === this.switchEpoch() && this.identityStillCurrent(expectedIdentity, epoch, uid);
    const requestSeq = (this.selectionRequestSeq.get(groupName) ?? 0) + 1;
    this.selectionRequestSeq.set(groupName, requestSeq);
    const selectionIsLatest = (): boolean => this.selectionKernelSeq.get(groupName) === requestSeq;
    const selectionStillCurrent = (): boolean => selectionIsLatest() && ownerIsCurrent();
    const params: (string | number | boolean)[] = expectedIdentity === null ?
      [groupName, proxyName] : [groupName, proxyName, JSON.stringify(expectedIdentity)];
    const finishCommit = beginSelectionCommit();
    try {
      const raw = await this.requestSelectionChange(client, groupName, params, ownerIsCurrent);
      if (raw === null || !ownerIsCurrent()) return false;
      // 成功时内核返回空串（VpnAbility 转成 {"status":"ok"}）；其他结构按失败处理。
      parseChangeProxyResult(raw);
      // 每次读组都会替换整张表。新选择生效前采集的快照不能回写任何组。
      this.publishedGroupSeq = ++this.groupQuerySeq;
      this.selectionKernelSeq.set(groupName, requestSeq);
      if (expectedIdentity !== null && !(await this.confirmRuntimeIdentity(expectedIdentity, epoch, uid))) {
        return false;
      }
      if (!selectionStillCurrent()) return false;
      let persistenceError: Error | null = null;
      if (repository && uid.length > 0) {
        // Validate again before writing the persisted index; an epoch/profile/runtime change
        // before or during persistence must never apply a local selection or touch the index.
        if (expectedIdentity !== null && !(await this.confirmRuntimeIdentity(expectedIdentity, epoch, uid))) {
          return false;
        }
        if (!selectionStillCurrent()) return false;
        const kernelGuard = expectedIdentity === null ? null :
          async (expected: ProxySelectionIdentity): Promise<boolean> => {
            if (!selectionStillCurrent()) return false;
            return this.confirmRuntimeIdentity(expected, epoch, uid);
          };
        try {
          await repository.setProxySelection(uid, groupName, proxyName, expectedIdentity, kernelGuard, switchEpoch);
        } catch (error) {
          persistenceError = error as Error;
        }
        if (persistenceError !== null &&
          (persistenceError as Error).message.indexOf('CONFIG_IDENTITY_MISMATCH') >= 0) {
          // Ownership/version changed before or during the repository write: never advance local display.
          return false;
        }
        if (!selectionStillCurrent()) return false;
        if (expectedIdentity !== null && !(await this.confirmRuntimeIdentity(expectedIdentity, epoch, uid))) {
          return false;
        }
        if (!selectionStillCurrent()) return false;
        if (persistenceError === null && groupName === 'GLOBAL') this.savedGlobal = proxyName;
      }
      if (!selectionStillCurrent()) return false;
      // The kernel change and its identity are confirmed: show it locally even if persistence failed.
      this.applySelectionLocally(groupName, proxyName);
      this.notify();
      if (persistenceError !== null) {
        // The next mode reload reads the saved selection, not GLOBAL.now.
        if (groupName === 'GLOBAL' && this.mode !== 'global' && standaloneGlobal(this.groups, this.proxies)) {
          this.savedGlobal = '';
          throw new Error(I18n.t('global_choice_save_failed'));
        }
        console.warn('[ProxyViewModel] 节点选择持久化失败（内核已切换）: ' + persistenceError.message);
      }
    } finally {
      finishCommit();
    }
    try {
      await this.queryGroups(this.refreshEpoch, client, uid, this.profileCacheKey, this.runtimeToken,
        this.configRevision, selectionStillCurrent);
    } catch (error) {
      console.warn('[ProxyViewModel] 切换后刷新代理组失败: ' + (error as Error).message);
    }
    if (!selectionStillCurrent()) return false;
    this.notify();
    return true;
  }

  /** Queue ChangeProxy per group without blocking other groups; rejections never break the queue. */
  private async requestSelectionChange(client: ClashClient, groupName: string,
    params: (string | number | boolean)[], ownerIsCurrent: () => boolean): Promise<string | null> {
    const previous = this.selectionChains.get(groupName);
    // When this group is idle, issue the RPC in the caller's current turn so a
    // single selection keeps its immediate kernel request semantics; only a
    // later selection for the same group waits behind the still-active tail.
    const send = async (): Promise<string | null> => {
      if (!ownerIsCurrent()) return null;
      return client.request(RpcMethod.ChangeProxy, params);
    };
    const run = previous === undefined ? send() : previous.then(send);
    const tail: Promise<void> = run.then((): void => {}, (): void => {});
    this.selectionChains.set(groupName, tail);
    try {
      return await run;
    } finally {
      if (this.selectionChains.get(groupName) === tail) {
        this.selectionChains.delete(groupName);
      }
    }
  }

  /**
   * 通过真实 UpdateProvider RPC 同步拉取一次供应商资源。
   * 只有 RPC 成功且返回 status="ok" 才继续；失败直接抛出真实错误，不改本地状态、不伪造成功。
   * 成功后作废旧列表、清空过期的本地测速记录并回读内核真实的代理组/节点。
   * 返回代理组回读是否成功；资源更新本身已被内核确认，回读失败只影响展示的新鲜度。
   */
  async updateProvider(name: string): Promise<boolean> {
    const providerName = name.trim();
    if (providerName.length === 0) {
      throw new Error('缺少供应商名称');
    }
    const client = this.client;
    const hasIdentity = typeof this.profileUid === 'string' && this.profileUid.length > 0 &&
      typeof this.profileCacheKey === 'string' && this.profileCacheKey.length > 0 &&
      typeof this.runtimeToken === 'string' && this.runtimeToken.length > 0 &&
      typeof this.configRevision === 'number' && Number.isFinite(this.configRevision) && this.configRevision >= 0;
    const expectedIdentity: ProxySelectionIdentity | null = hasIdentity ? {
      profileId: this.profileUid,
      configVersion: this.profileCacheKey,
      configRevision: this.configRevision,
      runtimeToken: this.runtimeToken
    } : null;
    const identityEpoch = this.refreshEpoch;
    const identityUid = this.profileUid;
    const providerParams: (string | number | boolean)[] = expectedIdentity === null ?
      [providerName] : [providerName, JSON.stringify(expectedIdentity)];
    const legacyStillCurrent = (): boolean =>
      identityEpoch === this.refreshEpoch && identityUid === this.profileUid &&
      !(typeof this.profileUid === 'string' && this.profileUid.length > 0 &&
        typeof this.profileCacheKey === 'string' && this.profileCacheKey.length > 0 &&
        typeof this.runtimeToken === 'string' && this.runtimeToken.length > 0 &&
        typeof this.configRevision === 'number' && Number.isFinite(this.configRevision) && this.configRevision >= 0);
    const raw = await client.request(RpcMethod.UpdateProvider, providerParams, PROVIDER_UPDATE_TIMEOUT_MS);
    parseUpdateProviderResult(raw);
    if (expectedIdentity !== null) {
      if (!(await this.confirmRuntimeIdentity(expectedIdentity, identityEpoch, identityUid))) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
    } else if (!legacyStillCurrent()) {
      throw new Error('CONFIG_IDENTITY_MISMATCH');
    }
    // 内核已确认更新。作废更新前发出的列表查询，避免旧节点/旧延迟晚到覆盖新资源。
    const epoch = ++this.refreshEpoch;
    this.loading = false;
    this.waitingForCore = false;
    this.error = '';
    this.delays = {};
    this.delayAt = {};
    this.cancelDelayTests();
    this.delayBook.reset();
    this.syncTesting();
    this.notify();
    let refreshed = true;
    try {
      await this.queryGroups(epoch, client);
    } catch (error) {
      refreshed = false;
      console.warn('[ProxyViewModel] 资源更新后刷新代理组失败: ' + (error as Error).message);
    }
    this.notify();
    return refreshed;
  }

  /** 本地立即落地选择：组对象与 proxies 映射引用同一批对象。 */
  private applySelectionLocally(groupName: string, proxyName: string): void {
    for (let i = 0; i < this.groups.length; i++) {
      if (this.groups[i].name === groupName) {
        this.groups[i].now = proxyName;
      }
    }
  }

  /** REJECT deliberately blocks connections and has no measurable latency. */
  canProbe(name: string): boolean {
    const type = this.proxies[name]?.type ?? '';
    return name !== 'REJECT' && name !== 'REJECT-DROP' && type !== 'Reject' && type !== 'RejectDrop';
  }

  /** 仅隔离内核确认是不同对象的同名项；同一节点跨组引用共享历史。 */
  proxyForGroup(name: string, groupName: string): Proxy | undefined {
    return this.ambiguousProxyNames.has(name) ? this.scopedProxies[groupName]?.[name] : this.proxies[name];
  }

  storageKeyFor(name: string, groupName: string = ''): string {
    return groupName.length > 0 && this.ambiguousProxyNames.has(name) ? delayScopeKey(name, groupName) : name;
  }

  private recordDelayResult(name: string, groupName: string, delay: number, now: number): void {
    const key = this.storageKeyFor(name, groupName);
    this.delays[key] = delay;
    this.delayAt[key] = now;
  }

  private hasProbeMember(session: ProbeSession, name: string, group: string): boolean {
    if (!group || session.identity === null) return true;
    let members = session.members.get(group);
    if (!members) {
      // 大组只构建一次成员集合，避免逐节点重复全表查找。
      members = new Set<string>(this.proxies[group]?.all ?? []);
      session.members.set(group, members);
    }
    return members.has(name) && this.proxyForGroup(name, group) !== undefined;
  }

  private async probeOne(name: string, token: number, session: ProbeSession, groupName: string = ''): Promise<number> {
    const client = session.client;
    const expected = session.identity;
    const current = (): boolean => this.client === client && this.switchEpoch() === session.switchEpoch &&
      this.sameRuntimeIdentity(expected, this.runtimeIdentity());
    const key = this.storageKeyFor(name, groupName);
    // Wait for a slot before starting the RPC deadline. Queued nodes cannot falsely time out.
    await delayProbeSlots.acquire();
    let delay: number = DELAY_PROBE_ERROR;
    try {
      if (!this.delayBook.isPending(key, token)) return -1;
      // 等待并发槽期间可能发生同 UID 重新加载。发送前以宿主实际身份为准。
      if (expected !== null) {
        const rawState = await client.request(RpcMethod.QueryTunnelState, ['core-only'], 5000);
        if (!this.delayBook.isPending(key, token)) return -1;
        if (!this.sameRuntimeIdentity(expected, JSON.parse(rawState) as ProxySelectionIdentity)) {
          this.cancelDelayTests();
          return -1;
        }
      }
      if (!current() || this.storageKeyFor(name, groupName) !== key) {
        this.cancelDelayTests();
        return -1;
      }
      // 缺失或无法消歧的成员只影响自身，不能中断整批其他合法任务。
      if (this.hasProbeMember(session, name, groupName)) {
        const params: (string | number | boolean)[] = groupName.length > 0 ? [name, groupName] : [name];
        const raw = await client.request(RpcMethod.HealthCheck, params, singleDelayProbeTimeoutMs());
        delay = readProbeDelay(raw);
      }
    } catch (error) {
      console.warn('[ProxyViewModel] 单节点测速 RPC 失败: ' + (error as Error).message);
    } finally {
      delayProbeSlots.release();
    }
    if (!current() && this.delayBook.isPending(key, token)) {
      this.cancelDelayTests();
      return -1;
    }
    if (this.delayBook.finish(key, token, delay)) {
      this.recordDelayResult(name, groupName, delay, Date.now());
      this.syncTesting();
      this.notify();
      return delay;
    }
    return this.localDelayOf(key);
  }

  // A cached list can survive the offline preview process. Every explicit
  // measurement must acquire a live core on demand, without starting TUN.
  private async prepareProbeClient(run: number): Promise<ProbeSession> {
    const identity = this.runtimeIdentity();
    const switchEpoch = this.switchEpoch();
    const members = new Map<string, Set<string>>();
    if (!this.context) return { client: this.client, identity, switchEpoch, members };
    const context = this.context as common.UIAbilityContext;
    const uid = this.profileUid;
    const version = this.profileCacheKey;
    const current = (): boolean => run === this.delayGroupRun && uid === this.profileUid &&
      version === this.profileCacheKey && switchEpoch === this.switchEpoch() &&
      this.sameRuntimeIdentity(identity, this.runtimeIdentity());
    const token = await waitForPreviewReadLease(current);
    if (token === 0) throw new Error(I18n.t('subscription_operation_busy'));
    try {
      const repository = new ProfileRepository(context);
      const store = await repository.list();
      if (!current() || !uid || store.current !== uid || !version ||
        await repository.profileContentVersion(uid) !== version || !current()) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      let loaded = false;
      const client = await ensureCoreProfile(context, uid, false, false, token, version, (): void => { loaded = true; });
      if (!current()) throw new Error('CONFIG_IDENTITY_MISMATCH');
      // 只有本次持有租约时主动恢复的同正文预览，才能采用新 token。重新读取其成员映射。
      if (loaded) {
        await this.queryGroups(this.refreshEpoch, client, uid, version, '', -1, current);
        if (run !== this.delayGroupRun || uid !== this.profileUid || version !== this.profileCacheKey ||
          switchEpoch !== this.switchEpoch()) throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      const live = this.runtimeIdentity();
      if (identity !== null && live === null) throw new Error('CONFIG_IDENTITY_MISMATCH');
      this.client = client;
      return { client, identity: live, switchEpoch, members };
    } catch (error) {
      if (run === this.delayGroupRun && (error as Error).message === 'CONFIG_IDENTITY_MISMATCH') {
        this.cancelDelayTests();
      }
      throw error as Error;
    } finally {
      releaseProfileLease(token);
    }
  }

  /** Register work synchronously so a second group joins an already queued probe. */
  private enqueueProbe(name: string, groupName: string, run: number): Promise<number> {
    const key = this.storageKeyFor(name, groupName);
    const existing = this.probeTasks.get(key);
    if (existing !== undefined) return existing;
    const token = this.delayBook.begin(key);
    if (this.probeClientPromise === null) {
      this.probeClientPromise = this.prepareProbeClient(run);
    }
    const preparation = this.probeClientPromise as Promise<ProbeSession>;
    const task = this.executeQueuedProbe(name, groupName, key, token, run, preparation);
    this.probeTasks.set(key, task);
    return task;
  }

  private async executeQueuedProbe(name: string, groupName: string, key: string, token: number,
    run: number, preparation: Promise<ProbeSession>): Promise<number> {
    try {
      const session = await preparation;
      if (run !== this.delayGroupRun || !this.delayBook.isPending(key, token)) return -1;
      return await this.probeOne(name, token, session, groupName);
    } catch (_) {
      if (this.delayBook.finish(key, token, DELAY_PROBE_ERROR)) {
        this.recordDelayResult(name, groupName, DELAY_PROBE_ERROR, Date.now());
        this.syncTesting();
        this.notify();
      }
      return this.localDelayOf(key);
    } finally {
      if (run === this.delayGroupRun) {
        this.probeTasks.delete(key);
        if (this.probeTasks.size === 0) this.probeClientPromise = null;
      }
    }
  }

  private async refreshAfterProbes(run: number): Promise<void> {
    try {
      if (run === this.delayGroupRun && this.probeTasks.size === 0) await this.queryGroups();
    } catch (_) {
      // Keep independently obtained measurements when the final read fails.
    }
    if (run === this.delayGroupRun) this.notify();
  }

  aiProbeStamp(name: string, group: string): string {
    const parts: string[] = [name, group, JSON.stringify(this.runtimeIdentity()), String(this.switchEpoch()),
      String(this.delayGroupRun), this.profileCacheKey, this.proxies[group]?.now ?? ''];
    let node = this.proxyForGroup(name, group);
    for (let i = 0; i < 16 && node; i++) {
      parts.push(node.name, node.type, node.now ?? '');
      if (!node.now) break;
      node = this.proxyForGroup(node.now, node.name);
    }
    return JSON.stringify(parts);
  }

  async testAiProbe(name: string, group: string, stopped: () => boolean,
    progress: (sample: AiSnapshot) => void): Promise<void> {
    const run = this.delayGroupRun;
    beginDelayProbeUse();
    try {
      const session = await this.prepareProbeClient(run);
      const stamp = this.aiProbeStamp(name, group);
      const current = (): boolean => !stopped() && stamp === this.aiProbeStamp(name, group) && run === this.delayGroupRun &&
        session.client === this.client && session.switchEpoch === this.switchEpoch() &&
        this.sameRuntimeIdentity(session.identity, this.runtimeIdentity());
      if (!current() || !this.hasProbeMember(session, name, group)) throw new Error('cancelled');
      const payload: AiRequest = {
        identity: session.identity,
        'proxy-name': name, 'group-name': group
      };
      const raw = await session.client.request(RpcMethod.AiProbe,
        ['start', JSON.stringify(payload)], 5000);
      let sample = JSON.parse(raw) as AiSnapshot;
      const id = sample.taskId;
      try {
        while (current() && sample.state === 'running' && id.length > 0) {
          progress(sample);
          await new Promise<void>((resolve) => { setTimeout(resolve, 250); });
          if (!current()) break;
          sample = JSON.parse(await session.client.request(RpcMethod.AiProbe,
            ['query', id], 3000)) as AiSnapshot;
          if (sample.taskId !== id) throw new Error('mismatch');
        }
        if (!current()) throw new Error('cancelled');
        progress(sample);
      } finally {
        if (id && sample.state === 'running') {
          await session.client.request(RpcMethod.AiProbe, ['cancel', id], 3000);
        }
      }
    } finally {
      endDelayProbeUse();
    }
  }

  /** Bandwidth uses the same profile guard as latency, with one active native transfer. */
  async testBandwidth(name: string, group: string, download: string, upload: string,
    downMiB: number, upMiB: number, stopped: () => boolean,
    progress: (sample: BandwidthSnapshot) => void): Promise<void> {
    const run = this.delayGroupRun;
    beginDelayProbeUse();
    try {
      const session = await this.prepareProbeClient(run);
      const current = (): boolean => !stopped() && run === this.delayGroupRun &&
        session.client === this.client && session.switchEpoch === this.switchEpoch() &&
        this.sameRuntimeIdentity(session.identity, this.runtimeIdentity());
      if (!current() || !this.hasProbeMember(session, name, group)) throw new Error('cancelled');
      const payload: BandwidthRequest = {
        identity: session.identity,
        'proxy-name': name, 'group-name': group, 'download-url': download.trim(),
        'upload-url': upload.trim(), 'download-bytes': downMiB * 1048576, 'upload-bytes': upMiB * 1048576
      };
      const raw = await session.client.request(RpcMethod.BandwidthTest,
        ['start', JSON.stringify(payload)], 5000);
      let sample = JSON.parse(raw) as BandwidthSnapshot;
      const id = sample.taskId;
      try {
        while (current() && sample.state === 'running' && id.length > 0) {
          progress(sample);
          await new Promise<void>((resolve) => { setTimeout(resolve, 250); });
          if (!current()) break;
          sample = JSON.parse(await session.client.request(RpcMethod.BandwidthTest,
            ['query', id], 3000)) as BandwidthSnapshot;
          if (sample.taskId !== id) throw new Error('mismatch');
        }
        if (!current()) throw new Error('cancelled');
        progress(sample);
      } finally {
        if (id && sample.state === 'running') {
          await session.client.request(RpcMethod.BandwidthTest, ['cancel', id], 3000);
        }
      }
    } finally {
      endDelayProbeUse();
    }
  }

  /** Single-node and group tests share the same identity queue and six native slots. */
  async testDelay(name: string, groupName: string = ''): Promise<number> {
    const key = this.storageKeyFor(name, groupName);
    if (!this.canProbe(name)) return this.localDelayOf(key);
    const existing = this.probeTasks.get(key);
    if (existing !== undefined) return existing;
    const run = this.delayGroupRun;
    const guarded = this.context !== null;
    if (guarded) beginDelayProbeUse();
    try {
      const task = this.enqueueProbe(name, groupName, run);
      this.syncTesting();
      this.notify();
      const result = await task;
      await this.refreshAfterProbes(run);
      return result;
    } finally {
      if (guarded) endDelayProbeUse();
    }
  }

  /** Multiple groups may queue concurrently. Overlapping identities join the same pending work. */
  async testGroup(group: ProxyGroup): Promise<Record<string, number>> {
    const results: Record<string, number> = {};
    if (this.testingGroups.has(group.name) || this.activeGroupMembers.has(group.name)) return results;
    const names: string[] = [];
    const keys: Set<string> = new Set();
    for (const name of group.all) {
      const key = this.storageKeyFor(name, group.name);
      if (this.canProbe(name) && !keys.has(key)) {
        names.push(name);
        keys.add(key);
      }
    }
    if (names.length === 0) return results;
    const run = this.delayGroupRun;
    const guarded = this.context !== null;
    if (guarded) beginDelayProbeUse();
    // A later partially overlapping batch also reuses measurements that
    // already finished in an ongoing group. A fully finished group can be retested.
    const covered: Set<string> = new Set();
    this.activeGroupMembers.forEach((members: Set<string>) => {
      members.forEach((key: string) => covered.add(key));
    });
    const reuseCovered = Array.from(keys).some((key: string) => !covered.has(key) || this.delayBook.isTesting(key));
    this.activeGroupMembers.set(group.name, keys);
    try {
      const tasks: Promise<number>[] = [];
      const taskNames: string[] = [];
      for (const name of names) {
        const key = this.storageKeyFor(name, group.name);
        if (reuseCovered && covered.has(key) && !this.probeTasks.has(key)) {
          results[name] = this.localDelayOf(key);
          continue;
        }
        taskNames.push(name);
        tasks.push(this.enqueueProbe(name, group.name, run));
      }
      this.syncTesting();
      this.notify();
      const values = await Promise.all(tasks);
      if (run === this.delayGroupRun) {
        for (let i = 0; i < taskNames.length; i++) results[taskNames[i]] = values[i];
      }
    } finally {
      if (run === this.delayGroupRun) {
        this.activeGroupMembers.delete(group.name);
        this.syncTesting();
        this.notify();
        await this.refreshAfterProbes(run);
      }
      if (guarded) endDelayProbeUse();
    }
    return run === this.delayGroupRun ? results : {};
  }

  /** Stop scheduling on page departure/profile switch. Already-started probes may finish in the core. */
  cancelDelayTests(): void {
    const changed = this.testingGroups.size > 0 || this.testing.size > 0;
    ++this.delayGroupRun;
    this.delayBook.cancelPending();
    this.probeTasks.clear();
    this.probeClientPromise = null;
    this.activeGroupMembers.clear();
    this.syncTesting();
    if (changed) this.notify();
  }

  private syncTesting(): void {
    const pending: Set<string> = new Set(this.delayBook.testingKeys());
    this.testing = pending;
    const covered: Set<string> = new Set();
    const groups: Set<string> = new Set();
    this.activeGroupMembers.forEach((keys: Set<string>, name: string) => {
      let hasPending = false;
      keys.forEach((key: string) => {
        covered.add(key);
        if (pending.has(key)) hasPending = true;
      });
      if (hasPending) groups.add(name);
    });
    // Identical groups (or fully covered subsets) follow the same batch instead
    // of exposing a clickable button that would issue duplicate measurements.
    if (covered.size > 0) {
      for (const group of this.groups) {
        if (groups.has(group.name)) continue;
        let allCovered = true;
        let hasPending = false;
        for (const name of group.all) {
          if (!this.canProbe(name)) continue;
          const key = this.storageKeyFor(name, group.name);
          if (!covered.has(key)) { allCovered = false; break; }
          if (pending.has(key)) hasPending = true;
        }
        if (allCovered && hasPending) groups.add(group.name);
      }
    }
    this.testingGroups = groups;
  }

  private localDelayOf(name: string): number {
    return typeof this.delays[name] === 'number' ? this.delays[name] : -1;
  }

  /**
   * 页面展示用的延迟：本地测速与内核 history 按最新可确认时间归并；
   * 传入 groupName 时优先读取该组的独立测速结果，避免不同供应商同名节点串组展示。
   */
  delayDisplay(name: string, now: number, groupName: string = ''): DelayDisplay {
    if (!this.canProbe(name)) return { state: 'unknown', value: -1 };
    const ambiguous = this.ambiguousProxyNames.has(name);
    if (ambiguous && groupName.length === 0) return { state: 'unknown', value: -1 };
    const lookupKey = this.storageKeyFor(name, groupName);
    const proxy = ambiguous ? this.scopedProxies[groupName]?.[name] : this.proxies[name];
    let historyDelay: number | undefined = undefined;
    let historyTime: number | string | undefined = undefined;
    if (proxy !== undefined && proxy.history !== undefined && proxy.history.length > 0) {
      const last = proxy.history[proxy.history.length - 1];
      historyDelay = last.delay;
      historyTime = last.time;
    }
    const localDelay = typeof this.delays[lookupKey] === 'number' ? this.delays[lookupKey] : undefined;
    const localAt = typeof this.delayAt[lookupKey] === 'number' ? this.delayAt[lookupKey] : undefined;
    return resolveDelayDisplay({
      testing: this.testing.has(lookupKey),
      localDelay: localDelay,
      localAt: localAt,
      historyDelay: historyDelay,
      historyTime: historyTime,
      now: now
    });
  }

  /** 过滤后的代理组 */
  filteredGroups(): ProxyGroup[] {
    if (!this.keyword.trim()) return this.groups;
    const kw = this.keyword.trim().toLowerCase();
    return this.groups.filter(g => {
      // 组名或成员名包含关键字
      if (g.name.toLowerCase().includes(kw)) return true;
      return g.all.some(n => n.toLowerCase().includes(kw));
    });
  }

  /** 展开/收起组 */
  toggleGroup(name: string): void {
    if (this.expanded.has(name)) {
      this.expanded.delete(name);
    } else {
      this.expanded.add(name);
    }
    this.notify();
  }

  /**
   * 首页默认展开首个相关组、其余保持折叠；已手动展开时不覆盖。
   * 纯增量方法，不改变既有刷新/测速/切换行为。
   */
  ensureDefaultExpanded(): void {
    if (this.expanded.size > 0 || this.groups.length === 0) {
      return;
    }
    this.expanded.add(this.groups[0].name);
    this.notify();
  }

  private notify(): void {
    this.onChange?.();
  }

  private async queryGroups(epoch: number = this.refreshEpoch, client: ClashClient = this.client,
    expectedUid: string = this.profileUid, expectedVersion: string = this.profileCacheKey,
    expectedRuntimeToken: string = this.runtimeToken, expectedRevision: number = this.configRevision,
    isStillCurrent?: () => boolean): Promise<void> {
    const seq = ++this.groupQuerySeq;
    const modeEpoch = confirmedModeEpoch;
    const raw = await client.request(RpcMethod.QueryProxyGroup);
    if (epoch !== this.refreshEpoch || seq < this.publishedGroupSeq || modeEpoch !== confirmedModeEpoch ||
      (isStillCurrent !== undefined && !isStillCurrent())) {
      return;
    }
    const data = JSON.parse(raw) as ProxiesResponse;
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(I18n.t('proxy_group_snapshot_invalid'));
    }
    // ClashBox 的 NAPI 直接返回代理映射；mihomo HTTP API 则包在 proxies 字段中。
    // 同时兼容两种结构，避免配置已经加载却被界面误判为空。
    const proxyMap = data.proxies ?? data as Record<string, Proxy>;
    if (typeof proxyMap !== 'object' || proxyMap === null || Array.isArray(proxyMap)) {
      throw new Error(I18n.t('proxy_group_snapshot_invalid'));
    }
    const nextProfileKey = typeof data.profileCacheKey === 'string' ? data.profileCacheKey : '';
    const responseProfileId = typeof data.profileId === 'string' ? data.profileId : '';
    const responseConfigVersion = typeof data.configVersion === 'string' ? data.configVersion : '';
    const responseRuntimeToken = typeof data.runtimeToken === 'string' ? data.runtimeToken : '';
    const responseRevision = typeof data.configRevision === 'number' && Number.isFinite(data.configRevision) ?
      data.configRevision : -1;
    // New kernels always return the full identity. Older kernels return no token; they may
    // still expose locally tracked profileId/configVersion and are verified by those fields.
    if (responseRuntimeToken.length > 0) {
      if (responseProfileId.length === 0 || responseConfigVersion.length === 0) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      if (expectedUid.length > 0 && responseProfileId !== expectedUid) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      if (expectedVersion.length > 0 && responseConfigVersion !== expectedVersion) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      if (nextProfileKey.length > 0 && nextProfileKey !== responseConfigVersion) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      if (expectedRuntimeToken.length > 0 && responseRuntimeToken !== expectedRuntimeToken) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      if (expectedRevision >= 0 && responseRevision >= 0 && responseRevision !== expectedRevision) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
    } else {
      if (responseProfileId.length > 0 && expectedUid.length > 0 && responseProfileId !== expectedUid) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      if (responseConfigVersion.length > 0 && expectedVersion.length > 0 &&
        responseConfigVersion !== expectedVersion) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
      if (expectedRuntimeToken.length > 0) {
        throw new Error('CONFIG_IDENTITY_MISMATCH');
      }
    }
    const nextGroups = Object.values(proxyMap).filter((proxy: Proxy) => proxy !== null &&
      typeof proxy === 'object' && isProxyGroup(proxy.type) && Array.isArray((proxy as ProxyGroup).all))
      .map((proxy: Proxy) => proxy as ProxyGroup);
    const nextIdentityKey = nextProfileKey.length > 0 ? nextProfileKey : responseConfigVersion;
    const previousKey = this.profileCacheKey;
    const configChanged = (previousKey.length > 0 && nextIdentityKey.length > 0 && nextIdentityKey !== previousKey) ||
      (expectedVersion.length > 0 && nextIdentityKey.length > 0 && nextIdentityKey !== expectedVersion) ||
      (expectedUid.length > 0 && this.profileUid.length > 0 && expectedUid !== this.profileUid);
    const hasPriorSnapshot = this.groups.length > 0 || Object.keys(this.proxies).length > 0;
    // A real profile/content switch invalidates every old node and delay before accepting the new snapshot.
    if (configChanged) {
      this.clearProfileSnapshot(true);
    }
    const usable = isUsableProxySnapshot(nextGroups, proxyMap as Record<string, Proxy>);
    if (!usable) {
      // An empty first response is the legacy initial state; every non-empty degenerate or
      // same-profile degraded response must keep the previous valid snapshot untouched.
      // Strong runtime identity means a new kernel answered; an empty snapshot from it is never a valid initial state.
      const firstEmptyLoad = !hasPriorSnapshot && !configChanged && nextGroups.length === 0 &&
        responseRuntimeToken.length === 0 && expectedRuntimeToken.length === 0;
      if (!firstEmptyLoad) {
        throw new Error(I18n.t('proxy_group_snapshot_invalid'));
      }
    }
    const nextAmbiguous = new Set<string>(data.ambiguousProxyNames ?? []);
    // A provider refresh may change which names need scoping. Never write a
    // late result using an identity rule different from the one at launch.
    if (nextAmbiguous.size !== this.ambiguousProxyNames.size ||
      Array.from(nextAmbiguous).some((name: string) => !this.ambiguousProxyNames.has(name))) {
      this.delays = {};
      this.delayAt = {};
      this.cancelDelayTests();
      this.delayBook.reset();
    }
    this.publishedGroupSeq = seq;
    this.ambiguousProxyNames = nextAmbiguous;
    this.scopedProxies = data.scopedProxies ?? {};
    this.proxies = proxyMap;
    this.profileCacheKey = nextProfileKey.length > 0 ? nextProfileKey : responseConfigVersion;
    this.matchTarget = data.matchTarget ?? '';
    this.mode = data.mode ?? this.mode;
    this.groups = nextGroups;
    if (responseRuntimeToken.length > 0) {
      if (responseProfileId.length > 0) this.profileUid = responseProfileId;
      this.runtimeToken = responseRuntimeToken;
      this.configRevision = responseRevision >= 0 ? responseRevision : expectedRevision;
    } else {
      // Legacy kernel: never keep a stale strong token/revision after a downgrade.
      this.runtimeToken = '';
      this.configRevision = responseRevision >= 0 ? responseRevision : -1;
      if (responseProfileId.length > 0 && this.profileUid.length === 0) this.profileUid = responseProfileId;
    }
  }
}
