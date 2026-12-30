import { http } from '@kit.NetworkKit';
import { bundleManager } from '@kit.AbilityKit';

const RELEASE_API: string = 'https://api.github.com/repos/LanceC417/clashh/releases/latest';
const DAY_MS: number = 24 * 60 * 60 * 1000;
const RELEASE_STATE_KEY: string = 'ClashH.releaseState';
const RELEASE_AUTO_KEY: string = 'ClashH.releaseAutoCheck';
const LAST_CHECK_KEY: string = 'ClashH.lastReleaseCheckAt';
const IGNORED_KEY: string = 'ClashH.ignoredReleaseTag';
const NEW_TAG_KEY: string = 'ClashH.newReleaseTag';
const STATUS_KEY: string = 'ClashH.releaseCheckStatus';
const TAG_PATTERN: RegExp = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

interface ReleaseResponse { tag_name?: string; draft?: boolean; prerelease?: boolean; }
interface ReleaseState {
  autoCheck: boolean;
  lastCheckAt: number;
  ignoredTag: string;
  newTag: string;
  status: string;
}

function defaultReleaseState(): ReleaseState {
  return { autoCheck: false, lastCheckAt: 0, ignoredTag: '', newTag: '', status: '' };
}

function validReleaseTag(tag: string): boolean {
  return typeof tag === 'string' && /^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag) && TAG_PATTERN.test(tag);
}

function releaseTagParts(tag: string): number[] | null {
  const match = TAG_PATTERN.exec(tag);
  if (!match) return null;
  const parts: number[] = [];
  for (let i = 1; i <= 3; i++) {
    const value = Number(match[i]);
    if (!Number.isSafeInteger(value)) return null;
    parts.push(value);
  }
  return parts;
}

function compareReleaseTags(latest: string, installed: string): number | null {
  const a = releaseTagParts(latest);
  const b = releaseTagParts(installed);
  if (a === null || b === null) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return 1;
    if (a[i] < b[i]) return -1;
  }
  return 0;
}

function normalizedReleaseTag(tag: string): string {
  const parts = releaseTagParts(tag);
  if (parts === null) return '';
  return 'v' + parts[0] + '.' + parts[1] + '.' + parts[2];
}

function isNewerReleaseTag(candidate: string, installed: string): boolean {
  const comparison = compareReleaseTags(candidate, installed);
  return comparison !== null && comparison > 0;
}

export function newerReleaseTag(raw: string, installed: string): string {
  const valid = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  let result: ReleaseResponse;
  try { result = JSON.parse(raw) as ReleaseResponse; } catch (_) { throw new Error('invalid release'); }
  if (!result || result.draft !== false || result.prerelease !== false || typeof result.tag_name !== 'string') {
    throw new Error('invalid stable release');
  }
  const latest = valid.exec(result.tag_name);
  const current = valid.exec(installed);
  if (!latest || !current) throw new Error('invalid version');
  const tag = normalizedReleaseTag(result.tag_name);
  if (tag === '' || !isNewerReleaseTag(tag, installed)) return '';
  return tag;
}

let checking: boolean = false;
let initialized: boolean = false;
let state: ReleaseState = defaultReleaseState();

function installedVersionName(): string {
  try {
    const bundle = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
    return bundle && typeof bundle.versionName === 'string' ? bundle.versionName : '';
  } catch (_) {
    return '';
  }
}

function sanitizeStatus(raw: string): string {
  return raw === 'new' || raw === 'current' || raw === 'failed' ? raw : '';
}

function parseReleaseState(raw: string): ReleaseState {
  if (typeof raw !== 'string' || raw.length === 0) return defaultReleaseState();
  try {
    const parsed = JSON.parse(raw) as ReleaseState;
    if (!parsed || typeof parsed !== 'object') return defaultReleaseState();
    const lastCheckAt = typeof parsed.lastCheckAt === 'number' && Number.isFinite(parsed.lastCheckAt) && parsed.lastCheckAt > 0
      ? parsed.lastCheckAt : 0;
    return {
      autoCheck: parsed.autoCheck === true,
      lastCheckAt: lastCheckAt,
      ignoredTag: typeof parsed.ignoredTag === 'string' && validReleaseTag(parsed.ignoredTag) ? parsed.ignoredTag : '',
      newTag: typeof parsed.newTag === 'string' && validReleaseTag(parsed.newTag) ? parsed.newTag : '',
      status: sanitizeStatus(typeof parsed.status === 'string' ? parsed.status : '')
    };
  } catch (_) {
    return defaultReleaseState();
  }
}

function reconcileReleaseState(next: ReleaseState, installed: string): void {
  if (next.ignoredTag !== '' && !validReleaseTag(next.ignoredTag)) next.ignoredTag = '';
  const hadNewTag = next.newTag !== '';
  const validNewTag = hadNewTag && validReleaseTag(next.newTag);
  if (!validNewTag) {
    next.newTag = '';
    if (next.status === 'new') next.status = '';
    return;
  }
  const ignored = next.ignoredTag !== '' && next.newTag === next.ignoredTag;
  const installedCovers = installed !== '' && !isNewerReleaseTag(next.newTag, installed);
  if (ignored || installedCovers) {
    if (next.status === 'new' && installedCovers && !ignored) next.status = 'current';
    next.newTag = '';
    if (next.status === 'new') next.status = '';
    return;
  }
  if (next.status === 'new' && next.newTag === '') next.status = '';
}

function syncReleaseMirrors(): void {
  AppStorage.setOrCreate<boolean>(RELEASE_AUTO_KEY, state.autoCheck);
  AppStorage.setOrCreate<number>(LAST_CHECK_KEY, state.lastCheckAt);
  AppStorage.setOrCreate<string>(IGNORED_KEY, state.ignoredTag);
  AppStorage.setOrCreate<string>(NEW_TAG_KEY, state.newTag);
  AppStorage.setOrCreate<string>(STATUS_KEY, state.status);
}

function commitReleaseState(): void {
  const raw = JSON.stringify(state);
  AppStorage.setOrCreate<string>(RELEASE_STATE_KEY, raw);
  syncReleaseMirrors();
}

export function initReleaseCheck(): void {
  if (initialized) return;
  try {
    PersistentStorage.persistProp(RELEASE_STATE_KEY, '');
  } catch (_) {
    return;
  }
  initialized = true;
  const persisted = AppStorage.get<string>(RELEASE_STATE_KEY);
  state = parseReleaseState(typeof persisted === 'string' ? persisted : '');
  reconcileReleaseState(state, installedVersionName());
  const normalizedRaw = JSON.stringify(state);
  if (normalizedRaw !== persisted) AppStorage.setOrCreate<string>(RELEASE_STATE_KEY, normalizedRaw);
  syncReleaseMirrors();
}

export function setReleaseAutoCheck(value: boolean): void {
  if (!initialized) return;
  state.autoCheck = value === true;
  commitReleaseState();
}

export function ignoreReleaseTag(tag: string): void {
  if (!initialized || !validReleaseTag(tag)) return;
  state.ignoredTag = tag;
  if (state.newTag === tag) {
    state.newTag = '';
    if (state.status === 'new') state.status = '';
  }
  commitReleaseState();
}

export function releaseCheckUiUnavailable(): void {
  initialized = false;
}

export async function checkAppRelease(manual: boolean = false): Promise<void> {
  if (!initialized) initReleaseCheck();
  if (!initialized || checking) return;
  if (!manual && state.autoCheck !== true) return;
  const now = Date.now();
  const last = state.lastCheckAt;
  if (!manual && last > 0 && now >= last && now - last < DAY_MS) return;
  checking = true;
  state.status = 'checking';
  syncReleaseMirrors();
  const request = http.createHttp();
  try {
    const installed = installedVersionName();
    if (installed === '') throw new Error('installed version unavailable');
    const response = await request.request(RELEASE_API, {
      method: http.RequestMethod.GET, connectTimeout: 5000, readTimeout: 5000,
      expectDataType: http.HttpDataType.STRING,
      header: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'ClashBorbo-release-check' }
    });
    if (response.responseCode !== 200 || typeof response.result !== 'string' || response.result.length > 1048576) {
      throw new Error('release check failed');
    }
    const tag = newerReleaseTag(response.result, installed);
    if (tag !== '' && tag !== state.ignoredTag) {
      state.newTag = tag;
      state.status = 'new';
    } else if (tag !== '' && tag === state.ignoredTag) {
      state.newTag = '';
      state.status = '';
    } else {
      state.newTag = '';
      state.status = 'current';
    }
    state.lastCheckAt = Date.now();
    commitReleaseState();
  } catch (_) {
    state.status = 'failed';
    commitReleaseState();
  } finally {
    request.destroy();
    checking = false;
  }
}
