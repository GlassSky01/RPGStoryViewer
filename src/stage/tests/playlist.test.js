const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../stage/driver.js'), 'utf8');
function section(start, end) {
  const from = src.indexOf('  ' + start);
  const to = src.indexOf('  ' + end, from);
  assert(from >= 0 && to > from, start);
  return src.slice(from, to);
}

test('independent preview leaves both kinds of split choice at the node boundary', () => {
  const ctx = vm.createContext({ S:{} });
  vm.runInContext(section('function pageListFor', 'function ensurePos'), ctx);
  for (const at of [1, undefined]) {
    const segment = [{code:101, indent:0}];
    if (at != null) segment.push({code:115, indent:1});
    segment.push({code:0, indent:0});
    const node = {id:'event', source: {segment, choice:{params:[['one','two']], at}}};
    const original = JSON.stringify(node);
    for (const independent of [false,true,false]) {
      ctx.S = {independent};
      const cmd = ctx.unitListFor(node)[1];
      assert.equal(cmd.code, independent ? (at === 1 ? 115 : 0) : 102);
      assert.equal(!!cmd.stageChoice, !independent);
      assert.equal(JSON.stringify(node), original);
    }
  }
  const local = {id:'local', source:{segment:[{code:102},{code:402},{code:404},{code:0}]}};
  ctx.S = {independent:true};
  assert.equal(ctx.unitListFor(local)[0].code, 102);
});

test('list autoplay advances the last line, respects pause and waits for scene setup', () => {
  let tick, now = 0, steps = 0;
  const ctx = vm.createContext({
    S:{node:{}, line:0, lines:[{}]}, notify(){}, next(){ ++steps; }, previewNow:()=>now,
    setInterval(fn){tick = fn; return 1;}, clearInterval(){tick = null;}
  });
  vm.runInContext(section('function play(on)', 'var prefetched'), ctx);
  ctx.play(true);
  now += 2300;
  tick();
  assert.equal(ctx.S.playing, false);
  assert.equal(steps, 0);
  ctx.S.playlist = true;
  ctx.play(true);
  now += 2300;
  for (const prop of ['paused','waiting','loading','step','ff']) {
    ctx.S[prop] = true;
    tick();
    ctx.S[prop] = false;
    assert.equal(steps, 0, prop);
  }
  tick();
  assert.equal(steps, 1);
  tick();
  assert.equal(steps, 1);
  ctx.play(false);
  assert.equal(tick, null);
});

test('play and stop during loading apply to the last requested scene', async () => {
  const S = {}, win = {}, starts = [];
  let entered;
  const ctx = vm.createContext({
    S, window:win, previewNow:()=>0, setInterval(){}, clearInterval(){},
    loadNode:async id=>({id,source:{map:1},lines:[{}]}),
    enterMap(...args){ entered = args[5]; },
    hardClearMessage(){}, stopReplay(){}, replay(){},
    play(on){ S.playing = on; if (on) starts.push(S.node.id); }
  });
  vm.runInContext(section('function endGo()', 'function snap()') +
    section('window.stagePlay =', 'window.stageState ='), ctx);
  async function finishLoad() {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(typeof entered, 'function');
    const start = entered;
    entered = null;
    start();
  }
  win.stageGo('a', true);
  win.stagePlay(false);
  await finishLoad();
  assert.deepEqual(starts, []);
  win.stageGo('b', true);
  win.stageGo('c', true);
  win.stagePlay(false);
  await finishLoad();
  await finishLoad();
  assert.deepEqual(starts, []);
  win.stageGo('d', false);
  win.stagePlay(true);
  assert.deepEqual(starts, []);
  await finishLoad();
  assert.deepEqual(starts, ['d']);
  win.stageGo('e', true, {playlist:true});
  win.stageEndPlaylist();
  await finishLoad();
  assert.deepEqual(starts, ['d']);
});

test('end notification waits for the child interpreter, skips unreachable text and fires once', () => {
  let tick, childRunning = true;
  const events = [];
  const ctx = vm.createContext({
    S: {node:{source:{}}, active:{isRunning:()=>false, _childInterpreter:{isRunning:()=>childRunning}},
      line:0, lines:[{},{}], phase:'node', playlist:true, dead:{}, seen:{0:true}},
    unlockPreviewEvent(){}, pushEndCheckpoint(){}, notify:(...args)=>events.push(args),
    setInterval(fn){tick = fn; return 1;}, clearInterval(){tick = null;}
  });
  vm.runInContext(section('function chainRunning', 'function watchEnd') +
    section('function watchEnd', 'function pictureBlend'), ctx);
  ctx.watchEnd();
  tick();
  assert.equal(events.length, 0);
  childRunning = false;
  ctx.S.paused = true;
  tick();
  assert.equal(events.length, 0);
  ctx.S.paused = false;
  tick();
  assert.deepEqual(events, [['end', 2]]);
  assert.equal(tick, null);
});

test('prefetch is one step ahead and never reuses mutated objects for repeated ids', async () => {
  const requests = [];
  const ctx = vm.createContext({fetch: async url => {
    requests.push(url);
    return {ok:true, json:async () => ({id:url.split('/').at(-1), source:{}})};
  }});
  vm.runInContext(section('var prefetched', 'function endGo'), ctx);
  const first = await ctx.loadNode('a', {playlist:true, nextId:'a'});
  first.state = {mutated:true};
  const second = await ctx.loadNode('a', {playlist:true, nextId:'b'});
  assert.equal(second.state, undefined);
  const third = await ctx.loadNode('b', {playlist:true});
  assert.equal(third.id, 'b');
  assert.deepEqual(requests.sort(), ['/api/node/a','/api/node/a','/api/node/b']);
  await ctx.loadNode('b', {playlist:true,nextId:'a'});
  assert.equal((await ctx.loadNode('other', {playlist:true})).id, 'other');
  assert.equal(requests.at(-1), '/api/node/other');
});
