import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url));

test('mobile documentation and website previews use identical screen proportions and images', () => {
  const pairs = [
    ['01-home', 'home'],
    ['03-config', 'config'],
    ['04-tools', 'tools'],
    ['05-config-detail', 'config-detail'],
    ['07-config-swipe', 'config-swipe'],
    ['08-settings', 'settings'],
    ['09-about', 'about'],
  ];
  const readme = read('README.md').toString();
  const component = read('website/src/components/FeatureSection.vue').toString();
  const base = read('docs/screenshots/01-home.png');
  const width = base.readUInt32BE(16);
  const height = base.readUInt32BE(20);
  for (const [doc, site] of pairs) {
    const image = read('docs/screenshots/' + doc + '.png');
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(image.readUInt32BE(16), width, doc + ' width');
    assert.equal(image.readUInt32BE(20), height, doc + ' height');
    assert.ok(image.equals(read('website/public/previews/' + site + '.png')), site + ' must match README');
    assert.ok(readme.includes('src="docs/screenshots/' + doc + '.png" width="45%"'), doc + ' uses consistent display size');
    assert.ok(component.includes('/previews/' + site + '.png'), site + ' is used in website');
  }
});
