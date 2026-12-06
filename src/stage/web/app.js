/* 剧情节点图 · 桌面版前端。纯 SVG，无依赖。
   流程：拖游戏进来 → 服务端就地解析 → 写 www\.stage → 出节点图。 */
(function () {
  var XGAP = 210;
  var YGAP = 108;
  var NW = 158;
  var NH = 52;

  var state = {
    graph: null,
    nodes: [],
    byId: {},
    edges: [],
    sel: null,
    filter: 'all',
    query: '',
    view: { x: 0, y: 0, k: 1 },
    booted: false,
    iframeReady: false,
    curLine: 0,
    gameId: null,
    busy: false,
  };

  var $ = function (s) { return document.querySelector(s); };
  var svg = $('#graph');
  var root = $('#root');
  var desktop = window.stageApp || null;   // Electron 注入；纯浏览器里为 null
  if (desktop) $('#ehint').textContent = '点击箭头选择文件夹，也可以拖入游戏文件夹或 Game.exe';

  // ------------------------------------------------------------ 数据
  function load() {
    return fetch('/data/graph.json')
      .then(function (r) { return r.json(); })
      .then(function (g) {
        state.graph = g;
        state.nodes = g.nodes || [];
        state.edges = g.edges || [];
        state.byId = {};
        state.nodes.forEach(function (n) { state.byId[n.id] = n; });
        // 内容重复的节点在图上合并成一张卡（代表节点），其余 hidden
        state.repOf = {};
        state.vis = [];
        state.groups = {};
        state.nodes.forEach(function (n) {
          state.repOf[n.id] = n.rep || n.id;
          if (!n.hidden) state.vis.push(n);
        });
        state.vis.forEach(function (n) {
          if (n.group && n.group.length > 1) {
            state.groups[n.id] = { ids: n.group.slice(), sel: n.group[0] };
          }
        });
        try { state.moved = JSON.parse(localStorage.getItem(posKey()) || '{}') || {}; }
        catch (e) { state.moved = {}; }
        var playable = state.nodes.filter(function (n) { return n.kind !== 'start'; }).length;
        var cards = state.vis.filter(function (n) { return n.kind !== 'start'; }).length;
        $('#meta').textContent = state.nodes.length
          ? (g.game.title || '') + ' · ' + playable + ' 个可播节点 · 图上 ' + cards +
            ' 张卡 / ' + state.edges.length + ' 条边'
          : '';
        render();
        restoreView();
        saveMoved();
      });
  }

  // ------------------------------------------------------------ 坐标
  // 拖动过的节点用保存的偏移（重复节点跟着它的代表走）
  function movedOf(n) {
    if (!state.moved) return null;
    return state.moved[n.id] || (n.rep && state.moved[n.rep]) || null;
  }

  function sx(n) {
    var m = movedOf(n);
    return n.pos.x * XGAP + (m ? m[0] : 0);
  }

  function sy(n) {
    var m = movedOf(n);
    return -n.pos.depth * YGAP + (m ? m[1] : 0);
  }

  // ------------------------------------------------------------ 渲染
  function render() {
    root.innerHTML = '';
    var edgeLayer = el('g');
    var nodeLayer = el('g');
    root.appendChild(edgeLayer);
    root.appendChild(nodeLayer);

    state.edgeEls = {};
    var seen = {};
    state.edges.forEach(function (e) {
      // 重复节点在图上合并到代表节点：边也按代表画，同一对之间只画一条
      var a = state.byId[state.repOf[e.from] || e.from];
      var b = state.byId[state.repOf[e.to] || e.to];
      if (!a || !b || a.hidden || b.hidden || a.id === b.id) return;
      var key = a.id + '>' + b.id;
      if (seen[key]) return;
      seen[key] = 1;
      var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('class', 'edge ' + e.kind);
      path.setAttribute('d', edgeD(a, b));
      path.dataset.from = a.id;
      path.dataset.to = b.id;
      if (e.label) {
        var t = document.createElementNS('http://www.w3.org/2000/svg', 'title');
        t.textContent = e.label;
        path.appendChild(t);
      }
      (state.edgeEls[a.id] || (state.edgeEls[a.id] = [])).push(path);
      (state.edgeEls[b.id] || (state.edgeEls[b.id] = [])).push(path);
      edgeLayer.appendChild(path);
    });

    state.vis.forEach(function (n) {
      var g = el('g');
      var isStart = n.kind === 'start';
      g.setAttribute('class', 'node ' + (isStart ? 'start' : n.kind === 'scene' ? 'scene' : 'talk'));
      g.setAttribute('transform', 'translate(' + (sx(n) - NW / 2) + ',' + (sy(n) - nh(n) / 2) + ')');
      g.dataset.id = n.id;

      var r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('width', NW);
      r.setAttribute('height', nh(n));
      r.setAttribute('rx', 9);
      g.appendChild(r);

      var t1 = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t1.setAttribute('x', 9);
      t1.setAttribute('y', 18);
      var grp = state.groups[n.id];
      t1.textContent = cut(n.title, grp ? 14 : 18) + (grp ? ' ×' + grp.ids.length : '');
      g.appendChild(t1);

      var t2 = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t2.setAttribute('x', 9);
      t2.setAttribute('y', 34);
      t2.setAttribute('class', 'idx');
      t2.textContent = cut(n.firstText || '', 20);
      g.appendChild(t2);

      if (n.cgs && n.cgs.length) {
        var t3 = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        t3.setAttribute('x', 9);
        t3.setAttribute('y', 47);
        t3.setAttribute('class', 'cg');
        t3.textContent = 'CG ' + cut(n.cgs[0], 16);
        g.appendChild(t3);
      }

      // 节点 id（m3e35p4 这种）画在卡片右侧的空白里，方便对话里对号
      if (!isStart) {
        var tid = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        tid.setAttribute('x', NW + 7);
        tid.setAttribute('y', nh(n) / 2 + 3);
        tid.setAttribute('class', 'nid');
        tid.textContent = n.id;
        g.appendChild(tid);
      }

      if (grp) {
        // 同内容的多个位置：卡下方下拉选具体哪一处
        var fo = document.createElementNS('http://www.w3.org/2000/svg', 'foreignObject');
        fo.setAttribute('x', 6);
        fo.setAttribute('y', NH + 1);
        fo.setAttribute('width', NW - 12);
        fo.setAttribute('height', 22);
        var sel = document.createElementNS('http://www.w3.org/1999/xhtml', 'select');
        sel.setAttribute('class', 'gsel');
        var mods = {};
        grp.ids.forEach(function (id) {
          var s2 = (state.byId[id] || {}).source || {};
          mods[s2.map || 0] = 1;
        });
        var multiMap = Object.keys(mods).length > 1;
        grp.ids.forEach(function (id) {
          var m = state.byId[id] || {};
          var s = m.source || {};
          var o = document.createElementNS('http://www.w3.org/1999/xhtml', 'option');
          o.value = id;
          o.textContent = (multiMap ? 'm' + (s.map | 0) + ' ' : '') + 'ev' + s.event +
            ' (' + (s.evx | 0) + ',' + (s.evy | 0) + ')';
          if (id === grp.sel) o.selected = true;
          sel.appendChild(o);
        });
        sel.addEventListener('change', function (ev) {
          ev.stopPropagation();
          grp.sel = this.value;
        });
        ['mousedown', 'click', 'pointerdown'].forEach(function (k) {
          sel.addEventListener(k, function (ev) { ev.stopPropagation(); });
        });
        fo.appendChild(sel);
        g.appendChild(fo);
      }

      var title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      title.textContent = n.title + '\n' + (n.firstText || '') +
        (grp ? '\n（同一场景 ' + grp.ids.length + ' 处，下拉选位置）' : '');
      g.appendChild(title);

      if (!isStart) {
        g.addEventListener('click', function (ev) {
          ev.stopPropagation();
          if (g.dataset.dragged === '1') { g.dataset.dragged = ''; return; }
          select(grp ? grp.sel : n.id);
        });
        g.addEventListener('mousedown', function (ev) {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          startNodeDrag(n, ev, g);
        });
        nodeLayer.appendChild(g);
      } else {
        nodeLayer.appendChild(g);
      }
    });
  }

  // 卡片高度：带下拉的合并卡高一点
  function nh(n) {
    return state.groups[n.id] ? NH + 26 : NH;
  }

  // 边的路径：同列（x 对齐）直接直线，其余用原来那条 S 曲线
  function edgeD(a, b) {
    var x1 = sx(a), y1 = sy(a) - nh(a) / 2;
    var x2 = sx(b), y2 = sy(b) + nh(b) / 2;
    if (Math.abs(x1 - x2) < 2) {
      return 'M' + x1 + ',' + y1 + ' L' + x2 + ',' + y2;
    }
    var dy = Math.abs(y2 - y1) || 1;
    return 'M' + x1 + ',' + y1 + ' C' + x1 + ',' + (y1 - dy * 0.55) + ' ' +
      x2 + ',' + (y2 + dy * 0.55) + ' ' + x2 + ',' + y2;
  }

  // 拖动节点：位置存在 localStorage，按 gameId 分开
  function posKey() { return 'stage.pos.' + (state.gameId || 'x'); }

  function saveMoved() {
    try {
      localStorage.setItem(posKey(), JSON.stringify(state.moved || {}));
    } catch (e) {}
    var b = document.getElementById('resetpos');
    if (b) b.classList.toggle('show', !!(state.moved && Object.keys(state.moved).length));
  }

  function startNodeDrag(n, ev, g) {
    var startX = ev.clientX, startY = ev.clientY;
    var base = (state.moved && state.moved[n.id]) || [0, 0];
    var moved = false;
    function onMove(e2) {
      var dx = (e2.clientX - startX) / (state.view.k || 1);
      var dy = (e2.clientY - startY) / (state.view.k || 1);
      if (!moved && Math.abs(dx) + Math.abs(dy) < 2) return;
      moved = true;
      state.moved = state.moved || {};
      state.moved[n.id] = [base[0] + dx, base[1] + dy];
      g.setAttribute('transform', 'translate(' + (sx(n) - NW / 2) + ',' + (sy(n) - nh(n) / 2) + ')');
      (state.edgeEls[n.id] || []).forEach(function (p) {
        var a = state.byId[p.dataset.from], b = state.byId[p.dataset.to];
        if (a && b) p.setAttribute('d', edgeD(a, b));
      });
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (moved) {
        g.dataset.dragged = '1';
        saveMoved();
        setTimeout(function () { g.dataset.dragged = ''; }, 0);
      }
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  function el(name) {
    return document.createElementNS('http://www.w3.org/2000/svg', name);
  }

  function cut(s, n) {
    s = String(s || '');
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  // ------------------------------------------------------------ 视图
  function applyView() {
    root.setAttribute(
      'transform',
      'translate(' + state.view.x + ',' + state.view.y + ') scale(' + state.view.k + ')'
    );
    saveView();
  }

  var _viewTimer = null;

  function viewKey() { return 'stage.view.' + (state.gameId || 'x'); }

  function saveView() {
    clearTimeout(_viewTimer);
    _viewTimer = setTimeout(function () {
      try { localStorage.setItem(viewKey(), JSON.stringify(state.view)); } catch (e) {}
      // 服务端也存一份：Electron 每次启动端口都不同，localStorage 是按 origin 分的，
      // 只靠本地存储，重启后位置就丢了。
      try {
        fetch('/api/view', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ view: state.view }),
        });
      } catch (e) {}
    }, 400);
  }

  function loadView() {
    try {
      var v = JSON.parse(localStorage.getItem(viewKey()) || 'null');
      if (v && typeof v.k === 'number' && isFinite(v.k)) return v;
    } catch (e) {}
    return null;
  }

  // 有存档就恢复上次的缩放/位置，没有才适应窗口
  function restoreView() {
    var v = loadView();
    if (v && state.vis && state.vis.length) {
      state.view = v;
      applyView();
    } else {
      fit();
    }
    // 本地没有（换了端口/换了机器）就问服务端
    fetch('/api/view')
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var sv = j && j.view;
        if (sv && typeof sv.k === 'number' && state.vis && state.vis.length) {
          state.view = sv;
          applyView();
        }
      })
      .catch(function () {});
  }

  function fit() {
    if (!state.vis.length) {
      root.setAttribute('transform', 'translate(0,0) scale(1)');
      return;
    }
    var xs = state.vis.map(sx), ys = state.vis.map(sy);
    var minX = Math.min.apply(null, xs) - NW, maxX = Math.max.apply(null, xs) + NW;
    var minY = Math.min.apply(null, ys) - NH, maxY = Math.max.apply(null, ys) + NH;
    var w = $('#graphwrap').clientWidth, h = $('#graphwrap').clientHeight;
    var k = Math.min(w / (maxX - minX), h / (maxY - minY), 1.4);
    state.view.k = k;
    state.view.x = w / 2 - ((minX + maxX) / 2) * k;
    state.view.y = h / 2 - ((minY + maxY) / 2) * k;
    applyView();
  }

  function centerOn(n) {
    var w = $('#graphwrap').clientWidth, h = $('#graphwrap').clientHeight;
    state.view.x = w / 2 - sx(n) * state.view.k;
    state.view.y = h / 2 - sy(n) * state.view.k;
    applyView();
  }

  // 拖拽 / 缩放
  (function () {
    var drag = null;
    var wrap = $('#graphwrap');
    wrap.addEventListener('mousedown', function (e) {
      drag = { x: e.clientX, y: e.clientY, vx: state.view.x, vy: state.view.y };
      wrap.classList.add('drag');
    });
    window.addEventListener('mousemove', function (e) {
      if (!drag) return;
      state.view.x = drag.vx + (e.clientX - drag.x);
      state.view.y = drag.vy + (e.clientY - drag.y);
      applyView();
    });
    window.addEventListener('mouseup', function () {
      drag = null;
      wrap.classList.remove('drag');
    });
    wrap.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = wrap.getBoundingClientRect();
      var mx = e.clientX - r.left, my = e.clientY - r.top;
      var k2 = Math.max(0.08, Math.min(3, state.view.k * (e.deltaY < 0 ? 1.12 : 0.89)));
      state.view.x = mx - (mx - state.view.x) * (k2 / state.view.k);
      state.view.y = my - (my - state.view.y) * (k2 / state.view.k);
      state.view.k = k2;
      applyView();
    }, { passive: false });
  })();

  // ------------------------------------------------------------ 选择
  // id 可以是「合并卡里选中的那一处」（hidden 节点）：面板/回放用它，
  // 高亮和镜头落到它的代表卡上。
  function select(id) {
    var n = state.byId[id];
    if (!n) {
      state.sel = id;
      $('#ptitle').textContent = '没有选中节点';
      $('#psub').textContent = '点击左侧任意节点开始';
      return;
    }
    var repId = n.rep || n.id;
    if (state.groups[repId] && state.groups[repId].ids.indexOf(id) >= 0) {
      state.groups[repId].sel = id;
    }
    state.sel = id;
    ensurePlayer();
    $('#pl').style.display = 'none';
    document.querySelectorAll('.node').forEach(function (g) {
      g.classList.toggle('sel', g.dataset.id === repId);
    });

    $('#panel').classList.remove('hide');
    fitPlayer();
    $('#ptitle').textContent = n.title;
    var s = n.source || {};
    var group = state.groups[repId];
    $('#psub').textContent = n.id + ' · ' +
      (s.map ? '地图 ' + s.map + (s.mapName ? ' ' + s.mapName : '') + ' · 事件 ' + s.event +
        ' (' + (s.evx | 0) + ',' + (s.evy | 0) + ') · 第 ' + ((s.page | 0) + 1) + ' 页' : '公共事件') +
      ' · ' + n.lines.length + ' 句' + (n.ce && n.ce.length ? ' · 调用 ' + n.ce.join('、') : '') +
      (group ? ' · 同一场景 ' + group.ids.length + ' 处' : '');

    renderText(n);
    // 先把节点塞给预览引擎，再挪镜头：centerOn 会触发整张 SVG 重排，
    // 同步做会把引擎发回来的第一句消息拖后几百毫秒。
    goTo(n.id);
    setTimeout(function () { centerOn(n); }, 0);
    history.replaceState(null, '', '#node=' + encodeURIComponent(id));
  }

  function renderText(n) {
    var box = $('#text');
    box.innerHTML = '';
    n.lines.forEach(function (ln, i) {
      var d = document.createElement('div');
      d.className = 'lb';
      d.dataset.i = i;
      var html = '';
      if (ln.c && ln.c.length) html += '<span class="cm">' + esc(ln.c.join('\n')) + '</span>';
      if (ln.b && ln.b.length) html += '<span class="br">（分支：' + esc(ln.b.join(' › ')) + '）</span>';
      html += esc((ln.t || []).join('\n') || '（旁白）');
      d.innerHTML = html;
      d.onclick = function () { jumpLine(i); };
      box.appendChild(d);
    });
    // 最后一句下面的占位块：点它回到「整页跑完」那一刻的缓存。
    // 下标用 lines.length（比最后一句大 1），驱动那边单独认这个哨兵。
    var end = document.createElement('div');
    end.className = 'lb end';
    end.dataset.i = n.lines.length;
    end.textContent = '（本节点结束）';
    end.onclick = function () { jumpLine(n.lines.length); };
    box.appendChild(end);
    highlight(0);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c];
    });
  }

  function highlight(i) {
    state.curLine = i;
    document.querySelectorAll('#text .lb').forEach(function (d) {
      d.classList.toggle('on', +d.dataset.i === i);
    });
  }

  // ------------------------------------------------------------ iframe 通信
  function ensurePlayer() {
    var f = $('#player');
    if (state.gameId && f.dataset.gid !== state.gameId) {
      state.booted = false;
      f.dataset.gid = state.gameId;
      f.src = '/game/__stage.html?g=' + encodeURIComponent(state.gameId);
      $('#pl').style.display = 'flex';
      $('#pl').textContent = '引擎启动中…';
    }
  }

  function goTo(id) {
    var f = $('#player');
    if (state.booted && f.contentWindow && f.contentWindow.stageGo) {
      $('#pl').style.display = 'flex';
      $('#pl').textContent = '加载中…';
      f.contentWindow.stageGo(id, false);
    } else {
      pending = id;
    }
  }

  var pending = null;

  function jumpLine(i) {
    var f = $('#player');
    if (!f.contentWindow) return;
    if (f.contentWindow.stageJump) {
      f.contentWindow.stageJump(i);
      highlight(i);
      return;
    }
    if (!f.contentWindow.stageNext) return;
    var diff = i - state.curLine;
    for (var k = 0; k < Math.abs(diff); k++) {
      if (diff > 0) f.contentWindow.stageNext();
      else f.contentWindow.stagePrev();
    }
    highlight(i);
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.type !== 'stage') return;
    // 后台生成引擎也在 postMessage；只认预览引擎的，否则它会替预览引擎
    // 报 booted/ready，把节点显示搅乱
    var pf = document.getElementById('player');
    if (pf && e.source && e.source !== pf.contentWindow) return;
    if (d.kind === 'booted') {
      state.booted = true;
      $('#pl').style.display = 'flex';
      $('#pl').textContent = '选择一个节点';
      if (pending) { goTo(pending); pending = null; }
      return;
    }
    if (d.kind === 'ready') {
      $('#pl').style.display = 'none';
      // 报 ready 的时候引擎已经停在某一句话上了，别把高亮打回第 0 行
      highlight(typeof d.line === 'number' ? d.line : 0);
      return;
    }
    if (d.kind === 'miss') {
      // 点的那句在没走到的分支里（或者公共事件的句子定位不到）：引擎跑到页尾也没停在那儿，
      // 驱动会直接把这一句按剧本静态摆出来，能继续点「下一句」往下看
      $('#pl').style.display = 'none';
      highlight(typeof d.line === 'number' ? d.line : state.curLine);
      toast('这一句在当前状态下不会出现（分支条件不成立），已按剧本静态显示');
      return;
    }
    if (d.kind === 'end') {
      $('#play').classList.remove('on');
      $('#play').textContent = '自动播放';
      // 停在最后一句下面的「本节点结束」占位块上
      highlight(typeof d.line === 'number' ? d.line : (state.curLine || 0));
      $('#pl').style.display = 'flex';
      $('#pl').textContent = '（本节点结束）';
      setTimeout(function () {
        if (state.sel) $('#pl').style.display = 'none';
      }, 900);
      return;
    }
    if (d.kind === 'line') {
      highlight(d.line || 0);
      return;
    }
    if (d.kind === 'error') {
      $('#pl').style.display = 'none';
      $('#psub').textContent = '渲染失败：' + (d.error || '未知');
    }
  });

  // ------------------------------------------------------------ 过滤 / 搜索
  function applyFilter() {
    var q = state.query.toLowerCase();
    var branchy = {};
    state.edges.forEach(function (e) {
      if (e.kind === 'branch' || e.kind === 'switch') branchy[e.from] = 1;
    });
    state.nodes.forEach(function (n) {
      var g = document.querySelector('.node[data-id="' + cssEsc(n.id) + '"]');
      if (!g) return;
      var ok = true;
      if (state.filter === 'scene' && n.kind !== 'scene') ok = false;
      if (state.filter === 'branch' && !branchy[n.id]) ok = false;
      if (q) {
        var hay = (n.title + ' ' + (n.lines || []).map(function (l) { return (l.t || []).join(''); }).join(' ')).toLowerCase();
        if (hay.indexOf(q) < 0) ok = false;
      }
      g.classList.toggle('dim', !ok);
    });
  }

  function cssEsc(s) {
    return String(s).replace(/["\\]/g, '\\$&');
  }

  // ------------------------------------------------------------ 按钮
  $('#f-all').onclick = function () { state.filter = 'all'; tabs(); };
  $('#f-scene').onclick = function () { state.filter = 'scene'; tabs(); };
  $('#f-branch').onclick = function () { state.filter = 'branch'; tabs(); };
  function tabs() {
    ['all', 'scene', 'branch'].forEach(function (k) {
      $('#f-' + k).classList.toggle('on', state.filter === k);
    });
    applyFilter();
  }

  $('#fit').onclick = function () { fit(); saveView(); };
  $('#resetpos').onclick = function () {
    state.moved = {};
    saveMoved();
    render();
    fit();
  };
  $('#q').oninput = function (e) { state.query = e.target.value.trim(); applyFilter(); };
  $('#q').onkeydown = function (e) {
    if (e.key !== 'Enter') return;
    var q = state.query.toLowerCase();
    // 先按节点 id 找（支持前缀，比如 m3e35 / m3e35p4）
    var byId = state.nodes.filter(function (n) {
      return n.id.toLowerCase().indexOf(q) === 0;
    })[0];
    var hit = byId || state.nodes.filter(function (n) {
      return (n.title + ' ' + (n.lines || []).map(function (l) { return (l.t || []).join(''); }).join(' ')).toLowerCase().indexOf(q) >= 0;
    })[0];
    if (hit) select(hit.id);
  };

  $('#next').onclick = function () { var f = $('#player'); if (f.contentWindow && f.contentWindow.stageNext) f.contentWindow.stageNext(); };
  $('#prev').onclick = function () { var f = $('#player'); if (f.contentWindow && f.contentWindow.stagePrev) f.contentWindow.stagePrev(); };
  $('#play').onclick = function () {
    var f = $('#player');
    if (!f.contentWindow || !f.contentWindow.stagePlay) return;
    var on = !this.classList.contains('on');
    this.classList.toggle('on', on);
    this.textContent = on ? '停止' : '自动播放';
    f.contentWindow.stagePlay(on);
  };
  $('#close').onclick = function () {
    $('#panel').classList.add('hide');
    document.querySelectorAll('.node.sel').forEach(function (g) { g.classList.remove('sel'); });
    state.sel = null;
  };

  // 预览画面按面板宽度等比缩放（.playerinner 固定 816x624）
  function fitPlayer() {
    var box = document.querySelector('.playerbox');
    var inner = document.querySelector('.playerinner');
    if (!box || !inner) return;
    var w = box.clientWidth || 0;
    if (!w) return;
    inner.style.transform = 'scale(' + (w / 816) + ')';
  }

  // 关闭剧情图：让服务端忘掉当前游戏，再回到首页
  $('#closegraph').onclick = function () {
    fetch('/api/close', { method: 'POST' })
      .then(function () { location.href = location.pathname; })
      .catch(function () { location.reload(); });
  };

  function toast(msg) {
    var el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.style.cssText =
        'position:fixed;left:50%;top:22px;transform:translateX(-50%);z-index:99;max-width:70vw;' +
        'background:#2a1f16;border:1px solid #6b4a2a;color:#ffd7a8;padding:9px 16px;' +
        'border-radius:10px;font-size:13px;box-shadow:0 10px 30px rgba(0,0,0,.5);white-space:pre-wrap';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.display = 'block';
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.style.display = 'none'; }, 5200);
  }
  window.__toast = toast;

  function setBusy(on, text) {
    state.busy = on;
    $('#ebusy').classList.toggle('show', on);
    if (text) $('#ebusytext').textContent = text;
    $('#etitle').style.display = on ? 'none' : '';
    $('#ehint').style.display = on ? 'none' : '';
    $('#recent').style.display = on ? 'none' : '';
    $('#pickgame').disabled = on;
    $('#gamepath').disabled = on;
    $('#opengame').disabled = on;
  }

  function fmtKB(n) {
    if (!n) return '0 KB';
    return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
  }

  function refreshBar(staged, bytes, dir) {
    var bar = $('#bar');
    if (!state.gameId) { bar.classList.remove('show'); return; }
    bar.classList.add('show');
    $('#barpath').textContent = state.root || '';
    var tag = $('#bartag');
    if (staged) {
      tag.className = 'tag';
      tag.textContent = '已写入 ' + (dir || 'www\\.stage') + (bytes ? ' · ' + fmtKB(bytes) : '');
    } else {
      tag.className = 'tag bad';
      tag.textContent = '未写入';
    }
    var cb = $('#closegraph');
    if (cb) cb.disabled = !state.gameId;
  }

  async function openPath(p) {
    if (state.busy) return;
    setBusy(true, '正在解析剧情…（第一次要几秒）');
    var t0 = Date.now();
    try {
      var r = await fetch('/api/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      });
      var j = await r.json();
      if (!j.ok) {
        setBusy(false);
        return toast(j.error || '打不开这个游戏');
      }
      state.gameId = j.gameId;
      state.root = j.root;
      await reloadGraph();
      $('#empty').classList.add('hide');

      if (j.staged) {
        refreshBar(true, null, 'www\\.stage');
        toast('已载入：' + j.title + ' · ' + j.nodes + ' 个节点（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）');
      } else {
        setBusy(true, '剧情解析完成，正在写入游戏目录…');
        var s = await (await fetch('/api/stage', { method: 'POST' })).json();
        if (s.ok) {
          refreshBar(true, s.bytes, 'www\\.stage');
          toast('已写入 ' + s.dir + '（' + fmtKB(s.bytes) + '）\n' + j.title + ' · ' + j.nodes + ' 个节点 · ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
        } else {
          refreshBar(false);
          toast('节点图已生成（' + j.nodes + ' 个），但写入失败：\n' + (s.error || '未知错误'));
        }
      }
      setBusy(false);
      setTimeout(fitPlayer, 60);
      genRefresh();
    } catch (e) {
      setBusy(false);
      toast('打开失败：' + e.message);
    }
  }

  async function reloadGraph() {
    await load();   // load() 末尾会 restoreView()，这里不要再 fit()，否则覆盖恢复的视图
  }

  $('#gameform').addEventListener('submit', function (e) {
    e.preventDefault();
    var path = $('#gamepath').value.trim();
    if (path) openPath(path);
    else $('#gamepath').focus();
  });

  $('#pickgame').addEventListener('click', async function () {
    if (state.busy) return;
    setBusy(true, '请在系统窗口中选择游戏文件夹…');
    var path;
    try {
      var result = await (await fetch('/api/pick-game', { method: 'POST' })).json();
      if (!result.ok) toast(result.error || '无法打开文件夹选择窗口');
      else path = result.path;
    } catch (e) {
      toast('无法打开文件夹选择窗口：' + e.message);
    } finally {
      setBusy(false);
    }
    if (path) {
      $('#gamepath').value = path;
      openPath(path);
    } else {
      $('#pickgame').focus();
    }
  });

  // 最近打开
  async function loadRecent() {
    try {
      var j = await (await fetch('/api/recent')).json();
      var items = j.items || [];
      var box = $('#recent');
      box.innerHTML = '';
      if (!items.length) return;
      var t = document.createElement('div');
      t.className = 'rt';
      t.textContent = '最近打开';
      box.appendChild(t);
      items.slice(0, 5).forEach(function (it) {
        var row = document.createElement('div');
        row.className = 'rrow';
        var b = document.createElement('button');
        b.className = 'ritem';
        b.innerHTML = '<div class="rn">' + esc(it.title || '') + '</div><div class="rp">' + esc(it.root || '') + '</div>';
        b.onclick = function () { openPath(it.root); };
        var x = document.createElement('button');
        x.className = 'rdel';
        x.type = 'button';
        x.title = '从「最近打开」里移除';
        x.setAttribute('aria-label', '移除');
        x.textContent = '✕';
        x.onclick = function (ev) {
          ev.stopPropagation();
          fetch('/api/recent/remove', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ root: it.root }),
          }).then(function () {
            row.remove();
            // 全删光了就把「最近打开」标题也一起收掉
            if (!box.querySelector('.rrow')) box.innerHTML = '';
          }).catch(function () {});
        };
        row.appendChild(b);
        row.appendChild(x);
        box.appendChild(row);
      });
    } catch (e) { /* 忽略 */ }
  }

  // ------------------------------------------------------------ 拖放
  (function bindDrop() {
    var veil = $('#dropveil');
    var zone = $('#ezone');
    var lastOver = 0;

    function fileDrag(e) {
      var dt = e.dataTransfer;
      if (!dt || !dt.types) return false;
      return Array.prototype.indexOf.call(dt.types, 'Files') >= 0;
    }

    function show(e) {
      if (!veil) return;
      veil.classList.add('show');
      if (zone) zone.classList.add('over');
      lastOver = Date.now();
    }

    function hide() {
      if (veil) veil.classList.remove('show');
      if (zone) zone.classList.remove('over');
    }

    window.addEventListener('dragenter', function (e) {
      if (!fileDrag(e)) return;
      e.preventDefault();
      show(e);
    });
    window.addEventListener('dragover', function (e) {
      if (!fileDrag(e)) return;
      e.preventDefault();
      show(e);
    });
    window.addEventListener('dragleave', function (e) {
      if (e.relatedTarget === null) hide();
    });
    setInterval(function () {
      if (veil && veil.classList.contains('show') && Date.now() - lastOver > 320) hide();
    }, 140);

    window.addEventListener('drop', async function (e) {
      if (!fileDrag(e)) return;
      e.preventDefault();
      hide();
      var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;

      var path = null;
      if (desktop && desktop.getPathForFile) {
        try { path = desktop.getPathForFile(f); } catch (err) { path = null; }
      } else if (f.path) {
        path = f.path;   // 老版 Electron 直接挂在 File 上
      }
      if (!path) {
        return toast('浏览器无法读取拖入文件的路径。请点击箭头选择文件夹，或粘贴游戏路径。');
      }
      openPath(path);
    });
  })();

  // ------------------------------------------------------------ 逐节点生成
  var gen = { on: false, queue: [], done: 0, total: 0, cur: null };

  function genBar() {
    var el = document.getElementById('genbar');
    if (!el) return;
    if (!gen.total) { el.textContent = ''; el.classList.remove('bad'); return; }
    var tail = gen.cur ? ' · ' + gen.cur : '';
    if (gen.failed) tail += ' · 跳过 ' + gen.failed;
    if (gen.err) tail += ' · 引擎报错 ' + gen.err;
    el.classList.toggle('bad', !!gen.err);
    if (!gen.on && gen.done >= gen.total) { el.textContent = '状态已齐 ' + gen.total + '/' + gen.total + tail; }
    else el.textContent = (gen.on ? '生成中 ' : '已暂停 ') + gen.done + '/' + gen.total + tail;
    bgCap();
  }

  function markNode(id, pending) {
    var g = document.querySelector('.node[data-id="' + cssEsc(id) + '"]');
    if (g) g.classList.toggle('pending', pending);
  }

  function markAllPending(ids) {
    var set = {};
    ids.forEach(function (i) { set[i] = 1; });
    state.nodes.forEach(function (n) { markNode(n.id, !!set[n.id]); });
  }

  async function genRefresh() {
    try {
      var j = await (await fetch('/api/pending')).json();
      gen.total = j.total || 0;
      gen.done = j.done || 0;
      gen.hasBase = !!j.hasBase;
      gen.queue = (j.pending || []).slice();
      markAllPending(j.pending || []);
      genBar();
      if (gen.queue.length && !gen.on) genStart();
    } catch (e) { /* 忽略 */ }
  }

  function postState(id, st) {
    return fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id, state: st }),
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  // 后台生成有自己的一台引擎：和左边预览互不干扰，
  // 用户随时点开已经生成好的节点，不会看到生成跑到哪一帧的画面。
  function genWin() {
    var f = document.getElementById('gplayer');
    return f ? f.contentWindow : null;
  }

  function ensureGenPlayer() {
    var f = document.getElementById('gplayer');
    if (!f) return;
    if (f.dataset.gid !== (state.gameId || '')) {
      f.dataset.gid = state.gameId || '';
      f.src = '/game/__stage.html';
    }
  }

  function genPlayerFree() {
    var f = document.getElementById('gplayer');
    if (!f) return;
    f.src = 'about:blank';   // 生成结束就把这台引擎卸掉，别白占几百 MB
    delete f.dataset.gid;
  }

  function genStart() {
    if (gen.on) return;
    ensureGenPlayer();
    var tries = 0;
    (function waitEngine() {
      var w = genWin();
      // 驱动脚本一注入就有 stageGenerate，但那时 $gameSwitches 这些都还没建出来，
      // 直接拍快照会抛 "Cannot set properties of null"。等 setupNewGame 跑完。
      if (w && w.stageGenerate && (w.stageReady || w.$gameSwitches)) {
        gen.on = true;
        bgEnter();
        // 先补基准状态：深度 0 的节点都从「新游戏 + 起始地图」出发。
        if (gen.hasBase === false) {
          gen.cur = null;
          genBar();
          if (!w.stageMakeBase) { gen.on = false; genBar(); bgLeave(); return; }
          w.stageMakeBase(function (e, st) {
            if (e) {
              gen.on = false;
              genBar();
              bgLeave();
              toast('基准状态失败：' + e);
              return;
            }
            postState('__base__', st).then(function () {
              gen.hasBase = true;
              genStep();
            }, function () {
              gen.on = false;
              genBar();
              bgLeave();
              toast('基准状态保存失败');
            });
          });
          return;
        }
        genStep();
        return;
      }
      if (++tries > 120) {
        genBar();
        toast('后台引擎没起来，生成已暂停');
        return;
      }
      setTimeout(waitEngine, 300);
    })();
  }

  function genStep() {
    if (!gen.on) return;
    if (!gen.queue.length) {
      gen.on = false;
      gen.cur = null;
      genBar();
      bgLeave();
      return;
    }
    var id = gen.queue.shift();
    gen.cur = id;
    genBar();
    var w = genWin();
    if (!w || !w.stageGenerate) {
      gen.on = false;
      genBar();
      bgLeave();
      return;
    }
    var finished = false;
    var wd = setTimeout(function () {
      if (finished) return;
      finished = true;
      // 单个节点超时只跳过它，别把整条队列停掉
      var ww = genWin();
      logFail('timeout', ww && ww.stageTrace ? ww.stageTrace() : '');
      gen.failed = (gen.failed || 0) + 1;
      gen.cur = null;
      genBar();
      setTimeout(genStep, 20);
    }, 25000);

    function logFail(why, trace) {
      try {
        fetch('/api/log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: id, why: why, trace: trace || '', at: Date.now() }),
        });
      } catch (e) {}
      gen.errors = (gen.errors || []).concat([id + ' :: ' + why]);
    }

    w.stageGenerate(id, function (err, st, trace) {
      if (finished) return;
      finished = true;
      clearTimeout(wd);
      if (err) {
        if (err === '__base__') {
          // 还没有基准状态：先把「新游戏 + 起始地图」拍下来，再重排这个节点
          w.stageMakeBase(function (e2, st2) {
            if (e2) {
              gen.on = false;
              gen.cur = null;
              genBar();
              bgLeave();
              toast('基准状态失败：' + e2);
              return;
            }
            postState('__base__', st2).then(function () {
              gen.queue.unshift(id);
              gen.cur = null;
              genBar();
              setTimeout(genStep, 20);
            });
          });
          return;
        }
        // 父节点没生成：先把父节点插到队首，再重试自己
        if (/^m\d/.test(err) && (gen.fix || 0) < 40) {
          gen.fix = (gen.fix || 0) + 1;
          gen.queue.unshift(id);
          gen.queue.unshift(err);
          gen.cur = null;
          genBar();
          setTimeout(genStep, 20);
          return;
        }
        // 其余失败（超时、拿不到页面）：跳过，别让一个坏节点卡住整局
        logFail(err, trace);
        gen.failed = (gen.failed || 0) + 1;
        gen.cur = null;
        genBar();
        setTimeout(genStep, 20);
        return;
      }
      postState(id, st).then(function () {
        gen.done++;
        markNode(id, false);
        genBar();
        setTimeout(genStep, 20);
      }, function () {
        gen.on = false;
        genBar();
        bgLeave();
      });
    });
  }

  window.__genStart = genStart;
  window.__genState = gen;

  // ------------------------------------------------------------ 后台画面（弹窗）
  // 生成时真引擎在跑，画面和声音都属于后台；默认收起，点顶部按钮才弹出来看。
  var bg = { mode: false, open: false, timer: null };

  function bgCap() {
    var el = document.getElementById('bgcap');
    if (!el) return;
    if (!bg.open) return;
    el.textContent =
      '后台生成 · ' + gen.done + '/' + gen.total + (gen.cur ? ' · ' + gen.cur : '') +
      (gen.err ? ' · 引擎报错 ' + gen.err : '');
  }

  function bgSound(on) {
    var w = genWin();
    if (w && w.stageSound) { try { w.stageSound(on); } catch (e) {} }
  }

  function fitGen() {
    var slot = document.getElementById('gslot');
    var f = document.getElementById('gplayer');
    if (!slot || !f) return;
    var k = slot.clientWidth / 816;
    f.style.transform = k && k !== 1 ? 'scale(' + k + ')' : '';
  }

  function drainEngine() {
    var w = genWin();
    if (!w || !w.stageErrors) return;
    var items = null;
    try { items = w.stageErrors(); } catch (e) { return; }
    if (!items || !items.length) return;
    gen.err = (gen.err || 0) + items.reduce(function (a, it) { return a + (it.n || 1); }, 0);
    genBar();
    try {
      fetch('/api/englog', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ node: gen.cur || '', items: items }),
      });
    } catch (e) {}
  }

  function bgEnter() {
    if (bg.mode) return;
    bg.mode = true;
    $('#bgbtn').classList.add('show');
    bgSound(false);          // 后台引擎一直静音
    if (!bg.timer) bg.timer = setInterval(drainEngine, 2000);
  }

  function bgLeave() {
    if (!bg.mode) return;
    drainEngine();
    bgView(false);
    bg.mode = false;
    $('#bgbtn').classList.remove('show');
    if (bg.timer) { clearInterval(bg.timer); bg.timer = null; }
    genPlayerFree();         // 生成结束，卸掉后台引擎
  }

  function bgView(on) {
    if (on === undefined) on = !bg.open;
    if (on && !bg.mode) return;
    bg.open = !!on;
    $('#gslot').classList.toggle('viewing', bg.open);
    $('#bgveil').classList.toggle('show', bg.open);
    $('#bgcap').classList.toggle('show', bg.open);
    var b = $('#bgbtn');
    b.textContent = bg.open ? '收起画面' : '后台画面';
    b.classList.toggle('on', bg.open);
    // 看着的时候放开声音，收起来就静音
    if (bg.mode) bgSound(bg.open);
    bgCap();
    fitGen();
  }

  window.addEventListener('resize', fitGen);
  window.addEventListener('resize', fitPlayer);

  $('#bgbtn').onclick = function () { bgView(); };
  $('#bgveil').onclick = function () { bgView(false); };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && bg.open) bgView(false);
  });

  // ------------------------------------------------------------ 启动
  (async function boot() {
    try {
      var st = await (await fetch('/api/state')).json();
      if (st.hasGame && st.hasGraph) {
        state.gameId = st.gameId;
        state.root = st.root;
        await reloadGraph();
        $('#empty').classList.add('hide');
        refreshBar(st.staged, null, 'www\\.stage');
        genRefresh();
      } else {
        await load();
        if (!state.nodes.length) {
          $('#empty').classList.remove('hide');
          var cb2 = $('#closegraph');
          if (cb2) cb2.disabled = true;
          loadRecent();
        }
      }
    } catch (e) {
      await load();
    }

    var m = /node=([^&]+)/.exec(location.hash || '');
    if (m) {
      var id = decodeURIComponent(m[1]);
      if (state.byId[id]) select(id);
    }
  })();

  window.__stageSelect = function (id) {
    if (state.byId[id]) select(id);
  };
  window.__stageState = state;
  window.__stageReload = reloadGraph;
  window.__stageOpenPath = openPath;
})();
