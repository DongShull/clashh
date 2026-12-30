// Identity of the released application and its pinned, patched upstream source.
// The regression check compares these values to NOTICE.md and kernel/upstream.sh.
// Update this alongside the reviewed native artifact when upgrading mihomo.
export const APP_LICENSE_ID: string = 'GPL-3.0-only';
export const BUNDLED_CORE_BRANCH: string = 'v1.19.36';
export const BUNDLED_CORE_COMMIT: string = 'd3dadabf36a8bc9b957f3b023e2b41d47cc17cd0';
// Exact upstream stable tag; ClashH applies the two documented local patches.
export const BUNDLED_CORE_BASE_VERSION: string = 'v1.19.36';
export const BUNDLED_CORE_AHEAD: number = 0;
export const BUNDLED_CORE_LABEL: string =
  'mihomo ' + BUNDLED_CORE_BASE_VERSION + (BUNDLED_CORE_AHEAD > 0 ? '+' + BUNDLED_CORE_AHEAD + ' (' + BUNDLED_CORE_BRANCH + ')' : '');
