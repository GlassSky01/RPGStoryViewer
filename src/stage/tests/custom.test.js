const test = require('node:test');
const assert = require('node:assert/strict');
const custom = require('../web/custom.js');

test('boards have independent membership, positions and duplicate playlist entries', () => {
  const a = custom.emptyGraph('a', '第一张'), b = custom.emptyGraph('b', '第二张');
  assert.deepEqual(a.nodes, []);
  assert.deepEqual(custom.addNodes(a, ['source', 'child', 'source', 'other']), ['source', 'child', 'other']);
  custom.addNodes(b, ['child']);
  assert.deepEqual(custom.addNodes(a, ['child']), []);
  a.playlist.push('child', 'source', 'child', 'source', 'other');
  b.playlist.push('child');
  assert.equal(custom.moveItem(a.playlist, 2, 1), true);
  assert.deepEqual(a.playlist, ['child', 'child', 'source', 'source', 'other']);
  assert.equal(custom.moveItem(a.playlist, 4, 5), false);
  a.playlist.splice(0, 1);
  assert.equal(a.playlist[0], 'child');
  custom.layout(a, 1, true);
  custom.removeNodes(a, ['source', 'child']);
  assert.deepEqual(a.nodes, ['other']);
  assert.deepEqual(a.playlist, ['other']);
  assert.deepEqual(Object.keys(a.positions), ['other']);
  assert.deepEqual(b.playlist, ['child']);
  assert.deepEqual(b.positions, {});
});

test('new cards fill unoccupied grid slots without disturbing manual positions', () => {
  const board = custom.emptyGraph('x', '图');
  board.positions.first = [135, 79];
  custom.addNodes(board, ['first', ...Array.from({length: 6000}, (_, i) => 'n' + i)]);
  const positions = custom.layout(board, 1.4);
  assert.equal(new Set(Object.values(positions).map(xy => xy.join(','))).size, board.nodes.length);
  assert.deepEqual(positions.first, [135, 79]);
  for (const [x, y] of Object.values(positions).slice(1)) {
    assert(Math.abs(x - 135) >= 158 || Math.abs(y - 79) >= custom.CARD_HEIGHT);
  }
  assert.deepEqual(custom.layout(board, 1.4, true).first, [0, 0]);
});

test('new rows grow upwards, including after the grid widens or a manual card occupies two rows', () => {
  const graph = custom.emptyGraph('bottom', '向上');
  for (let i=0; i<30; ++i) {
    custom.addNodes(graph, [String(i)]);
    const positions = custom.layout(graph, 1);
    if (i) assert(positions[i][1] <= positions[i-1][1]);
  }
  assert(graph.positions[29][1] < 0);
  graph.positions[0] = [135,-79];
  custom.addNodes(graph, ['last']);
  custom.layout(graph, 1.4);
  assert.deepEqual(graph.positions[0], [135,-79]);
  const ordered = Object.values(custom.layout(graph, 1.4, true));
  assert.deepEqual(ordered[0], [0,0]);
  assert(ordered.every((p,i) => !i || p[1] <= ordered[i-1][1]));
  assert(ordered.at(-1)[1] < 0);
});

test('source search includes merged locations and ranks exact ids first', () => {
  const rows = ['ce431-c1', 'ce431', 'm1e1p2', 'ce43'].map((id, body) =>
    ({id, node: {id, rep:'ce431'}, body, title:body === 2 ? 'ce431' : ''}));
  const index = {rows, bodies:['first', 'second', 'third', '初始台词']};
  const ids = q => custom.matches(index, q).map(r => r.node.id);
  assert.deepEqual(ids(' CE431 '), ['ce431', 'ce431-c1', 'm1e1p2']);
  assert.deepEqual(ids('rst'), ['ce431-c1']);
  assert.deepEqual(ids('初始'), ['ce43']);
  assert.equal(ids('').length, 4);
});

test('picker shows the matching dialogue even when it is not the first line', () => {
  const node = {lines: [{t:['初见']}, {t:['0123456789', 'TaR', 'get', ' 后文']}]};
  assert.equal(custom.sourceExcerpt(node, 'target'), '…23456789TaRget 后文');
  assert.equal(custom.sourceExcerpt(node, 'id-only'), '初见');
  assert.equal(custom.sourceExcerpt({...node, firstText:'摘要'}, ''), '摘要');
  assert.equal(custom.sourceExcerpt({lines:[]}, ''), '无对白');
});

test('each playlist position has an incoming arrow, including the first, repeated and self edges', () => {
  const list = ['a','b','a','a','a','b','a','b'];
  const edges = custom.routes(list);
  assert.deepEqual(custom.routes([]), []);
  assert.deepEqual(custom.routes(['a']), [{from:null,to:'a',order:0,lane:0}]);
  assert.equal(edges.length, list.length);
  const labels = new Set();
  edges.forEach((e, i) => {
    assert.deepEqual([e.from, e.to, e.order], [i ? list[i-1] : null, list[i], i]);
    const x1 = e.from === 'a' ? 0 : 270, x2 = e.to === 'a' ? 0 : 270;
    const shape = custom.geometry(e, x1, 0, x2, 0, 158);
    const [left, top, right, bottom] = shape.bounds;
    assert(shape.points.every(Number.isFinite));
    assert(shape.label[0] >= left && shape.label[0] <= right);
    assert(shape.label[1] >= top && shape.label[1] <= bottom);
    if (i===0) {
      assert(shape.entry && shape.points[1] > shape.points[7]);
      assert.deepEqual(shape.points.slice(-2), [x2,39]);
    } else if (x1 !== x2) assert.equal(Math.abs(shape.points[6] - x2), 82);
    labels.add(shape.label.join(','));
  });
  assert.equal(labels.size, edges.length);
});

test('dragged arrows remain finite and change endpoints in every direction', () => {
  const edge = custom.routes(['a','b'])[1];
  for (const [dx, dy] of [[0,0],[1,1],[-20,0],[0,158],[0,-158],[0,316],[270,158],[-270,158],[540,0]]) {
    const g = custom.geometry(edge, 1, 2, 1 + dx, 2 + dy, 158);
    assert([...g.label, ...g.bounds, ...g.points].every(Number.isFinite));
    if (Math.abs(dx) >= 270 || Math.abs(dy) >= 158) {
      const [x,y] = g.points.slice(-2);
      assert(Math.abs(x - 1 - dx) > 79 || Math.abs(y - 2 - dy) > 36);
    }
  }
});

test('crossing diagonals keep both numbers visible even when their midpoints coincide', () => {
  const xy = [[0,0], [270,158], [0,158], [270,0]];
  const place = custom.labelPlacer(xy, p => p[0], p => p[1], 158);
  const shapes = [0, 2].map(i => {
    const shape = custom.geometry({from:i, to:i+1, lane:0, order:i+1}, ...xy[i], ...xy[i+1], 158);
    place(shape);
    return shape;
  });
  const [a,b] = shapes.map(s => s.label);
  assert(Math.abs(a[0] - b[0]) >= 27 || Math.abs(a[1] - b[1]) >= 27);
});

test('saves serialize and coalesce fast edits, including a removal, before flush', async () => {
  const data = {time:0, graphs:[custom.emptyGraph('g','测试')]};
  const saved = [], reports = [];
  let unblock;
  const held = new Promise(resolve => { unblock = resolve; });
  const store = custom.storage('game', data, s => reports.push(s), async (url, args) => {
    assert.equal(url, '/api/custom-graphs');
    assert.equal(args.method, 'POST');
    saved.push(JSON.parse(args.body));
    await held;
    return { json: async () => ({ok:true}) };
  });
  store.save();
  await Promise.resolve();
  const graph = data.graphs[0];
  for (let i = 0; i < 50; i++) {
    custom.addNodes(graph, ['item' + i]);
    store.save();
  }
  custom.removeNodes(graph, ['item1']);
  store.save();
  assert.equal(saved.length, 1);
  unblock();
  assert.equal(await store.flush(), true);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].gameId, 'game');
  assert(saved[0].document.time < saved[1].document.time);
  assert.deepEqual(saved[1].document, data);
  assert.equal(reports.at(-1), 'saved');
});

test('a failed write is retried before changing games', async () => {
  let attempts = 0;
  const reports = [];
  const store = custom.storage('game', {time:1,graphs:[]}, v => reports.push(v), async () => {
    if (++attempts === 1) throw new Error('offline');
    return { json: async () => ({ok:true}) };
  });
  assert.equal(await store.save(), false);
  assert.equal(reports.at(-1), 'failed');
  assert.equal(await store.flush(), true);
  assert.equal(attempts, 2);
  assert.equal(reports.at(-1), 'saved');
});
