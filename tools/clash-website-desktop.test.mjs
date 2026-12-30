import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DESKTOP, MOBILE_RELEASE, NAV_LINKS, REPO_URL } from '../website/src/data/content.js';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('desktop invitation links to unified release, main guide and public feedback form', () => {
  assert.ok(NAV_LINKS.some(item => item.id === 'desktop'));
  assert.equal(DESKTOP.release, REPO_URL + '/releases/tag/' + DESKTOP.version);
  assert.equal(MOBILE_RELEASE, DESKTOP.release);
  assert.equal(DESKTOP.version, 'v0.4.2');
  assert.equal(DESKTOP.build, '1000017');
  assert.match(DESKTOP.source, /tree[/]main$/);
  assert.ok(DESKTOP.guide.endsWith('/user-guide.md#真机验收清单'));
  const form = new URL(DESKTOP.feedback).searchParams.get('template');
  assert.match(read('.github/ISSUE_TEMPLATE/' + form), /公开/);
  const content = read('website/src/components/DesktopSection.vue');
  const views = Array.from(content.matchAll(/'(0[1-6]-[a-z]+)'/g), m => m[1]);
  assert.equal(new Set(views).size, 6);
  for (const view of views) {
    const file = new URL('../website/public/previews/desktop/' + view + '.jpeg', import.meta.url);
    assert.equal(readFileSync(file).readUInt16BE(), 0xffd8);
  }
  assert.match(content, /未签名/);
  assert.match(content, /模拟器/);
});
