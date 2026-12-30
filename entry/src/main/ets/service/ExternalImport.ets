import { isHttpSubscription, normalizeProfileInput } from './ProfileInput';
import { isShareLinkPayload } from './ShareLinkParser';

export const IMPORT_EPOCH: string = 'ClashH.externalImportEpoch';
const MAX_LINK_SIZE: number = 32768;

export function parseExternalImport(uri: string): string {
  if (typeof uri !== 'string' || uri.length > MAX_LINK_SIZE || uri.includes('#')) return '';
  const match = /^(?:clashborbo:\/\/import|clashbrobo:\/\/import|clashh:\/\/install-config|clash:\/\/install-config)\?([^#]+)$/i.exec(uri);
  if (!match) return '';
  let value: string = '';
  let hasUrl: boolean = false;
  try {
    for (const part of match[1].split('&')) {
      const pos = part.indexOf('=');
      if (pos <= 0) return '';
      const name = decodeURIComponent(part.slice(0, pos));
      if (name === 'url') {
        if (hasUrl) return '';
        hasUrl = true;
        value = normalizeProfileInput(decodeURIComponent(part.slice(pos + 1)));
      } else if (name !== 'name') return '';
    }
  } catch (_) { return ''; }
  if (!hasUrl || value.length === 0 || value.length > MAX_LINK_SIZE) return '';
  return isHttpSubscription(value) || isShareLinkPayload(value) ? value : '';
}

export class ExternalImportInbox {
  private pending: string[] = [];
  private epoch: number = 0;
  offer(uri: string): boolean {
    const value = parseExternalImport(uri);
    if (!value) return false;
    if (this.pending.indexOf(value) < 0) this.pending.push(value);
    // Notify listeners even for an already queued request so a page that has
    // become interactive can navigate back to configuration and consume it.
    AppStorage.setOrCreate<number>(IMPORT_EPOCH, ++this.epoch);
    return true;
  }
  hasPending(): boolean { return this.pending.length > 0; }
  pendingCount(): number { return this.pending.length; }
  peek(): string { return this.pending.length > 0 ? this.pending[0] : ''; }
  consume(value?: string): boolean {
    if (this.pending.length === 0) return false;
    if (value !== undefined && this.pending[0] !== value) return false;
    this.pending.shift();
    return true;
  }
  take(): string {
    const value = this.pending.length > 0 ? this.pending.shift() as string : '';
    return value;
  }
}
export const externalImportInbox = new ExternalImportInbox();
