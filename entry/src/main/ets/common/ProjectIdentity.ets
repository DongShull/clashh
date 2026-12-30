// Identity of the released application and its pinned, patched upstream source.
// The regression check compares these values to NOTICE.md and kernel/upstream.sh.
// Update this alongside the reviewed native artifact when upgrading mihomo.
export const APP_LICENSE_ID: string = 'GPL-3.0-only';
export const BUNDLED_CORE_BRANCH: string = 'Alpha';
export const BUNDLED_CORE_COMMIT: string = 'f295ba6da4928af24f6f4c15f732e728b045db0a';
// Upstream compare v1.19.30...f295ba6 reports 8 ahead, 0 behind.
// This is an Alpha snapshot, not the unmodified v1.19.30 release.
export const BUNDLED_CORE_BASE_VERSION: string = 'v1.19.30';
export const BUNDLED_CORE_AHEAD: number = 8;
export const BUNDLED_CORE_LABEL: string =
  'mihomo ' + BUNDLED_CORE_BASE_VERSION + '+' + BUNDLED_CORE_AHEAD + ' (' + BUNDLED_CORE_BRANCH + ')';
