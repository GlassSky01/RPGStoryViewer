/* 剧情节点图 · 桌面版前端。纯 SVG，无依赖。
   流程：拖游戏进来 → 服务端就地解析 → 写 www\.stage → 出节点图。 */
(function () {
  var XGAP = 210;
  var YGAP = 108;
  var CHOICE_YGAP = 88;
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

  var $ = function (s) { return document.querySelector(s); };
  var root = $('#root');
  var edgeLayer = el('g');
  var graphwrap = $('#graphwrap');
  var selectionBox = $('#graph-selection');
  var edgeCanvas = $('#graph-edges');
  var edgeContext = edgeCanvas.getContext('2d');
  var graphCards = [];
  var graphEdges = [];
  var edgeRaster = null;
  var viewFrame = null;
  var graphMoving = false;
  var graphMotionTimer = null;
  var minViewScale = 0.08;
  var suppressCardClick = false;
  var desktop = window.stageApp || null;   // Electron 注入；纯浏览器里为 null
  if (desktop) $('#ehint').textContent = '点击箭头选择文件夹，也可以拖入游戏文件夹或 Game.exe';

  // ------------------------------------------------------------ 数据
  function load() {
    return fetch('/data/graph.json?view=cards')
      .then(function (r) { return r.json(); })
      .then(function (g) {
        if (g.linePool) {
          g.nodes.forEach(function (n) {
            n.lines = n.lines.map(function (i) { return g.linePool[i]; });
          });
          delete g.linePool;
        }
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
        rebuildLayout();
      });
  }

  function readLayoutMode() {
    try {
      var mode = localStorage.getItem(LAYOUT_MODE_KEY);
      if (Object.hasOwn(LAYOUTS, mode)) return mode;
    } catch (e) {}
    return 'simplified';
  }

  function rebuildLayout() {
    var g = state.graph;
    var layout = g[LAYOUTS[state.layoutMode].field];
    var omitted = new Set(layout ? (layout.omittedEdges || layout.omittedPageEdges) : []);
    var orRoles = g.orEdgeRoles || {};
    state.displayDepth = layout ? layout.displayDepth : g.displayDepth;
    state.cardEdges = [];
    state.edges.forEach(function (e, index) {
      if (e.kind === 'entry' || omitted.has(index)) return;
      var from = state.byId[state.repOf[e.from] || e.from];
      var to = state.byId[state.repOf[e.to] || e.to];
      if (!from || !to || from.hidden || to.hidden || from.id === to.id) return;
      var orRole = orRoles[index];
      state.cardEdges.push({ edge: e, from: from, to: to, orRole: orRole,
        styleKind: orRole === 'other' ? 'switchOr' : e.kind });
    });
    state.cardPositions = layoutCards();
    state.layoutVersion = computeLayoutVersion();
    buildEdgeSettings();
    $('#resetpos').disabled = !state.vis.length;
    try { state.moved = JSON.parse(localStorage.getItem(posKey()) || '{}') || {}; }
    catch (e) { state.moved = {}; }
    render();
    applyFilter();
    restoreView();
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
      var parts = measure(root), left = 0, right = 0;
      parts.forEach(function (p) {
        left = Math.min(left, p.x);
        right = Math.max(right, p.x);
      });
      parts.forEach(function (p) { p.x = (p.x - left) / XGAP; });
      trees.set(root, { parts: parts, width: 1 + (right - left) / XGAP });
    });
    return { trees: trees, parent: parent };
  }

  // 每棵玩家选择树作为一个整体。外部连线仍然从具体的选项卡片出发。
  function layoutCards() {
    var choices = choiceTrees(), owner = new Map(), units = [];
    state.vis.slice().sort(compareCardOrder).forEach(function (n) {
      if (choices.parent.has(n)) return;
      var tree = choices.trees.get(n);
      var unit = { node: n, cards: new Map(), children: [], parent: null,
        width: tree ? tree.width : 1, height: 1 };
      (tree ? tree.parts : [{ node: n, x: 0, y: 0 }]).forEach(function (p) {
        owner.set(p.node, unit);
        unit.cards.set(p.node, p);
        unit.height = Math.max(unit.height, 1 + p.y / YGAP);
      });
      units.push(unit);
    });

    var preferred = { simplified: 'switch', 'page-first': 'page' }[state.layoutMode];
    var parents = state.graph.stateParents || {}, candidates = [], seen = new Set();
    state.cardEdges.forEach(function (link) {
      var a = owner.get(link.from), b = owner.get(link.to), e = link.edge;
      if (!a || !b) return;
      if (choices.parent.get(link.to) === link.from && e.kind === 'branch') {
        if (!seen.has(link.to)) link.trunk = true;
        seen.add(link.to);
        return;
      }
      if (a === b || b.node !== link.to || e.kind === 'order' ||
          (e.weak && e.kind !== 'page' && e.kind !== 'switch')) return;
      var parent = parents[e.to];
      var inherited = parent && (state.repOf[parent] || parent) === link.from.id;
      // 每项权重大于后续各项之和，保证所选模式和实际继承关系优先。
      var score = (preferred && e.kind === preferred ? 32 : 0) + (inherited ? 16 : 0) +
        (link.orRole !== 'other' ? 8 : 0) + (!e.weak ? 4 : 0) +
        (cardDepth(link.from) < cardDepth(link.to) ? 2 : 0) +
        (link.from.source.map === link.to.source.map ? 1 : 0);
      candidates.push({ a: a, b: b, link: link, score: score });
    });
    // 先确定优先级高的父边，遇到回路则保留为辅助连线。
    candidates.sort(function (a, b) { return b.score - a.score; });
    candidates.forEach(function (edge) {
      var a = edge.a, b = edge.b;
      if (b.parent) return;
      for (var p = a; p; p = p.parent) if (p === b) return;
      b.parent = a;
      b.anchor = a.cards.get(edge.link.from).x - b.cards.get(edge.link.to).x;
      a.children.push(b);
      edge.link.trunk = true;
    });

    // 从叶子向下算整棵子树的边界。子树按出发列排序，单后继与出发卡对齐。
    var roots = units.filter(function (u) { return !u.parent; });
    var order = roots.slice();
    for (var i = 0; i < order.length; i++) {
      var u = order[i];
      u.children.sort(function (a, b) {
        return a.anchor - b.anchor || a.node.pos.x - b.node.pos.x || compareCardOrder(a.node, b.node);
      });
      u.children.forEach(function (child) { order.push(child); });
    }
    order.slice().reverse().forEach(function (u) {
      var left = 0, right = u.width, top = u.height, cursor = -Infinity;
      u.children.forEach(function (child) {
        child.dx = Math.max(child.anchor, cursor + child.origin);
        cursor = child.dx - child.origin + child.span;
      });
      if (u.children.length) {
        var last = u.children[u.children.length - 1];
        var shift = (last.dx - last.anchor) / 2;
        u.children.forEach(function (child) {
          child.dx -= shift;
          left = Math.min(left, child.dx - child.origin);
          right = Math.max(right, child.dx - child.origin + child.span);
          top = Math.max(top, u.height + child.rows);
        });
      }
      u.origin = -left;
      u.span = right - left;
      u.rows = top;
    });

    // 辅助线不改变父链，但用于拉近有关系的两棵树。
    order.forEach(function (u) {
      u.root = u.parent ? u.parent.root : u;
      u.offset = u.parent ? u.parent.offset + u.dx : u.origin;
      u.links = [];
    });
    candidates.forEach(function (edge) {
      var a = edge.a, b = edge.b;
      if (a.root === b.root) return;
      var delta = a.offset + a.cards.get(edge.link.from).x - b.cards.get(edge.link.to).x - b.offset;
      a.root.links.push({ tree: b.root, dx: delta });
      b.root.links.push({ tree: a.root, dx: -delta });
    });
    packTrees(roots);
    var positions = new Map();
    order.forEach(function (u) {
      var x = u.root.left + u.offset;
      if (u.parent) u.depth = u.parent.depth + u.parent.height;
      u.cards.forEach(function (p, n) {
        positions.set(n.id, { x: x + p.x, depth: u.depth + p.y / YGAP });
      });
    });
    return positions;
  }

  // 由节点面积估算画布宽度。超宽选项树单独占一排，不拉长其余剧情组。
  function packTrees(roots) {
    if (!roots.length) return;
    var area = 0;
    roots.forEach(function (u) {
      u.cols = Math.ceil(u.span);
      u.connected = 0;
      area += u.cols * u.rows;
    });
    var width = Math.ceil(Math.sqrt(area * 1.6 * YGAP / XGAP));
    var heights = new Array(width).fill(0);
    var waiting = new Set(roots.sort(function (a, b) {
      return (b.cols > width) - (a.cols > width) || b.links.length - a.links.length ||
        b.cols - a.cols || b.rows - a.rows || compareCardOrder(a.node, b.node);
    }));
    var frontier = new Set(), sorted = waiting.values();
    while (waiting.size) {
      var u = null;
      frontier.forEach(function (v) {
        if (!u || v.connected > u.connected) u = v;
      });
      if (!u) u = sorted.next().value;
      frontier.delete(u);
      waiting.delete(u);
      var links = u.links.filter(function (l) { return !waiting.has(l.tree); });
      var best = Infinity;
      for (var x = 0; x <= Math.max(width - u.cols, 0); x++) {
        var y = 0;
        for (var k = x; k < Math.min(x + u.cols, width); k++) y = Math.max(y, heights[k]);
        var score = y;
        links.forEach(function (l) {
          score += 2 * Math.abs(x + l.dx - l.tree.left) + Math.abs(y - l.tree.depth);
        });
        if (score < best) {
          best = score;
          u.left = x;
          u.depth = y;
        }
      }
      heights.fill(u.depth + u.rows + (u.rows > 1 ? 0.25 : 0), u.left, u.left + u.cols);
      if (u.cols > width) u.left = (width - u.span) / 2;
      u.links.forEach(function (l) {
        if (waiting.has(l.tree)) {
          l.tree.connected++;
          frontier.add(l.tree);
        }
      });
    }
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
    return { types: types, trunkOnly: saved.trunkOnly === true };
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
  $('#trunk-only').onchange = function () {
    edgeSettings.trunkOnly = this.checked;
    saveEdgeSettings();
  };
  $('#edge-reset').onclick = function () {
    try { localStorage.removeItem(EDGE_SETTINGS_KEY); } catch (e) {}
    edgeSettings = { types: {} };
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
    edgeRaster = null;
    state.edgeEls = {};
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
      var path = el('path');
      var style = edgeSettings.types[link.styleKind] || defaultEdgeStyle(link.styleKind);
      path.setAttribute('class', 'edge ' + e.kind);
      path.setAttribute('stroke', style.color);
      path.setAttribute('stroke-width', style.width);
      path.setAttribute('stroke-dasharray', EDGE_PATTERNS[style.pattern].join(' ') || 'none');
      path.edgeStyle = style;
      positionEdge(path, a, b);
      path.dataset.from = a.id;
      path.dataset.to = b.id;
      path.dataset.edgeType = link.styleKind;
      if (e.label) {
        var t = document.createElementNS('http://www.w3.org/2000/svg', 'title');
        t.textContent = e.label;
        path.appendChild(t);
      }
      (state.edgeEls[a.id] || (state.edgeEls[a.id] = [])).push(path);
      (state.edgeEls[b.id] || (state.edgeEls[b.id] = [])).push(path);
      edgeLayer.appendChild(path);
      graphEdges.push(path);
    });
    $('#meta').textContent = state.nodes.length
      ? (state.graph.game.title || '') + ' · ' + state.nodes.length + ' 个可播节点 · 图上 ' +
        state.vis.length + ' 张卡 / ' + graphEdges.length + ' 条边'
      : '';
    scheduleGraphFrame();
  }

  function render() {
    root.innerHTML = '';
    graphCards = [];
    clearTimeout(graphMotionTimer);
    graphMoving = false;
    minViewScale = 0.08;
    var nodeLayer = el('g');
    root.appendChild(edgeLayer);
    root.appendChild(nodeLayer);
    renderEdges();
    var hasPredecessor = new Set();
    state.cardEdges.forEach(function (link) {
      if (!link.edge.weak && link.edge.kind !== 'order') hasPredecessor.add(link.to.id);
    });

    state.vis.forEach(function (n) {
      var g = el('g');
      var isEntry = !hasPredecessor.has(n.id);
      g.setAttribute('class', 'node ' + (n.kind === 'scene' ? 'scene' : 'talk'));
      g.classList.toggle('entry-node', isEntry);
      g.classList.toggle('sel', state.selectedCards.has(n.id));
      g.classList.toggle('pending', state.pendingCards.has(n.id));
      positionCard(g, n);
      g.dataset.id = n.id;

      var r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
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

      // 选项卡片可能横向紧贴，ID 放在上方。
      var tid = el('text');
      var choice = n.source && n.source.choiceParent;
      tid.setAttribute('x', choice ? 4 : NW + 7);
      tid.setAttribute('y', choice ? -5 : nh(n) / 2 + 3);
      tid.setAttribute('class', 'nid');
      tid.textContent = n.id;
      g.appendChild(tid);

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
        grp.picker = sel;
        sel.addEventListener('change', function (ev) {
          ev.stopPropagation();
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

      var title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      title.textContent = n.title + '\n' + (n.firstText || '') +
        (grp ? '\n（同一场景 ' + grp.ids.length + ' 处，下拉选位置）' : '') +
        (isEntry ? '\n独立入口（无前驱）' : '');
      g.appendChild(title);

      g.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (ev.ctrlKey || suppressCardClick) return;
        if (g.dataset.dragged === '1') { g.dataset.dragged = ''; return; }
        select(grp ? grp.sel : n.id);
      });
      g.addEventListener('mousedown', function (ev) {
        if (ev.button !== 0 || ev.ctrlKey) return;
        ev.stopPropagation();
        suppressCardClick = false;
        startNodeDrag(n, ev, g);
      });
      nodeLayer.appendChild(g);
      graphCards.push(g);
    });
  }

  // 卡片高度：带下拉的合并卡高一点
  function nh(n) {
    return state.groups[n.id] ? NH + 26 : NH;
  }

  function positionCard(g, n) {
    var left = sx(n) - NW / 2;
    var height = nh(n);
    var top = sy(n) - height / 2;
    g.setAttribute('transform', 'translate(' + left + ',' + top + ')');
    // 视口裁剪包含右侧节点 ID 和下方入口标记。
    var marker = g.classList.contains('entry-node') ? ENTRY_MARKER_OFFSET + ENTRY_MARKER_RADIUS + 1 : 0;
    g.graphBounds = [left, top, left + NW + 7 + n.id.length * 9, top + height + marker];
  }

  function positionEdge(path, a, b) {
    var x1 = sx(a), y1 = sy(a) - nh(a) / 2;
    var x2 = sx(b), y2 = sy(b) + nh(b) / 2;
    var straight = Math.abs(x1 - x2) < 2;
    var bend = straight ? 0 : (Math.abs(y2 - y1) || 1) * 0.55;
    var start = 'M' + x1 + ',' + y1;
    var end = x2 + ',' + y2;
    path.setAttribute('d', straight ? start + ' L' + end :
      start + ' C' + x1 + ',' + (y1 - bend) + ' ' + x2 + ',' + (y2 + bend) + ' ' + end);
    path.canvasPath = null;
    // 使用控制点包围盒，保留端点在屏幕外但穿过视口的连线。
    path.graphBounds = [Math.min(x1, x2), Math.min(y1 - bend, y2),
      Math.max(x1, x2), Math.max(y1, y2 + bend)];
  }

  // 拖动节点：位置存在 localStorage，按 gameId 分开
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

  function saveMoved() {
    try {
      localStorage.setItem(posKey(), JSON.stringify(state.moved || {}));
    } catch (e) {}
  }

  function startNodeDrag(n, ev, g) {
    var startX = ev.clientX, startY = ev.clientY;
    var group = state.selectedCards.has(n.id) && state.selectedCards.size > 1;
    var cards = group ? graphCards.filter(function (card) { return state.selectedCards.has(card.dataset.id); }) : [g];
    var edges = new Set();
    var positions = cards.map(function (card) {
      var node = state.byId[card.dataset.id];
      (state.edgeEls[node.id] || []).forEach(function (path) { edges.add(path); });
      return { card: card, node: node, base: movedOf(node) || [0, 0] };
    });
    var moved = false;
    function onMove(e2) {
      if (!(e2.buttons & 1)) return onEnd(e2);
      var dx = e2.clientX - startX, dy = e2.clientY - startY;
      if (!moved && Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_THRESHOLD) return;
      moved = true;
      dx /= state.view.k;
      dy /= state.view.k;
      state.moved = state.moved || {};
      positions.forEach(function (item) {
        state.moved[item.node.id] = [item.base[0] + dx, item.base[1] + dy];
        positionCard(item.card, item.node);
      });
      edges.forEach(function (p) {
        var a = state.byId[p.dataset.from], b = state.byId[p.dataset.to];
        if (a && b) positionEdge(p, a, b);
      });
      edgeRaster = null;
      markGraphMotion();
      scheduleGraphFrame();
    }
    function onEnd(e) {
      if (e.type === 'mouseup' && e.button !== 0) return;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
      window.removeEventListener('blur', onEnd);
      document.body.classList.remove('graph-dragging');
      if (moved) {
        g.dataset.dragged = '1';
        saveMoved();
        setTimeout(function () { g.dataset.dragged = ''; }, 0);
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

  // ------------------------------------------------------------ 视图
  function intersects(bounds, left, top, right, bottom) {
    return bounds[2] >= left && bounds[0] <= right && bounds[3] >= top && bounds[1] <= bottom;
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
    var strokes = new Map();
    graphEdges.forEach(function (path) {
      if (!intersects(path.graphBounds, left, top, right, bottom)) return;
      var style = path.edgeStyle;
      if (!path.canvasPath) path.canvasPath = new Path2D(path.getAttribute('d'));
      var combined = strokes.get(style);
      if (!combined) {
        combined = new Path2D();
        strokes.set(style, combined);
      }
      combined.addPath(path.canvasPath);
    });
    strokes.forEach(function (path, style) {
      edgeContext.strokeStyle = style.color;
      edgeContext.lineWidth = style.width;
      edgeContext.setLineDash(EDGE_PATTERNS[style.pattern]);
      edgeContext.stroke(path);
    });
  }

  function drawMovingEdges(width, height, view) {
    // 光栅包含视口外的一圈空间，平移或轻微缩放时可以复用已经绘制的线。
    var margin = 192;
    var ratio = Math.min(window.devicePixelRatio || 1, 2);
    var scale = edgeRaster ? view.k / edgeRaster.k : 1;
    var x = edgeRaster ? view.x - (edgeRaster.x + margin) * scale : 0;
    var y = edgeRaster ? view.y - (edgeRaster.y + margin) * scale : 0;
    if (!edgeRaster || edgeRaster.width !== width || edgeRaster.height !== height || edgeRaster.ratio !== ratio ||
        scale < 0.8 || scale > 1.4 || x > 0 || y > 0 ||
        x + (width + margin * 2) * scale < width || y + (height + margin * 2) * scale < height) {
      renderEdgeRaster(width, height, view, margin, ratio);
      edgeRaster = { x: view.x, y: view.y, k: view.k, width: width, height: height, ratio: ratio };
      scale = 1;
      x = y = -margin;
    }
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
    root.classList.toggle('overview', view.k < 0.3);
    root.classList.toggle('moving', graphMoving);
    edgeCanvas.hidden = !graphMoving;
    function cull(element) {
      element.toggleAttribute('data-outside', !intersects(element.graphBounds, left, top, right, bottom));
    }
    graphCards.forEach(cull);
    graphEdges.forEach(cull);
    if (graphMoving) drawMovingEdges(width, height, view);
  }

  function scheduleGraphFrame() {
    if (viewFrame === null) viewFrame = requestAnimationFrame(drawGraphFrame);
  }

  function markGraphMotion() {
    if (!edgeContext || typeof Path2D !== 'function') return;
    graphMoving = true;
    clearTimeout(graphMotionTimer);
    graphMotionTimer = setTimeout(function () {
      graphMoving = false;
      scheduleGraphFrame();
    }, 160);
  }

  function applyView(moving, persist) {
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
    clearTimeout(_viewTimer);
    var key = viewKey(), endpoint = viewEndpoint();
    var view = currentView();
    _viewTimer = setTimeout(function () {
      if (viewKey() !== key) return;
      try { localStorage.setItem(key, JSON.stringify(view)); } catch (e) {}
      // 服务端也存一份：Electron 每次启动端口都不同，localStorage 是按 origin 分的，
      // 只靠本地存储，重启后位置就丢了。
      try {
        fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ view: view }),
        });
      } catch (e) {}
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
        if (viewKey() !== key || state.layoutVersion !== version || !state.vis.length ||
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
    if (!state.vis.length) {
      root.setAttribute('transform', 'translate(0,0) scale(1)');
      edgeCanvas.hidden = true;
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
    applyView(false, persist);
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
    var wrap = graphwrap;
    wrap.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      document.body.classList.add('graph-dragging');
      if (e.ctrlKey) {
        e.preventDefault();
        var card = e.target.closest('.node');
        drag = { x: e.clientX, y: e.clientY, selection: new Set(state.selectedCards),
          cardId: card && card.dataset.id, boxed: false };
        wrap.classList.add('selecting');
        return;
      }
      drag = { x: e.clientX, y: e.clientY, vx: state.view.x, vy: state.view.y, panned: false };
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
      graphCards.forEach(function (g) {
        var id = g.dataset.id;
        var x = g.graphBounds[0], y = g.graphBounds[1];
        if (intersects([x, y, x + NW, y + nh(state.byId[id])], x1, y1, x2, y2)) selected.add(id);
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

    window.addEventListener('mouseup', function (e) {
      if (!drag || e.button !== 0) return;
      if (drag.selection) {
        updateBox(e);
        if (!drag.boxed && drag.cardId) {
          if (!drag.selection.delete(drag.cardId)) drag.selection.add(drag.cardId);
          setSelectedCards(drag.selection);
        }
        // 鼠标释放后浏览器仍会派发 click，避免打开刚多选的节点。
        suppressCardClick = true;
        setTimeout(function () { suppressCardClick = false; }, 0);
      } else if (!drag.panned && !dragThresholdReached(e) && !e.ctrlKey &&
                 wrap.contains(e.target) && !e.target.closest('.node')) {
        setSelectedCards(new Set());
      }
      endDrag();
    });
    window.addEventListener('blur', function () {
      if (drag && drag.selection) setSelectedCards(drag.selection);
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
  new ResizeObserver(scheduleGraphFrame).observe(graphwrap);

  // ------------------------------------------------------------ 选择
  function setSelectedCards(cards) {
    state.selectedCards = cards;
    graphCards.forEach(function (g) { g.classList.toggle('sel', cards.has(g.dataset.id)); });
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
    }
    if (!root.source.hasChoices) return update(group);
    Object.keys(state.groups).forEach(function (key) {
      if (state.byId[key].unit === root.unit) update(state.groups[key]);
    });
  }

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
    syncLocation(id);
    state.sel = id;
    ensurePlayer();
    setPreviewPaused(false);
    $('#pl').style.display = 'none';
    setSelectedCards(new Set([repId]));

    $('#panel').classList.remove('hide');
    fitPreview($(".playerbox"));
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
    goTo(n.id, state.conditionPreview());
    setTimeout(function () { centerOn(n); }, 0);
    history.replaceState(null, '', '#node=' + encodeURIComponent(id));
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
      html += esc((ln.t || []).join('\n') || '（旁白）');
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
      end.textContent = '（本节点结束）';
      end.onclick = function () { jumpLine(n.lines.length); };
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
    document.querySelectorAll('#text .lb[data-i]').forEach(function (d) {
      d.classList.toggle('on', +d.dataset.i === i);
    });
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

  function goTo(id, preview) {
    var f = $('#player');
    if (state.booted && f.contentWindow && f.contentWindow.stageGo) {
      $('#pl').style.display = 'flex';
      $('#pl').textContent = '加载中…';
      f.contentWindow.stageGo(id, false, preview);
    } else {
      pending = { id: id, preview: preview };
    }
  }

  var pending = null;
  var previewPaused = false;

  function syncPreviewControls() {
    $('#pause').textContent = previewPaused ? '继续' : '暂停';
    $('#pause').disabled = !state.booted;
    $('#prev').disabled = previewPaused;
    $('#next').disabled = previewPaused;
    $('#play').disabled = previewPaused;
  }

  function setPreviewPaused(paused) {
    previewPaused = paused;
    var frame = $('#player');
    frame.inert = paused;
    var w = frame.contentWindow;
    if (state.booted && w && w.stagePause) w.stagePause(paused);
    syncPreviewControls();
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
    if (d.kind === 'choice') {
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
      $('#pl').textContent = '选择一个节点';
      if (pending) { goTo(pending.id, pending.preview); pending = null; }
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
    if (d.kind === 'play') {
      $('#play').classList.toggle('on', !!d.playing);
      $('#play').textContent = d.playing ? '停止' : '自动播放';
      return;
    }
    if (d.kind === 'error') {
      $('#pl').style.display = 'none';
      $('#psub').textContent = '无法预览：' + (d.error || '未知');
    }
  });

  // ------------------------------------------------------------ 过滤 / 搜索
  function applyFilter() {
    var q = state.query.toLowerCase();
    var branchy = {};
    state.edges.forEach(function (e) {
      if (e.kind === 'branch' || e.kind === 'switch') branchy[e.from] = 1;
    });
    graphCards.forEach(function (g) {
      var n = state.byId[g.dataset.id];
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
  $('#layout-mode').onchange = function (e) {
    var mode = e.target.value;
    if (mode === state.layoutMode) return;
    try {
      localStorage.setItem(viewKey(), JSON.stringify(currentView()));
      localStorage.setItem(LAYOUT_MODE_KEY, mode);
    } catch (e) {}
    state.layoutMode = mode;
    rebuildLayout();
  };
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
  $('#pause').onclick = function () { setPreviewPaused(!previewPaused); };
  $('#close').onclick = function () {
    setPreviewPaused(true);
    pending = null;
    $('#panel').classList.add('hide');
    setSelectedCards(new Set());
    state.sel = null;
  };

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
    var g = document.querySelector('.node[data-id="' + cssEsc(id) + '"]');
    if (g) g.classList.toggle('pending', pending);
  }

  function markAllPending(ids) {
    state.pendingCards = new Set(ids);
    graphCards.forEach(function (card) {
      card.classList.toggle('pending', state.pendingCards.has(card.dataset.id));
    });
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
    if (gen.on) return;
    gen.failedIds = new Set();
    gen.failed = gen.fix = 0;
    gen.err = gen.warn = 0;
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
      gen.failedIds.add(id);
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
        if (/^m\d/.test(err) && !gen.failedIds.has(err) && gen.fix < 40) {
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
