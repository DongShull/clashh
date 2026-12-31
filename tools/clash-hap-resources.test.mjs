import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SCRIPT = path.join(REPO, 'scripts/check-hap-resources.py');
const PYTHON = process.env.PYTHON || 'python3';

function runChecker(args) {
  const result = spawnSync(PYTHON, [SCRIPT, ...args], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.equal(result.error, undefined, 'python3 must be executable');
  return result;
}

/**
 * Build a minimal valid RestoolV2 resources.index buffer matching OpenHarmony SDK 6.x output.
 * Each item: { resId, resType, name, values: Array<{ configId: number, bytes: Buffer }> }
 */
function buildRestoolV2Index(items) {
  const headerVersion = Buffer.alloc(128, 0);
  headerVersion.write('RestoolV2 6.1.0.003', 0, 'ascii');

  // Single default config (configId = 0, paramCount = 0)
  const keysBuf = Buffer.alloc(12);
  keysBuf.write('KEYS', 0, 'ascii');
  keysBuf.writeUInt32LE(0, 4); // configId
  keysBuf.writeUInt32LE(0, 8); // paramCount

  // Group items by resType
  const byType = new Map();
  for (const item of items) {
    if (!byType.has(item.resType)) byType.set(item.resType, []);
    byType.get(item.resType).push(item);
  }

  // First pass: calculate IDSS size
  let idssBodyLen = 0;
  for (const list of byType.values()) {
    idssBodyLen += 12; // ResTypeHeader
    for (const item of list) {
      idssBodyLen += 12 + Buffer.byteLength(item.name, 'utf8');
    }
  }
  const idssTotalLen = 16 + idssBodyLen;
  const dataBlockOffset = 140 + keysBuf.length + idssTotalLen;

  // Calculate ResInfo table and Value pool layout inside DATA block
  const resInfoOffsets = new Map();
  let cursor = dataBlockOffset + 12; // DATA header: 'DATA' + len + idCount
  for (const list of byType.values()) {
    for (const item of list) {
      resInfoOffsets.set(item.resId, cursor);
      cursor += 12 + item.values.length * 8;
    }
  }
  const resInfoEnd = cursor;
  const dataBlockLen = resInfoEnd - dataBlockOffset;

  const valueBuffers = [];
  const valueOffsets = new Map(); // `${resId}:${idx}` -> offset
  for (const list of byType.values()) {
    for (const item of list) {
      item.values.forEach((v, idx) => {
        valueOffsets.set(`${item.resId}:${idx}`, cursor);
        const entry = Buffer.alloc(2 + v.bytes.length);
        entry.writeUInt16LE(v.bytes.length, 0);
        v.bytes.copy(entry, 2);
        valueBuffers.push(entry);
        cursor += entry.length;
      });
    }
  }
  const totalFileSize = cursor;

  // Assemble Header (140 bytes)
  const header = Buffer.alloc(140);
  headerVersion.copy(header, 0);
  header.writeUInt32LE(totalFileSize, 128);
  header.writeUInt32LE(1, 132); // keyCount
  header.writeUInt32LE(dataBlockOffset, 136);

  // Assemble IDSS
  const idssParts = [];
  const idssHeader = Buffer.alloc(16);
  idssHeader.write('IDSS', 0, 'ascii');
  idssHeader.writeUInt32LE(idssTotalLen, 4);
  idssHeader.writeUInt32LE(byType.size, 8);
  idssHeader.writeUInt32LE(items.length, 12);
  idssParts.push(idssHeader);

  for (const [resType, list] of byType.entries()) {
    let typeLen = 12;
    for (const item of list) typeLen += 12 + Buffer.byteLength(item.name, 'utf8');
    const typeHeader = Buffer.alloc(12);
    typeHeader.writeUInt32LE(resType, 0);
    typeHeader.writeUInt32LE(typeLen, 4);
    typeHeader.writeUInt32LE(list.length, 8);
    idssParts.push(typeHeader);

    for (const item of list) {
      const nameBytes = Buffer.from(item.name, 'utf8');
      const idxBuf = Buffer.alloc(12 + nameBytes.length);
      idxBuf.writeUInt32LE(item.resId, 0);
      idxBuf.writeUInt32LE(resInfoOffsets.get(item.resId), 4);
      idxBuf.writeUInt32LE(nameBytes.length, 8);
      nameBytes.copy(idxBuf, 12);
      idssParts.push(idxBuf);
    }
  }

  // Assemble DATA header + ResInfo entries + Values
  const dataParts = [];
  const dataHeader = Buffer.alloc(12);
  dataHeader.write('DATA', 0, 'ascii');
  dataHeader.writeUInt32LE(dataBlockLen, 4);
  dataHeader.writeUInt32LE(items.length, 8);
  dataParts.push(dataHeader);

  for (const list of byType.values()) {
    for (const item of list) {
      const infoLen = 12 + item.values.length * 8;
      const infoBuf = Buffer.alloc(infoLen);
      infoBuf.writeUInt32LE(item.resId, 0);
      infoBuf.writeUInt32LE(infoLen, 4);
      infoBuf.writeUInt32LE(item.values.length, 8);
      item.values.forEach((v, idx) => {
        infoBuf.writeUInt32LE(v.configId, 12 + idx * 8);
        infoBuf.writeUInt32LE(valueOffsets.get(`${item.resId}:${idx}`), 16 + idx * 8);
      });
      dataParts.push(infoBuf);
    }
  }

  return Buffer.concat([header, keysBuf, ...idssParts, ...dataParts, ...valueBuffers]);
}

/**
 * Build a minimal valid legacy Restool V1 resources.index buffer.
 */
function buildRestoolV1Index(items) {
  const headerVersion = Buffer.alloc(128, 0);
  headerVersion.write('Restool 5.0.0.100', 0, 'ascii');

  const keysOffset = 136;
  const recordsOffset = keysOffset + 12; // 1 key with 0 params
  const recordBuffers = [];
  const recordOffsets = [];
  let cursor = recordsOffset;

  for (const item of items) {
    recordOffsets.push(cursor);
    const nameBytes = Buffer.from(`${item.name}\0`, 'utf8');
    const recSize = 14 + item.bytes.length + 2 + nameBytes.length;
    const rec = Buffer.alloc(recSize);
    rec.writeUInt32LE(recSize, 0);
    rec.writeUInt32LE(item.resType, 4);
    rec.writeUInt32LE(item.resId, 8);
    rec.writeUInt16LE(item.bytes.length, 12);
    item.bytes.copy(rec, 14);
    rec.writeUInt16LE(nameBytes.length, 14 + item.bytes.length);
    nameBytes.copy(rec, 16 + item.bytes.length);
    recordBuffers.push(rec);
    cursor += recSize;
  }

  const idssOffset = cursor;
  const idss = Buffer.alloc(8 + items.length * 8);
  idss.write('IDSS', 0, 'ascii');
  idss.writeUInt32LE(items.length, 4);
  items.forEach((item, idx) => {
    idss.writeUInt32LE(item.resId, 8 + idx * 8);
    idss.writeUInt32LE(recordOffsets[idx], 12 + idx * 8);
  });

  const totalFileSize = idssOffset + idss.length;
  const header = Buffer.alloc(136);
  headerVersion.copy(header, 0);
  header.writeUInt32LE(totalFileSize, 128);
  header.writeUInt32LE(1, 132);

  const keyBuf = Buffer.alloc(12);
  keyBuf.write('KEYS', 0, 'ascii');
  keyBuf.writeUInt32LE(idssOffset, 4);
  keyBuf.writeUInt32LE(0, 8);

  return Buffer.concat([header, keyBuf, ...recordBuffers, idss]);
}

function writeZipWithIndex(hapPath, indexBuf) {
  const py = `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as zf:
    zf.writestr('resources.index', open(sys.argv[2], 'rb').read())
`;
  const tmpIndex = `${hapPath}.index`;
  writeFileSync(tmpIndex, indexBuf);
  const res = spawnSync(PYTHON, ['-c', py, hapPath, tmpIndex], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
}

test('source element resources contain no empty values that compile to dataLen == 0', () => {
  const result = runChecker(['--check-sources']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /contain no empty values/);

  const morePage = readFileSync(path.join(REPO, 'entry/src/main/ets/pages/MorePage.ets'), 'utf8');
  assert.doesNotMatch(morePage, /tools_empty_desc/);
  assert.match(morePage, /desc\?:\s*Resource/);
});

test('RestoolV2 checker accepts non-empty resources.index and rejects dataLen == 0 inside a HAP', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clashh-res-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cleanHap = path.join(dir, 'clean.hap');
  const cleanIdx = buildRestoolV2Index([
    { resId: 0x01000001, resType: 9, name: 'app_name', values: [{ configId: 0, bytes: Buffer.from('ClashBorbo') }] },
    { resId: 0x01000002, resType: 14, name: 'brand', values: [{ configId: 0, bytes: Buffer.from('#FF2563EB') }] },
  ]);
  writeZipWithIndex(cleanHap, cleanIdx);

  const ok = runChecker(['--hap', cleanHap]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /2 IDs, 2 values, 0 zero-length items/);

  const brokenHap = path.join(dir, 'broken.hap');
  const brokenIdx = buildRestoolV2Index([
    { resId: 0x01000001, resType: 9, name: 'app_name', values: [{ configId: 0, bytes: Buffer.from('ClashBorbo') }] },
    { resId: 0x0100027b, resType: 9, name: 'tools_empty_desc', values: [{ configId: 0, bytes: Buffer.alloc(0) }] },
  ]);
  writeZipWithIndex(brokenHap, brokenIdx);

  const fail = runChecker(['--hap', brokenHap]);
  assert.equal(fail.status, 1, 'dataLen == 0 entry must fail checker');
  assert.match(fail.stderr, /tools_empty_desc/);
  assert.match(fail.stderr, /0x100027b/);
});

test('Restool V1 checker accepts non-empty resources.index and rejects dataLen == 0', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clashh-res-v1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cleanPath = path.join(dir, 'clean.index');
  writeFileSync(
    cleanPath,
    buildRestoolV1Index([
      { resId: 0x01000001, resType: 9, name: 'app_name', bytes: Buffer.from('ClashBorbo\0') },
    ])
  );
  const ok = runChecker(['--index', cleanPath]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /0 zero-length items/);

  const brokenPath = path.join(dir, 'broken.index');
  writeFileSync(
    brokenPath,
    buildRestoolV1Index([
      { resId: 0x01000002, resType: 9, name: 'empty_item', bytes: Buffer.alloc(0) },
    ])
  );
  const fail = runChecker(['--index', brokenPath]);
  assert.equal(fail.status, 1, 'V1 dataLen == 0 entry must fail checker');
  assert.match(fail.stderr, /empty_item/);
});

test('local built HAP resources.index contains no dataLen == 0 items when present', t => {
  const candidate =
    process.env.CLASHH_HAP_PATH ||
    path.join(REPO, 'entry/build/default/outputs/default/entry-default-unsigned.hap');
  if (process.env.CLASHH_CI_SOURCE_ONLY === '1' || !existsSync(candidate)) {
    t.skip('no local built HAP available in source-only checkout');
    return;
  }
  const result = runChecker(['--hap', candidate]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /0 zero-length items/);
});
