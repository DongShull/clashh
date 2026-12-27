export const REPO_URL = 'https://github.com/LanceC417/clashh';
const desktopBranch = 'feat/desktop-adaptation';
const desktopDocs = REPO_URL + '/blob/' + desktopBranch + '/docs/guide/';
const previewVersion = 'v0.2.1';
export const DESKTOP = {
  version: previewVersion,
  build: '1000013',
  release: REPO_URL + '/releases/tag/' + previewVersion,
  source: REPO_URL + '/tree/' + desktopBranch,
  install: desktopDocs + 'zero-to-device-install.md',
  guide: desktopDocs + 'user-guide.md#真机验收清单',
  feedback: REPO_URL + '/issues/new?template=desktop-feedback.yml',
};
export const MOBILE_RELEASE = REPO_URL + '/releases/tag/v0.3.1';
export const DOCS = {
  guide: `${REPO_URL}/blob/main/docs/guide/user-guide.md`,
  build: `${REPO_URL}/blob/main/docs/build.md`,
  architecture: `${REPO_URL}/blob/main/docs/architecture/overview.md`,
  protocol: `${REPO_URL}/blob/main/docs/api/protocol.md`,
  release: `${REPO_URL}/tree/main/docs/release-notes`,
  license: `${REPO_URL}/blob/main/LICENSE`,
  notice: `${REPO_URL}/blob/main/NOTICE.md`,
  kernel: `${REPO_URL}/blob/main/kernel/README.md`,
};

export const NAV_LINKS = [
  { id: 'top', label: '体验' },
  { id: 'desktop', label: '电脑邀测' },
  { id: 'highlights', label: '亮点' },
  { id: 'features', label: '界面' },
  { id: 'architecture', label: '原理' },
  { id: 'boundaries', label: '边界' },
  { id: 'quickstart', label: '怎么安装' },
];
