// 只使用固定发布地址。校验清单与下载文件必须对应同一资产。
export interface GeoResourceSpec {
  displayName: string;
  fileName: string;
  assetName: string;
}

export const GEO_RESOURCES: GeoResourceSpec[] = [
  { displayName: 'GeoIP', fileName: 'GeoIP.dat', assetName: 'geoip.dat' },
  { displayName: 'GeoSite', fileName: 'GeoSite.dat', assetName: 'geosite.dat' },
  { displayName: 'MMDB', fileName: 'geoip.metadb', assetName: 'geoip.metadb' },
  { displayName: 'ASN', fileName: 'ASN.mmdb', assetName: 'GeoLite2-ASN.mmdb' }
];

export const GEO_BASE_URL = 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/';
export const GEO_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const GEO_MIN_FILE_BYTES = 4096;

export function parseSha256Sum(text: string, asset: string): string {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 2 || parts[1] !== asset || !/^[0-9a-fA-F]{64}$/.test(parts[0])) return '';
  return parts[0].toLowerCase();
}

export function formatGeoBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return String(Math.floor(bytes)) + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}
