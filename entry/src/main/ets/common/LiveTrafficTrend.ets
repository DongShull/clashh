// In-memory, VPN-session-only real-rate history. No disk, endpoints, or extra timer.
export interface LiveTrafficPoint {
  up: number;
  down: number;
  at: number;
}

export interface LiveTrafficRates {
  up: number;
  down: number;
}

export const HOME_TRAFFIC_POINTS: number = 30;

export function validLiveRates(raw: string): LiveTrafficRates | undefined {
  try {
    const value = JSON.parse(raw) as LiveTrafficRates;
    if (!Number.isFinite(value.up) || !Number.isFinite(value.down) || value.up < 0 || value.down < 0) return undefined;
    return value;
  } catch (_) {
    return undefined;
  }
}

export class LiveTrafficTrend {
  private points: LiveTrafficPoint[] = [];

  reset(): void {
    this.points = [];
  }

  observe(rates: LiveTrafficRates, at: number): void {
    if (!Number.isFinite(at) || !Number.isFinite(rates.up) || !Number.isFinite(rates.down) ||
      rates.up < 0 || rates.down < 0) return;
    const previous = this.points[this.points.length - 1];
    if (previous !== undefined && at < previous.at) this.reset();
    else if (previous !== undefined && at - previous.at < 800) return;
    this.points = [...this.points.slice(-(HOME_TRAFFIC_POINTS - 1)), { up: rates.up, down: rates.down, at }];
  }

  snapshot(): LiveTrafficPoint[] {
    return this.points.slice();
  }
}

// Validate the optional read-only RPC extension; never reuse another session's chart.
export function validatedLiveTrend(points: LiveTrafficPoint[] | undefined): LiveTrafficPoint[] {
  if (!Array.isArray(points)) return [];
  const result: LiveTrafficPoint[] = [];
  for (const point of points.slice(-HOME_TRAFFIC_POINTS)) {
    if (!point || !Number.isFinite(point.at) || !Number.isFinite(point.up) || !Number.isFinite(point.down) ||
      point.up < 0 || point.down < 0) continue;
    if (result.length > 0 && result[result.length - 1].at >= point.at) continue;
    result.push({ up: point.up, down: point.down, at: point.at });
  }
  return result;
}
