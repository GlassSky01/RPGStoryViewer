/* 自定义节点图只保存原节点的 ID。列表位置才是播放项的身份，同一 ID 可出现任意次。 */
(function () {
  'use strict';
  const CARD_HEIGHT = 72;
  const STEP_X = 270, STEP_Y = 158;

  function emptyGraph(id, name) {
    return { id, name, nodes: [], positions: {}, playlist: [] };
  }

  function addNodes(graph, ids) {
    const present = new Set(graph.nodes);
    const added = [];
    for (const id of ids) if (!present.has(id)) {
      graph.nodes.push(id);
      added.push(id);
      present.add(id);
    }
    return added;
  }

  function removeNodes(graph, ids) {
    const removed = new Set(ids);
    graph.nodes = graph.nodes.filter(id => !removed.has(id));
    graph.playlist = graph.playlist.filter(id => !removed.has(id));
    removed.forEach(id => { delete graph.positions[id]; });
  }

  function moveItem(items, from, to) {
    if (from === to || from < 0 || from >= items.length || to < 0 || to >= items.length) return false;
    items.splice(to, 0, items.splice(from, 1)[0]);
    return true;
  }

  // 从底行向上填格。按已有位置反算占用时也要翻转 Y，手动拖过的卡可能横跨多个格子。
  function layout(graph, aspect, reset) {
    const cols = Math.max(1, Math.ceil(Math.sqrt(graph.nodes.length * Math.max(0.6, Math.min(aspect, 2.4)) * STEP_Y / STEP_X)));
    if (reset) graph.positions = {};
    const occupied = new Set();
    let topRow = 0;
    for (const [x, screenY] of Object.values(graph.positions)) {
      const y = -screenY;
      // 分批添加时列数可能增加，继续填最高一行，不折回下方补列。自由拖动的卡只参与避让。
      if (x >= 0 && x % STEP_X === 0 && y % STEP_Y === 0 && y <= graph.nodes.length * STEP_Y) {
        topRow = Math.max(topRow, y / STEP_Y);
      }
      for (let col = Math.ceil((x - 191) / STEP_X); col <= (x + 191) / STEP_X; ++col) {
        for (let row = Math.ceil((y - 105) / STEP_Y); row <= (y + 105) / STEP_Y; ++row) {
          if (col >= 0 && col < cols && row >= 0) occupied.add(row * cols + col);
        }
      }
    }
    let index = topRow * cols;
    for (const id of graph.nodes) if (!graph.positions[id]) {
      while (occupied.has(index)) ++index;
      graph.positions[id] = [index % cols * STEP_X, 0 - Math.floor(index / cols) * STEP_Y];
      ++index;
    }
    return graph.positions;
  }

  function matches(index, query) {
    const q = query.trim().toLowerCase();
    if (!q) return index.rows;
    const bodies = index.bodies.map(body => body.includes(q));
    const exact = [], prefix = [], rest = [];
    for (const row of index.rows) {
      if (row.id === q) exact.push(row);
      else if (row.id.startsWith(q)) prefix.push(row);
      else if (row.id.includes(q) || row.title.includes(q) || bodies[row.body]) rest.push(row);
    }
    return exact.concat(prefix, rest);
  }

  function sourceExcerpt(node, query) {
    const first = node.firstText || (node.lines?.[0]?.t || []).join('');
    if (!query) return first || '无对白';
    for (const line of node.lines || []) {
      const text = (line.t || []).join('');
      const pos = text.toLowerCase().indexOf(query);
      if (pos >= 0) return pos > 8 ? '…' + text.slice(pos - 8) : text;
    }
    return first || '无对白';
  }

  // order 同时是起点的 1 基位次和终点的 0 基下标。入口指向第 1 项，用播放图标代替数字 0。
  function routes(playlist) {
    if (!playlist.length) return [];
    const pairs = new Map(), result = [{from:null, to:playlist[0], order:0, lane:0}];
    for (let i = 1; i < playlist.length; ++i) {
      const from = playlist[i - 1], to = playlist[i];
      const key = from < to ? from + '>' + to : to + '>' + from;
      if (!pairs.has(key)) pairs.set(key, []);
      const pair = pairs.get(key);
      const route = { from, to, order: i, lane: pair.length };
      pair.push(route);
      result.push(route);
    }
    for (const pair of pairs.values()) for (const route of pair) {
      if (route.from !== route.to) {
        route.lane = (route.lane - (pair.length - 1) / 2) * (route.from < route.to ? 1 : -1);
      }
    }
    return result;
  }

  // 返回三次贝塞尔曲线、编号中心和包围盒。SVG 与 Canvas 共用相同几何数据。
  function geometry(route, x, y, x2, y2, width) {
    const hw = width / 2 + 3, hh = CARD_HEIGHT / 2 + 3;
    if (route.from === null) {
      const tip = y2 + hh, start = tip + 49;
      const cx = x2 + route.lane;
      return { entry:true, points:[cx,start, cx,start-16, cx,tip+16, cx,tip],
        label:[cx,start], size:24, bounds:[cx-14,tip-2,cx+14,start+14] };
    }
    const dx = x2 - x, dy = y2 - y, len = Math.hypot(dx, dy);
    let points;
    if (route.from === route.to || len < 1) {
      const side = route.lane % 2 ? 1 : -1;
      const gap = 50 + Math.floor(Math.abs(route.lane) / 2) * 38;
      const base = y + hh * side, peak = base + gap * side;
      points = [x - 32, base, x - 70, peak, x + 70, peak, x + 32, base];
    } else {
      const horizontal = Math.abs(dx) * hh >= Math.abs(dy) * hw;
      const far = horizontal ? Math.abs(dx) > STEP_X * 1.45 : Math.abs(dy) > STEP_Y * 1.45;
      let offset = route.lane * 32;
      // 跨越中间的卡片时，从卡片间隙绕过。
      if (far && (Math.abs(dx) < 5 || Math.abs(dy) < 5)) {
        offset += (offset >= 0 ? 1 : -1) * (horizontal ? 68 : 117);
      }
      const nx = -dy / len, ny = dx / len;
      const k = Math.min(hw / Math.abs(dx), hh / Math.abs(dy), 0.46);
      const tip = Math.max(-1, Math.min(1, offset / 72)) * (horizontal ? 17 : 34);
      const ax = x + k * dx + (horizontal ? 0 : tip * nx);
      const ay = y + k * dy + (horizontal ? tip * ny : 0);
      const bx = x2 - k * dx + (horizontal ? 0 : tip * nx);
      const by = y2 - k * dy + (horizontal ? tip * ny : 0);
      const bow = (offset - tip) * 4 / 3;
      points = [ax, ay, ax + (bx - ax) * .32 + nx * bow, ay + (by - ay) * .32 + ny * bow,
        bx - (bx - ax) * .32 + nx * bow, by - (by - ay) * .32 + ny * bow, bx, by];
    }
    const [a, b, c, d, e, f, g, h] = points;
    const label = [(a + g + 3 * (c + e)) / 8, (b + h + 3 * (d + f)) / 8];
    const size = Math.max(22, String(route.order).length * 8 + 12);
    return { points, label, size, bounds: [Math.min(a,c,e,g) - size / 2 - 2,
      Math.min(b,d,f,h) - 12, Math.max(a,c,e,g) + size / 2 + 2, Math.max(b,d,f,h) + 12] };
  }

  // 优先在曲线中点标号。与卡片或另一编号冲突时，沿本条曲线向两端寻找空位。
  function labelPlacer(nodes, sx, sy, width) {
    const cells = new Map();
    function overlaps(x, y, w, h, reserve) {
      const x1 = x - w / 2, x2 = x + w / 2, y1 = y - h / 2, y2 = y + h / 2;
      for (let i = Math.floor(x1/100); i <= Math.floor(x2/100); ++i) {
        for (let j = Math.floor(y1/100); j <= Math.floor(y2/100); ++j) {
          const key = i + ':' + j;
          let cell = cells.get(key);
          if (reserve) {
            if (!cell) cells.set(key, cell = []);
            cell.push([x1,y1,x2,y2]);
          } else if (cell && cell.some(r => x1 < r[2] && x2 > r[0] && y1 < r[3] && y2 > r[1])) return true;
        }
      }
      return false;
    }
    for (const n of nodes) overlaps(sx(n), sy(n), width + 10, CARD_HEIGHT + 10, true);
    return shape => {
      if (shape.entry) {
        overlaps(...shape.label, 30, 30, true);
        return;
      }
      const p = shape.points;
      for (let i = 0; i <= 18; i++) {
        const t = .5 + (i % 2 ? -1 : 1) * Math.ceil(i / 2) * .045, u = 1 - t;
        const pos = j => u*u*u*p[j] + 3*u*u*t*p[2+j] + 3*u*t*t*p[4+j] + t*t*t*p[6+j];
        const x = pos(0), y = pos(1);
        if (overlaps(x, y, shape.size + 5, 27, false)) continue;
        shape.label = [x, y];
        break;
      }
      overlaps(...shape.label, shape.size + 5, 27, true);
    };
  }

  function createArrow(el, route) {
    const group = el('g'), entry = route.from === null;
    const path = el('path'), hit = el('path'), tip = el('path');
    const label = el('g'), box = el('rect'), text = el(entry ? 'path' : 'text');
    group.setAttribute('class', entry ? 'route-arrow route-entry' : 'route-arrow');
    if (!entry) group.dataset.from = route.from;
    path.setAttribute('class', 'route-line');
    hit.setAttribute('class', 'route-hit');
    // SVG marker 本身不接收点击。放大后尖端比箭身的命中区更宽，需要独立路径。
    tip.setAttribute('class', 'route-tip');
    tip.setAttribute('d', 'M1 0L-11 -6V6Z');
    label.setAttribute('class', entry ? 'route-label route-entry' : 'route-label');
    label.setAttribute('role', 'button');
    label.setAttribute('tabindex', '0');
    const hint = '从第 ' + (route.order + 1) + ' 项播放 · ' + route.to;
    label.setAttribute('aria-label', hint);
    box.setAttribute('height', entry ? 24 : 22);
    box.setAttribute('rx', entry ? 12 : 11);
    if (entry) text.setAttribute('d', 'M-3.5 -5L5 0L-3.5 5Z');
    else text.textContent = route.order;
    group.append(path, hit, tip);
    label.append(box, text);
    for (const item of [group, label]) {
      Object.assign(item.dataset, { to:route.to, order:route.order });
      const title = el('title');
      title.textContent = hint;
      item.append(title);
    }
    group.label = label;
    return group;
  }

  function positionArrow(group, shape) {
    const [path, hit, tip] = group.children, [box, text] = group.label.children;
    const [a,b,c,d,e,f,g,h] = shape.points;
    const [x,y] = shape.label;
    const curve = 'M' + a + ' ' + b + ' C' + [c,d,e,f,g,h].join(' ');
    path.setAttribute('d', curve);
    hit.setAttribute('d', curve);
    tip.setAttribute('transform', 'translate(' + g + ',' + h + ') rotate(' + Math.atan2(h-f,g-e) * 180 / Math.PI + ')');
    box.setAttribute('x', x - shape.size / 2);
    box.setAttribute('y', y - (shape.entry ? 12 : 11));
    box.setAttribute('width', shape.size);
    if (shape.entry) text.setAttribute('transform', 'translate(' + x + ',' + y + ')');
    else {
      text.setAttribute('x', x);
      text.setAttribute('y', y + 4);
    }
  }

  function drawArrow(ctx, edge, active) {
    const { points, label, size } = edge.shape;
    const [x,y] = label;
    const [a,b,c,d,e,f,g,h] = points;
    ctx.save();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(a,b);
    ctx.bezierCurveTo(c,d,e,f,g,h);
    ctx.lineWidth = active ? 3.25 : 2.25;
    ctx.strokeStyle = ctx.fillStyle = active ? '#8cc8ff' : '#539ffc';
    ctx.stroke();
    ctx.save();
    ctx.translate(g,h);
    ctx.rotate(Math.atan2(h-f,g-e));
    ctx.beginPath();
    ctx.moveTo(0,0);
    ctx.lineTo(-11,-5);
    ctx.lineTo(-11,5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    if (edge.shape.entry) ctx.arc(x, y, 12, 0, 2 * Math.PI);
    else ctx.roundRect(x - size/2, y - 11, size, 22, 11);
    ctx.fillStyle = active || edge.shape.entry ? '#2d72d5' : '#193868';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = '#e4f2ff';
    if (edge.shape.entry) {
      ctx.beginPath();
      ctx.moveTo(x-3.5,y-5);
      ctx.lineTo(x+5,y);
      ctx.lineTo(x-3.5,y+5);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.textAlign = 'center';
      ctx.font = '600 12px system-ui';
      ctx.fillText(edge.route.order, x, y + 4);
    }
    ctx.restore();
  }

  // 串行写入，连续点选期间只再提交一次最新版本。每次切游戏前等待保存。
  function storage(gameId, document, status, send = fetch) {
    let writing = null, dirty = false, failed = false, keepalive = false;
    async function write() {
      while (dirty) {
        dirty = false;
        const body = JSON.stringify({gameId, document});
        try {
          keepalive = new Blob([body]).size < 60000;
          const reply = await send('/api/custom-graphs', {
            method:'POST', headers:{'Content-Type':'application/json'}, body, keepalive
          });
          failed = !(await reply.json()).ok;
        } catch (_) { failed = true; }
      }
      writing = null;
      status(failed ? 'failed' : 'saved');
      return !failed;
    }
    function submit() {
      dirty = true;
      status('saving');
      if (!writing) writing = Promise.resolve().then(write);
      return writing;
    }
    return {
      save() {
        document.time = Math.max(Date.now(), document.time + 1);
        return submit();
      },
      flush: () => writing || (failed ? submit() : Promise.resolve(true)),
      get unsaved() { return dirty || failed || (!!writing && !keepalive); }
    };
  }

  function mount(host) {
    const $ = id => document.getElementById(id);
    const chooser = $('board-switch'), form = $('board-dialog'), picker = $('source-browser');
    const name = $('board-name'), target = $('board-target'), list = $('queue-items');
    const sourceList = $('source-items'), pageSize = 50;
    let data = {graphs:[]}, source, store, active = null, action = '', fromSelection, removing;
    let adding = false, playing = -1, paused = false, completed = '', advancing = false;
    let picking = false, selectedOnly = null, sourceFilter = 'all', searchTabs = {};
    let page = 0, rows = [], present = new Set();
    const selected = new Set();
    let open = true, leaving = false;

    function element(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function icon(key) {
      const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      node.setAttribute('class', 'ico');
      node.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS(node.namespaceURI, 'use');
      use.setAttribute('href', '#i-' + key);
      node.append(use);
      return node;
    }
    function button(key, title, command) {
      const b = element('button', 'icon-btn ' + command);
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-label', title);
      b.append(icon(key));
      b.dataset.action = command;
      return b;
    }
    function lock(value) {
      chooser.disabled = $('board-create').disabled = !!value;
      selection();
    }
    function selection() {
      const count = host.selection().size;
      $('send-selection').disabled = chooser.disabled || !count;
      $('send-selection').textContent = '加入自定义图' + (!active && count ? ' (' + count + ')' : '');
      $('board-remove').disabled = !count || adding;
      $('board-remove').textContent = '移除选中' + (active && count && !adding ? ' (' + count + ')' : '');
    }
    function options() {
      chooser.replaceChildren(new Option('初始节点图', ''));
      for (const graph of data.graphs) chooser.add(new Option(graph.name, graph.id));
      chooser.value = active ? active.id : '';
      chooser.title = active ? active.name : '初始节点图';
    }
    function saveStatus(status) {
      leaving = false;
      const label = $('board-save');
      label.textContent = {saving:'保存中…', saved:'已保存', failed:'保存失败，点击重试'}[status] || '';
      label.classList.toggle('failed', status === 'failed');
      label.disabled = status !== 'failed';
      if (status === 'failed') host.toast('自定义图保存失败，请检查游戏目录是否可写，点击「保存失败」重试。');
    }
    $('board-save').onclick = () => store.flush();
    window.addEventListener('beforeunload', e => {
      if (leaving || !store || !store.unsaved) return;
      e.preventDefault();
      e.returnValue = true;
    });
    async function mayLeave() {
      if (!store || await store.flush()) return true;
      leaving = window.confirm('自定义图保存失败。离开会丢失未保存的更改，仍要离开吗？');
      return leaving;
    }

    function reset(gameId, doc, index) {
      if (form.open) form.close();
      if (picking) clearPicker();
      source = index;
      active = null;
      data = doc || {time:0, graphs:[]};
      store = storage(gameId, data, saveStatus);
      saveStatus('');
      open = true;
      playing = -1;
      paused = adding = advancing = false;
      completed = '';
      lock(!gameId);
      options();
      refresh();
    }

    function show(graph, ids) {
      const switching = graph !== active;
      if (switching) {
        stop();
        adding = false;
        active = graph;
        completed = '';
        open = true;
        $('board-options').open = false;
      }
      options();
      refresh();
      host.show(graph, ids);
      selection();
      if (switching) list.scrollTop = 0;
    }
    chooser.onchange = () => show(data.graphs.find(g => g.id === chooser.value) || null);

    function prompt(kind) {
      action = kind;
      $('board-options').open = false;
      const titles = {
        create:['新建自定义节点图','创建'], rename:['重命名节点图','保存'],
        send:['加入自定义图','添加并打开'], delete:['删除此图？','删除'],
        remove:['移除选中节点？','移除']
      };
      const destructive = kind === 'delete' || kind === 'remove';
      $('board-title').textContent = titles[kind][0];
      $('board-confirm').textContent = titles[kind][1];
      $('board-confirm').className = destructive ? 'danger' : 'primary';
      $('board-target-label').hidden = kind !== 'send';
      $('board-name-label').hidden = destructive;
      const count = host.selection().size;
      let number = data.graphs.length + 1;
      while (data.graphs.some(g => g.name === '自定义图 ' + number)) ++number;
      name.value = kind === 'rename' ? active.name : '自定义图 ' + number;
      name.setCustomValidity('');
      let note = '';
      if (kind === 'create') note = '新图从空白开始，可随时添加初始图中的节点。';
      if (kind === 'send') {
        fromSelection = host.selectedIds();
        note = '添加 ' + count + ' 个节点，已在目标图中的节点将跳过。';
        target.replaceChildren();
        for (const g of data.graphs) target.add(new Option(g.name, g.id));
        target.add(new Option('＋ 新建自定义图', ''));
        target.onchange();
      }
      if (kind === 'delete') note = '将删除「' + active.name + '」及其播放列表。初始节点图不受影响。';
      if (kind === 'remove') {
        // 确认框打开期间可能已经播到下一节点，移除范围按打开时的选区确定。
        removing = new Set(host.selection());
        const total = active.playlist.filter(id => removing.has(id)).length;
        note = '将从这张图移除 ' + count + ' 个节点和对应的 ' + total + ' 个播放项。初始节点图不受影响。';
      }
      $('board-note').textContent = note;
      $('board-note').hidden = !note;
      form.showModal();
      if (!$('board-name-label').hidden) name.select();
      if (destructive) $('board-cancel').focus();
    }
    name.oninput = () => name.setCustomValidity('');
    target.onchange = () => {
      $('board-name-label').hidden = !!target.value;
      name.setCustomValidity('');
    };
    $('board-cancel').onclick = () => form.close();
    $('board-form').onsubmit = e => {
      e.preventDefault();
      const title = name.value.trim();
      if (!$('board-name-label').hidden && (!title || title === '初始节点图' ||
          data.graphs.some(g => g.name === title && (action !== 'rename' || g !== active)))) {
        name.setCustomValidity(title ? '已有同名节点图，请换个名称' : '请输入名称');
        name.reportValidity();
        return;
      }
      form.close();
      if (action === 'delete') {
        data.graphs.splice(data.graphs.indexOf(active), 1);
        show(null);
      } else if (action === 'remove') {
        dropSelection(removing);
        return;
      } else if (action === 'rename') {
        active.name = title;
        options();
      } else {
        let graph = action === 'send' && data.graphs.find(g => g.id === target.value);
        if (!graph) {
          graph = emptyGraph(crypto.randomUUID(), title);
          data.graphs.push(graph);
        }
        const added = action === 'send' ? addNodes(graph, fromSelection) : [];
        show(graph, added);
      }
      store.save();
    };
    $('board-create').onclick = () => prompt('create');
    $('board-rename').onclick = () => prompt('rename');
    $('board-delete').onclick = () => prompt('delete');
    $('send-selection').onclick = () => prompt('send');
    document.addEventListener('click', e => {
      if (!$('board-options').contains(e.target)) $('board-options').open = false;
    });

    function dropSelection(ids) {
      if (ids.has(host.current())) {
        stop();
        host.close();
      } else if (playing >= 0) {
        playing -= active.playlist.slice(0, playing).filter(id => ids.has(id)).length;
      }
      removeNodes(active, ids);
      completed = '';
      show(active, []);
      store.save();
    }
    $('board-remove').onclick = () => {
      const ids = host.selection();
      if (active.playlist.some(id => ids.has(id))) prompt('remove');
      else dropSelection(ids);
    };
    $('board-grid').onclick = () => {
      host.arrange();
      store.save();
    };

    // 查看、预选和提交是三个独立动作。合并卡按当前地点的实际 ID 记录。
    function pickStatus(id) {
      if (present.has(id)) return 'in-board';
      return selected.has(id) ? 'picked' : '';
    }

    function previewAction() {
      const id = host.current(), status = pickStatus(id), btn = $('source-current');
      btn.disabled = !id || status === 'in-board';
      btn.setAttribute('aria-pressed', String(status === 'picked'));
      btn.querySelector('use').setAttribute('href', status ? '#i-check' : '#i-plus');
      btn.querySelector('span').textContent = status === 'in-board' ? '已在图中' : status ? '已选 · 取消' : '选中此节点';
      btn.title = id || '';
    }

    function pickerStatus() {
      let available = 0, checked = 0;
      for (const row of sourceList.querySelectorAll('.source-row')) {
        const id = row.dataset.id, status = pickStatus(id);
        const box = row.querySelector('input');
        box.checked = status === 'picked';
        if (!box.disabled) ++available;
        if (box.checked) ++checked;
        row.querySelector('em').textContent = box.disabled ? '已在图中' : box.checked ? '已选' : '';
        row.querySelector('.source-copy').setAttribute('aria-pressed', String(box.checked));
        row.classList.toggle('current', id === host.current());
      }
      $('source-all').disabled = !available;
      $('source-all').checked = checked > 0 && checked === available;
      $('source-all').indeterminate = checked > 0 && checked < available;
      $('source-count').textContent = selected.size;
      $('source-count').classList.toggle('filled', !!selected.size);
      $('source-confirm').textContent = selected.size ? '添加 ' + selected.size + ' 个节点' : '添加到图中';
      $('source-confirm').disabled = $('source-clear').disabled = !selected.size;
      previewAction();
    }

    function highlightText(result, text, query) {
      const at = query ? text.toLowerCase().indexOf(query) : -1;
      if (at < 0) result.textContent = text;
      else result.replaceChildren(text.slice(0, at), element('mark', '', text.slice(at, at + query.length)), text.slice(at + query.length));
      return result;
    }

    // 只定位到剧本里的命中行，不改变游戏进度。点这一句仍走播放器原有的跳转逻辑。
    function matchDialogue(reveal) {
      if (!host.current()) return;
      const query = $('source-q').value.trim().toLowerCase(), box = $('text');
      if (!query && !box.querySelector('.source-dialogue mark')) return;
      let first;
      for (const line of box.querySelectorAll('.source-dialogue')) {
        const text = line.textContent;
        if (query && text.toLowerCase().replace(/\n/g, '').includes(query)) {
          highlightText(line, text, query);
          // 搜索索引拼接了同一句中的多行。跨行命中时保留原有换行并标出整句。
          if (!line.childElementCount) line.replaceChildren(element('mark', '', text));
          if (!first) first = line;
        } else if (line.childElementCount) line.textContent = text;
      }
      if (reveal && first) first.scrollIntoView({block:'nearest'});
    }

    function pickerPage(keepScroll = false) {
      const pages = Math.max(1, Math.ceil(rows.length / pageSize));
      page = Math.min(page, pages - 1);
      const top = keepScroll ? sourceList.scrollTop : 0;
      const query = $('source-q').value.trim().toLowerCase();
      $('source-page').textContent = (page + 1) + ' / ' + pages;
      $('source-total').textContent = rows.length + ' 个结果';
      $('source-prev').disabled = page === 0;
      $('source-next').disabled = page + 1 >= pages;
      const fragment = document.createDocumentFragment();
      for (const {node} of rows.slice(page * pageSize, (page + 1) * pageSize)) {
        const row = element('div', 'source-row');
        row.dataset.id = node.id;
        const input = element('input');
        input.type = 'checkbox';
        input.value = node.id;
        input.disabled = present.has(node.id);
        input.setAttribute('aria-label', '选择 ' + node.id);
        const copy = element('button', 'source-copy');
        const excerpt = sourceExcerpt(node, query);
        copy.title = [(input.disabled ? '定位 ' : '定位并切换选择 ') + node.id, node.title, excerpt].filter(Boolean).join('\n');
        const id = element('span', 'source-id');
        id.append(highlightText(element('span'), node.id, query), element('em'));
        copy.append(highlightText(element('strong'), node.title || node.id, query), highlightText(element('small'), excerpt, query), id);
        row.append(input, copy, button('play', '播放 ' + node.id, 'source-row-play'));
        fragment.append(row);
      }
      if (!rows.length) fragment.append(element('p', '', selectedOnly && !selected.size ? '还没有选中节点' : '没有匹配的节点'));
      sourceList.replaceChildren(fragment);
      sourceList.scrollTop = top;
      pickerStatus();
    }

    function filterSource(filter = sourceFilter, keep = false) {
      sourceFilter = filter;
      if (!keep) page = 0;
      const query = $('source-q').value;
      rows = matches(source, query);
      if (sourceFilter === 'scene') rows = rows.filter(r => r.node.kind === 'scene');
      if (sourceFilter === 'branch') rows = rows.filter(r => source.branches.has(r.node.id));
      if (selectedOnly) rows = rows.filter(r => selected.has(r.node.id));
      // 列表和图共享同一批搜索命中。任一地点匹配时高亮对应的合并卡。
      const ids = rows === source.rows ? null : new Set(rows.map(r => r.node.rep || r.node.id));
      const term = query.trim().toLowerCase();
      const hit = term && rows.length && (rows.length === 1 || rows[0].id === term) ? rows[0].node : null;
      host.filterSource(filter, ids, hit);
      pickerPage(keep);
      matchDialogue(false);
    }

    function pickNodes(ids, how = 'toggle') {
      if (!picking) return;
      const changed = [];
      for (const id of ids) {
        if (!id || present.has(id) || !host.lookup(id)) continue;
        const checked = how === 'toggle' ? !selected.has(id) : how === 'add';
        if (checked === selected.has(id)) continue;
        if (checked) selected.add(id);
        else selected.delete(id);
        changed.push(id);
      }
      if (!changed.length) return;
      host.markSource(changed);
      if (selectedOnly) filterSource(sourceFilter, true);
      else pickerStatus();
    }

    function sourcePreview(id) {
      if (!picking) return;
      previewAction();
      if (id) matchDialogue(true);
      if (id && innerWidth <= 920) togglePicker(false);
      if (id && !picker.hidden) {
        const index = rows.findIndex(r => r.node.id === id);
        if (index >= 0 && Math.floor(index / pageSize) !== page) {
          page = Math.floor(index / pageSize);
          pickerPage();
        }
      }
      for (const row of sourceList.querySelectorAll('.source-row')) {
        const current = row.dataset.id === id;
        row.classList.toggle('current', current);
        if (current && !picker.hidden) row.scrollIntoView({block:'nearest'});
      }
    }

    function togglePicker(visible) {
      picker.hidden = !visible;
      $('source-toggle').setAttribute('aria-expanded', String(visible));
    }

    function sourceTab(value) {
      if (selectedOnly === value) return;
      const q = $('source-q');
      if (selectedOnly !== null) {
        searchTabs[selectedOnly] = { query:q.value, filter:sourceFilter, page, top:sourceList.scrollTop };
      }
      selectedOnly = value;
      $('source-browse').setAttribute('aria-pressed', String(!value));
      $('source-selected').setAttribute('aria-pressed', String(value));
      const previous = searchTabs[value] || { query:'', filter:'all', page:0, top:0 };
      q.value = previous.query;
      q.placeholder = value ? '在待添加节点中搜索' : '搜索标题、台词或节点 ID';
      page = previous.page;
      filterSource(previous.filter, true);
      sourceList.scrollTop = previous.top;
    }

    function clearPicker() {
      picking = false;
      document.body.classList.remove('picking');
      selectedOnly = null;
      searchTabs = {};
      rows = [];
      sourceList.replaceChildren();
      selected.clear();
      present.clear();
    }

    function finishPicker(commit) {
      if (!picking) return;
      const ids = commit ? addNodes(active, selected) : [];
      clearPicker();
      document.body.classList.add('custom');
      const empty = !active.nodes.length;
      $('board-empty').hidden = !empty;
      $('board-guide').hidden = $('board-grid').disabled = empty;
      host.endPicker(active, ids);
      selection();
      updateQueue();
      if (ids.length) store.save();
      $('board-add').focus({preventScroll:true});
    }

    $('board-add').onclick = $('board-first').onclick = () => {
      if (!active || picking || !host.canBrowse()) return;
      stop();
      if (adding) mode(false);
      picking = true;
      present = new Set(active.nodes);
      $('source-target').textContent = $('source-target').title = active.name;
      document.body.classList.remove('custom');
      document.body.classList.add('picking');
      $('board-empty').hidden = true;
      togglePicker(innerWidth > 920);
      host.beginPicker();
      sourceTab(false);
      if (!picker.hidden) $('source-q').focus({preventScroll:true});
    };
    matchMedia('(max-width:920px)').addEventListener('change', e => {
      if (picking) togglePicker(!e.matches);
    });
    $('source-toggle').onclick = () => {
      togglePicker(picker.hidden);
      if (!picker.hidden) $('source-q').focus();
    };
    $('source-browse').onclick = () => sourceTab(false);
    $('source-selected').onclick = () => sourceTab(true);
    $('source-q').oninput = () => filterSource();
    $('source-q').onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing && rows.length) {
        e.preventDefault();
        host.locate(rows[0].node.id);
      }
    };
    $('source-current').onclick = () => pickNodes([host.current()]);
    sourceList.onclick = e => {
      const row = e.target.closest('.source-row');
      if (!row || e.target.closest('input')) return;
      const id = row.dataset.id;
      if (e.target.closest('.source-row-play')) return host.preview(id);
      host.locate(id);
      pickNodes([id]);
    };
    sourceList.onchange = e => pickNodes([e.target.value], e.target.checked ? 'add' : 'remove');
    $('source-all').onchange = e => {
      pickNodes(rows.slice(page * pageSize, (page + 1) * pageSize).map(r => r.node.id), e.target.checked ? 'add' : 'remove');
    };
    $('source-prev').onclick = () => { --page; pickerPage(); };
    $('source-next').onclick = () => { ++page; pickerPage(); };
    $('source-clear').onclick = () => pickNodes([...selected], 'remove');
    $('source-cancel').onclick = () => finishPicker(false);
    $('source-confirm').onclick = () => finishPicker(true);

    function queueRow(id, index) {
      const n = host.lookup(id);
      const row = element('li', 'queue-row');
      row.dataset.index = index;
      row.dataset.id = id;
      row.draggable = true;
      const handle = icon('grip');
      const play = element('button', 'item-title');
      play.dataset.action = 'play';
      play.title = '从第 ' + (index + 1) + ' 项播放 · ' + n.title + ' · ' + n.id;
      const info = element('span');
      info.append(element('strong', '', n.title || n.id), element('small', '', n.id));
      play.append(element('span', 'num', index + 1), info);
      const move = element('div', 'move-buttons');
      const up = button('up', '上移', 'up'), down = button('down', '下移', 'down');
      up.disabled = index + 1 === active.playlist.length;
      down.disabled = !index;
      move.append(up, down);
      row.append(handle, play, move, button('close', '移除这一项', 'remove'));
      return row;
    }
    function updateQueue(scroll) {
      const count = active ? active.playlist.length : 0, running = playing >= 0;
      document.body.classList.toggle('playing', running);
      $('queue-count').textContent = count;
      $('queue-add').disabled = !active || !active.nodes.length;
      $('queue-play').disabled = !count;
      $('queue-play').querySelector('use').setAttribute('href', running ? '#i-stop' : '#i-play');
      $('queue-play').querySelector('span').textContent = running ? '停止' : '播放';
      $('queue-play').title = running ? '停止列表播放' : '从第 1 项开始播放';
      $('queue-pause').disabled = !running;
      $('queue-pause').querySelector('use').setAttribute('href', paused ? '#i-play' : '#i-pause');
      $('queue-pause').querySelector('span').textContent = paused ? '继续' : '暂停';
      $('queue-next').disabled = !running || playing + 1 === count;
      $('queue-skip').hidden = !running;
      $('queue-skip').disabled = $('queue-next').disabled;
      $('queue-status').textContent = running
        ? (paused ? '已暂停' : '正在播放') + ' · ' + (playing + 1) + ' / ' + count
        : completed || (count ? '共 ' + count + ' 项 · 从下往上播放' : '等待添加播放项');
      $('queue-hint').textContent = adding ? '依次点击图中节点，可重复添加。按 Esc 完成。'
        : count ? '拖动排序，点标题或图中箭头开始播放。' : (active && active.nodes.length ? '点击「点选添加」，按顺序点选节点。' : '先向图中添加节点，再编排播放顺序。');
      const old = list.querySelector('.current');
      if (old) {
        old.classList.remove('current');
        old.removeAttribute('aria-current');
      }
      const current = list.children[playing];
      if (current) {
        current.classList.add('current');
        current.setAttribute('aria-current', 'step');
        if (scroll) current.scrollIntoView({block:'nearest'});
      }
      host.highlight(playing);
    }
    function renderList() {
      const fragment = document.createDocumentFragment();
      if (active) active.playlist.forEach((id, index) => fragment.append(queueRow(id, index)));
      list.replaceChildren(fragment);
      updateQueue();
    }
    function setOpen(value) {
      open = value;
      $('queue').hidden = !open;
      $('queue-toggle').setAttribute('aria-expanded', String(open));
    }
    function mode(value) {
      adding = value;
      document.body.classList.toggle('is-adding', value);
      $('queue-add').setAttribute('aria-pressed', String(value));
      $('queue-add').querySelector('use').setAttribute('href', value ? '#i-close' : '#i-plus');
      $('queue-add').querySelector('span').textContent = value ? '完成点选' : '点选添加';
      $('queue-done').hidden = !value;
      $('board-guide').querySelector('span').textContent = value
        ? '点选节点加入列表 · 可重复添加' : '拖动节点调整位置 · Ctrl 点选或框选多个节点';
      if (value) {
        stop();
        host.close();
        setOpen(innerWidth > 660);
      }
      selection();
      updateQueue();
    }
    function refresh() {
      document.body.classList.toggle('custom', !!active);
      const empty = !active || !active.nodes.length;
      $('board-empty').hidden = !active || !empty;
      $('board-guide').hidden = $('board-grid').disabled = empty;
      setOpen(open);
      renderList();
      mode(adding && !empty);
    }
    $('queue-toggle').onclick = () => setOpen(!open);
    $('queue-hide').onclick = () => setOpen(false);
    $('queue-add').onclick = () => mode(!adding);
    $('queue-done').onclick = () => mode(false);
    document.addEventListener('keydown', e => {
      if (form.open || !active || e.defaultPrevented || e.isComposing) return;
      if (picking) {
        if (e.key === 'Escape' && !$('bgveil').classList.contains('show') &&
            !document.body.classList.contains('graph-dragging') && !e.target.matches('select,textarea') &&
            !(e.target === $('source-q') && e.target.value)) {
          e.preventDefault();
          if (host.current()) host.close();
          else finishPicker(false);
        }
        return;
      }
      if (e.target.matches('input,select,textarea')) return;
      if (e.key === 'Escape') {
        if ($('board-options').open) $('board-options').open = false;
        else if (adding) mode(false);
      }
      if (e.key === 'Delete' && !$('board-remove').disabled) $('board-remove').click();
    });

    function append(id) {
      if (!active || !adding || !host.lookup(id)) return false;
      const index = active.playlist.push(id) - 1;
      completed = '';
      if (index) list.lastChild.querySelector('.up').disabled = false;
      list.append(queueRow(id, index));
      list.scrollTop = -list.scrollHeight;
      host.edges();
      updateQueue();
      store.save();
      return true;
    }
    function edit(from, to) {
      if (to == null) {
        if (playing === from) {
          stop();
          host.close();
        } else if (playing > from) --playing;
        active.playlist.splice(from, 1);
      } else {
        if (!moveItem(active.playlist, from, to)) return;
        if (playing === from) playing = to;
        else if (from < playing && to >= playing) --playing;
        else if (from > playing && to <= playing) ++playing;
      }
      completed = '';
      host.edges();
      renderList();
      if (to != null) list.children[to].scrollIntoView({block:'nearest'});
      store.save();
    }
    list.onclick = e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const i = +btn.closest('li').dataset.index;
      switch (btn.dataset.action) {
        case 'play': return start(i);
        case 'remove': return edit(i, null);
        case 'up': return edit(i, i + 1);
        case 'down': return edit(i, i - 1);
      }
    };
    let dragged, drop;
    function clearDrop() {
      if (drop) drop.classList.remove('before','after');
      drop = null;
    }
    list.ondragstart = e => {
      dragged = e.target.closest('li');
      if (!dragged) return;
      e.dataTransfer.setData('text/plain', dragged.dataset.id);
      e.dataTransfer.effectAllowed = 'move';
      dragged.classList.add('dragging');
      list.classList.add('sorting');
    };
    function markDrop(e) {
      if (!dragged) return;
      e.preventDefault();
      clearDrop();
      drop = e.target.closest('li');
      if (!drop) {
        // 行间留白也能放下，选择指针下方最近的那一项。
        let lo = 0, hi = list.children.length - 1;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (list.children[mid].getBoundingClientRect().top > e.clientY) lo = mid + 1;
          else hi = mid;
        }
        drop = list.children[lo];
      }
      const rect = drop.getBoundingClientRect();
      drop.classList.add(e.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
    }
    list.ondragenter = list.ondragover = markDrop;
    list.ondragend = () => {
      list.classList.remove('sorting');
      if (dragged) dragged.classList.remove('dragging');
      dragged = null;
      clearDrop();
    };
    list.ondrop = e => {
      if (!dragged) return;
      markDrop(e);
      const from = +dragged.dataset.index;
      // DOM 和播放顺序一致；显示时第 1 项在底部，上边缘对应更靠后的插入位。
      const to = +drop.dataset.index + Number(drop.classList.contains('before'));
      list.ondragend();
      edit(from, to > from ? to - 1 : to);
    };

    function start(index) {
      if (!active || picking || !active.playlist[index]) return;
      if (adding) mode(false);
      playing = index;
      completed = '';
      paused = advancing = false;
      updateQueue(true);
      host.play(active.playlist[index]);
    }
    function stop(message = '') {
      if (playing < 0) return;
      playing = -1;
      completed = message;
      paused = advancing = false;
      host.end();
      updateQueue();
    }
    function advance() {
      if (playing < 0) return false;
      if (paused) advancing = true;
      else if (playing + 1 < active.playlist.length) start(playing + 1);
      else {
        stop('已播完 · 共 ' + active.playlist.length + ' 项');
        return false;
      }
      return true;
    }
    function pause(value) {
      if (playing < 0) return;
      paused = value;
      if (!paused && advancing) return advance();
      updateQueue();
    }
    $('queue-next').onclick = $('queue-skip').onclick = () => start(playing + 1);
    function stopPlayback() {
      stop('已停止');
      host.close();
    }
    $('queue-play').onclick = () => playing < 0 ? start(0) : stopPlayback();
    $('queue-pause').onclick = () => host.pause(!paused);

    return {
      reset, lock, selection, append, start, advance, stop, stopPlayback, pause, mayLeave,
      pickStatus, pickNodes, sourcePreview, filterSource,
      get adding() { return adding; },
      get index() { return playing; },
      get nextId() { return playing >= 0 ? active.playlist[playing + 1] : null; },
      save: () => store.save(), flush: () => store ? store.flush() : Promise.resolve(true)
    };
  }

  const api = { CARD_HEIGHT, emptyGraph, addNodes, removeNodes, moveItem, layout, matches, sourceExcerpt, routes, geometry, labelPlacer,
    createArrow, positionArrow, drawArrow, storage, mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.StageCustom = api;
})();
