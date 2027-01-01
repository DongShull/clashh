export interface AiRisk {
  is_datacenter: boolean | null;
  is_vpn: boolean | null;
  is_proxy: boolean | null;
  is_tor: boolean | null;
  is_mobile: boolean | null;
  risk_score: number | null;
}

export interface AiResult {
  name: string;
  verdict: string;
  status: number;
  elapsedMs: number;
  failure: string;
  phase: string;
  ip: string;
  loc: string;
  warp: string;
  country: string;
  city: string;
  asn: string;
  isp: string;
  risk?: AiRisk;
}

export interface AiSnapshot {
  taskId: string;
  leaf: string;
  state: string;
  failure: string;
  results: AiResult[];
}

export function aiExpired(saved: string, current: string): boolean {
  return saved.length > 0 && saved !== current;
}

export function aiVerdict(value: string): string {
  switch (value) {
    case 'trace': return 'ai_trace';
    case 'key': return 'ai_key';
    case 'region': return 'ai_region';
    case 'denied': return 'ai_denied';
    case 'failed': return 'ai_failed';
    case 'cancelled': return 'ai_cancelled';
    case 'pending': return 'ai_pending';
    default: return 'ai_unknown';
  }
}

export function aiColor(value: string): string {
  switch (value) {
    case 'key': return '#137659';
    case 'trace': return '#2865AC';
    case 'region':
    case 'denied':
    case 'failed': return '#A24527';
    default: return '#586579';
  }
}

export function aiExit(rows: AiResult[]): string {
  for (const source of ['ipwho', 'ipquery', 'checkip', 'trace']) {
    const row = rows.find((item: AiResult) => item.ip.length > 0 &&
      (source === 'trace' ? item.verdict === 'trace' : item.name === source));
    if (!row) continue;
    let flag = '';
    if (/^[A-Z]{2}$/.test(row.loc)) {
      flag = String.fromCodePoint(127397 + row.loc.charCodeAt(0), 127397 + row.loc.charCodeAt(1));
    }
    const asn = row.asn && !row.asn.startsWith('AS') ? 'AS' + row.asn : row.asn;
    return row.ip + ' · ' + row.name + '\n' + flag + ' ' + (row.country || row.loc) + ' ' +
      row.city + ' ' + asn + ' ' + row.isp;
  }
  return '—';
}
