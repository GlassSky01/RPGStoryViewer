const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the browser's layout functions without starting the game engine.
const src = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const layout = new vm.Script(
  src.slice(src.indexOf('  var XGAP'), src.indexOf('  var DRAG_THRESHOLD')) +
  src.slice(src.indexOf('  function compareCardOrder'), src.indexOf('  function movedOf')) +
  '\nlayoutCards()'
);

test('global compaction removes only empty columns and preserves wide choice trees', () => {
  const context = vm.createContext({ state: { vis: [], cardEdges: [], graph: {} } });
  layout.runInContext(context);
  const units = [21, 18, 24, 0, 30].map(x => ({ x, left: 0, right: 0 }));
  units[2].left = -2;
  units[2].right = 2;
  units[3].right = 18;
  assert.equal(context.compactEmptyColumns(units), 26);
  assert.deepEqual(units.map(u => u.x), [19, 18, 22, 0, 25]);
  assert.equal(context.compactEmptyColumns(units), 26);
  assert.equal(context.compactEmptyColumns([]), 0);
});

test('dense graphs bound crossing comparisons without changing small graphs', () => {
  const context = vm.createContext({ state: { vis: [], cardEdges: [], graph: {} } });
  layout.runInContext(context);
  const lines = Array.from({ length: 7632 }, (_, i) => [i, 0, -i, 1]);
  assert.equal(context.crossingCount(lines.slice(0, 10)), 45);
  assert.equal(context.crossingCount(lines), 384 * 383 / 2);
  assert.equal(lines.length, 7632);
});

test('large graph mounts only readable cards near the viewport and detaches them on zoom out', () => {
  const visible = new Set();
  const graphCards = Array.from({ length: 3000 }, (_, i) => ({
    node: { id: String(i), title: 'a' }, id: String(i), element: null,
    top: 0, graphBounds: [i * 210, 0, i * 210 + 158, 52]
  }));
  let created = 0;
  function createElementNS(ns, tag) {
    if (tag === 'g') created++;
    return { tag, children: [], dataset: {}, classList: { toggle() {} },
      addEventListener() {}, setAttribute() {}, appendChild(child) { this.children.push(child); },
      remove() { visible.delete(this); } };
  }
  const view = { x: 0, y: 0, k: 0.01 };
  const context = vm.createContext({
    state: { view, groups: {} }, graphCards, mountedCards: new Set(), largeGraph: true,
    document: { createElementNS }, NW: 158, NH: 52,
    graphwrap: { clientWidth: 800, clientHeight: 600 }, graphMoving: false,
    cardLayer: { appendChild(g) { visible.add(g); } },
    root: { getAttribute() {}, setAttribute() {}, classList: { toggle() {} } },
    edgeCanvas: {}, drawMovingEdges() {}, OVERVIEW_SCALE: 0.2
  });
  vm.runInContext(src.slice(src.indexOf('  function showCardDetails'), src.indexOf('  var pendingRedraw')) +
    src.slice(src.indexOf('  function mountCard'), src.indexOf('  function positionCard')) +
    src.slice(src.indexOf('  function el('), src.indexOf('  function renderEdgeRaster')) +
    src.slice(src.indexOf('  function drawGraphFrame'), src.indexOf('  function scheduleGraphFrame')), context);
  context.cardIndex = context.spatialIndex(graphCards);
  context.drawGraphFrame();
  assert.equal(visible.size, 0);
  assert.equal(created, 0);
  view.k = 0.25;
  context.drawGraphFrame();
  assert(created < 20);
  const first = graphCards[0].element;
  assert.equal(first.children.length, 1);
  view.k = 0.5;
  context.graphMoving = true;
  context.drawGraphFrame();
  assert.equal(first.children.length, 1);
  context.graphMoving = false;
  context.drawGraphFrame();
  assert(first.children.some(el => el.tag === 'text'));
  view.k = 1;
  context.drawGraphFrame();
  assert.equal(first, graphCards[0].element);
  assert(first.children.some(el => el.tag === 'text') && visible.size < 10);
  view.x = -21000;
  context.drawGraphFrame();
  assert(!visible.has(first) && visible.has(graphCards[100].element));
  assert.equal(graphCards[0].element, null);
  view.k = 0.01;
  context.drawGraphFrame();
  assert.equal(visible.size, 0);
  assert(graphCards.every(c => c.element === null));
  assert(created < 30);
});

function arrange(edges, mode = 'default', inspect) {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { id, source: {}, pos: { x: 0 } });
    return nodes.get(id);
  }
  const cardEdges = edges.map(([from, to, kind = 'page', orRole]) => ({
    from: node(from), to: node(to), edge: { from, to, kind }, orRole
  }));
  const state = { graph: {}, displayDepth: {}, vis: [...nodes.values()], layoutMode: mode, cardEdges };
  const positions = layout.runInNewContext({ state });
  const parents = new Map(), columns = new Map();
  for (const { from, to, trunk } of cardEdges) {
    if (!trunk) continue;
    assert(!parents.has(to.id));
    parents.set(to.id, from.id);
    const p = positions.get(from.id), c = positions.get(to.id);
    assert(c.depth > p.depth);
    if (!columns.has(from)) columns.set(from, new Set([0]));
    columns.get(from).add(c.x - p.x);
  }
  for (const cols of columns.values()) {
    assert.equal(Math.max(...cols) - Math.min(...cols) + 1, cols.size);
  }
  for (const [id, a] of positions) {
    if (!parents.has(id) && cardEdges.some(l => l.orRole !== 'other' && l.from.id === id)) {
      assert.equal(a.depth, 0, id);
    }
    for (const [other, b] of positions) {
      if (id < other && a.depth === b.depth) assert(Math.abs(a.x - b.x) >= 1);
    }
  }
  if (inspect) inspect(positions);
  return parents;
}

test('isolated cards follow the widest choice row and leave its internal spacing intact', () => {
  const vis = Array.from({ length: 8 }, (_, i) => ({
    id: String(i), order: i, source: {}, pos: { x: i }
  }));
  const cardEdges = [[0,1], [0,2], [1,3], [1,4], [2,5]].map(([a,b]) => {
    vis[b].source.choiceParent = vis[a].id;
    return { from: vis[a], to: vis[b], edge: { kind: 'branch' } };
  });
  const state = { graph: {}, vis, cardEdges, displayDepth: {} };
  const p = layout.runInNewContext({ state, nh: () => 52 });
  const root = p.get('0'), isolated = p.get('6');
  assert.equal(root.x, 0.5);
  assert.equal(isolated.x, 2);
  assert.equal(isolated.depth, 0);
  assert.equal(p.get('7').x, isolated.x + 1);
  assert.equal(p.get('7').depth, 0);
  assert.equal(Math.round((p.get('2').x - p.get('1').x) * 210), 158);
  assert.equal(Math.round((p.get('4').depth - p.get('3').depth) * 108), 88);
});

test('neighboring two-column choice trees leave a 104px gap', () => {
  const vis = Array.from({ length: 8 }, (_, i) => ({
    id: String(i), order: i, source: {}, pos: { x: i }
  }));
  const cardEdges = [[0,1], [0,2], [1,3], [4,5], [4,6], [5,7]].map(([a,b]) => {
    vis[b].source.choiceParent = vis[a].id;
    return { from: vis[a], to: vis[b], edge: { kind: 'branch' } };
  });
  const state = { graph: {}, vis, cardEdges, displayDepth: {} };
  const p = layout.runInNewContext({ state, nh: () => 52 });
  assert.equal(p.get('4').x - p.get('0').x, 2);
  assert.equal(Math.round((p.get('5').x - p.get('2').x) * 210) - 158, 104);
});

test('only one child shares the parent column, other columns stack complete subtrees', () => {
  const edges = [];
  for (let i = 0; i < 16; i++) {
    edges.push(['root', 'a'+i], ['a'+i, 'b'+i], ['b'+i, 'c'+i], ['b'+i, 'd'+i]);
  }
  arrange(edges, 'default', positions => {
    const columns = new Map();
    for (let i = 0; i < 16; i++) {
      const { x, depth } = positions.get('a'+i);
      if (!columns.has(x)) columns.set(x, []);
      columns.get(x).push({ depth, end: Math.max(positions.get('c'+i).depth, positions.get('d'+i).depth) });
    }
    assert((columns.get(positions.get('root').x) || []).length <= 1);
    assert(columns.size < 16);
    for (const list of columns.values()) {
      list.sort((a,b) => a.depth - b.depth);
      for (let i = 1; i < list.length; i++) assert(list[i].depth > list[i-1].end);
    }
  });
});

test('final alignment uses the settled child column of a two-parent page', () => {
  const context = vm.createContext({ state: { vis: [], cardEdges: [], graph: {} } });
  layout.runInContext(context);
  const units = [0, 1, 1, 0].map((x, i) => {
    const node = { id: String(i) };
    return { node, x, depth: Math.max(0, i - 1), width: 1, height: 1,
      cards: new Map([[node, { x: 0 }]]), links: [] };
  });
  const [parent, secondary, page, child] = units;
  page.primary = { sourceCard: parent.node };
  child.primary = { sourceCard: page.node };
  for (const other of [parent, secondary, child]) {
    page.links.push({ other, delta: 0 });
    other.links.push({ other: page, delta: 0 });
  }
  context.alignFinalColumns(units, new Map(units.map(u => [u.node, u])));
  assert.equal(page.x, parent.x);
  assert.equal(page.x, child.x);
});

test('roots can swap or move together under a wider choice row', () => {
  const context = vm.createContext({ state: { vis: [], cardEdges: [], graph: {} } });
  layout.runInContext(context);
  for (const targets of [[1, 0], [1, 2]]) {
    const roots = [0, 1, 3].map(x => ({
      x, depth: 0, rows: [{ left: 0, right: 0 }], links: [], descendants: []
    }));
    roots[2].rows.push({ left: -1, right: 1 });
    targets.forEach((x, i) => {
      roots[i].links.push({ other: roots[2], delta: x - 3, edge: {} });
      roots[2].links.push({ other: roots[i], delta: 3 - x });
    });
    context.alternateAxes(roots, new Map(), new Map(), roots, () => 0);
    assert.deepEqual(roots.map(u => u.x), [...targets, 3]);
    assert(roots.every(u => u.depth === 0));
  }
});

test('vertical reordering frees a slot for the next horizontal pass', () => {
  const context = vm.createContext({ state: { vis: [], cardEdges: [], graph: {} } });
  layout.runInContext(context);
  const units = [0, 1, -1, 0].map((x, id) => {
    const node = { id: String(id) };
    return { node, x, depth: 0, rows: [{ left: 0, right: 0 }], height: 1, links: [],
      cards: new Map([[node, { x: 0 }]]), descendants: [] };
  });
  const [a, b, child, blocker] = units;
  blocker.height = 2;
  blocker.rows.push(blocker.rows[0]);
  child.primary = { sourceCard: a.node };
  blocker.primary = { sourceCard: b.node };
  child.links.push({ other: a, delta: 0 });
  blocker.links.push({ other: b, delta: -1 });
  const families = new Map([[a.node, [child]], [b.node, [blocker]]]);
  const order = units.slice();
  context.alternateAxes(units, new Map(units.map(u => [u.node, u])), families, order, () => {
    child.depth = 2;
    blocker.depth = order[2] === child ? 1 : 3;
    return order[2] === child ? 5 : 3;
  });
  assert.equal(child.x, a.x);
  assert.equal(blocker.depth, 3);
});

test('a competing branch uses a later row without displacing the aligned child', () => {
  const context = vm.createContext({ state: { vis: [], cardEdges: [], graph: {} } });
  layout.runInContext(context);
  const units = [0, 1, 0, 1, 0].map((x, i) => {
    const node = { id: String(i) };
    return { node, x, rank: i, rows: [{ left: 0, right: 0 }], height: 1, cards: new Map([[node, { x: 0, y: 0 }]]) };
  });
  const [root, other, child, middle, later] = units;
  child.primary = { sourceCard: root.node };
  middle.primary = { sourceCard: other.node };
  later.primary = { sourceCard: other.node };
  context.assignDepths(units, new Map(units.map(u => [u.node, u])));
  assert.deepEqual(units.map(u => u.depth), [0, 0, 1, 1, 2]);
  assert.equal(child.x, root.x);
  assert.equal(later.x, root.x);
});

test('depth takes precedence over color and hidden OR edges are ignored', () => {
  const edges = [['a','b'], ['a','c'], ['b','d','switch'], ['c','d'],
    ['a','e','switch'], ['d','e'], ['e','f','switch','other']];
  for (const mode of ['simplified', 'page-first']) {
    const parents = arrange(edges, mode);
    assert.equal(parents.get('d'), mode === 'simplified' ? 'b' : 'c');
    assert.equal(parents.get('e'), 'd');
    assert(!parents.has('f'));
  }
});

test('siblings fill intervening columns even with a cycle and a shared successor', () => {
  const edges = Array.from({ length: 18 }, (_, i) => ['root', String(i)]);
  edges.push(['0','end'], ['17','end'], ['end','root','switch']);
  assert.equal(arrange(edges).size, 19);
});

test('wide fan-out uses both sides and opens extra columns to limit height', () => {
  const edges = Array.from({ length: 18 }, (_, i) => ['root', String(i)]);
  arrange(edges, 'default', positions => {
    const center = positions.get('root').x;
    const children = edges.map(([, id]) => positions.get(id));
    assert(children.some(p => p.x < center));
    assert(children.some(p => p.x > center));
    assert(children.some(p => Math.abs(p.x - center) > 1));
    assert(Math.max(...children.map(p => p.depth)) < 9);
  });
});

test('isolated cards form a separate grid without changing any connected position', () => {
  const edges = Array.from({ length: 16 }, (_, i) => [String(i), 'shared']);
  let original;
  arrange(edges, 'default', p => { original = p; });
  for (let i = 0; i < 106; i++) edges.push(['solo'+i, 'shared', 'switch', 'other']);
  arrange(edges, 'default', p => {
    for (const [id, pos] of original) assert.deepEqual({ ...p.get(id) }, { ...pos });
    const right = Math.max(...Array.from(original.values(), v => v.x));
    const solo = Array.from({ length: 106 }, (_, i) => p.get('solo'+i));
    assert(solo.every(v => v.x > right));
    assert.equal(new Set(solo.map(v => v.x)).size, 8);
    assert.equal(new Set(solo.map(v => v.depth)).size, 14);
  });
});

test('a drag freezes every card until reset, including across browser origins', () => {
  const state = { graph: {}, gameId: 'g', layoutMode: 'default', moved: {},
    vis: [{ id: 'a' }, { id: 'b' }], cardPositions: new Map() };
  const storage = new Map();
  const context = vm.createContext({ state,
    localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    fetch: async () => ({ json: async () => ({ ok: true }) }) });
  vm.runInContext(src.slice(src.indexOf('  var XGAP'), src.indexOf('  var DRAG_THRESHOLD')) +
    src.slice(src.indexOf('  function layoutStorageId'), src.indexOf('  function startNodeDrag')), context);
  function load(x) {
    state.cardPositions = new Map([['a', { x: 0, depth: 0 }], ['b', { x, depth: 1 }]]);
    state.moved = {};
    context.restorePositions();
    return state.cardPositions.get('b').x;
  }
  assert.equal(load(1), 1);
  storage.set(context.posKey(), JSON.stringify({ a: [12, 3] }));
  assert.equal(load(2), 2);
  storage.clear();
  assert.equal(load(3), 2);
  assert.equal(state.moved.a[0], 12);
  state.layoutMode = 'simplified';
  assert.equal(load(4), 4);
  state.layoutMode = 'default';
  context.saveMoved(true);
  assert.equal(load(5), 5);
  assert.equal(load(6), 6);
});
