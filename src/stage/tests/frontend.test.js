const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
function section(from, to) {
  const start = src.indexOf('  ' + from);
  const stop = src.indexOf('  ' + to, start);
  assert(start >= 0 && stop > start, from);
  return src.slice(start, stop);
}

test('spatial queries agree with a full scan after moves, including long crossing edges', () => {
  const ctx = vm.createContext({});
  vm.runInContext(section('function intersects(', 'function renderEdgeRaster'), ctx);
  const items = Array.from({ length: 2000 }, (_, id) => {
    const x = id % 40 * 210 - 4200, y = (id % 73 - 36) * 108;
    return { id, graphBounds: [x, y, x + 212, y + 79] };
  });
  items.push({ id: 2000, graphBounds: [-500000, -1, 500000, 1] });
  const index = ctx.spatialIndex(items);
  function check(...rect) {
    const expected = items.filter(i => ctx.intersects(i.graphBounds, ...rect)).map(i => i.id);
    const hits = Array.from(index.query(...rect), i => i.id).sort((a, b) => a - b);
    assert.deepEqual(hits, expected);
  }
  check(0, 0, 0, 0);
  check(-500000, -1, -500000, -1);
  check(-1e10, -1e10, 1e10, 1e10);
  for (let i = 0; i < 75; ++i) {
    const x = i * 155 - 5500, y = (i % 20 - 10) * 512;
    items[i].graphBounds = [x - 512, y, x, y + 512];
    index.update(items[i]);
    check(x, y, x + 1100, y + 980);
    check(x, y, x, y);
  }
  items.at(-1).graphBounds = [0, -512, 1, 0];
  index.update(items.at(-1));
  check(-10000, -1, -10000, 1);
  check(0, -512, 1, 0);
});

test('a narrow viewport touches only nearby card bounds', () => {
  const ctx = vm.createContext({});
  vm.runInContext(section('function intersects(', 'function renderEdgeRaster'), ctx);
  let reads = 0;
  const cards = Array.from({ length: 20000 }, (_, i) => {
    const x = i % 200 * 210, y = Math.floor(i / 200) * 108;
    return { get graphBounds() { reads++; return [x, y, x + 158, y + 52]; } };
  });
  const index = ctx.spatialIndex(cards);
  reads = 0;
  assert(index.query(400, 200, 1200, 800).length > 0);
  assert(reads < 300);
});

test('overview zoom reuses a complete raster, redraws at rest and drops stale images', () => {
  let renders = 0, copies = 0;
  const canvas = { width: 1400, height: 1100, style: {} };
  const drawing = { drawImage() { copies++; }, clearRect() {}, setTransform() {} };
  const view = { x: 400, y: 300, k: 0.01 };
  const ctx = vm.createContext({
    state: { view }, window: {}, edgeCanvas: canvas, edgeContext: drawing, largeGraph: true,
    document: { createElement: () => ({ getContext: () => drawing }) }, clearTimeout, scheduleGraphFrame() {},
    renderEdgeRaster() { renders++; return view.k === 0.01; }
  });
  vm.runInContext(section('var OVERVIEW_SCALE', 'var minViewScale') +
    section('function drawMovingEdges', 'function drawGraphFrame'), ctx);
  const draw = () => ctx.drawMovingEdges(1000, 720, view);
  draw();
  ctx.graphMoving = true;
  view.k = 0.03;
  draw();
  assert.equal(renders, 1);
  assert.match(canvas.style.transform, /scale\(3\)/);
  ctx.graphMoving = false;
  draw();
  assert.equal(renders, 2);
  view.k = 0.01;
  draw();
  assert.equal(renders, 2);
  assert.equal(copies, 2);
  ctx.invalidateOverview();
  draw();
  assert.equal(renders, 3);
});

test('search shares repeated dialogue, preserves line boundaries and targets merged cards by id', () => {
  const ctx = vm.createContext({});
  vm.runInContext(section('function buildSearchIndex', 'function applyFilter'), ctx);
  let reads = 0;
  const line = { get t() { reads++; return ['Ab', 'C']; } };
  const lines = [line, { t: ['猫耳'] }];
  const nodes = [
    { id: 'a', title: 'M1e', lines }, { id: 'm1e4p0', title: 'Test', lines },
    { id: 'm2e7p0', title: 'Other', lines: [{ t: ['abc'] }, { t: ['猫耳'] }], rep: 'a' },
    { id: 'z', title: 'Empty' }
  ];
  const index = ctx.buildSearchIndex(nodes, [{ from: 'a', kind: 'branch' }, { from: 'z', kind: 'page' }]);
  assert.equal(index.bodies.length, 2);
  assert.deepEqual([...index.branches], ['a']);
  const search = q => ctx.searchNodes(index, q);
  assert.equal(search('m1e').first.id, 'm1e4p0');
  assert.deepEqual([...search('m2e7').ids], ['a']);
  assert.equal(search('m2e7').first.id, 'm2e7p0');
  assert.equal(search('st abc 猫').first.id, 'm1e4p0');
  assert.equal(search('abc猫').first, undefined);
  assert.deepEqual([...search('bc 猫耳').ids], ['a', 'm1e4p0']);
  assert.equal(search(''), search(''));
  assert.equal(reads, 1);
});

test('cancelling a layout settles its promise, terminates its worker and ignores late events', async () => {
  const workers = [];
  class Worker {
    constructor(url) { this.url = url; workers.push(this); }
    postMessage(data) { this.data = data; }
    terminate() { this.terminated = (this.terminated || 0) + 1; }
  }
  const state = { vis: [{ id: 'n', lines: [{ t: ['large'] }] }], cardEdges: [], groups: {}, graph: {} };
  const ctx = vm.createContext({ state, Worker, document: { currentScript: { src: '/app.js?v=54' } } });
  vm.runInContext(section('var layoutRun', 'var $ ='), ctx);
  const old = ctx.backgroundLayout(), late = workers[0].onmessage;
  assert.equal(workers[0].data.vis[0].lines, undefined);
  ctx.stopLayout();
  const current = ctx.backgroundLayout();
  late({ data: 'obsolete' });
  assert.equal(await old, null);
  assert.equal(workers[0].terminated, 1);
  assert.equal(workers[1].terminated, undefined);
  workers[1].onmessage({ data: 'latest' });
  assert.equal(await current, 'latest');
  assert.equal(workers[1].terminated, 1);
  Worker.prototype.postMessage = function () { throw Error('clone'); };
  await assert.rejects(ctx.backgroundLayout(), /clone/);
  assert.equal(workers[2].terminated, 1);
  assert.equal(ctx.cancelLayout, null);
});

function positionContext(fetch, storage = new Map()) {
  const state = { graph: {}, gameId: 'game', layoutMode: 'default', moved: {},
    vis: [{ id: 'a' }, { id: 'b' }], cardPositions: new Map([['a', { x: 1, depth: 0 }], ['b', { x: 3, depth: 2 }]]) };
  const ctx = vm.createContext({ state, fetch, toast() {},
    localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) } });
  vm.runInContext(section('var XGAP', 'var DRAG_THRESHOLD') +
    section('function layoutStorageId', 'function startNodeDrag'), ctx);
  return ctx;
}

test('drags send only moved cards in order and restore local offsets without walking the base again', async () => {
  const requests = [], storage = new Map();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const ctx = positionContext(async (url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) await gate;
    return { json: async () => ({ ok: true }) };
  }, storage);
  ctx.state.moved.a = [10, 20];
  ctx.saveMoved(false, [{ id: 'a' }]);
  const stored = storage.get(ctx.posKey());
  ctx.state.cardPositions.forEach = () => { throw Error('unexpected base walk'); };
  ctx.state.moved.b = [15, 5];
  ctx.saveMoved(false, [{ id: 'b' }]);
  ctx.state.moved.a = [9, 8];
  ctx.saveMoved(false, [{ id: 'a' }]);
  await Promise.resolve();
  assert.equal(requests.length, 1);
  assert.equal(storage.get(ctx.posKey()), stored);
  const reopened = positionContext(null, storage);
  reopened.state.cardPositions.get('b').x = 555;
  reopened.restorePositions();
  assert.equal(reopened.state.cardPositions.get('b').x, 3);
  assert.deepEqual([...reopened.state.moved.a], [9, 8]);
  assert.deepEqual([...reopened.state.moved.b], [15, 5]);
  ctx.saveMoved(true);
  release();
  await Promise.all(ctx.positionWrites.values());
  assert.equal(requests.length, 4);
  const [full, a, b, reset] = requests;
  assert.deepEqual(full.snapshot.base, { a: [210, 0], b: [630, 216] });
  assert.deepEqual(full.snapshot.moved, { a: [10, 20] });
  assert.equal(a.snapshot, undefined);
  assert.equal(a.delta.previous, full.snapshot.time);
  assert.deepEqual(a.delta.moved, { b: [15, 5] });
  assert.equal(b.delta.previous, a.delta.time);
  assert.deepEqual(b.delta.moved, { a: [9, 8] });
  assert.deepEqual(Object.keys(reset.snapshot), ['time']);
  assert(reset.snapshot.time > b.delta.time);
  assert(!storage.has(ctx.posKey() + '.delta'));
});

test('a failed save recovers with a full snapshot on the next drag', async () => {
  const requests = [];
  const ctx = positionContext(async (_, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) throw Error('temporary failure');
    return { json: async () => ({ ok: true }) };
  });
  ctx.state.moved.a = [1, 5];
  ctx.saveMoved(false, [{ id: 'a' }]);
  ctx.state.moved.b = [9, 2];
  ctx.saveMoved(false, [{ id: 'b' }]);
  await Promise.all(ctx.positionWrites.values());
  assert.deepEqual(requests[1].snapshot.moved, { a: [1, 5], b: [9, 2] });
  assert.equal(ctx.unsavedPositions.size, 0);
});

function generationContext() {
  const timers = new Set(), calls = [], saves = [];
  const engine = {
    stageReady: true,
    stageGenerate(id, callback) { calls.push({ id, callback }); },
    stageMakeBase(callback) { callback(null, { map: 1 }); }
  };
  const state = { gameId: 'g', pendingCards: new Set() };
  const ctx = vm.createContext({
    state, navigator: {}, document: { body: { classList: { contains: () => false } } },
    graphMoving: false, cancelLayout: null, pendingRedraw: null,
    genWin: () => engine, genBar() {}, bgEnter() {}, bgLeave() {}, genPlayerFree() {}, ensureGenPlayer() {},
    setTimeout(fn, ms) { const t = { fn, ms }; timers.add(t); return t; },
    clearTimeout(timer) { timers.delete(timer); }, toast() {},
    markNode(id, pending) { if (pending) state.pendingCards.add(id); else state.pendingCards.delete(id); },
    markAllPending(ids) { state.pendingCards = new Set(ids); },
    fetch: async (url, options) => {
      if (url === '/api/pending') return { json: async () => ({ total: 3, pending: ['a', 'm1', 'b'], hasBase: true }) };
      if (url === '/api/state') saves.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  vm.runInContext(section('var gen =', 'function engineCounts') +
    section('async function genRefresh', 'function genWin') +
    section('function genStart', 'window.__genStart'), ctx);
  const step = ms => {
    const timer = [...timers].find(t => t.ms === ms);
    assert(timer, 'expected timer ' + ms);
    timers.delete(timer);
    timer.fn();
  };
  return { ctx, timers, calls, saves, step, flush: () => new Promise(resolve => setImmediate(resolve)) };
}

test('generation advances after save, slows during interaction and discards cancelled callbacks', async () => {
  const { ctx, timers, calls, saves, step, flush } = generationContext();
  await ctx.genRefresh();
  assert.equal(calls[0].id, 'a');
  calls[0].callback(null, { in: 1 });
  assert.equal(calls.length, 1);
  await flush();
  assert.equal(calls[1].id, 'm1');
  assert.equal(saves[0].gameId, 'g');
  ctx.graphMoving = true;
  calls[1].callback(null, { in: 2 });
  await flush();
  assert.equal(calls.length, 2);
  step(50);
  assert.equal(calls[2].id, 'b');
  ctx.stopGeneration();
  calls[2].callback(null, { in: 3 });
  await flush();
  assert.equal(saves.length, 2);
  assert.equal(timers.size, 0);
  assert.equal(ctx.gen.on, false);
});

test('generation retries a missing parent before the child, deduplicates it and continues past timeout', async () => {
  const { ctx, calls, step, flush, saves, timers } = generationContext();
  await ctx.genRefresh();
  calls[0].callback('m1');
  step(20);
  assert.equal(calls[1].id, 'm1');
  calls[1].callback(null, { in: 1 });
  await flush();
  assert.equal(calls[2].id, 'a');
  calls[2].callback('__base__');
  await flush();
  assert.equal(calls[3].id, 'a');
  calls[3].callback(null, { in: 2 });
  await flush();
  assert.equal(calls[4].id, 'b');
  step(25000);
  step(20);
  calls[4].callback(null, { in: 3 });
  await flush();
  assert.deepEqual(saves.map(s => s.id), ['m1', '__base__', 'a']);
  assert.equal(ctx.gen.done, 2);
  assert.equal(ctx.gen.failed, 1);
  assert.equal(ctx.gen.on, false);
  assert.equal(timers.size, 0);
});
