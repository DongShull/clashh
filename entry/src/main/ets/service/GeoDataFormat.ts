// GeoDataFormat：Geo 数据库（GeoIP / GeoSite / MMDB / ASN）纯逻辑层。
// 负责资源清单、格式校验（MMDB 元数据解析 + V2Ray GeoIP/GeoSite protobuf 流式校验）、
// 版本/日期提取、远端发布比对、错误分类、元数据持久化与内置文件保护判定。
// 不依赖 HarmonyOS Kit，便于在宿主 Node 测试中直接运行真实生产代码。

export type GeoResourceId = 'geoip' | 'geosite' | 'mmdb' | 'asn';
export type GeoFormatKind = 'dat' | 'mmdb';
export type GeoSourceKind = 'bundled' | 'online';

export type GeoErrorCode =
  | 'offline'
  | 'timeout'
  | 'http_status'
  | 'size_limit'
  | 'truncated'
  | 'validation_failed'
  | 'checksum_mismatch'
  | 'io_failed'
  | 'busy'
  | 'unknown';

export interface GeoResourceSpec {
  id: GeoResourceId;
  displayName: string;
  fileName: string;
  assetName: string;
  url: string;
  sha256Url: string;
  format: GeoFormatKind;
  minBytes: number;
  maxBytes: number;
}

export interface GeoFileMeta {
  source: GeoSourceKind;
  size: number;
  mtimeMs: number;
  updatedAt: number;
  buildEpoch: number;
  versionTag: string;
  etag: string;
  remoteUpdatedAt: string;
  sha256: string;
}

export interface GeoMetaStore {
  version: number;
  autoCheck: boolean;
  autoUpdate: boolean;
  lastCheckAt: number;
  lastCheckError: string;
  files: Record<string, GeoFileMeta>;
}

export interface GeoRemoteAsset {
  id: GeoResourceId;
  assetName: string;
  size: number;
  updatedAt: string;
  versionLabel: string;
  sha256: string;
  downloadUrl: string;
}

export interface GeoReleaseInfo {
  tagName: string;
  publishedAt: string;
  assets: Record<string, GeoRemoteAsset>;
}

export interface MmdbMetadataInfo {
  valid: boolean;
  majorVersion: number;
  minorVersion: number;
  databaseType: string;
  buildEpoch: number;
  nodeCount: number;
  recordSize: number;
  reason: string;
}

export interface GeoValidationResult {
  valid: boolean;
  reason: string;
  buildEpoch: number;
  databaseType: string;
  entryCount: number;
}

export interface GeoProgressInfo {
  receivedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface GeoClassifiedError {
  code: GeoErrorCode;
  detail: string;
}

export interface GeoSizeCheckResult {
  ok: boolean;
  code: GeoErrorCode | '';
  reason: string;
}

export const GEO_META_FILE_NAME: string = 'geo_resources_meta.json';
export const GEO_RELEASE_API_URL: string = 'https://api.github.com/repos/MetaCubeX/meta-rules-dat/releases/tags/latest';
export const GEO_AUTO_CHECK_INTERVAL_MS: number = 24 * 60 * 60 * 1000;
export const GEO_MAX_FILE_BYTES: number = 128 * 1024 * 1024;
export const GEO_MIN_FILE_BYTES: number = 4096;
export const GEO_MMDB_TAIL_SCAN_BYTES: number = 128 * 1024;

export const GEO_RESOURCES: GeoResourceSpec[] = [
  {
    id: 'geoip',
    displayName: 'GeoIP',
    fileName: 'GeoIP.dat',
    assetName: 'geoip.dat',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.dat',
    sha256Url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.dat.sha256sum',
    format: 'dat',
    minBytes: GEO_MIN_FILE_BYTES,
    maxBytes: GEO_MAX_FILE_BYTES
  },
  {
    id: 'geosite',
    displayName: 'GeoSite',
    fileName: 'GeoSite.dat',
    assetName: 'geosite.dat',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat',
    sha256Url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat.sha256sum',
    format: 'dat',
    minBytes: GEO_MIN_FILE_BYTES,
    maxBytes: GEO_MAX_FILE_BYTES
  },
  {
    id: 'mmdb',
    displayName: 'MMDB',
    fileName: 'geoip.metadb',
    assetName: 'geoip.metadb',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.metadb',
    sha256Url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.metadb.sha256sum',
    format: 'mmdb',
    minBytes: GEO_MIN_FILE_BYTES,
    maxBytes: GEO_MAX_FILE_BYTES
  },
  {
    id: 'asn',
    displayName: 'ASN',
    fileName: 'ASN.mmdb',
    assetName: 'GeoLite2-ASN.mmdb',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/GeoLite2-ASN.mmdb',
    sha256Url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/GeoLite2-ASN.mmdb.sha256sum',
    format: 'mmdb',
    minBytes: GEO_MIN_FILE_BYTES,
    maxBytes: GEO_MAX_FILE_BYTES
  }
];

export function findGeoResourceSpec(id: string): GeoResourceSpec | null {
  for (let i = 0; i < GEO_RESOURCES.length; i++) {
    if (GEO_RESOURCES[i].id === id) {
      return GEO_RESOURCES[i];
    }
  }
  return null;
}

export function findGeoResourceByFileName(fileName: string): GeoResourceSpec | null {
  const lower = fileName.toLowerCase();
  for (let i = 0; i < GEO_RESOURCES.length; i++) {
    if (GEO_RESOURCES[i].fileName.toLowerCase() === lower) {
      return GEO_RESOURCES[i];
    }
  }
  return null;
}

export function isAllowedGeoUrl(url: string): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith('https://')) return false;
  return trimmed.startsWith('https://github.com/MetaCubeX/meta-rules-dat/') ||
    trimmed.startsWith('https://api.github.com/repos/MetaCubeX/meta-rules-dat/') ||
    trimmed.startsWith('https://objects.githubusercontent.com/') ||
    trimmed.startsWith('https://release-assets.githubusercontent.com/');
}

export function defaultGeoMetaStore(): GeoMetaStore {
  return {
    version: 1,
    autoCheck: false,
    autoUpdate: false,
    lastCheckAt: 0,
    lastCheckError: '',
    files: {}
  };
}

function sanitizeIsoDate(value: Object | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return '';
  return trimmed;
}

function sanitizeHex64(value: Object | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : '';
}

function sanitizePositiveInt(value: Object | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function parseGeoMetaStore(raw: string): GeoMetaStore {
  const fallback = defaultGeoMetaStore();
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback;
  try {
    const parsed = JSON.parse(raw) as Record<string, Object | undefined> | null;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const files: Record<string, GeoFileMeta> = {};
    const rawFiles = parsed['files'] as Record<string, Object | undefined> | undefined;
    if (rawFiles !== undefined && rawFiles !== null && typeof rawFiles === 'object' && !Array.isArray(rawFiles)) {
      for (let i = 0; i < GEO_RESOURCES.length; i++) {
        const id = GEO_RESOURCES[i].id;
        const entry = rawFiles[id] as Record<string, Object | undefined> | undefined;
        if (entry === undefined || entry === null || typeof entry !== 'object') continue;
        const sourceRaw = entry['source'];
        const source: GeoSourceKind = sourceRaw === 'online' ? 'online' : 'bundled';
        const etagRaw = entry['etag'];
        const versionRaw = entry['versionTag'];
        files[id] = {
          source: source,
          size: sanitizePositiveInt(entry['size']),
          mtimeMs: sanitizePositiveInt(entry['mtimeMs']),
          updatedAt: sanitizePositiveInt(entry['updatedAt']),
          buildEpoch: sanitizePositiveInt(entry['buildEpoch']),
          versionTag: typeof versionRaw === 'string' && versionRaw.length <= 64 ? versionRaw.trim() : '',
          etag: typeof etagRaw === 'string' && etagRaw.length <= 128 ? etagRaw.trim() : '',
          remoteUpdatedAt: sanitizeIsoDate(entry['remoteUpdatedAt']),
          sha256: sanitizeHex64(entry['sha256'])
        };
      }
    }
    const lastCheckErrorRaw = parsed['lastCheckError'];
    return {
      version: 1,
      autoCheck: parsed['autoCheck'] === true,
      autoUpdate: parsed['autoUpdate'] === true,
      lastCheckAt: sanitizePositiveInt(parsed['lastCheckAt']),
      lastCheckError: typeof lastCheckErrorRaw === 'string' && lastCheckErrorRaw.length <= 256 ? lastCheckErrorRaw : '',
      files: files
    };
  } catch (_) {
    return fallback;
  }
}

export function serializeGeoMetaStore(store: GeoMetaStore): string {
  const cleanFiles: Record<string, GeoFileMeta> = {};
  for (let i = 0; i < GEO_RESOURCES.length; i++) {
    const id = GEO_RESOURCES[i].id;
    const entry = store.files[id];
    if (entry !== undefined) {
      cleanFiles[id] = {
        source: entry.source === 'online' ? 'online' : 'bundled',
        size: sanitizePositiveInt(entry.size),
        mtimeMs: sanitizePositiveInt(entry.mtimeMs),
        updatedAt: sanitizePositiveInt(entry.updatedAt),
        buildEpoch: sanitizePositiveInt(entry.buildEpoch),
        versionTag: entry.versionTag.slice(0, 64),
        etag: entry.etag.slice(0, 128),
        remoteUpdatedAt: entry.remoteUpdatedAt.slice(0, 64),
        sha256: sanitizeHex64(entry.sha256)
      };
    }
  }
  const normalized: GeoMetaStore = {
    version: 1,
    autoCheck: store.autoCheck === true,
    autoUpdate: store.autoUpdate === true,
    lastCheckAt: sanitizePositiveInt(store.lastCheckAt),
    lastCheckError: store.lastCheckError.slice(0, 256),
    files: cleanFiles
  };
  return JSON.stringify(normalized);
}

/**
 * 决定 ClashVpnAbility.ensureGeoResources 是否需要从 HAP resfile 复制内置 Geo 文件。
 * 关键不变量：一旦用户通过应用内在线更新写入了有效的非空文件（source === 'online'），
 * 后续内核初始化绝不能用旧版内置文件覆盖它；只有文件缺失/空文件或仍为内置版本且大小变化时才复制。
 */
export function shouldCopyBundledGeo(
  targetExists: boolean,
  targetSize: number,
  sourceSize: number,
  metaEntry: GeoFileMeta | undefined
): boolean {
  if (!targetExists || !Number.isFinite(targetSize) || targetSize <= 0) {
    return true;
  }
  if (metaEntry !== undefined && metaEntry.source === 'online') {
    return false;
  }
  return targetSize !== sourceSize;
}

export function shouldRunAutoGeoCheck(autoCheck: boolean, lastCheckAt: number, nowMs: number): boolean {
  if (!autoCheck) return false;
  if (!Number.isFinite(nowMs) || nowMs <= 0) return false;
  if (!Number.isFinite(lastCheckAt) || lastCheckAt <= 0) return true;
  if (nowMs < lastCheckAt) return false;
  return (nowMs - lastCheckAt) >= GEO_AUTO_CHECK_INTERVAL_MS;
}

export function computeGeoProgress(receivedBytes: number, totalBytes: number): GeoProgressInfo {
  const received = Number.isFinite(receivedBytes) && receivedBytes > 0 ? Math.floor(receivedBytes) : 0;
  const total = Number.isFinite(totalBytes) && totalBytes > 0 ? Math.floor(totalBytes) : 0;
  if (total <= 0) {
    return { receivedBytes: received, totalBytes: 0, percent: -1 };
  }
  const rawPct = Math.floor((received * 100) / total);
  const clamped = rawPct < 0 ? 0 : (rawPct > 100 ? 100 : rawPct);
  return { receivedBytes: received, totalBytes: total, percent: clamped };
}

export function checkGeoDownloadSize(
  contentLength: number,
  receivedBytes: number,
  minBytes: number,
  maxBytes: number,
  finished: boolean
): GeoSizeCheckResult {
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, code: 'size_limit', reason: 'exceeds max size limit' };
  }
  if (Number.isFinite(receivedBytes) && receivedBytes > maxBytes) {
    return { ok: false, code: 'size_limit', reason: 'exceeds max size limit' };
  }
  if (!finished) {
    return { ok: true, code: '', reason: '' };
  }
  if (!Number.isFinite(receivedBytes) || receivedBytes <= 0) {
    return { ok: false, code: 'size_limit', reason: 'empty response body' };
  }
  if (Number.isFinite(contentLength) && contentLength > 0 && receivedBytes !== contentLength) {
    return { ok: false, code: 'truncated', reason: 'incomplete download (' + String(receivedBytes) + '/' + String(contentLength) + ')' };
  }
  if (receivedBytes < minBytes) {
    return { ok: false, code: 'size_limit', reason: 'file too small (' + String(receivedBytes) + ' bytes)' };
  }
  return { ok: true, code: '', reason: '' };
}

export function parseSha256Sum(text: string): string {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  const match = /^([0-9a-fA-F]{64})(?:\s+|$)/.exec(trimmed);
  if (!match) return '';
  return match[1].toLowerCase();
}

export function extractDateLabel(isoOrMs: string | number): string {
  let ms = 0;
  if (typeof isoOrMs === 'number') {
    ms = Number.isFinite(isoOrMs) && isoOrMs > 0 ? isoOrMs : 0;
  } else if (typeof isoOrMs === 'string' && isoOrMs.trim().length > 0) {
    const parsed = Date.parse(isoOrMs.trim());
    ms = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  if (ms <= 0) return '';
  const d = new Date(ms);
  const year = d.getFullYear();
  if (!Number.isFinite(year) || year < 2000 || year > 2100) return '';
  const pad = (v: number): string => v < 10 ? '0' + String(v) : String(v);
  return String(year) + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

export function formatGeoBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return String(Math.floor(bytes)) + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

// ---------------------------------------------------------------------------
// MaxMind DB (MMDB / MetaDB / ASN.mmdb) 二进制元数据校验与解析
// 规范：https://maxmind.github.io/MaxMind-DB/
// ---------------------------------------------------------------------------

const MMDB_METADATA_MARKER: number[] = [
  0xab, 0xcd, 0xef,
  0x4d, 0x61, 0x78, 0x4d, 0x69, 0x6e, 0x64, 0x2e, 0x63, 0x6f, 0x6d // "MaxMind.com"
];

function findLastMarker(bytes: Uint8Array, marker: number[]): number {
  const mLen = marker.length;
  if (bytes.length < mLen) return -1;
  for (let i = bytes.length - mLen; i >= 0; i--) {
    let matched = true;
    for (let j = 0; j < mLen; j++) {
      if (bytes[i + j] !== marker[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

interface MmdbDecodeResult {
  kind: 'string' | 'uint' | 'map' | 'array' | 'other';
  strVal: string;
  numVal: number;
  mapEntries: MmdbMapEntry[];
  nextOffset: number;
}

interface MmdbMapEntry {
  key: string;
  value: MmdbDecodeResult;
}

function decodeUtf8AsciiSafe(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  const end = Math.min(bytes.length, start + length);
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function readMmdbSize(bytes: Uint8Array, offset: number, baseSize: number): number[] {
  // returns [size, nextOffset] or [-1, offset]
  if (baseSize < 29) return [baseSize, offset];
  if (baseSize === 29) {
    if (offset >= bytes.length) return [-1, offset];
    return [29 + bytes[offset], offset + 1];
  }
  if (baseSize === 30) {
    if (offset + 1 >= bytes.length) return [-1, offset];
    return [285 + ((bytes[offset] << 8) | bytes[offset + 1]), offset + 2];
  }
  if (offset + 2 >= bytes.length) return [-1, offset];
  return [65821 + ((bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2]), offset + 3];
}

function readBigEndianUint(bytes: Uint8Array, start: number, length: number): number {
  let value = 0;
  for (let i = 0; i < length; i++) {
    value = value * 256 + bytes[start + i];
  }
  return value;
}

function decodeMmdbValue(bytes: Uint8Array, offset: number, depth: number): MmdbDecodeResult | null {
  if (depth > 8 || offset < 0 || offset >= bytes.length) return null;
  const ctrl = bytes[offset];
  let cursor = offset + 1;
  let dataType = (ctrl >>> 5) & 0x07;
  const sizeBits = ctrl & 0x1f;

  // Pointer type (1)
  if (dataType === 1) {
    const ptrSize = ((ctrl >>> 3) & 0x03);
    const skip = ptrSize === 0 ? 1 : (ptrSize === 1 ? 2 : (ptrSize === 2 ? 3 : 4));
    if (cursor + skip > bytes.length) return null;
    return { kind: 'other', strVal: '', numVal: 0, mapEntries: [], nextOffset: cursor + skip };
  }

  // Extended type (0)
  if (dataType === 0) {
    if (cursor >= bytes.length) return null;
    dataType = bytes[cursor] + 7;
    cursor += 1;
  }

  // Boolean (14): sizeBits is 0 or 1, zero payload bytes
  if (dataType === 14) {
    return { kind: 'other', strVal: '', numVal: sizeBits, mapEntries: [], nextOffset: cursor };
  }

  const sizeInfo = readMmdbSize(bytes, cursor, sizeBits);
  const size = sizeInfo[0];
  cursor = sizeInfo[1];
  if (size < 0) return null;

  // UTF-8 string (2)
  if (dataType === 2) {
    if (cursor + size > bytes.length) return null;
    return {
      kind: 'string',
      strVal: decodeUtf8AsciiSafe(bytes, cursor, size),
      numVal: 0,
      mapEntries: [],
      nextOffset: cursor + size
    };
  }

  // Unsigned integers: uint16 (5), uint32 (6), uint64 (9)
  if (dataType === 5 || dataType === 6 || dataType === 9) {
    if (size > 8 || cursor + size > bytes.length) return null;
    return {
      kind: 'uint',
      strVal: '',
      numVal: readBigEndianUint(bytes, cursor, size),
      mapEntries: [],
      nextOffset: cursor + size
    };
  }

  // Map (7)
  if (dataType === 7) {
    if (size > 64) return null;
    const entries: MmdbMapEntry[] = [];
    for (let i = 0; i < size; i++) {
      const k = decodeMmdbValue(bytes, cursor, depth + 1);
      if (k === null || k.kind !== 'string') return null;
      cursor = k.nextOffset;
      const v = decodeMmdbValue(bytes, cursor, depth + 1);
      if (v === null) return null;
      cursor = v.nextOffset;
      entries.push({ key: k.strVal, value: v });
    }
    return { kind: 'map', strVal: '', numVal: 0, mapEntries: entries, nextOffset: cursor };
  }

  // Array (11)
  if (dataType === 11) {
    if (size > 256) return null;
    for (let i = 0; i < size; i++) {
      const item = decodeMmdbValue(bytes, cursor, depth + 1);
      if (item === null) return null;
      cursor = item.nextOffset;
    }
    return { kind: 'array', strVal: '', numVal: 0, mapEntries: [], nextOffset: cursor };
  }

  // Other scalar types: double (3, 8B), bytes (4), int32 (8), uint128 (10), float (15, 4B)
  const payloadBytes = dataType === 3 ? 8 : (dataType === 15 ? 4 : size);
  if (cursor + payloadBytes > bytes.length) return null;
  return { kind: 'other', strVal: '', numVal: 0, mapEntries: [], nextOffset: cursor + payloadBytes };
}

export function parseMmdbMetadata(tailBytes: Uint8Array): MmdbMetadataInfo {
  const invalid = (reason: string): MmdbMetadataInfo => ({
    valid: false,
    majorVersion: 0,
    minorVersion: 0,
    databaseType: '',
    buildEpoch: 0,
    nodeCount: 0,
    recordSize: 0,
    reason: reason
  });
  if (tailBytes.length < MMDB_METADATA_MARKER.length + 2) {
    return invalid('MMDB file too short');
  }
  const markerIdx = findLastMarker(tailBytes, MMDB_METADATA_MARKER);
  if (markerIdx < 0) {
    return invalid('missing MaxMind DB metadata marker');
  }
  const metaSlice = tailBytes.subarray(markerIdx + MMDB_METADATA_MARKER.length);
  const decoded = decodeMmdbValue(metaSlice, 0, 0);
  if (decoded === null || decoded.kind !== 'map') {
    return invalid('corrupt MMDB metadata map');
  }
  let majorVersion = 0;
  let minorVersion = 0;
  let databaseType = '';
  let buildEpoch = 0;
  let nodeCount = 0;
  let recordSize = 0;
  for (let i = 0; i < decoded.mapEntries.length; i++) {
    const entry = decoded.mapEntries[i];
    if (entry.key === 'binary_format_major_version' && entry.value.kind === 'uint') {
      majorVersion = entry.value.numVal;
    } else if (entry.key === 'binary_format_minor_version' && entry.value.kind === 'uint') {
      minorVersion = entry.value.numVal;
    } else if (entry.key === 'database_type' && entry.value.kind === 'string') {
      databaseType = entry.value.strVal;
    } else if (entry.key === 'build_epoch' && entry.value.kind === 'uint') {
      buildEpoch = entry.value.numVal;
    } else if (entry.key === 'node_count' && entry.value.kind === 'uint') {
      nodeCount = entry.value.numVal;
    } else if (entry.key === 'record_size' && entry.value.kind === 'uint') {
      recordSize = entry.value.numVal;
    }
  }
  if (majorVersion !== 2) {
    return invalid('unsupported MMDB format major version: ' + String(majorVersion));
  }
  if (recordSize !== 24 && recordSize !== 28 && recordSize !== 32) {
    return invalid('invalid MMDB record_size: ' + String(recordSize));
  }
  if (nodeCount <= 0) {
    return invalid('invalid MMDB node_count');
  }
  if (databaseType.length === 0) {
    return invalid('missing MMDB database_type');
  }
  return {
    valid: true,
    majorVersion: majorVersion,
    minorVersion: minorVersion,
    databaseType: databaseType,
    buildEpoch: buildEpoch,
    nodeCount: nodeCount,
    recordSize: recordSize,
    reason: ''
  };
}

export function validateMmdbTail(
  tailBytes: Uint8Array,
  totalSize: number,
  resourceId: GeoResourceId
): GeoValidationResult {
  if (!Number.isFinite(totalSize) || totalSize < GEO_MIN_FILE_BYTES) {
    return { valid: false, reason: 'MMDB file smaller than minimum size', buildEpoch: 0, databaseType: '', entryCount: 0 };
  }
  const info = parseMmdbMetadata(tailBytes);
  if (!info.valid) {
    return { valid: false, reason: info.reason, buildEpoch: 0, databaseType: '', entryCount: 0 };
  }
  const treeMinBytes = Math.floor((info.nodeCount * info.recordSize * 2) / 8);
  if (treeMinBytes <= 0 || totalSize <= treeMinBytes) {
    return { valid: false, reason: 'MMDB file truncated before search tree end', buildEpoch: 0, databaseType: info.databaseType, entryCount: 0 };
  }
  if (resourceId === 'asn' && info.databaseType.toLowerCase().indexOf('asn') < 0) {
    return {
      valid: false,
      reason: 'MMDB database_type is not ASN: ' + info.databaseType,
      buildEpoch: info.buildEpoch,
      databaseType: info.databaseType,
      entryCount: 0
    };
  }
  return {
    valid: true,
    reason: '',
    buildEpoch: info.buildEpoch,
    databaseType: info.databaseType,
    entryCount: info.nodeCount
  };
}

// ---------------------------------------------------------------------------
// V2Ray GeoIP.dat / GeoSite.dat protobuf 流式校验器（O(1) 内存）
// 结构：repeated Entry (tag 0x0a, length-delimited) -> 首字段为 country_code (tag 0x0a, ASCII string)
// ---------------------------------------------------------------------------

const DAT_STATE_TOP_TAG: number = 0;
const DAT_STATE_TOP_LEN: number = 1;
const DAT_STATE_ENTRY_FIRST_TAG: number = 2;
const DAT_STATE_CODE_LEN: number = 3;
const DAT_STATE_CODE_BYTES: number = 4;
const DAT_STATE_SKIP_ENTRY: number = 5;

export class GeoDatStreamValidator {
  private state: number = DAT_STATE_TOP_TAG;
  private varintValue: number = 0;
  private varintShift: number = 0;
  private entryRemaining: number = 0;
  private codeRemaining: number = 0;
  private entryCount: number = 0;
  private totalBytes: number = 0;
  private failed: boolean = false;
  private failureReason: string = '';

  private fail(reason: string): void {
    if (!this.failed) {
      this.failed = true;
      this.failureReason = reason;
    }
  }

  feed(chunk: Uint8Array): boolean {
    if (this.failed) return false;
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      this.totalBytes++;
      if (this.state === DAT_STATE_SKIP_ENTRY) {
        const available = chunk.length - i;
        if (available < this.entryRemaining) {
          this.entryRemaining -= available;
          this.totalBytes += (available - 1);
          return true;
        }
        const jump = this.entryRemaining - 1;
        i += jump;
        this.totalBytes += jump;
        this.entryRemaining = 0;
        this.state = DAT_STATE_TOP_TAG;
        continue;
      }

      if (this.state === DAT_STATE_TOP_TAG) {
        if (b !== 0x0a) {
          this.fail('invalid protobuf top-level tag: 0x' + b.toString(16));
          return false;
        }
        this.varintValue = 0;
        this.varintShift = 0;
        this.state = DAT_STATE_TOP_LEN;
        continue;
      }

      if (this.state === DAT_STATE_TOP_LEN) {
        if (this.varintShift > 28) {
          this.fail('protobuf entry length varint overflow');
          return false;
        }
        this.varintValue += (b & 0x7f) * Math.pow(2, this.varintShift);
        this.varintShift += 7;
        if ((b & 0x80) === 0) {
          if (this.varintValue <= 0 || this.varintValue > GEO_MAX_FILE_BYTES) {
            this.fail('invalid protobuf entry length: ' + String(this.varintValue));
            return false;
          }
          this.entryRemaining = this.varintValue;
          this.entryCount++;
          this.state = DAT_STATE_ENTRY_FIRST_TAG;
        }
        continue;
      }

      if (this.state === DAT_STATE_ENTRY_FIRST_TAG) {
        this.entryRemaining--;
        if (b === 0x0a) {
          if (this.entryRemaining <= 0) {
            this.fail('truncated country_code field in protobuf entry');
            return false;
          }
          this.varintValue = 0;
          this.varintShift = 0;
          this.state = DAT_STATE_CODE_LEN;
        } else if (b === 0x12) {
          // 兼容可选先出现 cidr/domain 字段再出现 country_code 的合法 protobuf 编码。
          if (this.entryRemaining === 0) {
            this.state = DAT_STATE_TOP_TAG;
          } else {
            this.state = DAT_STATE_SKIP_ENTRY;
          }
        } else {
          this.fail('unexpected entry field tag: 0x' + b.toString(16));
          return false;
        }
        continue;
      }

      if (this.state === DAT_STATE_CODE_LEN) {
        this.entryRemaining--;
        if (this.varintShift > 14) {
          this.fail('country_code length varint overflow');
          return false;
        }
        this.varintValue += (b & 0x7f) * Math.pow(2, this.varintShift);
        this.varintShift += 7;
        if ((b & 0x80) === 0) {
          if (this.varintValue <= 0 || this.varintValue > 128 || this.varintValue > this.entryRemaining) {
            this.fail('invalid country_code length: ' + String(this.varintValue));
            return false;
          }
          this.codeRemaining = this.varintValue;
          this.state = DAT_STATE_CODE_BYTES;
        } else if (this.entryRemaining <= 0) {
          this.fail('truncated country_code length varint');
          return false;
        }
        continue;
      }

      if (this.state === DAT_STATE_CODE_BYTES) {
        this.entryRemaining--;
        this.codeRemaining--;
        if (b < 0x20 || b > 0x7e) {
          this.fail('non-ASCII byte in country_code');
          return false;
        }
        if (this.codeRemaining === 0) {
          if (this.entryRemaining === 0) {
            this.state = DAT_STATE_TOP_TAG;
          } else {
            this.state = DAT_STATE_SKIP_ENTRY;
          }
        }
        continue;
      }
    }
    return true;
  }

  finish(): GeoValidationResult {
    if (this.failed) {
      return { valid: false, reason: this.failureReason, buildEpoch: 0, databaseType: '', entryCount: this.entryCount };
    }
    if (this.totalBytes === 0 || this.entryCount === 0) {
      return { valid: false, reason: 'empty Geo dat file', buildEpoch: 0, databaseType: '', entryCount: 0 };
    }
    if (this.state !== DAT_STATE_TOP_TAG || this.entryRemaining !== 0) {
      return { valid: false, reason: 'truncated Geo dat file', buildEpoch: 0, databaseType: '', entryCount: this.entryCount };
    }
    return { valid: true, reason: '', buildEpoch: 0, databaseType: 'v2ray-geodata', entryCount: this.entryCount };
  }
}

// ---------------------------------------------------------------------------
// GitHub Release 检查更新解析与版本比对
// ---------------------------------------------------------------------------

interface GitHubReleaseAssetWire {
  name?: string;
  size?: number;
  updated_at?: string;
  browser_download_url?: string;
  digest?: string;
}

interface GitHubReleaseWire {
  tag_name?: string;
  published_at?: string;
  assets?: GitHubReleaseAssetWire[];
}

function parseDigestSha256(digest: string | undefined): string {
  if (typeof digest !== 'string') return '';
  const trimmed = digest.trim().toLowerCase();
  if (trimmed.startsWith('sha256:')) {
    return sanitizeHex64(trimmed.slice(7));
  }
  return '';
}

export function parseGeoReleaseInfo(rawJson: string): GeoReleaseInfo {
  let parsed: GitHubReleaseWire;
  try {
    parsed = JSON.parse(rawJson) as GitHubReleaseWire;
  } catch (_) {
    throw new Error('invalid release JSON');
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.assets)) {
    throw new Error('release assets missing');
  }
  const assets: Record<string, GeoRemoteAsset> = {};
  for (let i = 0; i < parsed.assets.length; i++) {
    const raw = parsed.assets[i];
    if (!raw || typeof raw.name !== 'string') continue;
    for (let j = 0; j < GEO_RESOURCES.length; j++) {
      const spec = GEO_RESOURCES[j];
      if (raw.name.toLowerCase() !== spec.assetName.toLowerCase()) continue;
      const updatedAt = typeof raw.updated_at === 'string' ? raw.updated_at.trim() : '';
      const rawUrl = typeof raw.browser_download_url === 'string' ? raw.browser_download_url.trim() : '';
      const downloadUrl = isAllowedGeoUrl(rawUrl) ? rawUrl : spec.url;
      assets[spec.id] = {
        id: spec.id,
        assetName: raw.name,
        size: sanitizePositiveInt(raw.size),
        updatedAt: updatedAt,
        versionLabel: extractDateLabel(updatedAt),
        sha256: parseDigestSha256(raw.digest),
        downloadUrl: downloadUrl
      };
    }
  }
  return {
    tagName: typeof parsed.tag_name === 'string' ? parsed.tag_name.trim() : 'latest',
    publishedAt: typeof parsed.published_at === 'string' ? parsed.published_at.trim() : '',
    assets: assets
  };
}

export function hasGeoUpdateAvailable(
  localMeta: GeoFileMeta | undefined,
  remoteAsset: GeoRemoteAsset | undefined,
  localSize: number,
  localBuildEpoch: number
): boolean {
  if (remoteAsset === undefined) return false;
  if (!Number.isFinite(localSize) || localSize <= 0) return true;
  if (localMeta !== undefined && localMeta.sha256.length === 64 && remoteAsset.sha256.length === 64) {
    return localMeta.sha256 !== remoteAsset.sha256;
  }
  const remoteMs = remoteAsset.updatedAt.length > 0 ? Date.parse(remoteAsset.updatedAt) : 0;
  if (localMeta !== undefined && localMeta.source === 'online') {
    const localRemoteMs = localMeta.remoteUpdatedAt.length > 0 ? Date.parse(localMeta.remoteUpdatedAt) : 0;
    if (Number.isFinite(remoteMs) && remoteMs > 0 && Number.isFinite(localRemoteMs) && localRemoteMs > 0) {
      if (remoteMs > localRemoteMs) return true;
      if (remoteMs === localRemoteMs && (remoteAsset.size <= 0 || remoteAsset.size === localSize)) return false;
    }
    if (localMeta.updatedAt > 0 && Number.isFinite(remoteMs) && remoteMs > 0 && remoteMs <= localMeta.updatedAt) {
      if (remoteAsset.size <= 0 || remoteAsset.size === localSize) return false;
    }
  }
  if (localBuildEpoch > 0 && Number.isFinite(remoteMs) && remoteMs > 0) {
    // MMDB build_epoch 是精确构建时间戳，比远端发布时间早超过 1 小时说明有新版。
    const localBuildMs = localBuildEpoch * 1000;
    if (remoteMs - localBuildMs > 3600 * 1000) return true;
    if (remoteAsset.size > 0 && remoteAsset.size === localSize) return false;
  }
  if (remoteAsset.size > 0 && remoteAsset.size !== localSize) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 错误脱敏与分类（断网 / 超时 / HTTP 状态 / 截断 / 校验失败 / 磁盘错误）
// ---------------------------------------------------------------------------

function sanitizeGeoErrorDetail(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s]+/gi, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function classifyGeoError(error: Object | null | undefined, networkAvailable: boolean = true): GeoClassifiedError {
  if (!networkAvailable) {
    return { code: 'offline', detail: 'network unavailable' };
  }
  let codeNum = 0;
  let rawMessage = '';
  if (error !== null && error !== undefined) {
    const candidate = error as Record<string, Object | undefined>;
    if (typeof candidate['code'] === 'number') {
      codeNum = candidate['code'] as number;
    }
    if (typeof candidate['message'] === 'string') {
      rawMessage = candidate['message'] as string;
    } else if (typeof error === 'string') {
      rawMessage = error;
    } else {
      rawMessage = String(error);
    }
  }
  const lower = rawMessage.toLowerCase();
  const detail = sanitizeGeoErrorDetail(rawMessage);

  if (lower.startsWith('geo_offline') || codeNum === 2300006 || codeNum === 2300007 ||
    lower.includes('could not resolve host') || lower.includes('network is unreachable') ||
    lower.includes('failed to connect') || lower.includes('enetunreach') ||
    lower.includes('no route to host') || lower.includes('offline')) {
    return { code: 'offline', detail: detail };
  }
  if (lower.startsWith('geo_timeout') || codeNum === 2300028 ||
    lower.includes('timeout') || lower.includes('timed out')) {
    return { code: 'timeout', detail: detail };
  }
  if (lower.startsWith('geo_http_status:')) {
    return { code: 'http_status', detail: rawMessage.slice('geo_http_status:'.length).trim() };
  }
  if (lower.startsWith('geo_size_limit')) {
    return { code: 'size_limit', detail: detail };
  }
  if (lower.startsWith('geo_truncated')) {
    return { code: 'truncated', detail: detail };
  }
  if (lower.startsWith('geo_checksum_mismatch')) {
    return { code: 'checksum_mismatch', detail: detail };
  }
  if (lower.startsWith('geo_validation_failed')) {
    return { code: 'validation_failed', detail: detail };
  }
  if (lower.startsWith('geo_io_failed')) {
    return { code: 'io_failed', detail: detail };
  }
  if (lower.startsWith('geo_busy')) {
    return { code: 'busy', detail: detail };
  }
  return { code: 'unknown', detail: detail };
}
