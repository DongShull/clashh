import { DELAY_GOOD_MS, DELAY_FAIR_MS } from '../viewmodel/ProxyViewModel';

/** 首页节点列表与当前节点测试使用同一延迟着色规则。 */
export function nodeDelayColor(state: string, delay: number | undefined): ResourceColor {
  if (state === 'unknown' || state === 'stale' || state === 'testing') return $r('sys.color.font_secondary');
  if (state === 'timeout' || state === 'error') return $r('app.color.error');
  if (delay === undefined || delay < 0) return $r('sys.color.font_secondary');
  if (delay <= DELAY_GOOD_MS) return $r('app.color.success');
  if (delay <= DELAY_FAIR_MS) return $r('app.color.warning');
  return $r('app.color.error');
}
