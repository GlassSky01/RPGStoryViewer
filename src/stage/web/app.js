/* 剧情节点图 · 桌面版前端。SVG 与 Canvas 混合渲染，无依赖。
   流程：拖游戏进来 → 服务端就地解析 → 写 www\.stage → 出节点图。 */
(function () {
  var XGAP = 210;
  var YGAP = 108;
  var CHOICE_YGAP = 88;
  var COMPONENT_GAP = 1;
  var COLUMN_ADJUSTMENT_PASSES = 4;
  var NW = 158;
  var NH = 52;
  var ENTRY_MARKER_OFFSET = 10;
  var ENTRY_MARKER_RADIUS = 5;
  var LAYOUT_MODE_KEY = 'stage.layout-mode';
  // storageId 沿用旧存档编号，布局更新时保留手动位置。
  var LAYOUTS = {
    default: { storageId: 3 },
    simplified: { storageId: 4, field: 'simplifiedLayout' },
    'page-first': { storageId: 5, field: 'pageFirstLayout' },
  };
  var DRAG_THRESHOLD = 4;
  var EDGE_TYPES = {
    switch: { name: '主开关条件', color: '#3f8f7a' },
    switchOr: { name: '其他OR开关条件', color: '#3f8f7a', pattern: 'hidden' },
    page: { name: '事件页', color: '#7a5bb5' },
    branch: { name: '选项分支', color: '#c08b3e' },
    next: { name: '剧情顺序', color: '#3d4a63' },
    order: { name: '辅助顺序', color: '#333a4a', pattern: 'dash' },
  };
  var EDGE_PATTERNS = { solid: [], dash: [4, 5], dot: [1, 4] };
  var EDGE_WIDTHS = [1, 1.6, 2, 3, 4];
  var EDGE_SETTINGS_KEY = 'stage.edge-settings';
  var edgeSettings = readEdgeSettings();

  var state = {
    graph: null,
    nodes: [],
    byId: {},
    edges: [],
    sel: null,
    picking: null,
    selectedCards: new Set(),
    pendingCards: new Set(),
    layoutMode: readLayoutMode(),
    filter: 'all',
    query: '',
    view: { x: 0, y: 0, k: 1 },
    booted: false,
    iframeReady: false,
    curLine: 0,
    gameId: null,
    busy: false,
  };

  // 同一份布局代码在 Worker 和页面共用，不把对白、图片和回放命令复制给线程。
  if (typeof document === 'undefined') {
    self.onmessage = function (event) {
      state = event.data;
      var positions = layoutCards();
      self.postMessage({ positions: positions, trunk: state.cardEdges.map(function (l) { return !!l.trunk; }) });
    };
    return;
  }

  var layoutRun = 0, cancelLayout = null;
  var layoutScript = document.currentScript.src;

  function stopLayout() {
    layoutRun++;
    if (cancelLayout) cancelLayout();
  }

  function backgroundLayout() {
    var cards = new Map();
    var vis = state.vis.map(function (n) {
      var a = n.source || {};
      var card = { id: n.id, order: n.order, pos: n.pos,
        source: { map: a.map, event: a.event, page: a.page, choiceParent: a.choiceParent } };
      cards.set(n, card);
      return card;
    });
    var links = state.cardEdges.map(function (l) {
      var e = l.edge;
      return { from: cards.get(l.from), to: cards.get(l.to), orRole: l.orRole,
        edge: { kind: e.kind, weak: e.weak, to: e.to } };
    });
    var groups = {};
    Object.keys(state.groups).forEach(function (id) { groups[id] = true; });
    return new Promise(function (resolve, reject) {
      var worker = new Worker(layoutScript);
      function finish(value, error) {
        if (cancelLayout !== cancel) return;
        cancelLayout = null;
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        worker.terminate();
        if (error) reject(error);
        else resolve(value);
      }
      // 终止 Worker 不会触发回调，同时结束旧的 await，让版本检查丢弃它。
      function cancel() { finish(null); }
      cancelLayout = cancel;
      worker.onmessage = function (e) { finish(e.data); };
      worker.onerror = worker.onmessageerror = function (e) { finish(null, new Error(e.message || '布局消息错误')); };
      try {
        worker.postMessage({ vis: vis, cardEdges: links, groups: groups, repOf: state.repOf,
          layoutMode: state.layoutMode, displayDepth: state.displayDepth, graph: { stateParents: state.graph.stateParents } });
      } catch (err) { finish(null, err); }
    });
  }

  var $ = function (s) { return document.querySelector(s); };
  var root = $('#root');
  var edgeLayer = el('g');
  var graphwrap = $('#graphwrap');
  var selectionBox = $('#graph-selection');
  var edgeCanvas = $('#graph-edges');
  var edgeContext = edgeCanvas.getContext('2d');
  var graphCards = [];
  var graphEdges = [];
  var cardIndex, edgeIndex;
  var largeGraph = false, cardLayer, cardById = new Map(), mountedCards = new Set();
  var OVERVIEW_SCALE = 0.2;
  // 拖动时暂缓绘制不足 7px 的文字，停稳后恢复原来的细节阈值。
  function showCardDetails() { return state.view.k >= (largeGraph && graphMoving ? 0.65 : 0.3); }
  var pendingRedraw = null;
  function invalidateOverview() {
    clearTimeout(pendingRedraw);
    pendingRedraw = null;
    fullOverview = null;
    if (edgeRaster && edgeRaster.overview) edgeRaster = null;
    if (largeGraph && state.view.k < OVERVIEW_SCALE) scheduleGraphFrame();
  }
  function refreshPendingCard(card) {
    // 生成更新只影响卡片的透明度，合并总览重绘，视口缓存之外的卡片无需重画。
    var r = edgeRaster;
    if (pendingRedraw !== null) return;
    if (!fullOverview && (!r || !r.overview ||
        !intersects(card.graphBounds, (-r.x - r.margin) / r.k, (-r.y - r.margin) / r.k,
          (r.width - r.x + r.margin) / r.k, (r.height - r.y + r.margin) / r.k))) return;
    function redraw() {
      if (graphMoving) pendingRedraw = setTimeout(redraw, 160);
      else invalidateOverview();
    }
    pendingRedraw = setTimeout(redraw, 250);
  }
  var edgeRaster = null, fullOverview = null;
  var viewFrame = null;
  var graphMoving = false;
  var graphMotionTimer = null;
  var minViewScale = 0.08;
  var suppressCardClick = false;
  var desktop = window.stageApp || null;   // Electron 注入；纯浏览器里为 null
  if (desktop) $('#ehint').textContent = '点击箭头选择文件夹，也可以拖入游戏文件夹或 Game.exe';

  // 初始图的搜索索引、计算好的布局和合并卡选择留在内存里，切回来无需再跑 Worker。
  var initialGraph = null, lastInitialId = null, lastPickerView = null, boardViews = new Map();
  var boards = StageCustom.mount({
    show: showBoard,
    canBrowse: function () { return !!state.custom && !state.busy && !cancelLayout; },
    beginPicker: beginPicker, endPicker: endPicker,
    preview: function (id) { select(id, 'preview'); },
    locate: locateSource, markSource: markSource,
    filterSource: function (filter, ids, hit) {
      state.filter = filter;
      state.picking.matches = ids;
      // 精确搜到合并卡里的地点时，使画布上的加号与搜索结果一致。保留正在预览的地点。
      if (hit) {
        var rep = state.repOf[hit.id], current = state.byId[state.sel];
        var previewing = current && (state.repOf[current.id] === rep || (current.unit && current.unit === hit.unit));
        if (!previewing && state.groups[rep] && locationId(rep) !== hit.id) syncLocation(hit.id);
      }
      tabs();
    },
    arrange: function () { showBoard(state.custom, [], true); },
    lookup: function (id) { return (initialGraph || state).byId[id]; },
    current: function () { return state.sel; },
    selection: function () { return state.selectedCards; },
    selectedIds: function () { return Array.from(state.selectedCards, locationId); },
    play: function (id) { select(id, 'playlist'); },
    pause: setPreviewPaused, close: closePreview, end: endPlaylist,
    edges: function () {
      renderEdges();
      if (state.custom && state.view.auto) fit(false);
    },
    highlight: highlightRoute, toast: toast
  });

  function locationId(id) {
    return state.groups[id] ? state.groups[id].sel : id;
  }

  function showBoard(graph, ids, reset, returning) {
    if (state.busy || cancelLayout) return;
    var switching = state.custom !== graph;
    stopLayout();
    setEdgePanel(false);
    if (switching) {
      lastPickerView = null;
      if (!state.custom) lastInitialId = state.sel;
      closePreview();
      if (state.custom) boardViews.set(state.custom.id, state.view);
      else {
        initialGraph = {};
        ['nodes','byId','edges','groups','vis','repOf','cardEdges','cardPositions','moved','search',
          'filter','query','view'].forEach(function (key) { initialGraph[key] = state[key]; });
      }
      history.replaceState(null, '', location.pathname + location.search +
        (graph ? '#board=' + encodeURIComponent(graph.id) : ''));
    }
    state.custom = graph;
    if (graph) {
      state.nodes = graph.nodes.map(function (id) {
        // 原图可合并不同地点的同一段对白，自定义图始终保留用户选中的那个具体节点。
        return Object.assign({}, initialGraph.byId[id], { rep: id, group: null, hidden: false });
      });
      state.byId = {};
      state.repOf = {};
      state.groups = {};
      state.edges = [];
      state.cardEdges = [];
      state.vis = state.nodes;
      var positions = StageCustom.layout(graph, graphwrap.clientWidth / Math.max(1, graphwrap.clientHeight), reset);
      state.moved = {};
      state.cardPositions = new Map();
      state.nodes.forEach(function (n) {
        state.byId[n.id] = n;
        state.repOf[n.id] = n.id;
        var xy = positions[n.id];
        state.cardPositions.set(n.id, { x: xy[0] / XGAP, depth: -xy[1] / YGAP });
      });
      state.search = buildSearchIndex(state.nodes, []);
      state.selectedCards = returning ? returning.selection : new Set(boards.index >= 0 && state.sel ? [state.sel] : []);
      state.filter = 'all';
      state.query = returning ? returning.query : '';
      if (switching) state.view = boardViews.get(graph.id) || { x: 0, y: 0, k: 1 };
    } else {
      Object.assign(state, initialGraph);
      initialGraph = null;
    }
    $('#q').value = state.query;
    render();
    tabs();
    var autoFit = returning ? returning.empty || (returning.view.auto && ids.length) :
      graph && (reset || (ids && ids.length) || !boardViews.has(graph.id) || !graph.nodes.length);
    if (autoFit) fit(false);
    else applyView(false, false);
  }

  // 选取时借用原图已经算好的坐标、边和对白。只克隆可改变的视角和合并卡地点。
  function beginPicker() {
    var session = { view: state.view, query: state.query, empty: !state.vis.length,
      selection: new Set(state.selectedCards), matches: null };
    var anchor = state.sel || (session.selection.size === 1 && session.selection.values().next().value);
    if (!anchor && !lastPickerView) anchor = lastInitialId;
    stopLayout();
    closePreview();
    setEdgePanel(false);
    var view = Object.assign({}, lastPickerView || initialGraph.view);
    view.x += (graphwrap.clientWidth - (lastPickerView ? lastPickerView.width : $('main').clientWidth)) / 2;
    if (lastPickerView) view.y += (graphwrap.clientHeight - lastPickerView.height) / 2;
    Object.assign(state, initialGraph, { custom: null, picking: session, filter: 'all', query: '',
      view: view, groups: {} });
    Object.keys(initialGraph.groups).forEach(function (id) {
      var group = initialGraph.groups[id];
      state.groups[id] = { ids: group.ids, sel: group.sel };
    });
    render();
    if (anchor && state.byId[anchor]) syncLocation(anchor);
    // 大图的整图视角下卡片没有文字。先聚焦到上次查看的节点或靠近中央的连通区域。
    var focus = state.byId[anchor];
    if (!lastPickerView && state.view.k < 0.65 && !focus) {
      var best = Infinity, w = graphwrap.clientWidth, h = graphwrap.clientHeight;
      state.vis.forEach(function (n) {
        var dx = state.view.x + sx(n) * state.view.k - w / 2;
        var dy = state.view.y + sy(n) * state.view.k - h / 2;
        var distance = dx * dx + dy * dy + (state.incidentEdges[n.id] ? 0 : w * w + h * h);
        if (distance < best) { best = distance; focus = n; }
      });
    }
    if (focus) {
      state.view.k = Math.max(1, state.view.k);
      centerOn(focus);
    } else applyView(false, false);
  }

  function endPicker(graph, ids) {
    var session = state.picking;
    lastPickerView = { x: state.view.x, y: state.view.y, k: state.view.k, width: session.width, height: session.height };
    closePreview();
    state.picking = null;
    state.custom = graph;
    state.view = session.view;
    showBoard(graph, ids, false, session);
  }

  function highlightRoute(index) {
    if (!state.custom) return;
    edgeLayer.querySelectorAll('.current').forEach(function (old) { old.classList.remove('current'); });
    var edge = graphEdges[index];
    if (edge && edge.element) {
      edge.element.classList.add('current');
      edge.element.label.classList.add('current');
    }
    if (largeGraph) {
      edgeRaster = fullOverview = null;
      scheduleGraphFrame();
    }
  }

  function playArrow(e) {
    var target = e.target.closest('.route-arrow,.route-label');
    if (!state.custom || !target || e.ctrlKey || suppressCardClick) return;
    if (e.type === 'keydown' && (e.repeat || (e.key !== 'Enter' && e.key !== ' '))) return;
    e.preventDefault();
    boards.start(Number(target.dataset.order));
  }
  edgeLayer.addEventListener('click', playArrow);
  edgeLayer.addEventListener('keydown', playArrow);

  // ------------------------------------------------------------ 数据
  function load() {
    boards.lock(true);
    return fetch('/data/graph.json?view=cards')
      .then(function (r) { return r.json(); })
      .then(function (g) {
        if (g.linePool) {
          g.nodes.forEach(function (n) {
            n.lines = n.lines.map(function (i) { return g.linePool[i]; });
          });
          delete g.linePool;
        }
        if (state.graph) closePreview();
        state.custom = state.picking = initialGraph = null;
        boardViews.clear();
        state.filter = 'all';
        state.query = $('#q').value = '';
        state.graph = g;
        state.selectedCards.clear();
        state.pendingCards.clear();
        state.nodes = (g.nodes || []).filter(function (n) {
          return n.kind !== 'start' && !(n.source || {}).virtual;
        });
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
        var selector = $('#layout-mode');
        Array.from(selector.options).forEach(function (option) {
          var field = LAYOUTS[option.value].field;
          option.disabled = !!field && !g[field];
        });
        if (LAYOUTS[state.layoutMode].field && !g[LAYOUTS[state.layoutMode].field]) {
          state.layoutMode = g.simplifiedLayout ? 'simplified' : 'default';
        }
        selector.value = state.layoutMode;
        selector.disabled = !state.vis.length || !Array.from(selector.options).some(function (option) {
          return !option.disabled && option.value !== 'default';
        });
        state.search = null;
        return rebuildLayout().then(function () {
          boards.reset(state.gameId, g.customGraphs, state.search);
          tabs();
        });
      });
  }

  function readLayoutMode() {
    try {
      var mode = localStorage.getItem(LAYOUT_MODE_KEY);
      if (Object.hasOwn(LAYOUTS, mode)) return mode;
    } catch (e) {}
    return 'simplified';
  }

  async function rebuildLayout(reset) {
    boards.lock(true);
    stopLayout();
    var run = layoutRun;
    var g = state.graph;
    var orRoles = g.orEdgeRoles || {};
    state.displayDepth = g.displayDepth;
    state.cardEdges = [];
    state.edges.forEach(function (e, index) {
      if (e.kind === 'entry') return;
      var from = state.byId[state.repOf[e.from] || e.from];
      var to = state.byId[state.repOf[e.to] || e.to];
      if (!from || !to || from.hidden || to.hidden || from.id === to.id) return;
      var orRole = orRoles[index];
      state.cardEdges.push({ edge: e, from: from, to: to, orRole: orRole,
        styleKind: orRole === 'other' ? 'switchOr' : e.kind });
    });
    var result, job;
    if (state.vis.length > 2000 && typeof Worker === 'function') job = backgroundLayout();
    // 启动布局计算后，主线程利用等候时间建立一次搜索索引。
    if (!state.search) state.search = buildSearchIndex(state.nodes, state.edges);
    if (job) {
      try { result = await job; }
      catch (err) { console.warn('后台布局失败，回退到页面布局', err); }
      if (run !== layoutRun) return;
    }
    if (result) state.cardEdges.forEach(function (l, i) { l.trunk = result.trunk[i]; });
    state.cardPositions = result ? result.positions : layoutCards();
    state.moved = {};
    if (!reset) restorePositions();
    state.layoutVersion = computeLayoutVersion();
    buildEdgeSettings();
    $('#resetpos').disabled = !state.vis.length;
    render();
    applyFilter();
    boards.lock(!state.gameId);
    if (reset) fit();
    else restoreView();
  }

  // ------------------------------------------------------------ 坐标
  function compareCardOrder(a, b) {
    var sa = a.source || {}, sb = b.source || {};
    return (sa.map || 0) - (sb.map || 0) || (sa.event || 0) - (sb.event || 0) ||
      (sa.page || 0) - (sb.page || 0) || a.id.localeCompare(b.id);
  }

  function cardDepth(n) {
    return state.displayDepth[n.id];
  }

  // 各布局共用选项顺序。合并卡片可能有多条边指向同一个代表节点。
  function choiceTrees() {
    var children = new Map(), parent = new Map();
    state.cardEdges.forEach(function (link) {
      var a = link.from, b = link.to;
      if (link.edge.kind !== 'branch' || !b.source.choiceParent || parent.has(b)) return;
      parent.set(b, a);
      if (!children.has(a)) children.set(a, []);
      children.get(a).push(b);
    });
    children.forEach(function (list) {
      // -c10 应排在 -c9 后面，不能按字符串排序。
      list.sort(function (a, b) { return a.order - b.order; });
    });
    var trees = new Map();
    // 用像素计算子树边界。仅同父的相邻根卡片先贴边试排。
    function measure(node) {
      var list = children.get(node) || [];
      var parts = [{ node: node, x: 0, y: 0, half: nh(node) / 2 }];
      if (!list.some(function (child) { return children.has(child); })) {
        list.forEach(function (child, i) {
          parts.push({ node: child, x: 0, y: YGAP + i * CHOICE_YGAP, half: nh(child) / 2 });
        });
        return parts;
      }

      var last = 0;
      list.forEach(function (child, i) {
        var branch = measure(child);
        var x = i ? last + NW : 0;
        var overlap = 0;
        // Chains and trees use different row pitches. Compare actual vertical spans
        // against all earlier siblings, including those beyond a shorter branch.
        branch.forEach(function (p) {
          p.y += YGAP;
          for (var j = 1; j < parts.length; j++) {
            var q = parts[j];
            if (Math.abs(q.y - p.y) < q.half + p.half) {
              overlap = Math.max(overlap, q.x + NW - (x + p.x));
            }
          }
        });
        if (overlap > 0) x += overlap + (XGAP - NW);
        branch.forEach(function (p) {
          p.x += x;
          parts.push(p);
        });
        last = x;
      });
      for (var i = 1; i < parts.length; i++) parts[i].x -= last / 2;
      return parts;
    }

    children.forEach(function (_, root) {
      if (parent.has(root)) return;
      var parts = measure(root);
      var left = 0, right = 0;
      parts.forEach(function (p) {
        left = Math.min(left, p.x);
        right = Math.max(right, p.x);
      });
      // 先对整棵树的宽度取整。偶数列的根落在中线，布局单元仍使用整数列。
      var columns = Math.ceil((right - left + NW) / XGAP);
      var offset = columns % 2 ? 0 : 0.5;
      parts.forEach(function (p) { p.x = p.x / XGAP + offset; });
      trees.set(root, { parts: parts });
    });
    return { trees: trees, parent: parent };
  }

  // 树内保留像素坐标，仅在卡片实际覆盖的网格行上预留左右边界。
  function gridRows(cards) {
    var rows = [], pad = (XGAP - NW) / 2;
    cards.forEach(function (p) {
      var yPad = YGAP / 2 - (p.half || NH / 2);
      var left = Math.floor(p.x + pad / XGAP + 1e-8);
      var right = Math.ceil(p.x - pad / XGAP - 1e-8);
      for (var y = Math.floor((p.y + yPad) / YGAP); y <= Math.ceil((p.y - yPad) / YGAP); y++) {
        var row = rows[y] || (rows[y] = { left: left, right: right });
        row.left = Math.min(row.left, left);
        row.right = Math.max(row.right, right);
      }
    });
    return rows;
  }

  function intersectsRows(a, dx, b) {
    return a.rows.some(function (row, i) {
      var other = b.rows[a.depth + i - b.depth];
      return other && a.x + dx + row.left <= b.x + other.right &&
        b.x + other.left <= a.x + dx + row.right;
    });
  }

  // 每棵玩家选择树作为一个整体。外部连线仍然从具体的选项卡片出发。
  function layoutCards() {
    // 在构建布局单元前分流。入口标记和默认隐藏的 OR 边不构成剧情连接。
    var connected = new Set(), isolated = [];
    state.cardEdges.forEach(function (link) {
      if (link.orRole === 'other' || (link.edge.kind === 'branch' && !link.to.source.choiceParent)) return;
      connected.add(link.from);
      connected.add(link.to);
    });
    var choices = choiceTrees(), owner = new Map(), units = [];
    state.vis.slice().sort(compareCardOrder).forEach(function (n) {
      if (!connected.has(n)) {
        isolated.push(n);
        return;
      }
      if (choices.parent.has(n)) return;
      var tree = choices.trees.get(n);
      var unit = { node: n, cards: new Map(), links: [], rank: 0, height: 1 };
      (tree ? tree.parts : [{ node: n, x: 0, y: 0 }]).forEach(function (p) {
        owner.set(p.node, unit);
        unit.cards.set(p.node, p);
        unit.height = Math.max(unit.height, 1 + Math.ceil(p.y / YGAP));
      });
      unit.rows = gridRows(unit.cards);
      unit.left = Math.min(...unit.rows.map(function (row) { return row.left; }));
      unit.right = Math.max(...unit.rows.map(function (row) { return row.right; }));
      units.push(unit);
    });

    var preferred = { simplified: 'switch', 'page-first': 'page' }[state.layoutMode];
    var neighbors = new Map(units.map(function (u) { return [u.node, new Set()]; }));
    var parents = state.graph.stateParents || {}, candidates = [], linked = new Set();
    state.cardEdges.forEach(function (link) {
      var a = owner.get(link.from), b = owner.get(link.to), e = link.edge;
      if (!a || !b) return;
      if (choices.parent.get(link.to) === link.from && e.kind === 'branch') {
        if (!linked.has(link.to)) link.trunk = true;
        linked.add(link.to);
        return;
      }
      if (a === b || link.orRole === 'other' || e.kind === 'branch') return;
      var key = link.from.id + '>' + link.to.id;
      if (!linked.has(key)) {
        linked.add(key);
        var delta = b.cards.get(link.to).x - a.cards.get(link.from).x;
        a.links.push({ other: b, delta: delta, edge: link });
        b.links.push({ other: a, delta: -delta });
      }
      neighbors.get(a.node).add(b.node);
      neighbors.get(b.node).add(a.node);
      if (b.node !== link.to || e.kind === 'order' ||
          (e.weak && e.kind !== 'page' && e.kind !== 'switch')) return;
      var parent = parents[e.to];
      var inherited = parent && (state.repOf[parent] || parent) === link.from.id;
      // 仅用于打破循环，优先保留实际继承关系。
      var score = (inherited ? 16 : 0) + (!e.weak ? 4 : 0) +
        (cardDepth(link.from) < cardDepth(link.to) ? 2 : 0) +
        (link.from.source.map === link.to.source.map ? 1 : 0);
      candidates.push({ a: a, b: b, link: link, score: score });
    });
    // 先排除回边，再计算用于选择主父节点的初始深度。
    var ordered = units.map(function (u) { return u.node; });
    var incoming = new Map(ordered.map(function (n) { return [n, []]; }));
    var outgoing = new Map(ordered.map(function (n) { return [n, new Set()]; }));
    function reaches(start, target) {
      var stack = [start], visited = new Set();
      while (stack.length) {
        var n = stack.pop();
        if (n === target) return true;
        if (visited.has(n)) continue;
        visited.add(n);
        outgoing.get(n).forEach(function (child) { stack.push(child); });
      }
      return false;
    }
    candidates.sort(function (a, b) { return b.score - a.score; });
    candidates.forEach(function (edge) {
      var a = edge.a.node, b = edge.b.node;
      if (reaches(b, a)) return;
      outgoing.get(a).add(b);
      incoming.get(b).push({ from: a, sourceCard: edge.link.from, edge: edge.link.edge, link: edge.link });
    });

    // 选项树内的出发卡片可能比根节点更深。
    var levels = new Map(), pending = new Map(), queue = [];
    ordered.forEach(function (n) {
      levels.set(n, 0);
      var count = new Set(incoming.get(n).map(function (link) { return link.from; })).size;
      pending.set(n, count);
      if (!count) queue.push(n);
    });
    for (var k = 0; k < queue.length; k++) {
      var parent = queue[k];
      outgoing.get(parent).forEach(function (child) {
        pending.set(child, pending.get(child) - 1);
        if (pending.get(child)) return;
        var deepest = -Infinity, ties = [];
        incoming.get(child).forEach(function (option) {
          var p = owner.get(option.from);
          var depth = p.rank + p.cards.get(option.sourceCard).y;
          if (depth > deepest) { deepest = depth; ties = []; }
          if (depth === deepest) ties.push(option);
        });
        var matching = ties.filter(function (option) { return option.edge.kind === preferred; });
        incoming.set(child, matching.length ? matching : ties);
        owner.get(child).rank = deepest + YGAP;
        levels.set(child, Math.round(deepest / YGAP) + 1);
        queue.push(child);
      });
    }

    var seen = new Set(), components = [];
    ordered.forEach(function (n) {
      if (seen.has(n)) return;
      var cards = [n];
      seen.add(n);
      for (var i = 0; i < cards.length; i++) {
        neighbors.get(cards[i]).forEach(function (other) {
          if (seen.has(other)) return;
          seen.add(other);
          cards.push(other);
        });
      }
      components.push(cards);
    });
    components.sort(function (a, b) {
      return b.length - a.length || compareCardOrder(a[0], b[0]);
    });

    var positions = new Map(), occupied = [];
    components.forEach(function (cards) {
      var layout = placeComponent(cards, incoming, levels);
      var columns = layout.columns;
      tightenColumns(Array.from(layout.rows.keys()).sort(function (a, b) { return a - b; })
        .map(function (depth) { return layout.rows.get(depth); }), columns, neighbors, layout.depths);
      cards.forEach(function (n) {
        var u = owner.get(n);
        u.x = columns.get(n);
      });
      refineComponent(cards, owner, incoming);
      // 逐行拼接，允许初始节点落在另一棵树的悬空分支下方。
      var group = [], shift = 0;
      cards.forEach(function (n) {
        var u = owner.get(n);
        u.rows.forEach(function (row, i) {
          var box = { left: u.x + row.left, right: u.x + row.right, low: u.depth + i };
          shift = Math.max(shift, -box.left);
          occupied.forEach(function (q) {
            if (q.low === box.low) shift = Math.max(shift, q.right + COMPONENT_GAP - box.left);
          });
          group.push(box);
        });
      });
      group.forEach(function (box) {
        box.left += shift;
        box.right += shift;
        occupied.push(box);
      });
      cards.forEach(function (n) { owner.get(n).x += shift; });
    });

    var x = compactEmptyColumns(units);
    units.forEach(function (u) {
      u.cards.forEach(function (p, card) {
        positions.set(card.id, { x: u.x + p.x, depth: u.depth + p.y / YGAP });
      });
    });
    if (!isolated.length) return positions;
    // 独立网格按卡片纵横比估算列数，避免孤立节点把画布拉成一长排。
    var columns = Math.ceil(Math.sqrt(isolated.length * YGAP / XGAP));
    isolated.forEach(function (n, i) {
      positions.set(n.id, { x: x + i % columns, depth: Math.floor(i / columns) });
    });
    return positions;
  }

  // 合并全图的横向占用区间。只平移整棵选择树，保留树内的空隙和像素偏移。
  function compactEmptyColumns(units) {
    var next = 0, removed = 0;
    units.slice().sort(function (a, b) {
      return (a.x + a.left) - (b.x + b.left);
    }).forEach(function (u) {
      var left = u.x + u.left;
      if (left > next) removed += left - next;
      next = Math.max(next, u.x + u.right + 1);
      u.x -= removed;
    });
    return next - removed;
  }

  // 以全部可见普通边的跨度评估整组布局。每轮使用上一轮的邻居坐标。
  function refineComponent(cards, owner, incoming) {
    var units = cards.map(function (n) { return owner.get(n); });
    units.sort(function (a, b) { return a.rank - b.rank || a.x - b.x || compareCardOrder(a.node, b.node); });
    var best = Infinity, bestAligned = -1, snapshot;
    for (var pass = 0; pass < 4; pass++) {
      var families = new Map(), placed = [];
      units.forEach(function (u) {
        var anchors = u.links.map(function (l) { return l.other.x + l.delta; });
        var options = incoming.get(u.node);
        var pick = null;
        function tryColumn(x, option, offset) {
          var span = 0, aligned = 0;
          anchors.forEach(function (a) {
            span += Math.abs(x - a);
            if (Math.abs(x - a) < 1e-8) aligned++;
          });
          if (!pick || span < pick.span - 1e-8 ||
              (Math.abs(span - pick.span) < 1e-8 && (aligned > pick.aligned ||
                (aligned === pick.aligned && offset === 0 && pick.offset !== 0)))) {
            pick = { x: x, option: option, offset: offset, span: span, aligned: aligned };
          }
        }
        if (!options.length) {
          // 初排先给整棵树留宽度，避免抢占邻树的主干列。后续横移按实际行收紧。
          var blocked = [];
          placed.forEach(function (v) {
            blocked.push([v.x + v.left - u.right - 1, v.x + v.right - u.left + 1]);
          });
          blocked.sort(function (a, b) { return a[0] - b[0]; });
          var target = anchors.length ? nearestMedian(anchors, pass % 2 ? -Infinity : u.x) : u.x;
          var left = -Infinity;
          function gap(right) {
            var lo = Math.ceil(left - 1e-8), hi = Math.floor(right + 1e-8);
            if (hi < lo) return;
            tryColumn(Math.max(lo, Math.min(hi, Math.round(target))), null);
            anchors.forEach(function (a) {
              if (a >= lo && a <= hi) tryColumn(Math.round(a), null);
            });
          }
          blocked.forEach(function (interval) {
            gap(interval[0]);
            left = Math.max(left, interval[1]);
          });
          gap(Infinity);
        }
        options.forEach(function (option) {
          var parent = owner.get(option.from), card = parent.cards.get(option.sourceCard);
          var range = families.get(option.sourceCard) || { min: 0, max: 0 };
          // 每次最多向左右各延伸一列，中间列只能由同一主父的直接子节点填充。
          for (var col = range.min - 1; col <= range.max + 1; col++) {
            if (col === 0 && range.centerTaken) continue;
            tryColumn(parent.x + Math.round(card.x) + col, option, col);
          }
        });
        if (pick.option) {
          var key = pick.option.sourceCard, range = families.get(key) || { min: 0, max: 0 };
          range.min = Math.min(range.min, pick.offset);
          range.max = Math.max(range.max, pick.offset);
          if (pick.offset === 0) range.centerTaken = true;
          families.set(key, range);
        }
        u.x = pick.x;
        u.primary = pick.option;
        if (!u.primary) placed.push(u);
      });
      alignFinalColumns(units, owner);
      var total = 0, aligned = 0;
      units.forEach(function (u) {
        u.links.forEach(function (l) {
          var span = Math.abs(u.x - l.other.x - l.delta);
          total += span;
          if (span < 1e-8) aligned++;
        });
      });
      if (total < best - 1e-8 || (Math.abs(total - best) < 1e-8 && aligned > bestAligned)) {
        bestAligned = aligned;
        best = total;
        snapshot = units.map(function (u) {
          return { x: u.x, primary: u.primary };
        });
      }
    }
    units.forEach(function (u, i) {
      Object.assign(u, snapshot[i]);
      if (u.primary) u.primary.link.trunk = true;
    });
    balanceBranches(units, owner);
  }

  // 初排时子节点可能还在使用上一轮坐标。定层之前按真实端点重新比较。
  function alignFinalColumns(units, owner) {
    var families = new Map(), affected = new Map();
    units.forEach(function (u) {
      affected.set(u, new Set());
    });
    units.slice().reverse().forEach(function (u) {
      if (!u.primary) return;
      var source = u.primary.sourceCard, parent = owner.get(source);
      if (!families.has(source)) families.set(source, []);
      families.get(source).push(u);
      affected.get(parent).add(source);
      affected.get(u).add(source);
    });

    function offset(u) {
      var source = u.primary.sourceCard, p = owner.get(source);
      return u.x - p.x - Math.round(p.cards.get(source).x);
    }
    function valid(source) {
      var cols = new Set(), min = 0, max = 0;
      for (var child of families.get(source)) {
        var dx = offset(child), col = Math.round(dx);
        if (Math.abs(dx - col) > 1e-8) return false;
        if (!col && cols.has(0)) return false;
        cols.add(col);
        min = Math.min(min, col);
        max = Math.max(max, col);
      }
      return cols.size === max - min + (cols.has(0) ? 1 : 0);
    }
    function score(u) {
      var span = 0, aligned = 0, primary = 0;
      u.links.forEach(function (l) {
        var dx = Math.abs(u.x - l.other.x - l.delta);
        span += dx;
        if (dx < 1e-8) aligned++;
      });
      if (Math.abs(offset(u)) < 1e-8) primary++;
      affected.get(u).forEach(function (source) {
        if (owner.get(source) !== u) return;
        families.get(source).forEach(function (child) {
          if (Math.abs(offset(child)) < 1e-8) primary++;
        });
      });
      return { span: span, primary: primary, aligned: aligned };
    }
    for (var pass = 0; pass < 4; pass++) {
      var changed = false;
      units.forEach(function (u) {
        if (!u.primary) return;
        var base = u.x - offset(u), limit = families.get(u.primary.sourceCard).length;
        var start = u.x, bestX = start, best = score(u);
        for (var col = -limit; col <= limit; col++) {
          u.x = base + col;
          if (Math.abs(u.x - start) < 1e-8) continue;
          var next = score(u);
          if (next.span > best.span + 1e-8) continue;
          if (Math.abs(next.span - best.span) < 1e-8 &&
              (next.primary < best.primary || (next.primary === best.primary && next.aligned <= best.aligned))) continue;
          if (!Array.from(affected.get(u)).every(valid)) continue;
          best = next;
          bestX = u.x;
        }
        u.x = bestX;
        if (start !== bestX) changed = true;
      });
      if (!changed) break;
    }
  }

  // 先排小树，再尝试把拥挤列中的整棵子树移到另一侧或相邻的新列。
  function balanceBranches(units, owner) {
    var families = new Map();
    units.forEach(function (u) { u.descendants = []; u.size = u.height; });
    units.slice().reverse().forEach(function (u) {
      if (!u.primary) return;
      var source = u.primary.sourceCard, parent = owner.get(source);
      parent.descendants.push(u);
      parent.size += u.size;
      if (!families.has(source)) families.set(source, []);
      families.get(source).push(u);
    });
    var order = units.slice().sort(function (a, b) { return a.size - b.size; });
    function evaluate() {
      assignDepths(order, owner);
      var longest = 0, sum = 0, height = 0, lines = [];
      units.forEach(function (u) {
        height = Math.max(height, u.end);
        u.links.forEach(function (l) {
          if (!l.edge) return;
          var a = u.cards.get(l.edge.from), b = l.other.cards.get(l.edge.to);
          lines.push([u.x + a.x, u.depth + a.y / YGAP, l.other.x + b.x, l.other.depth + b.y / YGAP]);
        });
        if (!u.primary) return;
        var source = u.primary.sourceCard, parent = owner.get(source);
        var distance = u.depth - parent.depth - parent.cards.get(source).y / YGAP;
        sum += distance * (u.primary.edge.kind === 'page' ? 2 : 1);
        longest = Math.max(longest, distance);
      });
      return sum + longest + 2 * height + crossingCount(lines);
    }
    // 大型剧情组的每次试排都要重算子树占位，按实际卡片数限制试排量。
    var cardCount = units.reduce(function (sum, u) { return sum + u.cards.size; }, 0);
    var limit = Math.max(6, Math.floor(60000 / cardCount));
    var best = evaluate(), budget = Math.min(80, limit);
    families.forEach(function (list, source) {
      if (list.length < 2 || budget <= 0) return;
      var parent = owner.get(source), origin = parent.x + Math.round(parent.cards.get(source).x);
      function column(u) { return u.x - origin; }
      var loads = new Map();
      list.forEach(function (u) { loads.set(column(u), (loads.get(column(u)) || 0) + u.size); });
      list.sort(function (a, b) { return a.size - b.size; });
      list.forEach(function (u) {
        var from = column(u);
        var vacates = loads.get(from) <= u.size + 1e-8;
        if (!from || budget <= 0 || (vacates && loads.has(from + Math.sign(from)))) return;
        var branch = new Set([u]), external = [];
        branch.forEach(function (v) { v.descendants.forEach(function (c) { branch.add(c); }); });
        branch.forEach(function (v) {
          v.links.forEach(function (l) {
            if (!branch.has(l.other)) external.push(v.x - l.other.x - l.delta);
          });
        });
        var targets = new Set([-from, -1, 1, Math.min(0, ...loads.keys()) - 1, Math.max(0, ...loads.keys()) + 1]);
        var chosen = from, gain = 0, chosenScore = best;
        targets.forEach(function (to) {
          if (budget <= 0 || (loads.get(to) || 0) >= loads.get(from)) return;
          var inner = to - Math.sign(to);
          if (inner && (!loads.has(inner) || (vacates && inner === from))) return;
          var dx = to - from, extra = 0;
          external.forEach(function (x) { extra += Math.abs(x + dx) - Math.abs(x); });
          if (extra > 3 + 1e-8) return;
          budget--;
          branch.forEach(function (v) { v.x += dx; });
          var score = evaluate();
          branch.forEach(function (v) { v.x -= dx; });
          // 多用一列至少要换回四个单位的纵向收益。
          var benefit = best - score - 4 * Math.max(0, extra);
          if (benefit > gain + 1e-8) { gain = benefit; chosen = to; chosenScore = score; }
        });
        if (chosen === from) return;
        branch.forEach(function (v) { v.x += chosen - from; });
        if (vacates) loads.delete(from);
        else loads.set(from, loads.get(from) - u.size);
        loads.set(chosen, (loads.get(chosen) || 0) + u.size);
        best = chosenScore;
      });
    });
    alternateAxes(units, owner, families, order, evaluate, limit);
  }

  // 横移时保持当前层级，随后固定列重新排层。只接受总跨度缩短或同跨度下更紧凑的方案。
  function alternateAxes(units, owner, families, placement, evaluate, limit) {
    if (units.length < 2) return;
    var score = evaluate(), trials = Math.min(96, limit || 96);
    var roots = units.filter(function (u) { return !u.primary; });
    // 初始节点只在第零层移动，主子树跟随。交换或推移相邻初始节点后一起重新排层。
    function moveRoots(start, dx, swap) {
      var shifts = new Map([[start, dx]]);
      for (var entry of shifts) {
        var root = entry[0], step = entry[1];
        for (var other of roots) {
          if (root === other || !intersectsRows(root, step - (shifts.get(other) || 0), other)) continue;
          if (shifts.has(other)) return false;
          if (swap && (root !== start || other.x !== start.x + dx)) return false;
          shifts.set(other, swap ? -dx : dx);
        }
      }
      if (swap && shifts.size !== 2) return false;
      shifts.forEach(function (step, u) {
        u.descendants.forEach(function (v) { shifts.set(v, step); });
      });
      var delta = 0, aligned = 0;
      shifts.forEach(function (step, u) {
        u.links.forEach(function (l) {
          if (shifts.has(l.other) && !l.edge) return;
          var before = Math.abs(u.x - l.other.x - l.delta);
          var after = Math.abs(u.x + step - l.other.x - (shifts.get(l.other) || 0) - l.delta);
          delta += after - before;
          aligned += Number(after < 1e-8) - Number(before < 1e-8);
        });
      });
      if (delta > 1e-8 || (delta > -1e-8 && aligned <= 0)) return false;
      return { shifts: shifts, delta: delta, aligned: aligned };
    }
    for (var pass = 0; pass < 6 && trials > 0; pass++) {
      var changed = false;
      for (var root of roots) {
        if (!trials) break;
        var targets = new Set();
        root.links.forEach(function (link) {
          var dx = Math.round(link.other.x + link.delta - root.x);
          if (dx) targets.add(dx);
        });
        for (var dx of targets) {
          if (!trials) break;
          var plans = [moveRoots(root, dx, true), moveRoots(root, Math.sign(dx), false)]
            .filter(Boolean).sort(function (a, b) { return a.delta - b.delta || b.aligned - a.aligned; });
          var accepted = plans.some(function (plan) {
            if (!trials) return false;
            trials--;
            plan.shifts.forEach(function (step, u) { u.x += step; });
            var next = evaluate();
            if (next + 4 * plan.delta <= score + 1e-8) {
              score = next;
              return true;
            }
            plan.shifts.forEach(function (step, u) { u.x -= step; });
            evaluate();
            return false;
          });
          if (accepted) {
            changed = true;
            break;
          }
        }
      }
      var order = units.slice().sort(function (a, b) { return b.depth - a.depth; });
      for (var u of order) {
        if (!u.primary || !trials) continue;
        var source = u.primary.sourceCard, parent = owner.get(source);
        var origin = parent.x + Math.round(parent.cards.get(source).x);
        var from = u.x - origin;
        if (!from) continue;
        var cols = new Set();
        families.get(source).forEach(function (sibling) {
          if (sibling !== u) cols.add(sibling.x - origin);
        });
        // 移走后若留下空列，整组保持原位。
        if (!cols.has(from) && cols.has(from + Math.sign(from))) continue;
        var branch = new Set([u]), external = [];
        branch.forEach(function (v) { v.descendants.forEach(function (child) { branch.add(child); }); });
        branch.forEach(function (v) {
          v.links.forEach(function (l) {
            if (!branch.has(l.other)) external.push(v.x - l.other.x - l.delta);
          });
        });
        var moves = [];
        for (var col = Math.min(0, ...cols) - 1; col <= Math.max(0, ...cols) + 1; col++) {
          if (col === from || (!col && cols.has(0))) continue;
          var dx = col - from, delta = 0;
          for (var x of external) delta += Math.abs(x + dx) - Math.abs(x);
          if (delta <= 1e-8) moves.push({ dx: dx, delta: delta, col: col });
        }
        moves.sort(function (a, b) { return a.delta - b.delta || Math.abs(a.col) - Math.abs(b.col); });
        for (var move of moves) {
          if (!trials) break;
          var blocked = units.some(function (v) {
            if (branch.has(v)) return false;
            for (var part of branch) {
              if (intersectsRows(part, move.dx, v)) return true;
            }
            return false;
          });
          if (blocked) continue;
          trials--;
          branch.forEach(function (v) { v.x += move.dx; });
          var next = evaluate();
          if (next < score - 1e-8 || (next <= score + 1e-8 && (move.delta < -1e-8 || !move.col))) {
            score = next;
            changed = true;
            break;
          }
          branch.forEach(function (v) { v.x -= move.dx; });
          evaluate();
        }
      }
      // 固定列，尝试交换同一组中的相邻子树。初始节点的子树共用底座。
      var last = new Map();
      for (var i = 0; i < placement.length && trials; i++) {
        var child = placement[i];
        if (!child.primary) continue;
        var p = owner.get(child.primary.sourceCard);
        var key = p.primary ? p : null;
        var j = last.get(key);
        last.set(key, i);
        if (j === undefined) continue;
        var previous = placement[j];
        if (previous.depth === child.depth) continue;
        trials--;
        placement[j] = child;
        placement[i] = previous;
        var vertical = evaluate();
        if (vertical < score - 1e-8) {
          score = vertical;
          changed = true;
        } else {
          placement[j] = previous;
          placement[i] = child;
          evaluate();
        }
      }
      if (!changed) break;
    }
  }

  // 用端点线段估算交叉，排除共用端点的连线，不依赖用户当前的绘制样式。
  function crossingCount(lines) {
    // 每次候选布局使用相同的等距样本，避免数千条边反复两两比较。
    if (lines.length > 384) {
      var stride = lines.length / 384;
      lines = Array.from({ length: 384 }, function (_, i) { return lines[Math.floor(i * stride)]; });
    }
    function side(a, x, y) {
      return (a[2] - a[0]) * (y - a[1]) - (a[3] - a[1]) * (x - a[0]);
    }
    var count = 0;
    for (var i = 0; i < lines.length; i++) {
      var a = lines[i];
      for (var j = 0; j < i; j++) {
        var b = lines[j];
        if (side(a, b[0], b[1]) * side(a, b[2], b[3]) < -1e-8 &&
            side(b, a[0], a[1]) * side(b, a[2], a[3]) < -1e-8) count++;
      }
    }
    return count;
  }

  // 所有初始卡片共用第零层，作为一个固定的底座。其余节点从叶子向根合并。
  function assignDepths(units, owner) {
    var base = { children: [], contour: new Map(), height: 0 };
    function extend(tree, x, low, high) {
      var band = tree.contour.get(x);
      if (!band) tree.contour.set(x, { low: low, high: high });
      else {
        band.low = Math.min(band.low, low);
        band.high = Math.max(band.high, high);
      }
      tree.height = Math.max(tree.height, high);
    }
    units.forEach(function (u) {
      u.depth = 0;
      u.tree = u.primary ? { children: [], contour: new Map(), height: 0 } : base;
      u.rows.forEach(function (row, i) {
        for (var col = row.left; col <= row.right; col++) extend(u.tree, u.x + col, i, i + 1);
      });
    });
    units.forEach(function (u) {
      if (u.primary) owner.get(u.primary.sourceCard).tree.children.push(u);
    });
    var order = [base];
    for (var i = 0; i < order.length; i++) {
      order[i].children.forEach(function (u) { order.push(u.tree); });
    }
    for (var i = order.length - 1; i >= 0; i--) {
      var tree = order[i], ends = new Map();
      tree.children.forEach(function (u) {
        var source = u.primary.sourceCard, parent = owner.get(source);
        var card = parent.cards.get(source);
        var col = u.x - parent.x - Math.round(card.x);
        if (!ends.has(source)) ends.set(source, new Map());
        var siblings = ends.get(source);
        var offset = Math.ceil(Math.max(card.y / YGAP + 1, siblings.get(col) || 0) - 1e-8);
        // 整棵子树可放在已有分支下方。各列保留连续区间，禁止在中间插入。
        var blocked = [];
        u.tree.contour.forEach(function (band, x) {
          var placed = tree.contour.get(x);
          if (placed) blocked.push([placed.low - band.high, placed.high - band.low]);
        });
        blocked.sort(function (a, b) { return a[0] - b[0]; });
        for (var interval of blocked) {
          if (interval[0] >= offset - 1e-8) break;
          offset = Math.max(offset, Math.ceil(interval[1] - 1e-8));
        }
        u.depth = offset;
        siblings.set(col, offset + u.tree.height);
        u.tree.contour.forEach(function (band, x) {
          extend(tree, x, offset + band.low, offset + band.high);
        });
        u.tree.contour.clear();
      });
    }
    order.forEach(function (tree) {
      tree.children.forEach(function (u) { u.depth += owner.get(u.primary.sourceCard).depth; });
    });
    units.forEach(function (u) {
      u.end = u.depth + u.tree.height;
      delete u.tree;
    });
  }

  function placeComponent(cards, incoming, levels) {
    var rows = new Map(), columns = new Map(), depths = new Map();
    cards.forEach(function (n) {
      var depth = levels.get(n);
      depths.set(n, depth);
      if (!rows.has(depth)) rows.set(depth, []);
      rows.get(depth).push(n);
    });
    var orderedDepths = Array.from(rows.keys()).sort(function (a, b) { return a - b; });
    orderedDepths.forEach(function (depth) {
      var row = rows.get(depth).sort(function (a, b) { return a.pos.x - b.pos.x || compareCardOrder(a, b); });
      var targets = row.map(function (n, index) {
        var links = incoming.get(n);
        // 先延续相邻事件页所在的列，其他卡片靠近其前驱。
        var pageParents = links.filter(function (link) { return link.edge.kind === 'page'; });
        if (pageParents.length) {
          pageParents.sort(function (a, b) {
            return levels.get(b.from) - levels.get(a.from) || compareCardOrder(a.from, b.from);
          });
          return { node: n, x: columns.get(pageParents[0].from), samePageChain: true };
        }
        var parents = new Set(links.map(function (link) { return link.from; }));
        var sum = 0;
        parents.forEach(function (p) { sum += columns.get(p); });
        return { node: n, x: parents.size ? Math.round(sum / parents.size) : index, samePageChain: false };
      });
      targets.sort(function (a, b) {
        return b.samePageChain - a.samePageChain || a.x - b.x || compareCardOrder(a.node, b.node);
      });
      var occupied = new Set();
      targets.forEach(function (target) {
        var offset = 0;
        while (occupied.has(target.x + offset) && occupied.has(target.x - offset)) offset++;
        var x = occupied.has(target.x + offset) ? target.x - offset : target.x + offset;
        columns.set(target.node, x);
        occupied.add(x);
      });
    });
    return { rows: rows, columns: columns, depths: depths };
  }

  function tightenColumns(rows, columns, neighbors, depths) {
    var maxSpan = 0;
    columns.forEach(function (x, n) {
      neighbors.get(n).forEach(function (p) { maxSpan = Math.max(maxSpan, Math.abs(columns.get(p) - x)); });
    });
    rows.forEach(function (row) {
      row.sort(function (a, b) { return columns.get(a) - columns.get(b); });
    });
    // 先平移整层，再微调单张卡，避免为缩短多条线而拉长最长的线。
    for (var pass = 0; pass < COLUMN_ADJUSTMENT_PASSES; pass++) {
      var reverse = pass % 2 !== 0;
      for (var i = 0; i < rows.length; i++) {
        var row = rows[reverse ? rows.length - 1 - i : i];
        var shifts = [], minShift = -Infinity, maxShift = Infinity;
        row.forEach(function (n) {
          var x = columns.get(n);
          neighbors.get(n).forEach(function (p) {
            if (depths.get(p) === depths.get(n)) return;
            var delta = columns.get(p) - x;
            shifts.push(delta);
            minShift = Math.max(minShift, delta - maxSpan);
            maxShift = Math.min(maxShift, delta + maxSpan);
          });
        });
        var shift = shifts.length ? Math.max(minShift, Math.min(maxShift, nearestMedian(shifts, 0))) : 0;
        row.forEach(function (n) { columns.set(n, columns.get(n) + shift); });

        for (var j = 0; j < row.length; j++) {
          var index = reverse ? row.length - 1 - j : j;
          var n = row[index], targets = [];
          if (!neighbors.get(n).size) continue;
          var min = index > 0 ? columns.get(row[index - 1]) + 1 : -Infinity;
          var max = index + 1 < row.length ? columns.get(row[index + 1]) - 1 : Infinity;
          neighbors.get(n).forEach(function (p) {
            var x = columns.get(p);
            targets.push(x);
            min = Math.max(min, x - maxSpan);
            max = Math.min(max, x + maxSpan);
          });
          var desired = nearestMedian(targets, columns.get(n));
          columns.set(n, Math.max(min, Math.min(max, desired)));
        }
      }
    }
  }

  function nearestMedian(values, current) {
    values.sort(function (a, b) { return a - b; });
    var middle = Math.floor(values.length / 2);
    var low = values[middle - (values.length % 2 ? 0 : 1)];
    return Math.max(low, Math.min(values[middle], current));
  }

  // 拖动过的节点用保存的偏移（重复节点跟着它的代表走）
  function movedOf(n) {
    if (!state.moved) return null;
    return state.moved[n.id] || (n.rep && state.moved[n.rep]) || null;
  }

  function sx(n) {
    var m = movedOf(n);
    return state.cardPositions.get(n.rep || n.id).x * XGAP + (m ? m[0] : 0);
  }

  function sy(n) {
    var m = movedOf(n);
    return -state.cardPositions.get(n.rep || n.id).depth * YGAP + (m ? m[1] : 0);
  }

  // ------------------------------------------------------------ 连线管理
  function defaultEdgeStyle(kind) {
    var type = EDGE_TYPES[kind] || {};
    return { color: type.color || '#3d4a63', width: 1.6, pattern: type.pattern || 'solid' };
  }

  function readEdgeSettings() {
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem(EDGE_SETTINGS_KEY)) || {}; } catch (e) {}
    var savedTypes = saved.types || {};
    var types = {};
    Object.keys(EDGE_TYPES).forEach(function (kind) {
      var style = defaultEdgeStyle(kind);
      var custom = savedTypes[kind] || (kind === 'switchOr' && savedTypes.switch) || {};
      if (typeof custom.color === 'string' && /^#[0-9a-f]{6}$/i.test(custom.color)) style.color = custom.color;
      if (EDGE_WIDTHS.includes(custom.width)) style.width = custom.width;
      var savedPattern = (savedTypes[kind] || {}).pattern;
      if (Object.hasOwn(EDGE_PATTERNS, savedPattern)) style.pattern = savedPattern;
      if (savedPattern === 'hidden' || custom.visible === false) style.pattern = 'hidden';
      types[kind] = style;
    });
    return { types: types, trunkOnly: saved.trunkOnly === true,
      shape: saved.shape === 'polyline' ? 'polyline' : 'curve' };
  }

  function setEdgePanel(open) {
    $('#edge-settings').hidden = !open;
    $('#edges-toggle').setAttribute('aria-expanded', open);
  }

  function saveEdgeSettings() {
    try { localStorage.setItem(EDGE_SETTINGS_KEY, JSON.stringify(edgeSettings)); } catch (e) {}
    renderEdges();
  }

  function buildEdgeSettings() {
    $('#edge-shape').value = edgeSettings.shape;
    $('#trunk-only').checked = !!edgeSettings.trunkOnly;
    var kinds = new Set(state.cardEdges.map(function (link) { return link.styleKind; }));
    var rows = $('#edge-style-rows');
    rows.replaceChildren();
    Object.keys(EDGE_TYPES).forEach(function (kind) {
      if (!kinds.has(kind)) return;
      var row = rows.insertRow();
      row.dataset.kind = kind;
      var name = EDGE_TYPES[kind].name;
      var heading = document.createElement('th');
      heading.scope = 'row';
      heading.textContent = name;
      row.appendChild(heading);

      var style = edgeSettings.types[kind];
      var color = document.createElement('input');
      color.type = 'color';
      color.value = style.color;
      var width = document.createElement('select');
      EDGE_WIDTHS.forEach(function (value) { width.add(new Option(value, value)); });
      width.value = style.width;
      var pattern = document.createElement('select');
      pattern.add(new Option('实线', 'solid'));
      pattern.add(new Option('虚线', 'dash'));
      pattern.add(new Option('点线', 'dot'));
      pattern.add(new Option('隐藏', 'hidden'));
      pattern.value = style.pattern;

      [[color, '颜色'], [width, '线宽'], [pattern, '线型']].forEach(function (item) {
        item[0].setAttribute('aria-label', name + ' · ' + item[1]);
        row.insertCell().appendChild(item[0]);
      });
      row.onchange = function () {
        style.color = color.value;
        style.width = Number(width.value);
        style.pattern = pattern.value;
        saveEdgeSettings();
      };
    });
    $('#edges-toggle').disabled = !rows.rows.length;
    if (!rows.rows.length) setEdgePanel(false);
  }

  $('#edges-toggle').onclick = function () { setEdgePanel($('#edge-settings').hidden); };
  $('#edge-shape').onchange = function () {
    edgeSettings.shape = this.value;
    saveEdgeSettings();
  };
  $('#trunk-only').onchange = function () {
    edgeSettings.trunkOnly = this.checked;
    saveEdgeSettings();
  };
  $('#edge-reset').onclick = function () {
    try { localStorage.removeItem(EDGE_SETTINGS_KEY); } catch (e) {}
    edgeSettings = { types: {}, shape: 'curve', trunkOnly: false };
    Object.keys(EDGE_TYPES).forEach(function (kind) { edgeSettings.types[kind] = defaultEdgeStyle(kind); });
    buildEdgeSettings();
    renderEdges();
  };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !$('#edge-settings').hidden) {
      setEdgePanel(false);
      $('#edges-toggle').focus();
    }
  });

  // ------------------------------------------------------------ 渲染
  function renderEdges() {
    edgeLayer.replaceChildren();
    graphEdges = [];
    edgeRaster = fullOverview = null;
    state.incidentEdges = {};
    if (state.custom) {
      var place = state.custom.playlist.length > 1 ? StageCustom.labelPlacer(state.vis, sx, sy, NW) : null;
      var labels = document.createDocumentFragment();
      var routes = StageCustom.routes(state.custom.playlist);
      if (routes.length) {
        // 下方已有竖线连到第一张卡时，入口稍向左让开，保留两个独立的点击目标。
        var first = state.byId[routes[0].to];
        var occupied = routes.some(function (route) {
          if (!route.order || (route.from !== first.id && route.to !== first.id)) return false;
          var other = state.byId[route.from === first.id ? route.to : route.from];
          return sy(other) > sy(first) && Math.abs(sx(other) - sx(first)) < NW / 2;
        });
        if (occupied) routes[0].lane = -50;
      }
      routes.forEach(function (route) {
        var edge = { route: route, from: route.from === null ? null : state.byId[route.from], to: state.byId[route.to] };
        if (!largeGraph) {
          edge.element = StageCustom.createArrow(el, route);
          edgeLayer.appendChild(edge.element);
          labels.appendChild(edge.element.label);
        }
        positionEdge(edge, place);
        new Set([route.from, route.to]).forEach(function (id) {
          if (id === null) return;
          (state.incidentEdges[id] || (state.incidentEdges[id] = [])).push(edge);
        });
        graphEdges.push(edge);
      });
      edgeLayer.appendChild(labels);
      edgeIndex = spatialIndex(graphEdges);
      $('#meta').textContent = (state.graph.game.title || '') + ' · ' + state.vis.length + ' 个独立节点';
      $('#meta').title = $('#meta').textContent;
      highlightRoute(boards.index);
      scheduleGraphFrame();
      return;
    }
    var onlyShallow = edgeSettings.types.switchOr.pattern === 'hidden';
    var pairs = new Map();
    state.cardEdges.forEach(function (link) {
      // 同一对卡片之间只画一条边。
      if (edgeSettings.trunkOnly && !link.trunk) return;
      var style = edgeSettings.types[link.styleKind];
      if (style && style.pattern === 'hidden') return;
      var key = link.from.id + '>' + link.to.id;
      if (!pairs.has(key) || (onlyShallow && link.orRole === 'main')) pairs.set(key, link);
    });
    pairs.forEach(function (link) {
      var e = link.edge, a = link.from, b = link.to;
      var style = edgeSettings.types[link.styleKind] || defaultEdgeStyle(link.styleKind);
      var edge = { from: a, to: b, style: style, element: null };
      if (!largeGraph) {
        var path = edge.element = el('path');
        path.setAttribute('class', 'edge ' + e.kind);
        path.setAttribute('stroke', style.color);
        path.setAttribute('stroke-width', style.width);
        path.setAttribute('stroke-dasharray', EDGE_PATTERNS[style.pattern].join(' ') || 'none');
        path.dataset.from = a.id;
        path.dataset.to = b.id;
        path.dataset.edgeType = link.styleKind;
        if (e.label) {
          var t = el('title');
          t.textContent = e.label;
          path.appendChild(t);
        }
        edgeLayer.appendChild(path);
      }
      positionEdge(edge);
      (state.incidentEdges[a.id] || (state.incidentEdges[a.id] = [])).push(edge);
      (state.incidentEdges[b.id] || (state.incidentEdges[b.id] = [])).push(edge);
      graphEdges.push(edge);
    });
    edgeIndex = spatialIndex(graphEdges);
    $('#meta').textContent = state.nodes.length
      ? (state.graph.game.title || '') + ' · ' + state.nodes.length + ' 个可播节点 · 图上 ' +
        state.vis.length + ' 张卡 / ' + graphEdges.length + ' 条边'
      : '';
    $('#meta').title = $('#meta').textContent;
    scheduleGraphFrame();
  }

  function render() {
    root.innerHTML = '';
    graphwrap.classList.remove('over-route');
    graphCards = [];
    clearTimeout(graphMotionTimer);
    graphMoving = false;
    minViewScale = 0.08;
    // 选取时每张卡还要测量标题、创建勾选按钮，并频繁切回自定义图。中等大小的图也按视口挂载。
    largeGraph = state.vis.length > (state.picking ? 200 : 2000) && !!edgeContext && typeof Path2D === 'function';
    mountedCards.forEach(unmountCard);
    cardById.clear();
    cardLayer = el('g');
    root.appendChild(edgeLayer);
    root.appendChild(cardLayer);
    renderEdges();
    var hasPredecessor = new Set();
    state.cardEdges.forEach(function (link) {
      if (!link.edge.weak && link.edge.kind !== 'order') hasPredecessor.add(link.to.id);
    });

    state.vis.forEach(function (n, order) {
      var card = { id: n.id, node: n, order: order, cardHeight: nh(n), scene: n.kind === 'scene',
        entry: !state.custom && !hasPredecessor.has(n.id), selected: state.selectedCards.has(n.id),
        pending: state.pendingCards.has(n.id), dimmed: false, element: null };
      positionCard(card);
      cardById.set(n.id, card);
      graphCards.push(card);
      if (state.picking) card.pickStatus = boards.pickStatus(locationId(card.id));
      if (!largeGraph) mountCard(card);
    });
    cardIndex = spatialIndex(graphCards);
    edgeRaster = null;
    scheduleGraphFrame();
  }

  // 预览的蓝色高亮与待添加的绿色勾选相互独立。远景只需缓存状态，不挂载 SVG。
  function updateSourceMark(card) {
    var g = card.element, status = card.pickStatus;
    if (!g) return;
    g.classList.toggle('picked', status === 'picked');
    g.classList.toggle('in-board', status === 'in-board');
    var nid = state.groups[card.id] && g.querySelector('.nid');
    if (nid) nid.textContent = locationId(card.id);
    var play = g.querySelector('.source-play');
    var label = '播放 ' + locationId(card.id);
    play.querySelector('title').textContent = label;
    play.setAttribute('aria-label', label);
  }

  function markSource(ids) {
    ids.forEach(function (id) {
      var card = cardById.get(state.repOf[id] || id);
      if (!card) return;
      card.pickStatus = boards.pickStatus(locationId(card.id));
      updateSourceMark(card);
    });
    invalidateOverview();
  }

  function mountCard(card) {
    var n = card.node;
    var g = el('g');
    var isEntry = card.entry;
    g.setAttribute('class', 'node ' + (n.kind === 'scene' ? 'scene' : 'talk'));
    g.classList.toggle('entry-node', isEntry);
    g.classList.toggle('sel', card.selected);
    g.classList.toggle('pending', card.pending);
    g.classList.toggle('dim', card.dimmed);
    g.setAttribute('transform', 'translate(' + card.graphBounds[0] + ',' + card.top + ')');
    g.dataset.id = n.id;

    var r = el('rect');
    r.setAttribute('width', NW);
    r.setAttribute('height', nh(n));
    r.setAttribute('rx', 9);
    g.appendChild(r);

    if (isEntry) {
      var marker = el('circle');
      marker.setAttribute('class', 'entry-marker');
      marker.setAttribute('cx', NW / 2);
      marker.setAttribute('cy', nh(n) + ENTRY_MARKER_OFFSET);
      marker.setAttribute('r', ENTRY_MARKER_RADIUS);
      g.appendChild(marker);
    }

    var grp = state.groups[n.id];
    function details() {
      var t1 = el('text');
      t1.setAttribute('x', 9);
      t1.setAttribute('y', 18);
      var count = grp ? ' ×' + grp.ids.length : '';
      t1.textContent = state.custom ? cardLabel(n.title || n.id, 11) :
        (state.picking ? cardLabel(n.title || n.id, 11, NW - 38 - count.length * 7) : cut(n.title, grp ? 14 : 18)) + count;
      g.appendChild(t1);

      var t2 = el('text');
      t2.setAttribute('x', 9);
      t2.setAttribute('y', 34);
      t2.setAttribute('class', 'idx');
      t2.textContent = state.custom || state.picking ? cardLabel(n.firstText, 9.5) : cut(n.firstText || '', 20);
      g.appendChild(t2);

      if (n.cgs && n.cgs.length) {
        var t3 = el('text');
        t3.setAttribute('x', 9);
        t3.setAttribute('y', 47);
        t3.setAttribute('class', 'cg');
        t3.textContent = state.custom ? cardLabel('CG ' + n.cgs[0], 9) : 'CG ' + cut(n.cgs[0], 16);
        g.appendChild(t3);
      }

      // 选项卡片可能横向紧贴，ID 放在上方。
      var tid = el('text');
      var choice = n.source && n.source.choiceParent;
      tid.setAttribute('x', state.custom ? 9 : choice ? 4 : NW + 7);
      tid.setAttribute('y', state.custom ? 62 : choice ? -5 : nh(n) / 2 + 3);
      tid.setAttribute('class', 'nid');
      tid.textContent = state.custom ? cut(n.id, 23) :
        state.picking && choice ? cardLabel(locationId(n.id), 9, NW - 30) : state.picking && grp ? grp.sel : n.id;
      g.appendChild(tid);

      if (grp) {
        // 同内容的多个位置：卡下方下拉选具体哪一处
        var fo = el('foreignObject');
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
        grp.picker = sel;
        sel.addEventListener('change', function (ev) {
          ev.stopPropagation();
          if (state.picking) return locateSource(this.value);
          syncLocation(this.value);
          var active = state.byId[state.sel];
          if (active && n.source.hasChoices && state.repOf[active.unit] === n.unit) {
            select(state.groups[state.repOf[active.id]].sel);
          }
        });
        ['mousedown', 'click', 'pointerdown'].forEach(function (k) {
          sel.addEventListener(k, function (ev) { ev.stopPropagation(); });
        });
        fo.appendChild(sel);
        g.appendChild(fo);
      }

      var title = el('title');
      title.textContent = n.title + (state.custom ? ' · ' + n.id : '') + '\n' + (n.firstText || '') +
        (grp ? '\n（同一场景 ' + grp.ids.length + ' 处，下拉选位置）' : '') +
        (isEntry ? '\n独立入口（无前驱）' : '');
      g.appendChild(title);
    }
    if (largeGraph && !showCardDetails()) g.loadDetails = details;
    else details();

    g.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (ev.ctrlKey || suppressCardClick) return;
      if (card.dragged) return;
      if (state.picking) boards.pickNodes([locationId(card.id)]);
      else select(grp ? grp.sel : n.id);
    });
    g.addEventListener('mousedown', function (ev) {
      if (ev.button !== 0 || ev.ctrlKey || state.picking) return;
      ev.stopPropagation();
      suppressCardClick = false;
      startNodeDrag(card, ev);
    });
    card.element = g;
    if (state.picking) {
      var mark = el('g'), circle = el('circle'), check = el('path');
      mark.setAttribute('class', 'source-mark');
      mark.setAttribute('transform', 'translate(' + (NW - 14) + ',13)');
      circle.setAttribute('r', 9);
      check.setAttribute('d', 'M-4 0L-1 3L4 -3');
      mark.append(circle, check);
      // 整个播放键放在顶边外侧，横向紧靠的选项卡之间也不会抢占点击区域。
      var play = el('g'), bg = el('circle'), triangle = el('path');
      play.setAttribute('class', 'source-play');
      play.setAttribute('transform', 'translate(' + (NW - 11) + ',-14)');
      play.setAttribute('role', 'button');
      play.setAttribute('tabindex', '0');
      bg.setAttribute('r', 10);
      triangle.setAttribute('d', 'M-3 -4.5L4.5 0L-3 4.5Z');
      play.append(bg, triangle, el('title'));
      play.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
      play.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (!suppressCardClick) select(locationId(card.id), 'preview');
      });
      play.addEventListener('keydown', function (ev) {
        if (ev.repeat || (ev.key !== 'Enter' && ev.key !== ' ')) return;
        ev.preventDefault();
        select(locationId(card.id), 'preview');
      });
      g.append(mark, play);
      updateSourceMark(card);
    }
    cardLayer.appendChild(g);
    mountedCards.add(card);
  }

  function unmountCard(card) {
    if (!card.element) return;
    var group = state.groups[card.id];
    if (group) group.picker = null;
    card.element.remove();
    card.element = null;
    mountedCards.delete(card);
  }

  // 卡片高度：带下拉的合并卡高一点
  function nh(n) {
    if (state.custom) return StageCustom.CARD_HEIGHT;
    return state.groups[n.id] ? NH + 26 : NH;
  }

  function positionCard(card) {
    var n = card.node;
    var left = sx(n) - NW / 2;
    var top = card.top = sy(n) - card.cardHeight / 2;
    if (card.element) card.element.setAttribute('transform', 'translate(' + left + ',' + top + ')');
    if (state.custom) {
      card.graphBounds = [left, top, left + NW, top + card.cardHeight];
      return;
    }
    // 视口裁剪包含节点 ID 和下方入口标记，点击和框选只判断卡片本体。
    var marker = card.entry ? ENTRY_MARKER_OFFSET + ENTRY_MARKER_RADIUS + 1 : 0;
    var choice = n.source && n.source.choiceParent;
    var right = left + (choice ? Math.max(NW, 4 + n.id.length * 9) : NW + 7 + n.id.length * 9);
    card.graphBounds = [left, top - (state.picking ? 26 : choice ? 16 : 0), right, top + card.cardHeight + marker];
  }

  function positionEdge(edge, place) {
    var a = edge.from || edge.to, b = edge.to;
    if (edge.route) {
      edge.shape = StageCustom.geometry(edge.route, sx(a), sy(a), sx(b), sy(b), NW);
      if (place) place(edge.shape);
      edge.graphBounds = edge.shape.bounds;
      if (edge.element) StageCustom.positionArrow(edge.element, edge.shape);
      return;
    }
    var x1 = sx(a), y1 = sy(a) - nh(a) / 2;
    var x2 = sx(b), y2 = sy(b) + nh(b) / 2;
    var straight = Math.abs(x1 - x2) < 2;
    var polyline = edgeSettings.shape === 'polyline';
    var bend = straight || polyline ? 0 : (Math.abs(y2 - y1) || 1) * 0.55;
    edge.x1 = x1; edge.y1 = y1;
    edge.x2 = x2; edge.y2 = y2;
    edge.bend = bend;
    edge.mid = !straight && polyline ? (y1 + y2) / 2 : null;
    if (edge.element) {
      var start = 'M' + x1 + ',' + y1;
      var end = x2 + ',' + y2;
      edge.element.setAttribute('d', straight ? start + ' L' + end :
        polyline ? start + ' V' + edge.mid + ' H' + x2 + ' V' + y2 :
        start + ' C' + x1 + ',' + (y1 - bend) + ' ' + x2 + ',' + (y2 + bend) + ' ' + end);
    }
    // 使用控制点包围盒，保留端点在屏幕外但穿过视口的连线。
    edge.graphBounds = [Math.min(x1, x2), Math.min(y1 - bend, y2),
      Math.max(x1, x2), Math.max(y1, y2 + bend)];
  }

  // 按自动布局生成版本号。只在重排时计算，不计入手动偏移和视角。
  function computeLayoutVersion() {
    var hash = 2166136261;
    state.vis.map(function (n) { return n.id; }).sort().forEach(function (id) {
      var pos = state.cardPositions.get(id);
      var row = JSON.stringify([id, pos.x * XGAP, pos.depth * YGAP, NW, nh(state.byId[id])]);
      for (var i = 0; i < row.length; i++) {
        hash = Math.imul(hash ^ row.charCodeAt(i), 16777619);
      }
    });
    return hash >>> 0;
  }

  function layoutStorageId() { return LAYOUTS[state.layoutMode].storageId; }
  function posKey() { return 'stage.pos.' + layoutStorageId() + '.' + (state.gameId || 'x'); }

  var positionWrites = new Map(), unsavedPositions = new Set();
  function writePositions(mode, snapshot, delta) {
    var key = posKey(), gameId = state.gameId, graph = state.graph;
    // 同一布局串行提交，避免连续拖动或重置时后发先至。不同布局互不等待。
    var body = JSON.stringify({ gameId: gameId, mode: mode, snapshot: delta ? undefined : snapshot, delta: delta });
    var previous = positionWrites.get(key) || Promise.resolve();
    var write = previous.then(function () {
      if (delta && unsavedPositions.has(key)) {
        // 上一次写入失败后，用最后一次操作的完整状态恢复，不依赖缺失的增量。
        if (graph.savedPositions[mode] !== snapshot) return;
        body = JSON.stringify({ gameId: gameId, mode: mode, snapshot: snapshot });
      }
      return fetch('/api/positions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body
      }).then(function (r) { return r.json(); }).then(function (result) {
        if (!result.ok) throw new Error('保存失败');
        unsavedPositions.delete(key);
      });
    }).catch(function () {
      unsavedPositions.add(key);
      if (state.gameId === gameId && positionWrites.get(key) === write) {
        toast('布局未能写入游戏目录');
      }
    });
    positionWrites.set(key, write);
    write.then(function () { if (positionWrites.get(key) === write) positionWrites.delete(key); });
  }

  function restorePositions() {
    var local, changes;
    try {
      local = JSON.parse(localStorage.getItem(posKey()));
      changes = JSON.parse(localStorage.getItem(posKey() + '.delta'));
    } catch (e) {}
    state.positionChanges = null;
    state.positionNeedsSync = false;
    if (local && local.base && changes && changes.baseTime === local.time && changes.time > local.time) {
      local = { base: local.base, time: changes.time, moved: Object.assign({}, local.moved, changes.moved) };
    } else changes = null;
    var all = state.graph.savedPositions || (state.graph.savedPositions = {});
    var saved = all[state.layoutMode];
    if (local && (!saved || local.time > saved.time)) {
      state.positionNeedsSync = true;
      saved = all[state.layoutMode] = local;
    }
    if (local && local.base && local.time === saved.time) {
      state.positionChanges = changes || { baseTime: local.time, moved: {} };
    }
    if (!saved) return;
    if (!saved.time) {
      // 旧版只有偏移量。首次读取后固定当前底图。
      if (Object.keys(saved).length) {
        state.moved = saved;
        saveMoved();
      }
      return;
    }
    if (!saved.base) return;
    state.moved = Object.assign({}, saved.moved);
    var added = false;
    state.vis.forEach(function (n) {
      var xy = saved.base[n.id];
      if (xy && Number.isFinite(xy[0]) && Number.isFinite(xy[1])) {
        state.cardPositions.set(n.id, { x: xy[0] / XGAP, depth: xy[1] / YGAP });
      } else added = true;
    });
    if (added) saveMoved();
  }

  function saveMoved(reset, cards) {
    var all = state.graph.savedPositions || (state.graph.savedPositions = {});
    var mode = state.layoutMode, previous = all[mode] || {};
    // 重置也保留时间戳，防止较早的拖动请求晚到后恢复旧坐标。
    var snapshot = { time: Math.max(Date.now(), (previous.time || 0) + 1) };
    var delta;
    if (!reset && cards && previous.base) {
      var moved = {};
      cards.forEach(function (card) { moved[card.id] = state.moved[card.id]; });
      snapshot.base = previous.base;
      snapshot.moved = Object.assign(previous.moved || {}, moved);
      if (!state.positionNeedsSync) delta = { previous: previous.time, time: snapshot.time, moved: moved };
    } else if (!reset) {
      snapshot.base = {};
      snapshot.moved = Object.assign({}, state.moved);
      state.cardPositions.forEach(function (pos, id) {
        snapshot.base[id] = [pos.x * XGAP, pos.depth * YGAP];
      });
    }
    all[mode] = snapshot;
    state.positionNeedsSync = false;
    try {
      var changes = state.positionChanges;
      if (delta && changes) {
        changes.time = snapshot.time;
        Object.assign(changes.moved, delta.moved);
        localStorage.setItem(posKey() + '.delta', JSON.stringify(changes));
      } else {
        localStorage.setItem(posKey(), JSON.stringify(snapshot));
        state.positionChanges = reset ? null : { baseTime: snapshot.time, moved: {} };
        localStorage.removeItem(posKey() + '.delta');
      }
    } catch (e) { state.positionChanges = null; }
    writePositions(mode, snapshot, delta);
  }

  function startNodeDrag(card, ev, overview) {
    if (cancelLayout || state.busy) return;
    var n = card.node, run = layoutRun;
    var startX = ev.clientX, startY = ev.clientY;
    var group = state.selectedCards.has(n.id) && state.selectedCards.size > 1;
    var cards = group ? Array.from(state.selectedCards, function (id) { return cardById.get(id); }).filter(Boolean) : [card];
    var edges = new Set();
    var positions = cards.map(function (card) {
      var node = card.node;
      (state.incidentEdges[node.id] || []).forEach(function (edge) { edges.add(edge); });
      return { card: card, node: node, base: movedOf(node) || [0, 0] };
    });
    var moved = false;
    function onMove(e2) {
      if (!(e2.buttons & 1) || run !== layoutRun) return onEnd(e2);
      var dx = e2.clientX - startX, dy = e2.clientY - startY;
      if (!moved && Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_THRESHOLD) return;
      moved = true;
      dx /= state.view.k;
      dy /= state.view.k;
      state.moved = state.moved || {};
      positions.forEach(function (item) {
        state.moved[item.node.id] = [item.base[0] + dx, item.base[1] + dy];
        positionCard(item.card);
        cardIndex.update(item.card);
      });
      edges.forEach(function (edge) {
        positionEdge(edge);
        edgeIndex.update(edge);
      });
      edgeRaster = fullOverview = null;
      markGraphMotion();
      scheduleGraphFrame();
    }
    function onEnd(e) {
      if (e.type === 'mouseup' && e.button !== 0) return;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
      window.removeEventListener('blur', onEnd);
      document.body.classList.remove('graph-dragging');
      if (run !== layoutRun) return;
      if (moved) {
        card.dragged = true;
        if (state.custom) {
          cards.forEach(function (item) {
            state.custom.positions[item.id] = [sx(item.node), sy(item.node)];
          });
          if (graphEdges.length) renderEdges();
          boards.save();
        } else saveMoved(false, cards);
        setTimeout(function () { card.dragged = false; }, 0);
      } else if (overview && e.type === 'mouseup') {
        var group = state.groups[n.id];
        select(group ? group.sel : n.id);
      }
    }
    document.body.classList.add('graph-dragging');
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
    window.addEventListener('blur', onEnd);
  }

  function el(name) {
    return document.createElementNS('http://www.w3.org/2000/svg', name);
  }

  function cut(s, n) {
    s = String(s || '');
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  // 混排标题的中日文全角字符比拉丁字母宽，按实际字宽截断，不让文字盖住播放箭头。
  var labelContext;
  function cardLabel(text, size, maxWidth = NW - 18) {
    text = String(text || '');
    if (!labelContext) labelContext = document.createElement('canvas').getContext('2d');
    labelContext.font = size + 'px "Microsoft YaHei UI",system-ui,sans-serif';
    if (labelContext.measureText(text).width <= maxWidth) return text;
    var chars = Array.from(text), lo = 0, hi = Math.min(chars.length, 64);
    while (lo < hi) {
      var mid = Math.ceil((lo + hi) / 2);
      if (labelContext.measureText(chars.slice(0, mid).join('') + '…').width > maxWidth) hi = mid - 1;
      else lo = mid;
    }
    return chars.slice(0, lo).join('') + '…';
  }

  // ------------------------------------------------------------ 视图
  function intersects(bounds, left, top, right, bottom) {
    return bounds[2] >= left && bounds[0] <= right && bounds[3] >= top && bounds[1] <= bottom;
  }

  // 按包围盒大小分层，每个对象只放进中心点所在的一个格子。
  // 长边用更大的格子，查询时每层多找半格，能命中两端都在屏外的线。
  function spatialIndex(items) {
    var levels = new Map();
    var bounds = [Infinity, Infinity, -Infinity, -Infinity];
    function update(item) {
      var b = item.graphBounds;
      bounds[0] = Math.min(bounds[0], b[0]);
      bounds[1] = Math.min(bounds[1], b[1]);
      bounds[2] = Math.max(bounds[2], b[2]);
      bounds[3] = Math.max(bounds[3], b[3]);
      var size = 512, span = Math.max(b[2] - b[0], b[3] - b[1]);
      while (size < span) size *= 2;
      var x = Math.floor((b[0] + b[2]) / (2 * size));
      var y = Math.floor((b[1] + b[3]) / (2 * size));
      var old = item.cell;
      if (old) {
        if (old.x === x && old.y === y && old.size === size) return;
        old.members.delete(item);
        if (!old.members.size) {
          old.row.delete(old.x);
          if (!old.row.size) levels.get(old.size).delete(old.y);
        }
      }
      var rows = levels.get(size);
      if (!rows) levels.set(size, rows = new Map());
      var row = rows.get(y);
      if (!row) rows.set(y, row = new Map());
      var cell = row.get(x);
      if (!cell) row.set(x, cell = { x: x, y: y, size: size, row: row, members: new Set() });
      cell.members.add(item);
      item.cell = cell;
    }
    function range(map, min, max, visit) {
      // 极小缩放或相隔很远的两个节点之间可能有大量空格。
      if (max - min >= map.size || !Number.isSafeInteger(min) || !Number.isSafeInteger(max)) {
        map.forEach(function (v, k) { if (k >= min && k <= max) visit(v); });
      } else {
        for (var i = min; i <= max; i++) {
          var value = map.get(i);
          if (value) visit(value);
        }
      }
    }
    function query(left, top, right, bottom) {
      if (left <= bounds[0] && top <= bounds[1] && right >= bounds[2] && bottom >= bounds[3]) return items;
      var hits = [];
      levels.forEach(function (rows, size) {
        var x1 = Math.floor(left / size - 0.5), x2 = Math.floor(right / size + 0.5);
        range(rows, Math.floor(top / size - 0.5), Math.floor(bottom / size + 0.5), function (row) {
          range(row, x1, x2, function (cell) {
            cell.members.forEach(function (item) {
              if (intersects(item.graphBounds, left, top, right, bottom)) hits.push(item);
            });
          });
        });
      });
      return hits;
    }
    items.forEach(update);
    return { query: query, update: update };
  }

  function renderEdgeRaster(width, height, view, margin, ratio) {
    var rasterWidth = width + margin * 2;
    var rasterHeight = height + margin * 2;
    var w = Math.round(rasterWidth * ratio);
    var h = Math.round(rasterHeight * ratio);
    if (edgeCanvas.width !== w) edgeCanvas.width = w;
    if (edgeCanvas.height !== h) edgeCanvas.height = h;
    edgeCanvas.style.width = rasterWidth + 'px';
    edgeCanvas.style.height = rasterHeight + 'px';
    var x = view.x + margin;
    var y = view.y + margin;
    var left = -x / view.k;
    var top = -y / view.k;
    var right = (rasterWidth - x) / view.k;
    var bottom = (rasterHeight - y) / view.k;
    edgeContext.setTransform(1, 0, 0, 1, 0, 0);
    edgeContext.clearRect(0, 0, w, h);
    edgeContext.setTransform(view.k * ratio, 0, 0, view.k * ratio, x * ratio, y * ratio);
    // 控制每个路径批次的大小，避免一次描边数万段曲线。
    var strokes = new Map();
    function flush(batch, style) {
      edgeContext.strokeStyle = style.color;
      edgeContext.lineWidth = style.width;
      edgeContext.setLineDash(EDGE_PATTERNS[style.pattern]);
      edgeContext.stroke(batch.path);
      batch.path = new Path2D();
      batch.count = 0;
    }
    var edges = edgeIndex.query(left, top, right, bottom);
    edges.forEach(function (edge) {
      if (edge.route) {
        StageCustom.drawArrow(edgeContext, edge, edge.route.order === boards.index);
        return;
      }
      var style = edge.style;
      var batch = strokes.get(style);
      if (!batch) strokes.set(style, batch = { path: new Path2D(), count: 0 });
      var path = batch.path;
      path.moveTo(edge.x1, edge.y1);
      if (edge.bend) {
        path.bezierCurveTo(edge.x1, edge.y1 - edge.bend, edge.x2, edge.y2 + edge.bend, edge.x2, edge.y2);
      } else {
        if (edge.mid !== null) {
          path.lineTo(edge.x1, edge.mid);
          path.lineTo(edge.x2, edge.mid);
        }
        path.lineTo(edge.x2, edge.y2);
      }
      if (++batch.count === 256) flush(batch, style);
    });
    strokes.forEach(flush);
    if (largeGraph && view.k < OVERVIEW_SCALE) {
      edgeContext.setLineDash([]);
      var visible = cardIndex.query(left, top, right, bottom);
      if (visible !== graphCards) visible.sort(function (a, b) { return a.order - b.order; });
      visible.forEach(function (g) {
        var x = g.graphBounds[0], y = g.top;
        edgeContext.globalAlpha = state.picking && g.selected ? 1 : g.dimmed ? 0.22 : g.pending ? 0.28 : 1;
        edgeContext.fillStyle = g.scene ? '#2a1f16' : '#191d27';
        edgeContext.fillRect(x, y, NW, g.cardHeight);
        var picked = g.pickStatus === 'picked';
        edgeContext.strokeStyle = g.selected ? '#5b9cf8' : picked ? '#57cb9a' : g.scene ? '#6b4a2a' : '#2f3647';
        edgeContext.lineWidth = Math.max(1.4, (g.selected || picked ? 1.5 : 0.5) / view.k);
        edgeContext.strokeRect(x, y, NW, g.cardHeight);
        if (g.entry && view.k > 0.08) {
          edgeContext.beginPath();
          edgeContext.arc(x + NW / 2, y + g.cardHeight + ENTRY_MARKER_OFFSET, ENTRY_MARKER_RADIUS, 0, Math.PI * 2);
          edgeContext.strokeStyle = '#9aa9c0';
          edgeContext.stroke();
        }
      });
      edgeContext.globalAlpha = 1;
      return visible === graphCards && edges === graphEdges;
    }
    return false;
  }

  function overviewCard(e) {
    if (!largeGraph || state.view.k >= OVERVIEW_SCALE) return null;
    var r = graphwrap.getBoundingClientRect(), v = state.view;
    var x = (e.clientX - r.left - v.x) / v.k, y = (e.clientY - r.top - v.y) / v.k;
    var hit = null;
    cardIndex.query(x, y, x, y).forEach(function (card) {
      if (x <= card.graphBounds[0] + NW && y >= card.top && y <= card.top + card.cardHeight &&
          (!hit || hit.order < card.order)) hit = card;
    });
    return hit;
  }

  // 大图的箭头画在 Canvas 上。只对指针附近的曲线做命中检测，编号优先于穿过它的线。
  function canvasRoute(e) {
    if (!largeGraph || !state.custom || !graphEdges.length || e.target.closest('.node')) return null;
    var rect = graphwrap.getBoundingClientRect(), v = state.view;
    var x = (e.clientX - rect.left - v.x) / v.k, y = (e.clientY - rect.top - v.y) / v.k;
    var radius = Math.max(6, Math.min(20, 7 / v.k));
    var nearby = edgeIndex.query(x - radius, y - radius, x + radius, y + radius);
    if (!nearby.length) return null;
    for (var i = nearby.length - 1; i >= 0; --i) {
      var shape = nearby[i].shape;
      if (Math.abs(x - shape.label[0]) <= shape.size / 2 && Math.abs(y - shape.label[1]) <= 12) return nearby[i].route;
    }
    edgeContext.save();
    edgeContext.setTransform(1, 0, 0, 1, 0, 0);
    edgeContext.setLineDash([]);
    edgeContext.lineWidth = radius * 2;
    edgeContext.lineCap = 'round';
    var hit = null;
    for (var j = nearby.length - 1; j >= 0; --j) {
      var p = nearby[j].shape.points;
      var path = new Path2D();
      path.moveTo(p[0], p[1]);
      path.bezierCurveTo(p[2], p[3], p[4], p[5], p[6], p[7]);
      if (edgeContext.isPointInStroke(path, x, y)) { hit = nearby[j].route; break; }
    }
    edgeContext.restore();
    return hit;
  }

  function drawMovingEdges(width, height, view) {
    // 光栅包含视口外的一圈空间，平移或轻微缩放时可以复用已经绘制的线。
    var margin = 192;
    var ratio = Math.min(window.devicePixelRatio || 1, 2);
    var overview = largeGraph && view.k < OVERVIEW_SCALE;
    // 全图缩到每张卡只有几个像素时，连续滚轮操作复用整张底图。
    // 只有确实容纳了所有卡和边的图才可越过缓存边界平移，停下后按实际倍率重画。
    if (fullOverview && (fullOverview.width !== width || fullOverview.height !== height ||
        fullOverview.ratio !== ratio)) fullOverview = null;
    if (overview && fullOverview) {
      var zoom = view.k / fullOverview.k;
      if ((graphMoving && view.k < 0.05 && zoom <= 6) || Math.abs(zoom - 1) < 0.001) {
        if (edgeRaster !== fullOverview) {
          edgeContext.setTransform(1, 0, 0, 1, 0, 0);
          edgeContext.clearRect(0, 0, edgeCanvas.width, edgeCanvas.height);
          edgeContext.drawImage(fullOverview.image, 0, 0);
          edgeRaster = fullOverview;
        }
        transformRaster(view);
        return;
      }
    }
    if (fullOverview && edgeRaster === fullOverview && !fullOverview.image) {
      // 延迟到第一次离开全图时才复制，并限制高分屏的缓存占用。
      if (edgeCanvas.width * edgeCanvas.height <= 8 * 1024 * 1024) {
        var copy = document.createElement('canvas');
        copy.width = edgeCanvas.width;
        copy.height = edgeCanvas.height;
        copy.getContext('2d').drawImage(edgeCanvas, 0, 0);
        fullOverview.image = copy;
      } else fullOverview = null;
    }
    if (edgeRaster && edgeRaster.overview !== overview) edgeRaster = null;
    var scale = edgeRaster ? view.k / edgeRaster.k : 1;
    var x = edgeRaster ? view.x - (edgeRaster.x + margin) * scale : 0;
    var y = edgeRaster ? view.y - (edgeRaster.y + margin) * scale : 0;
    if (!edgeRaster || edgeRaster.width !== width || edgeRaster.height !== height || edgeRaster.ratio !== ratio ||
        scale < 0.8 || scale > 1.4 || (overview && !graphMoving && Math.abs(scale - 1) > 0.01) || x > 0 || y > 0 ||
        x + (width + margin * 2) * scale < width || y + (height + margin * 2) * scale < height) {
      var full = renderEdgeRaster(width, height, view, margin, ratio);
      edgeRaster = { overview: overview, x: view.x, y: view.y, k: view.k, width: width, height: height, ratio: ratio, margin: margin };
      if (full) fullOverview = edgeRaster;
    }
    transformRaster(view);
  }

  function transformRaster(view) {
    var scale = view.k / edgeRaster.k;
    var x = view.x - (edgeRaster.x + edgeRaster.margin) * scale;
    var y = view.y - (edgeRaster.y + edgeRaster.margin) * scale;
    edgeCanvas.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
  }

  function drawGraphFrame() {
    viewFrame = null;
    if (!graphCards.length) return;
    var view = state.view;
    var width = graphwrap.clientWidth;
    var height = graphwrap.clientHeight;
    var padding = 48;
    var left = (-view.x - padding) / view.k;
    var top = (-view.y - padding) / view.k;
    var right = (width - view.x + padding) / view.k;
    var bottom = (height - view.y + padding) / view.k;
    var transform = 'translate(' + view.x + ',' + view.y + ') scale(' + view.k + ')';
    if (root.getAttribute('transform') !== transform) root.setAttribute('transform', transform);
    var details = showCardDetails();
    root.classList.toggle('overview', !details);
    root.classList.toggle('moving', !largeGraph && graphMoving);
    edgeCanvas.hidden = !largeGraph && !graphMoving;
    function cull(index, items) {
      // 小图保留 SVG 的标题和交互，只切换进出视口的元素。
      var before = index.visible || items;
      var visible = index.query(left, top, right, bottom);
      if (before === visible) return;
      before.forEach(function (item) {
        if (intersects(item.graphBounds, left, top, right, bottom)) return;
        item.outside = true;
        item.element.toggleAttribute('data-outside', true);
        if (item.route) item.element.label.toggleAttribute('data-outside', true);
      });
      visible.forEach(function (item) {
        if (!item.outside) return;
        item.outside = false;
        item.element.toggleAttribute('data-outside', false);
        if (item.route) item.element.label.toggleAttribute('data-outside', false);
      });
      index.visible = visible;
    }
    if (largeGraph) {
      edgeCanvas.hidden = false;
      drawMovingEdges(width, height, view);
      var overview = view.k < OVERVIEW_SCALE;
      mountedCards.forEach(function (card) {
        if (overview || !intersects(card.graphBounds, left, top, right, bottom)) unmountCard(card);
      });
      if (!overview) cardIndex.query(left, top, right, bottom).forEach(function (card) {
        if (!card.element) mountCard(card);
        var g = card.element;
        if (details && g.loadDetails) {
          g.loadDetails();
          g.loadDetails = null;
        }
      });
      return;
    }
    cull(cardIndex, graphCards);
    cull(edgeIndex, graphEdges);
    if (graphMoving) drawMovingEdges(width, height, view);
  }

  function scheduleGraphFrame() {
    if (viewFrame === null) viewFrame = requestAnimationFrame(drawGraphFrame);
  }

  function markGraphMotion() {
    if (state.custom && !largeGraph) return;
    if (!edgeContext || typeof Path2D !== 'function') return;
    graphMoving = true;
    clearTimeout(graphMotionTimer);
    graphMotionTimer = setTimeout(function () {
      graphMoving = false;
      scheduleGraphFrame();
    }, 160);
  }

  function applyView(moving, persist) {
    if (moving && state.custom) state.view.auto = false;
    if (state.picking) {
      state.picking.width = graphwrap.clientWidth;
      state.picking.height = graphwrap.clientHeight;
    }
    minViewScale = Math.min(minViewScale, state.view.k);
    if (moving) markGraphMotion();
    scheduleGraphFrame();
    if (persist !== false) saveView();
  }

  var _viewTimer = null;

  function viewKey() {
    return 'stage.view.' + (state.gameId || 'x') +
      (state.layoutMode === 'default' ? '' : '.' + state.layoutMode);
  }

  function viewEndpoint() {
    return '/api/view' + (state.layoutMode === 'default' ? '' : '?layout=' + state.layoutMode);
  }

  function currentView() {
    return { x: state.view.x, y: state.view.y, k: state.view.k,
      layout: layoutStorageId(), layoutVersion: state.layoutVersion };
  }

  function saveView() {
    if (state.custom || state.picking) return;
    clearTimeout(_viewTimer);
    if (cancelLayout) return;
    var key = viewKey(), endpoint = viewEndpoint();
    var view = currentView();
    _viewTimer = setTimeout(function () {
      if (viewKey() !== key) return;
      try { localStorage.setItem(key, JSON.stringify(view)); } catch (e) {}
      // 服务端也存一份：Electron 每次启动端口都不同，localStorage 是按 origin 分的，
      // 只靠本地存储，重启后位置就丢了。
      fetch(endpoint, {
        method: 'POST', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId: state.gameId, view: view }),
      }).catch(function () {});
    }, 400);
  }

  function loadView() {
    try {
      var v = JSON.parse(localStorage.getItem(viewKey()) || 'null');
      if (validView(v)) return v;
    } catch (e) {}
    return null;
  }

  function validView(v) {
    return v && v.layout === layoutStorageId() && v.layoutVersion === state.layoutVersion &&
      Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.k) && v.k > 0;
  }

  // 只恢复当前布局版本的视角，旧版或缺失版本时保持适应窗口。
  function restoreView() {
    clearTimeout(_viewTimer);
    if (!state.vis.length) {
      fit();
      return;
    }
    var key = viewKey(), version = state.layoutVersion;
    var v = loadView();
    if (v) {
      state.view = v;
      applyView();
      return;
    }
    fit(false);
    var fitted = Object.assign({}, state.view);
    fetch(viewEndpoint())
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var sv = j && j.view;
        var v = state.view;
        if (state.custom || state.picking || viewKey() !== key || state.layoutVersion !== version || !state.vis.length ||
            v.x !== fitted.x || v.y !== fitted.y || v.k !== fitted.k) return;
        if (validView(sv)) {
          state.view = sv;
          applyView();
        } else if (state.gameId) {
          saveView();
        }
      })
      .catch(function () {});
  }

  function fit(persist) {
    if (state.custom) state.view.auto = true;
    if (!state.vis.length) {
      root.setAttribute('transform', 'translate(0,0) scale(1)');
      edgeCanvas.hidden = true;
      return;
    }
    var xs = state.vis.map(sx), ys = state.vis.map(sy);
    var minX = Math.min.apply(null, xs) - NW, maxX = Math.max.apply(null, xs) + NW;
    var minY = Math.min.apply(null, ys) - NH, maxY = Math.max.apply(null, ys) + NH;
    if (state.custom) graphEdges.forEach(function (edge) {
      minX = Math.min(minX, edge.graphBounds[0] - 20);
      minY = Math.min(minY, edge.graphBounds[1] - 20);
      maxX = Math.max(maxX, edge.graphBounds[2] + 20);
      maxY = Math.max(maxY, edge.graphBounds[3] + 20);
    });
    var w = $('#graphwrap').clientWidth, h = $('#graphwrap').clientHeight;
    var k = Math.min(w / (maxX - minX), h / (maxY - minY), 1.4);
    state.view.k = k;
    state.view.x = w / 2 - ((minX + maxX) / 2) * k;
    state.view.y = h / 2 - ((minY + maxY) / 2) * k;
    applyView(false, persist);
  }

  function centerOn(n) {
    if (state.custom) state.view.auto = false;
    var w = $('#graphwrap').clientWidth, h = $('#graphwrap').clientHeight;
    state.view.x = w / 2 - sx(n) * state.view.k;
    state.view.y = h / 2 - sy(n) * state.view.k;
    applyView();
  }

  // 拖拽 / 缩放
  (function () {
    var drag = null;
    var wrap = graphwrap;
    wrap.addEventListener('mousemove', function (e) {
      if (!drag && largeGraph && state.custom && graphEdges.length) {
        wrap.classList.toggle('over-route', !e.ctrlKey && !overviewCard(e) && !!canvasRoute(e));
      }
    });
    wrap.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      var hit = overviewCard(e);
      if (hit && !e.ctrlKey && !state.picking) {
        startNodeDrag(hit, e, true);
        return;
      }
      document.body.classList.add('graph-dragging');
      if (e.ctrlKey) {
        e.preventDefault();
        var card = e.target.closest('.node');
        drag = { x: e.clientX, y: e.clientY, selection: state.picking ? new Set() : new Set(state.selectedCards),
          cardId: hit ? hit.id : card && card.dataset.id, boxed: false };
        wrap.classList.add('selecting');
        return;
      }
      drag = { x: e.clientX, y: e.clientY, vx: state.view.x, vy: state.view.y, panned: false, hit: hit,
        route: canvasRoute(e) };
      wrap.classList.add('drag');
    });

    function updateBox(e) {
      if (!drag.boxed && !dragThresholdReached(e)) return;
      drag.boxed = true;
      var r = wrap.getBoundingClientRect();
      var fromX = drag.x - r.left, fromY = drag.y - r.top;
      var toX = Math.max(0, Math.min(wrap.clientWidth, e.clientX - r.left));
      var toY = Math.max(0, Math.min(wrap.clientHeight, e.clientY - r.top));
      var left = Math.min(fromX, toX), top = Math.min(fromY, toY);
      var right = Math.max(fromX, toX), bottom = Math.max(fromY, toY);
      selectionBox.style.left = left + 'px';
      selectionBox.style.top = top + 'px';
      selectionBox.style.width = (right - left) + 'px';
      selectionBox.style.height = (bottom - top) + 'px';
      selectionBox.hidden = false;

      var view = state.view;
      var selected = new Set(drag.selection);
      var x1 = (left - view.x) / view.k, y1 = (top - view.y) / view.k;
      var x2 = (right - view.x) / view.k, y2 = (bottom - view.y) / view.k;
      if (cardIndex) cardIndex.query(x1, y1, x2, y2).forEach(function (card) {
        if (card.graphBounds[0] + NW >= x1 && card.top <= y2 && card.top + card.cardHeight >= y1) selected.add(card.id);
      });
      setSelectedCards(selected);
    }

    function dragThresholdReached(e) {
      return Math.max(Math.abs(e.clientX - drag.x), Math.abs(e.clientY - drag.y)) >= DRAG_THRESHOLD;
    }

    window.addEventListener('mousemove', function (e) {
      if (!drag) return;
      if (!(e.buttons & 1)) return endDrag();
      if (drag.selection) {
        updateBox(e);
        return;
      }
      if (!drag.panned && !dragThresholdReached(e)) return;
      drag.panned = true;
      state.view.x = drag.vx + (e.clientX - drag.x);
      state.view.y = drag.vy + (e.clientY - drag.y);
      applyView(true);
    });
    function endDrag() {
      drag = null;
      document.body.classList.remove('graph-dragging');
      wrap.classList.remove('drag', 'selecting');
      selectionBox.hidden = true;
    }

    function restorePreviewSelection() {
      setSelectedCards(new Set(state.sel ? [state.repOf[state.sel] || state.sel] : []));
    }
    window.addEventListener('mouseup', function (e) {
      if (!drag || e.button !== 0) return;
      if (drag.selection) {
        updateBox(e);
        if (state.picking) {
          if (drag.boxed) boards.pickNodes(Array.from(state.selectedCards, locationId), 'add');
          else if (drag.cardId) boards.pickNodes([locationId(drag.cardId)]);
          restorePreviewSelection();
        } else if (!drag.boxed && drag.cardId) {
          if (!drag.selection.delete(drag.cardId)) drag.selection.add(drag.cardId);
          setSelectedCards(drag.selection);
        }
      }
      if (drag.selection || drag.panned) {
        // 鼠标释放后浏览器仍会派发 click，避免打开刚多选或拖动过的节点。
        suppressCardClick = true;
        setTimeout(function () { suppressCardClick = false; }, 0);
      } else if (state.picking) {
        if (drag.hit && !dragThresholdReached(e)) boards.pickNodes([locationId(drag.hit.id)]);
      } else if (drag.route && !dragThresholdReached(e) && wrap.contains(e.target)) {
        boards.start(drag.route.order);
      } else if (!drag.panned && !dragThresholdReached(e) && !e.ctrlKey &&
                 wrap.contains(e.target) && !e.target.closest('.node,.route-arrow,.route-label')) {
        setSelectedCards(new Set());
      }
      endDrag();
    });
    window.addEventListener('blur', function () {
      if (drag && drag.selection) {
        if (state.picking) restorePreviewSelection();
        else setSelectedCards(drag.selection);
      }
      endDrag();
    });
    wrap.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = wrap.getBoundingClientRect();
      var mx = e.clientX - r.left, my = e.clientY - r.top;
      var k2 = Math.max(minViewScale, Math.min(3, state.view.k * (e.deltaY < 0 ? 1.12 : 0.89)));
      state.view.x = mx - (mx - state.view.x) * (k2 / state.view.k);
      state.view.y = my - (my - state.view.y) * (k2 / state.view.k);
      state.view.k = k2;
      applyView(true);
    }, { passive: false });
  })();
  new ResizeObserver(function () {
    if (state.picking && state.picking.width) {
      state.view.x += (graphwrap.clientWidth - state.picking.width) / 2;
      state.view.y += (graphwrap.clientHeight - state.picking.height) / 2;
      applyView(false, false);
    } else if (state.custom && state.view.auto && graphwrap.clientWidth && graphwrap.clientHeight) fit(false);
    else scheduleGraphFrame();
  }).observe(graphwrap);

  // ------------------------------------------------------------ 选择
  function setSelectedCards(cards) {
    function toggle(id, selected) {
      var card = cardById.get(id);
      if (!card) return;
      card.selected = selected;
      if (card.element) card.element.classList.toggle('sel', selected);
    }
    state.selectedCards.forEach(function (id) { if (!cards.has(id)) toggle(id, false); });
    cards.forEach(function (id) { if (!state.selectedCards.has(id)) toggle(id, true); });
    state.selectedCards = cards;
    boards.selection();
    invalidateOverview();
  }

  // 同一棵树的各张卡按相同顺序保存位置，选中任意层时同步整棵树。
  function syncLocation(id) {
    var rep = state.repOf[id], group = state.groups[rep];
    if (!group) return;
    var index = group.ids.indexOf(id);
    var root = state.byId[rep];
    function update(g) {
      g.sel = g.ids[index];
      if (g.picker) g.picker.value = g.sel;
      if (state.picking) markSource([g.sel]);
    }
    if (!root.source.hasChoices) return update(group);
    Object.keys(state.groups).forEach(function (key) {
      if (state.byId[key].unit === root.unit) update(state.groups[key]);
    });
  }

  function locateSource(id) {
    if (!state.picking || !state.byId[id]) return;
    syncLocation(id);
    state.view.k = Math.max(1, state.view.k);
    centerOn(state.byId[id]);
  }

  // id 可以是「合并卡里选中的那一处」（hidden 节点）：面板/回放用它，
  // 高亮和镜头落到它的代表卡上。
  function select(id, mode) {
    var fromList = mode === 'playlist';
    var n = state.byId[id];
    if (!n) {
      state.sel = id;
      $('#ptitle').textContent = '没有选中节点';
      $('#psub').textContent = '点击左侧任意节点开始';
      return;
    }
    if (!fromList && state.custom) {
      if (boards.append(id)) return;
      boards.stop();
    }
    var repId = n.rep || n.id;
    syncLocation(id);
    state.sel = id;
    ensurePlayer();
    setPreviewPaused(false);
    $('#pl').style.display = 'none';
    setSelectedCards(new Set([repId]));

    $('#panel').classList.remove('hide');
    fitPreview($(".playerbox"));
    $('#ptitle').textContent = n.title || n.id;
    var s = n.source || {};
    var group = state.groups[repId];
    $('#psub').textContent = n.id + ' · ' +
      (s.map ? '地图 ' + s.map + (s.mapName ? ' ' + s.mapName : '') + ' · 事件 ' + s.event +
        ' (' + (s.evx | 0) + ',' + (s.evy | 0) + ') · 第 ' + ((s.page | 0) + 1) + ' 页' : '公共事件') +
      ' · ' + n.lines.length + ' 句' + (n.ce && n.ce.length ? ' · 调用 ' + n.ce.join('、') : '') +
      (group ? ' · 同一场景 ' + group.ids.length + ' 处' : '');

    renderText(n);
    if (state.picking) boards.sourcePreview(id);
    // 先把节点塞给预览引擎，再挪镜头：centerOn 会触发整张 SVG 重排，
    // 同步做会把引擎发回来的第一句消息拖后几百毫秒。
    goTo(n.id, state.conditionPreview(), mode === 'preview');
    setTimeout(function () {
      if (state.sel !== id || state.byId[id] !== n) return;
      // 连播时尽量保持画布稳定。只有当前卡片离开视口时才跟随。
      if (fromList) {
        if (state.view.auto) return;
        var x = sx(n) * state.view.k + state.view.x, y = sy(n) * state.view.k + state.view.y;
        var dx = NW * state.view.k / 2, dy = nh(n) * state.view.k / 2;
        if (x >= dx && x <= graphwrap.clientWidth - dx && y >= dy && y <= graphwrap.clientHeight - dy) return;
      }
      if (state.picking) state.view.k = Math.max(1, state.view.k);
      centerOn(n);
    }, 0);
    if (!state.picking) history.replaceState(null, '', '#' + (state.custom ? 'board=' + encodeURIComponent(state.custom.id) + '&' : '') +
      'node=' + encodeURIComponent(id));
  }

  function addBranchTitle(parent, choice) {
    var title = document.createElement('div');
    title.className = 'block-label branch-title' + (choice ? ' choice-title' : '');
    title.textContent = choice ? '玩家选择' : '条件判断';
    parent.appendChild(title);
  }

  var conditionWrites = Promise.resolve();

  function conditionControls(n, groups) {
    var settings = state.graph.conditions || (state.graph.conditions = {});
    var saved = settings[n.id] || (settings[n.id] = {});

    function assignRules(rules, item, selected) {
      item.rows.forEach(function (r) {
        Object.keys(r.block.tests).forEach(function (key) { rules[key] = false; });
      });
      if (selected) Object.assign(rules, selected.tests);
    }

    function save(item, index, enabled, auto) {
      item.auto = !!auto;
      item.enabled = enabled;
      item.index = index;
      item.refresh();
      // 仅更新尚未执行的判断，不重启解释器或跳转对白。
      if (activeRules) {
        if (auto) {
          item.rows.forEach(function (row) {
            Object.keys(row.block.tests).forEach(function (key) { delete activeRules[key]; });
          });
        } else assignRules(activeRules, item, enabled && item.rows[index].block);
        rulesChanged = true;
      }
      if (auto) delete saved[item.id];
      else saved[item.id] = { index: index, enabled: enabled };
      var body = JSON.stringify({ gameId: state.gameId, node: n.id, key: String(item.id),
        index: index, enabled: enabled, reset: !!auto });
      conditionWrites = conditionWrites.then(function () {
        return fetch('/api/condition', { method: 'POST', body: body, keepalive: true })
          .then(function (response) { return response.json(); })
          .then(function (result) { if (!result.ok) throw new Error(); });
      }).catch(function () { toast('条件设置保存失败'); });
    }

    // 进入指定分支时只临时覆盖到达它的路径，不改写已保存的单选项。
    var activeRules, rulesChanged = false;
    function preview(row, line) {
      if (!groups.size) return;
      var rules = {};
      groups.forEach(function (g) {
        if (!g.auto) assignRules(rules, g, g.enabled && g.rows[g.index].block);
      });
      if (line != null) {
        for (var block of n.lines[line].blocks) {
          if (!block.tests) continue;
          assignRules(rules, groups.get(block.structure), block);
          if (row && row.block === block) break;
        }
      }
      // 同一路径点对白时保留解释器持有的规则对象和逐句检查点。
      var reuse = !row && line != null && !rulesChanged && activeRules &&
        Object.keys(activeRules).length === Object.keys(rules).length &&
        Object.keys(rules).every(function (key) { return activeRules[key] === rules[key]; });
      if (!reuse) activeRules = rules;
      rulesChanged = false;
      return { rules: activeRules, reuse: reuse, line: row ? 0 : line, enterKey: row && Object.keys(row.block.tests)[0] };
    }

    function enter(row) {
      if (previewPaused) setPreviewPaused(false);
      goTo(n.id, preview(row, row.line));
    }

    groups.forEach(function (item, id) {
      var title = item.title, rows = item.rows, count = rows.length;
      item.id = id;
      var pref = saved[id] || {};
      item.auto = n.source.commonId && n.source.needsMap && !saved[id];
      var required = rows.some(function (r) { return r.block.required; });
      item.enabled = required || pref.enabled !== false;
      item.index = Number.isInteger(pref.index) && pref.index >= 0 && pref.index < count ? pref.index : 0;
      title.classList.add('condition-title');
      var tools = document.createElement('span');
      tools.className = 'condition-tools';
      tools.innerHTML = '<button type="button">进入</button><button type="button">切换</button><button type="button">关闭</button><span></span>';
      title.appendChild(tools);
      var start = tools.children[0], cycle = tools.children[1], toggle = tools.children[2], counter = tools.children[3];
      if (n.source.commonId && n.source.needsMap) {
        var reset = document.createElement('button');
        reset.type = 'button';
        reset.textContent = '恢复自动';
        reset.onclick = function () { save(item, item.index, true, true); };
        tools.appendChild(reset);
      }
      start.onclick = function () { enter(rows[item.index]); };
      toggle.disabled = required;
      if (toggle.disabled) toggle.title = '必须有一个条件生效';
      cycle.onclick = function () {
        var next = (item.index + 1) % count;
        save(item, next, true);
      };
      toggle.onclick = function () {
        save(item, item.index, !item.enabled);
      };
      rows.forEach(function (row, index) {
        var group = row.element, heading = group.firstElementChild;
        var fold = document.createElement('button');
        fold.className = 'condition-fold';
        fold.textContent = heading.textContent;
        fold.setAttribute('aria-expanded', 'true');
        heading.classList.add('condition-header');
        heading.replaceChildren(fold);
        var label = document.createElement('label');
        label.className = 'condition-radio';
        var radio = row.radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'condition-' + id;
        radio.setAttribute('aria-label', row.block.label);
        radio.onchange = function () { save(item, index, true); };
        label.append(radio, (index + 1) + '/' + count);
        var actions = document.createElement('span');
        actions.className = 'condition-tools';
        var jump = document.createElement('button');
        jump.type = 'button';
        jump.textContent = '进入';
        jump.onclick = function () { enter(row); };
        actions.append(jump, label);
        heading.appendChild(actions);
        var body = document.createElement('div');
        body.className = 'condition-body';
        var inner = document.createElement('div');
        while (heading.nextSibling) inner.appendChild(heading.nextSibling);
        body.appendChild(inner);
        group.appendChild(body);
        fold.onclick = function () {
          var closed = body.classList.toggle('collapsed');
          inner.inert = closed;
          fold.setAttribute('aria-expanded', String(!closed));
        };
      });
      item.refresh = function () {
        if (reset) reset.hidden = item.auto;
        title.classList.toggle('condition-off', !item.enabled);
        counter.textContent = item.auto ? '引擎判断' : (item.index + 1) + '/' + count;
        start.disabled = !item.enabled;
        toggle.textContent = item.enabled ? '关闭' : '启用';
        rows.forEach(function (r, i) {
          r.radio.checked = !item.auto && i === item.index;
          r.element.inert = !item.enabled;
          r.element.classList.toggle('condition-off', !item.enabled);
        });
      };
      item.refresh();
    });
    return preview;
  }

  function renderLines(box, n) {
    var groups = new Map();
    var stack = [];
    n.lines.forEach(function (ln, i) {
      var blocks = ln.blocks || [];
      var shared = 0;
      while (shared < stack.length && shared < blocks.length && stack[shared].id === blocks[shared].id) shared++;
      stack.length = shared;
      var parent = shared ? stack[shared - 1].element : box;
      for (var level = shared; level < blocks.length; level++) {
        var group = document.createElement('section');
        group.className = 'dialogue-block';
        var structure = blocks[level].structure;
        var choice = blocks[level].label.startsWith('选项：');
        if (structure != null) {
          group.dataset.structure = structure;
          var sibling = parent.lastElementChild;
          if (sibling && sibling.dataset.structure === String(structure)) group.classList.add('connected');
          else if (!parent.classList.contains('range-group')) addBranchTitle(parent, choice);
        }
        // 负编号是互斥区间的公共标题，不增加条件层级。
        if (blocks[level].id < 0) group.classList.add('range-group');
        var heading = document.createElement('div');
        heading.className = 'block-label';
        heading.textContent = blocks[level].label;
        if (choice) {
          group.classList.add('choice-block');
          heading.textContent = '◆ ' + blocks[level].label;
        }
        if (blocks[level].tests) {
          if (!groups.has(structure)) {
            var title = parent.classList.contains('range-group') ? parent.firstElementChild : parent.lastElementChild;
            groups.set(structure, { title: title, rows: [] });
          }
          groups.get(structure).rows.push({ element: group, line: i, block: blocks[level] });
        }
        group.appendChild(heading);
        parent.appendChild(group);
        stack.push({ id: blocks[level].id, element: group });
        parent = group;
      }
      var d = document.createElement('div');
      d.className = 'lb';
      d.dataset.i = i;
      var html = '';
      if (ln.c && ln.c.length) html += '<span class="cm">' + esc(ln.c.join('\n')) + '</span>';
      var text = esc((ln.t || []).join('\n') || '（旁白）');
      html += state.picking ? '<span class="source-dialogue">' + text + '</span>' : text;
      d.innerHTML = html;
      d.onclick = function () {
        if (previewPaused) return;
        if (blocks.some(function (b) { return b.tests; })) {
          var preview = state.conditionPreview(null, i);
          var w = $('#player').contentWindow;
          var current = w && w.stageState && w.stageState();
          if (!current || current.node !== n.id || (current.mode !== 'state' && !preview.reuse)) {
            goTo(n.id, preview);
            return;
          }
        }
        jumpLine(i);
      };
      parent.appendChild(d);
    });
    state.conditionPreview = conditionControls(n, groups);
  }

  function renderText(n) {
    var box = $('#text');
    box.innerHTML = '';
    box.scrollTop = 0;
    renderLines(box, n);
    var options = state.edges.filter(function (e) { return e.kind === 'branch' && e.from === n.id; });
    if (options.length) {
      addBranchTitle(box, true);
    } else {
      var end = document.createElement('div');
      end.className = 'lb end';
      end.dataset.i = n.lines.length;
      end.textContent = state.custom && (n.source || {}).choice ? '（本节点结束，跳过跨节点选项）' : '（本节点结束）';
      end.onclick = function () {
        if (boards.index >= 0 && !previewPaused) boards.advance();
        else jumpLine(n.lines.length);
      };
      box.appendChild(end);
    }
    options.forEach(function (edge, index) {
      if (!state.byId[edge.to]) return;
      var group = document.createElement('section');
      group.className = index ? 'choice-block connected' : 'choice-block';
      var option = document.createElement('button');
      option.className = 'choice-link';
      option.textContent = '◆ 选项 ' + edge.label + ' → ' + edge.to;
      option.onclick = function () { select(edge.to); };
      group.appendChild(option);
      box.appendChild(group);
    });
    highlight(0);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c];
    });
  }

  function highlight(i) {
    state.curLine = i;
    var current;
    document.querySelectorAll('#text .lb[data-i]').forEach(function (d) {
      d.classList.toggle('on', +d.dataset.i === i);
      if (+d.dataset.i === i) current = d;
    });
    if (current && boards.index >= 0) current.scrollIntoView({ block: 'nearest' });
  }

  // ------------------------------------------------------------ iframe 通信
  function ensurePlayer() {
    var f = $('#player');
    if (state.gameId && f.dataset.gid !== state.gameId) {
      state.booted = false;
      pending = null;
      f.dataset.gid = state.gameId;
      sizePreview(f, state.graph && state.graph.game);
      f.src = '/game/__stage.html?g=' + encodeURIComponent(state.gameId);
      $('#pl').style.display = 'flex';
      $('#pl').textContent = '引擎启动中…';
    }
  }

  function goTo(id, preview, autoplay) {
    var f = $('#player');
    clearTimeout(endNotice);
    var request = Object.assign({}, preview, {
      requestId: ++previewRequest, independent: !!state.custom,
      playlist: boards.index >= 0, nextId: boards.nextId
    });
    previewPlaying = !!autoplay;
    if (state.booted && f.contentWindow && f.contentWindow.stageGo) {
      if (!request.playlist) {
        $('#pl').style.display = 'flex';
        $('#pl').textContent = '加载中…';
      }
      f.contentWindow.stageGo(id, request.playlist || !!autoplay, request);
    } else {
      pending = { id: id, preview: preview, autoplay: autoplay };
      if (state.picking) {
        $('#pl').textContent = '引擎启动中…';
        $('#pl').style.display = 'flex';
      }
    }
    syncPreviewControls();
  }

  var pending = null;
  var previewRequest = 0, endNotice;
  var previewPaused = false, previewPlaying = false;

  function endPlaylist() {
    var w = $('#player').contentWindow;
    if (state.booted && w && w.stageEndPlaylist) w.stageEndPlaylist();
    previewPlaying = false;
    syncPreviewControls();
  }

  function syncPreviewControls() {
    var queued = boards.index >= 0;
    var playing = queued || previewPlaying;
    $('#play').classList.toggle('on', playing);
    $('#play').textContent = playing ? '停止' : '播放';
    $('#play').disabled = !queued && ((!state.booted && !pending) || (previewPaused && !playing));
    $('#pause').textContent = previewPaused ? '继续' : '暂停';
    $('#pause').disabled = !queued && !state.booted;
    $('#prev').disabled = previewPaused;
    $('#next').disabled = previewPaused;
  }

  function setPreviewPaused(paused) {
    previewPaused = paused;
    var frame = $('#player');
    frame.inert = paused;
    var w = frame.contentWindow;
    if (state.booted && w && w.stagePause) w.stagePause(paused);
    syncPreviewControls();
    boards.pause(paused);
  }

  function jumpLine(i) {
    if (previewPaused) return;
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

  const missingCharacters = new Set();
  let characterToastTimer;
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.type !== 'stage') return;
    if (d.kind === 'booted') {
      var frame = [$('#player'), $('#gplayer')].find(function (f) { return f.contentWindow === e.source; });
      if (frame) sizePreview(frame, e.source.Graphics);
    }
    // 后台生成引擎也在 postMessage；只认预览引擎的，否则它会替预览引擎
    // 报 booted/ready，把节点显示搅乱
    var pf = document.getElementById('player');
    if (pf && e.source && e.source !== pf.contentWindow) return;
    if (d.kind !== 'booted' && d.requestId != null && d.requestId !== previewRequest) return;
    if (d.kind === 'choice') {
      if (state.custom) return;
      if (state.sel === d.node && state.edges.some(function (edge) {
        return edge.kind === 'branch' && edge.from === d.node && edge.to === d.target;
      })) select(d.target);
      return;
    }
    if (d.kind === 'missingCharacter') {
      missingCharacters.add(d.name + '.png');
      clearTimeout(characterToastTimer);
      characterToastTimer = setTimeout(function () {
        toast('缺少行走图：' + Array.from(missingCharacters).join('、'));
        missingCharacters.clear();
      }, 150);
      return;
    }
    if (d.kind === 'booted') {
      state.booted = true;
      setPreviewPaused(previewPaused);
      $('#pl').style.display = 'flex';
      $('#pl').textContent = pending ? '载入节点…' : '选择一个节点';
      if (pending) { goTo(pending.id, pending.preview, pending.autoplay); pending = null; }
      return;
    }
    if (d.kind === 'ready') {
      if (d.fallback) toast('公共事件指令 ' + d.fallback + ' 执行失败，已切换为静态预览');
      $('#pl').style.display = 'none';
      // 报 ready 的时候引擎已经停在某一句话上了，别把高亮打回第 0 行
      highlight(typeof d.line === 'number' ? d.line : 0);
      if (d.missingPictures && d.missingPictures.length) {
        toast('缺少图片：' + d.missingPictures.join('、'));
      }
      return;
    }
    if (d.kind === 'retryFirstLine') {
      toast('当前条件下没有对白，已按首句条件重新预览');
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
      if (boards.advance()) return;
      previewPlaying = false;
      syncPreviewControls();
      // 停在最后一句下面的「本节点结束」占位块上
      highlight(typeof d.line === 'number' ? d.line : (state.curLine || 0));
      $('#pl').style.display = 'flex';
      $('#pl').textContent = '（本节点结束）';
      endNotice = setTimeout(function () {
        if (state.sel) $('#pl').style.display = 'none';
      }, 900);
      return;
    }
    if (d.kind === 'line') {
      highlight(d.line || 0);
      return;
    }
    if (d.kind === 'play') {
      // 列表换项时引擎会短暂停播，两个控制区都按整张列表的状态显示。
      previewPlaying = boards.index < 0 && !!d.playing;
      syncPreviewControls();
      return;
    }
    if (d.kind === 'error') {
      boards.stop('播放中断 · ' + (state.sel || ''));
      previewPlaying = false;
      syncPreviewControls();
      $('#pl').style.display = 'none';
      $('#psub').textContent = '无法预览：' + (d.error || '未知');
    }
  });

  // ------------------------------------------------------------ 过滤 / 搜索
  function buildSearchIndex(nodes, edges) {
    // 共享对白按文本编号。长事件往往有数百个选项节点复用完全相同的台词。
    var lines = [], lineIds = new Map(), pooled = new WeakMap();
    var bodies = [], bodyIds = new Map(), branches = new Set();
    function lineId(line) {
      var id = pooled.get(line);
      if (id !== undefined) return id;
      var text = (line.t || []).join('').toLowerCase();
      if (!lineIds.has(text)) lineIds.set(text, lines.push(text) - 1);
      id = lineIds.get(text);
      pooled.set(line, id);
      return id;
    }
    var rows = nodes.map(function (node) {
      var ids = (node.lines || []).map(lineId), key = ids.join(',');
      if (!bodyIds.has(key)) {
        var text = ids.map(function (id) { return lines[id]; }).join(' ');
        bodyIds.set(key, bodies.push(text) - 1);
      }
      return { node: node, id: node.id.toLowerCase(), title: (node.title || '').toLowerCase(), body: bodyIds.get(key) };
    });
    edges.forEach(function (e) {
      if (e.kind === 'branch' || e.kind === 'switch') branches.add(e.from);
    });
    return { rows: rows, bodies: bodies, branches: branches };
  }

  function searchNodes(index, q) {
    if (index.query === q) return index.result;
    var ids = new Set(), byId, byText;
    var inBody = q && index.bodies.map(function (text) { return text.includes(q); });
    var spans = q.includes(' ');
    if (q) index.rows.forEach(function (row) {
      var prefix = row.id.startsWith(q);
      var text = inBody[row.body] || row.title.includes(q) ||
        (spans && (row.title + ' ' + index.bodies[row.body].slice(0, q.length)).includes(q));
      if (prefix && !byId) byId = row.node;
      if (text && !byText) byText = row.node;
      if (prefix || text) ids.add(row.node.rep || row.node.id);
    });
    index.query = q;
    index.result = { ids: ids, first: q ? byId || byText : index.rows[0] && index.rows[0].node };
    return index.result;
  }

  function applyFilter() {
    if (!state.search) return;
    var q = state.query.toLowerCase();
    var matches = state.picking ? state.picking.matches : searchNodes(state.search, q).ids;
    graphCards.forEach(function (card) {
      var dim = state.picking ? !!matches && !matches.has(card.id) :
        (state.filter === 'scene' && !card.scene) ||
        (state.filter === 'branch' && !state.search.branches.has(card.id)) || (!!q && !matches.has(card.id));
      if (card.dimmed === dim) return;
      card.dimmed = dim;
      if (card.element) card.element.classList.toggle('dim', dim);
    });
    invalidateOverview();
  }

  // ------------------------------------------------------------ 按钮
  ['all', 'scene', 'branch'].forEach(function (filter) {
    $('#f-' + filter).onclick = function () {
      if (state.picking) return boards.filterSource(filter);
      state.filter = filter;
      tabs();
    };
  });
  function tabs() {
    ['all', 'scene', 'branch'].forEach(function (k) {
      $('#f-' + k).classList.toggle('on', state.filter === k);
    });
    applyFilter();
  }

  $('#fit').onclick = function () { fit(); saveView(); };
  $('#layout-mode').onchange = function (e) {
    var mode = e.target.value;
    if (mode === state.layoutMode) return;
    try {
      if (!cancelLayout) localStorage.setItem(viewKey(), JSON.stringify(currentView()));
      localStorage.setItem(LAYOUT_MODE_KEY, mode);
    } catch (e) {}
    state.layoutMode = mode;
    rebuildLayout();
  };
  $('#resetpos').onclick = function () {
    saveMoved(true);
    rebuildLayout(true);
  };
  $('#q').oninput = function (e) { state.query = e.target.value.trim(); applyFilter(); };
  $('#q').onkeydown = function (e) {
    if (e.key !== 'Enter' || !state.search) return;
    var hit = searchNodes(state.search, state.query.toLowerCase()).first;
    if (hit) select(hit.id);
  };

  $('#next').onclick = function () { var f = $('#player'); if (f.contentWindow && f.contentWindow.stageNext) f.contentWindow.stageNext(); };
  $('#prev').onclick = function () { var f = $('#player'); if (f.contentWindow && f.contentWindow.stagePrev) f.contentWindow.stagePrev(); };
  $('#play').onclick = function () {
    if (boards.index >= 0) return boards.stopPlayback();
    if (pending) {
      previewPlaying = pending.autoplay = !previewPlaying;
      syncPreviewControls();
      return;
    }
    var f = $('#player');
    if (!f.contentWindow || !f.contentWindow.stagePlay) return;
    previewPlaying = !previewPlaying;
    syncPreviewControls();
    f.contentWindow.stagePlay(previewPlaying);
  };
  $('#pause').onclick = function () { setPreviewPaused(!previewPaused); };
  function closePreview() {
    boards.stop();
    ++previewRequest;
    clearTimeout(endNotice);
    previewPlaying = false;
    pending = null;
    setPreviewPaused(true);
    $('#panel').classList.add('hide');
    setSelectedCards(new Set());
    state.sel = null;
    if (state.picking) boards.sourcePreview(null);
    if (state.custom) history.replaceState(null, '', '#board=' + encodeURIComponent(state.custom.id));
  }
  $('#close').onclick = closePreview;

  var grip = $('#panel-grip');
  var panel = $('#panel');
  var dragOffset = 0;
  function resizePanel(width) {
    panel.style.setProperty('--panel-width', Math.min(innerWidth * 0.8, Math.max(320, width)) + 'px');
  }
  grip.onpointerdown = function (e) {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    dragOffset = e.clientX - panel.getBoundingClientRect().left;
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
  };
  grip.onpointermove = function (e) {
    if (grip.hasPointerCapture(e.pointerId)) resizePanel(innerWidth - e.clientX + dragOffset);
  };
  grip.onlostpointercapture = function () {
    document.body.classList.remove('resizing');
  };
  grip.onkeydown = function (e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    resizePanel(panel.offsetWidth + (e.key === 'ArrowLeft' ? 16 : -16));
  };

  // 引擎按原始分辨率绘制，外层只缩放整个 iframe。
  function sizePreview(frame, game) {
    var box = frame.parentElement;
    var width = Number(game && game.width) || 816;
    var height = Number(game && game.height) || 624;
    box.style.setProperty('--game-w', width + 'px');
    box.style.setProperty('--game-h', height + 'px');
    box.style.setProperty('--ratio', width / height);
    fitPreview(box);
  }

  function fitPreview(box) {
    var frame = box.querySelector('iframe');
    var rect = box.getBoundingClientRect();
    if (!rect.width || !rect.height || !frame.offsetWidth || !frame.offsetHeight) return;
    var scale = Math.min(rect.width / frame.offsetWidth, rect.height / frame.offsetHeight);
    frame.style.setProperty('--fit', scale);
  }

  var previewObserver = new ResizeObserver(function (entries) {
    entries.forEach(function (entry) { fitPreview(entry.target); });
  });
  previewObserver.observe($('.playerbox'));
  previewObserver.observe($('#gslot'));

  // 关闭剧情图：让服务端忘掉当前游戏，再回到首页
  $('#closegraph').onclick = async function () {
    if (!await boards.mayLeave()) return;
    closePreview();
    stopLayout();
    stopGeneration();
    await Promise.all(positionWrites.values());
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
    $('#barpath').title = state.root || '';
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
    if (!await boards.mayLeave()) return;
    var wasGenerating = gen.on || gen.starting;
    stopGeneration();
    setBusy(true, '正在解析剧情…（第一次要几秒）');
    var t0 = Date.now();
    try {
      await Promise.all(positionWrites.values());
      var r = await fetch('/api/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      });
      var j = await r.json();
      if (!j.ok) {
        setBusy(false);
        if (wasGenerating) genRefresh();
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
  var gen = { on: false, starting: false, run: 0, queue: [], done: 0, total: 0, cur: null };

  function stopGeneration() {
    gen.run++;
    clearTimeout(gen.timer);
    clearTimeout(gen.watchdog);
    if (gen.starting) genPlayerFree();
    gen.on = gen.starting = false;
    gen.queue = [];
    gen.cur = null;
    bgLeave();
    gen.total = gen.done = gen.failed = gen.err = gen.warn = 0;
    genBar();
  }

  // 成功保存本身已让出事件循环。交互或重排期间降速，异常重试也留出喘息时间。
  function scheduleGenStep(run, retry) {
    if (run !== gen.run || !gen.on) return;
    var busy = graphMoving || !!cancelLayout || document.body.classList.contains('graph-dragging') ||
      (navigator.scheduling && navigator.scheduling.isInputPending && navigator.scheduling.isInputPending());
    if (!busy && !retry) return genStep(run);
    gen.timer = setTimeout(function () { genStep(run); }, busy ? 50 : 20);
  }

  function engineCounts() {
    return (gen.err ? ' · 引擎报错 ' + gen.err : '') +
      (gen.warn ? ' · 警告 ' + gen.warn : '');
  }

  function genBar() {
    var el = document.getElementById('genbar');
    if (!el) return;
    if (!gen.total) { el.textContent = ''; el.classList.remove('bad'); return; }
    var tail = gen.cur ? ' · ' + gen.cur : '';
    if (gen.failed) tail += ' · 跳过 ' + gen.failed;
    tail += engineCounts();
    el.classList.toggle('bad', !!gen.err);
    if (!gen.on && gen.done >= gen.total) { el.textContent = '状态已齐 ' + gen.total + '/' + gen.total + tail; }
    else el.textContent = (gen.on ? '生成中 ' : '已暂停 ') + gen.done + '/' + gen.total + tail;
    bgCap();
  }

  function markNode(id, pending) {
    if (pending) state.pendingCards.add(id);
    else state.pendingCards.delete(id);
    var card = cardById.get(id);
    if (card && card.pending !== pending) {
      card.pending = pending;
      if (card.element) card.element.classList.toggle('pending', pending);
      refreshPendingCard(card);
    }
  }

  function markAllPending(ids) {
    state.pendingCards = new Set(ids);
    graphCards.forEach(function (card) {
      card.pending = state.pendingCards.has(card.id);
      if (card.element) card.element.classList.toggle('pending', card.pending);
    });
    invalidateOverview();
  }

  async function genRefresh() {
    var run = gen.run;
    try {
      var j = await (await fetch('/api/pending')).json();
      if (run !== gen.run || gen.on || gen.starting) return;
      gen.total = j.total || 0;
      gen.done = j.done || 0;
      gen.hasBase = !!j.hasBase;
      // 栈尾对应下一个节点，补父节点和出队都不需要移动整张表。
      gen.queue = (j.pending || []).slice().reverse();
      markAllPending(j.pending || []);
      genBar();
      if (gen.queue.length && !gen.on) genStart();
    } catch (e) { /* 忽略 */ }
  }

  function postState(id, st) {
    return fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId: state.gameId, id: id, state: st }),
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
      sizePreview(f, state.graph && state.graph.game);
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
    if (gen.on || gen.starting) return;
    var run = ++gen.run;
    gen.starting = true;
    gen.failedIds = new Set();
    gen.completed = new Set();
    gen.errors = [];
    gen.failed = gen.fix = 0;
    gen.err = gen.warn = 0;
    ensureGenPlayer();
    var tries = 0;
    (function waitEngine() {
      if (run !== gen.run) return;
      var w = genWin();
      // 驱动脚本一注入就有 stageGenerate，但那时 $gameSwitches 这些都还没建出来，
      // 直接拍快照会抛 "Cannot set properties of null"。等 setupNewGame 跑完。
      if (w && w.stageGenerate && (w.stageReady || w.$gameSwitches)) {
        gen.starting = false;
        gen.on = true;
        bgEnter();
        // 先补基准状态：深度 0 的节点都从「新游戏 + 起始地图」出发。
        if (gen.hasBase === false) {
          gen.cur = null;
          genBar();
          if (!w.stageMakeBase) { gen.on = false; genBar(); bgLeave(); return; }
          w.stageMakeBase(function (e, st) {
            if (run !== gen.run) return;
            if (e) {
              gen.on = false;
              genBar();
              bgLeave();
              toast('基准状态失败：' + e);
              return;
            }
            postState('__base__', st).then(function () {
              if (run !== gen.run) return;
              gen.hasBase = true;
              scheduleGenStep(run);
            }, function () {
              if (run !== gen.run) return;
              gen.on = false;
              genBar();
              bgLeave();
              toast('基准状态保存失败');
            });
          });
          return;
        }
        scheduleGenStep(run);
        return;
      }
      if (++tries > 120) {
        gen.starting = false;
        genPlayerFree();
        genBar();
        toast('后台引擎没起来，生成已暂停');
        return;
      }
      gen.timer = setTimeout(waitEngine, 300);
    })();
  }

  function genStep(run) {
    if (!gen.on || run !== gen.run) return;
    // 已提前补齐的父节点如果也在原队列中，不能再生成或重复计数。
    while (gen.queue.length && gen.completed.has(gen.queue[gen.queue.length - 1])) gen.queue.pop();
    if (!gen.queue.length) {
      gen.on = false;
      gen.cur = null;
      genBar();
      bgLeave();
      if (pendingRedraw !== null) invalidateOverview();
      return;
    }
    var id = gen.queue.pop();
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
    var wd = gen.watchdog = setTimeout(function () {
      if (finished || run !== gen.run) return;
      finished = true;
      // 单个节点超时只跳过它，别把整条队列停掉
      var ww = genWin();
      logFail('timeout', ww && ww.stageTrace ? ww.stageTrace() : '');
      gen.failed = (gen.failed || 0) + 1;
      gen.cur = null;
      genBar();
      scheduleGenStep(run, true);
    }, 25000);

    function logFail(why, trace) {
      gen.failedIds.add(id);
      try {
        fetch('/api/log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: id, why: why, trace: trace || '', at: Date.now() }),
        });
      } catch (e) {}
      gen.errors.push(id + ' :: ' + why);
    }

    w.stageGenerate(id, function (err, st, trace) {
      if (finished || run !== gen.run) return;
      finished = true;
      clearTimeout(wd);
      if (err) {
        if (err === '__base__') {
          // 还没有基准状态：先把「新游戏 + 起始地图」拍下来，再重排这个节点
          w.stageMakeBase(function (e2, st2) {
            if (run !== gen.run) return;
            if (e2) {
              gen.on = false;
              gen.cur = null;
              genBar();
              bgLeave();
              toast('基准状态失败：' + e2);
              return;
            }
            postState('__base__', st2).then(function () {
              if (run !== gen.run) return;
              gen.hasBase = true;
              gen.queue.push(id);
              gen.cur = null;
              genBar();
              scheduleGenStep(run);
            }, function () {
              if (run !== gen.run) return;
              gen.on = false;
              genBar();
              bgLeave();
              toast('基准状态保存失败');
            });
          });
          return;
        }
        // 父节点没生成：先把父节点插到队首，再重试自己
        if (/^(m|ce)\d/.test(err) && !gen.failedIds.has(err) && !gen.completed.has(err) && gen.fix < 40) {
          gen.fix = (gen.fix || 0) + 1;
          if (!state.pendingCards.has(err)) gen.done = Math.max(0, gen.done - 1);
          markNode(err, true);
          gen.queue.push(id, err);
          gen.cur = null;
          genBar();
          scheduleGenStep(run, true);
          return;
        }
        // 其余失败（超时、拿不到页面）：跳过，别让一个坏节点卡住整局
        logFail(err, trace);
        gen.failed = (gen.failed || 0) + 1;
        gen.cur = null;
        genBar();
        scheduleGenStep(run, true);
        return;
      }
      postState(id, st).then(function () {
        if (run !== gen.run) return;
        gen.completed.add(id);
        gen.done++;
        markNode(id, false);
        scheduleGenStep(run);
      }, function () {
        if (run !== gen.run) return;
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
      engineCounts();
  }

  function bgSound(on) {
    var w = genWin();
    if (w && w.stageSound) { try { w.stageSound(on); } catch (e) {} }
  }

  function bgRender(on) {
    var w = genWin();
    if (w && w.stageRender) w.stageRender(on);
  }

  function drainEngine() {
    var w = genWin();
    if (!w || !w.stageErrors) return;
    var items = null;
    try { items = w.stageErrors(); } catch (e) { return; }
    if (!items || !items.length) return;
    items.forEach(function (item) {
      if (item.where === 'warn') gen.warn += item.n || 1;
      else gen.err += item.n || 1;
    });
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
    bgRender(bg.open);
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
    if (bg.mode) {
      bgSound(bg.open);
      bgRender(bg.open);
    }
    bgCap();
    fitPreview($('#gslot'));
  }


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

    var params = new URLSearchParams(location.hash.slice(1));
    var board = params.get('board');
    if (board && state.graph && state.graph.customGraphs) {
      var item = state.graph.customGraphs.graphs.find(function (g) { return g.id === board; });
      if (item) {
        $('#board-switch').value = board;
        $('#board-switch').onchange();
      }
    }
    var m = params.get('node');
    if (m) {
      var id = m;
      if (state.byId[id]) select(id);
    }
  })();

  window.__stageSelect = function (id) {
    if (state.byId[id]) select(id);
  };
  window.__stageState = state;
  window.__stageReload = async function () {
    if (await boards.mayLeave()) return reloadGraph();
  };
  window.__stageOpenPath = openPath;
})();
