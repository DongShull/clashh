import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const stripDecorators = (source) => source.replace(/@[A-Za-z_$][\w$]*(?:\([^)]*\))?[ \t]*/g, '');
const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

function loadDesktopDevice(isDesktop) {
  const source = read('common/DesktopDevice.ets')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/\bexport /g, '');
  const code = stripTypeScriptTypes(source) + '\nreturn { DESKTOP_DEVICE, desktopActivate };';
  const KeyCode = { KEYCODE_ENTER: 2054, KEYCODE_NUMPAD_ENTER: 2119, KEYCODE_SPACE: 2050, KEYCODE_ESCAPE: 2070 };
  const KeyType = { Down: 0, Up: 1 };
  return new Function('KeyCode', 'KeyType', 'deviceInfo', 'isDesktopDevice', code)(
    KeyCode, KeyType, { deviceType: 2 }, () => isDesktop
  );
}

function loadListDataSource() {
  const source = read('viewmodel/HomeProxyListDataSource.ets')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/\bexport /g, '');
  const code = stripTypeScriptTypes(source) + '\nreturn HomeProxyListDataSource;';
  return new Function(code)();
}

/** Scan JS text and return net () and {} nesting outside quoted strings/comments. */
function balanceDelta(text) {
  let parens = 0;
  let braces = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(') parens++;
    else if (ch === ')') parens--;
    else if (ch === '{') braces++;
    else if (ch === '}') braces--;
  }
  return { parens, braces, open: parens > 0 || braces > 0 };
}

/** Matching close parenthesis for the first "(" in a single-line component call prefix. */
function callCloseIndex(text, openIndex) {
  let depth = 0;
  let quote = '';
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('Unbalanced component call: ' + text);
}

/** Compile the production NodeRow builder DSL into executable JS that builds mock nodes. */
function compileNodeRow() {
  const lines = read('components/HomeProxySection.ets').split('\n');
  const start = lines.findIndex((line) => /^  NodeRow\(row: HomeProxyListRow\) \{$/.test(line));
  assert.ok(start > 0, 'HomeProxySection must define NodeRow');
  const end = lines.findIndex((line, index) => index > start && line === '  }');
  assert.ok(end > start, 'NodeRow closing brace missing');
  const bodyLines = lines.slice(start + 1, end);
  const out = [];
  let nodeId = 0;
  const blocks = [];
  let current = null;
  const sanitize = (raw) => raw
    .replace(/\(row: HomeProxyListRow\)/g, '(row)')
    .replace(/\(event: KeyEvent\): boolean =>/g, '(event) =>');

  let i = 0;
  while (i < bodyLines.length) {
    const raw = sanitize(bodyLines[i]);
    const trimmed = raw.trim();
    if (trimmed.length === 0) { i++; continue; }
    if (trimmed.startsWith('if ') || trimmed.startsWith('} else')) {
      if (trimmed.startsWith('} else')) blocks.pop();
      if (trimmed.endsWith('{')) blocks.push({ kind: 'if', prev: current });
      out.push(raw);
      i++;
      continue;
    }
    if (trimmed === '}') {
      const top = blocks.pop();
      if (top && top.kind === 'component') current = top.id;
      else if (top) current = top.prev;
      out.push(raw);
      if (current) out.push('__cur = ' + current + ';');
      i++;
      continue;
    }
    if (trimmed.startsWith('.')) {
      let statement = trimmed;
      while (balanceDelta(statement).open) {
        i++;
        assert.ok(i < bodyLines.length, 'unterminated chain statement in NodeRow');
        statement += '\n' + sanitize(bodyLines[i]);
      }
      out.push('__cur' + statement + ';');
      i++;
      continue;
    }
    const component = trimmed.match(/^([A-Z][A-Za-z0-9_]*)\(/);
    if (component) {
      const openIndex = trimmed.indexOf('(');
      const closeIndex = callCloseIndex(trimmed, openIndex);
      const id = '__n' + (nodeId++);
      const args = trimmed.slice(openIndex + 1, closeIndex);
      const rest = trimmed.slice(closeIndex + 1).trim();
      out.push('const ' + id + ' = __makeNode(' + JSON.stringify(component[1]) + ', [' + args + ']);');
      out.push('__cur = ' + id + ';');
      if (rest === '{') {
        blocks.push({ kind: 'component', id });
        out.push('{');
      } else if (rest.startsWith('.')) {
        out.push('__cur' + rest + ';');
      } else if (rest.length > 0) {
        throw new Error('Unexpected NodeRow component suffix: ' + rest);
      }
      i++;
      continue;
    }
    throw new Error('Unhandled NodeRow statement: ' + trimmed);
  }
  assert.equal(blocks.length, 0, 'unbalanced NodeRow blocks');

  const code = [
    'function __nodeRowRender(row) {',
    '  let __cur = null;',
    '  const __nodes = [];',
    '  const __makeNode = (tag, args) => {',
    '    const record = { tag, args, handlers: {}, order: __nodes.length };',
    '    const proxy = new Proxy(record, {',
    '      get(target, property) {',
    '        if (typeof property !== "string" || property === "then") return undefined;',
    '        if (property === "onClick" || property === "onKeyEvent") {',
    '          return (handler) => { target.handlers[property] = handler; return proxy; };',
    '        }',
    '        return (...ignored) => proxy;',
    '      }',
    '    });',
    '    __nodes.push(record);',
    '    return proxy;',
    '  };',
    ...out.map((line) => '  ' + line),
    '  return { nodes: __nodes, root: __nodes[0], current: __cur };',
    '}'
  ].join('\n');
  const factory = new Function(
    'desktopActivate', 'KeyType', 'KeyCode', 'DESKTOP_DEVICE', '$r', 'Color', 'TextOverflow',
    stripTypeScriptTypes(code) + '\nreturn __nodeRowRender;'
  );
  return factory;
}

function makeRowsHarness(desktop) {
  const device = loadDesktopDevice(desktop);
  const render = compileNodeRow()(
    device.desktopActivate,
    { Down: 0, Up: 1 },
    { KEYCODE_ENTER: 2054, KEYCODE_NUMPAD_ENTER: 2119, KEYCODE_SPACE: 2050, KEYCODE_ESCAPE: 2070 },
    device.DESKTOP_DEVICE,
    (name) => name,
    { Transparent: 0 },
    { Ellipsis: 1 }
  );
  const vm = {
    delayCalls: [],
    testDelay(name, groupName) {
      this.delayCalls.push([name, groupName]);
      return Promise.resolve(44);
    }
  };
  const harness = {
    vm,
    innerClicks: 0,
    selectCalls: [],
    markInnerClick() { this.innerClicks++; },
    nodeSelect(group, name) { this.selectCalls.push([group, name]); },
    nodeIcon() { return ''; },
    delayText(row) { return row.delayState + ':' + row.delay; },
    delayColor() { return '#808080'; },
    render(row) { return render.call(this, row); }
  };
  return { harness, vm, device };
}

const KEYCODE = { ENTER: 2054, NUMPAD_ENTER: 2119, SPACE: 2050, ESCAPE: 2070 };
const KeyType = { Down: 0, Up: 1 };
const keyEvent = (keyCode, type = KeyType.Up) => ({ keyCode, type });

/** Load a single production method as a function so tests execute it against a controlled receiver. */
function loadHomeMethod(methodName) {
  const lines = read('components/HomeProxySection.ets').split('\n');
  const start = lines.findIndex((line) => new RegExp('^  (?:private )?' + methodName + '[(]').test(line));
  assert.ok(start >= 0, 'HomeProxySection method missing: ' + methodName);
  let depth = 0;
  let end = start;
  for (let i = start; i < lines.length; i++) {
    const delta = balanceDelta(lines[i]);
    depth += delta.parens + delta.braces;
    if (i > start && depth === 0) { end = i; break; }
  }
  const raw = lines.slice(start, end + 1).join('\n');
  const clean = stripTypeScriptTypes(stripDecorators(raw.replace(new RegExp('^  (?:private )?' + methodName + '[(]'), 'function ' + methodName + '(')));
  return new Function(clean + '\nreturn ' + methodName + ';')();
}

function createListData() {
  const DataSource = loadListDataSource();
  const data = new DataSource();
  const groups = [
    { name: 'GroupA', type: 'Selector', all: ['dup', 'alpha'], now: 'dup' },
    { name: 'GroupB', type: 'Selector', all: ['dup', 'beta'], now: 'dup' },
    { name: 'Auto', type: 'URLTest', all: ['n1', 'n2'], now: 'n1' }
  ];
  const delays = [
    { state: 'fresh', value: 11 },
    { state: 'fresh', value: 22 },
    { state: 'fresh', value: 33 }
  ];
  data.update(
    groups,
    { dup: { name: 'dup', type: 'Shadowsocks' }, alpha: { name: 'alpha', type: 'Vmess' }, beta: { name: 'beta', type: 'Trojan' }, n1: { name: 'n1', type: 'HTTP' }, n2: { name: 'n2', type: 'HTTP' } },
    new Set(['GroupA', 'GroupB', 'Auto']),
    new Set(),
    (name, groupName) => {
      const index = ['GroupA', 'GroupB', 'Auto'].indexOf(groupName);
      return index >= 0 ? delays[index] : { state: 'unknown', value: -1 };
    },
    new Map(),
    (name, groupName) => groupName + '/' + name
  );
  const rows = [];
  for (let i = 0; i < data.totalCount(); i++) rows.push(data.getData(i));
  return { data, groups, rows };
}

test('list rows preserve duplicate node names under their own proxy groups', () => {
  const { rows } = createListData();
  const duplicates = rows.filter((row) => row.kind === 'node' && row.name === 'dup');
  assert.equal(duplicates.length, 2);
  assert.deepEqual(duplicates.map((row) => row.group), ['GroupA', 'GroupB']);
  assert.deepEqual(duplicates.map((row) => row.delay), [11, 22], 'duplicate names resolve per-group delays');
  assert.equal(new Set(duplicates.map((row) => row.id)).size, 2, 'row identities are group-qualified');
  assert.deepEqual(rows.filter((row) => row.kind === 'group').map((row) => row.name), ['GroupA', 'GroupB', 'Auto']);
});

test('NodeRow desktop delay keyboard and mouse actions pass the node group for duplicate names', () => {
  const { rows } = createListData();
  const duplicates = rows.filter((row) => row.kind === 'node' && row.name === 'dup');
  assert.equal(duplicates.length, 2);
  const keyboardResults = [];
  const mouseResults = [];
  for (const row of duplicates) {
    const { harness, vm } = makeRowsHarness(true);
    const tree = harness.render(row);
    const delayNode = tree.nodes.find((node) => node.handlers.onKeyEvent && node.handlers.onClick);
    assert.ok(delayNode, 'delay text exposes both keyboard and pointer handlers');
    assert.ok(delayNode.args[0].startsWith('fresh:'), 'delay text rendered from the row delay state');
    assert.equal(typeof delayNode.handlers.onKeyEvent, 'function');
    assert.equal(typeof delayNode.handlers.onClick, 'function');

    // Key-down must not start a probe; Enter, keypad Enter and Space on key-up each start exactly one.
    assert.equal(delayNode.handlers.onKeyEvent(keyEvent(KEYCODE.ENTER, KeyType.Down)), true);
    assert.equal(vm.delayCalls.length, 0, 'key down is consumed without a probe');
    assert.equal(delayNode.handlers.onKeyEvent(keyEvent(KEYCODE.ENTER)), true);
    assert.equal(delayNode.handlers.onKeyEvent(keyEvent(KEYCODE.NUMPAD_ENTER)), true);
    assert.equal(delayNode.handlers.onKeyEvent(keyEvent(KEYCODE.SPACE)), true);
    assert.equal(delayNode.handlers.onKeyEvent(keyEvent(KEYCODE.ESCAPE)), false);
    assert.equal(vm.delayCalls.length, 3);
    assert.equal(harness.innerClicks, 3);
    assert.deepEqual(harness.selectCalls, [], 'delay keyboard activation does not select the node');
    keyboardResults.push(...vm.delayCalls.map((call) => [row.name, row.group, ...call]));

    assert.equal(delayNode.handlers.onClick(), undefined);
    assert.equal(vm.delayCalls.length, 4);
    assert.equal(harness.innerClicks, 4);
    assert.deepEqual(harness.selectCalls, [], 'delay click does not bubble into node selection');
    mouseResults.push([row.name, row.group, ...vm.delayCalls[3]]);
    assert.deepEqual(vm.delayCalls, Array(4).fill(['dup', row.group]), 'every keyboard and mouse path uses the same group');
  }
  assert.deepEqual(keyboardResults, [
    ['dup', 'GroupA', 'dup', 'GroupA'], ['dup', 'GroupA', 'dup', 'GroupA'], ['dup', 'GroupA', 'dup', 'GroupA'],
    ['dup', 'GroupB', 'dup', 'GroupB'], ['dup', 'GroupB', 'dup', 'GroupB'], ['dup', 'GroupB', 'dup', 'GroupB']
  ]);
  assert.deepEqual(mouseResults, [['dup', 'GroupA', 'dup', 'GroupA'], ['dup', 'GroupB', 'dup', 'GroupB']]);
  assert.notDeepEqual(keyboardResults[0], keyboardResults[3], 'same named node in another group is disambiguated');
});

test('NodeRow node-name keyboard activation and row click select with the row group, not delay', () => {
  const { rows } = createListData();
  const duplicates = rows.filter((row) => row.kind === 'node' && row.name === 'dup');
  for (const row of duplicates) {
    const { harness, vm } = makeRowsHarness(true);
    const tree = harness.render(row);
    const nameNode = tree.nodes.find((node) => node.handlers.onKeyEvent && !node.handlers.onClick);
    assert.ok(nameNode, 'node name text has a keyboard selection handler');
    const root = tree.root;
    assert.equal(root.tag, 'Row');
    assert.equal(typeof root.handlers.onClick, 'function', 'whole row toggles or selects on click');
    assert.equal(nameNode.handlers.onKeyEvent(keyEvent(KEYCODE.ENTER)), true);
    assert.equal(nameNode.handlers.onKeyEvent(keyEvent(KEYCODE.SPACE)), true);
    assert.equal(harness.selectCalls.length, 2);
    assert.deepEqual(harness.selectCalls[0], [row.group, 'dup']);
    assert.deepEqual(harness.selectCalls[1], [row.group, 'dup']);
    root.handlers.onClick();
    assert.equal(harness.selectCalls.length, 3);
    assert.deepEqual(harness.selectCalls[2], [row.group, 'dup']);
    assert.equal(vm.delayCalls.length, 0, 'selecting a node never triggers a delay probe');
  }
});

test('NodeRow pointer delay still works on non-desktop while keyboard activation is ignored', () => {
  const { rows } = createListData();
  const row = rows.find((item) => item.kind === 'node' && item.name === 'dup' && item.group === 'GroupB');
  const { harness, vm, device } = makeRowsHarness(false);
  assert.equal(device.DESKTOP_DEVICE, false);
  const tree = harness.render(row);
  const delayNode = tree.nodes.find((node) => node.handlers.onKeyEvent && node.handlers.onClick);
  assert.equal(delayNode.handlers.onKeyEvent(keyEvent(KEYCODE.ENTER)), false);
  assert.equal(delayNode.handlers.onKeyEvent(keyEvent(KEYCODE.SPACE)), false);
  assert.equal(vm.delayCalls.length, 0);
  delayNode.handlers.onClick();
  assert.deepEqual(vm.delayCalls, [['dup', 'GroupB']]);
  const nameNode = tree.nodes.find((node) => node.handlers.onKeyEvent && !node.handlers.onClick);
  assert.equal(nameNode.handlers.onKeyEvent(keyEvent(KEYCODE.ENTER)), false);
  assert.deepEqual(harness.selectCalls, []);
});

test('group header batch test forwards the full matching group object for each header row', () => {
  const { rows, groups } = createListData();
  const groupHeaders = rows.filter((row) => row.kind === 'group');
  assert.equal(groupHeaders.length, 3);
  const testGroup = loadHomeMethod('testGroup');
  const tested = [];
  const harness = {
    error: '',
    vm: { groups, testGroup(group) { tested.push(group); return Promise.resolve({}); } }
  };
  for (const header of groupHeaders) testGroup.call(harness, header.group, header.name);
  assert.equal(tested.length, 3);
  for (let i = 0; i < groups.length; i++) {
    assert.equal(tested[i], groups[i], 'group header forwards the canonical ProxyGroup object');
    assert.equal(tested[i].name, groupHeaders[i].name);
  }
  assert.deepEqual(tested[0].all, ['dup', 'alpha']);
  assert.deepEqual(tested[1].all, ['dup', 'beta']);
  assert.deepEqual(tested[2].all, ['n1', 'n2']);
  testGroup.call(harness, 'Missing');
  assert.equal(tested.length, 3, 'unknown header name is ignored');
  harness.error = 'kernel offline';
  testGroup.call(harness, 'GroupA');
  assert.equal(tested.length, 3, 'visible error blocks group probing instead of hiding it');
});
