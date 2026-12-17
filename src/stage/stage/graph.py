"""把执行单元切成节点，并连成有向图。

事件页按玩家选项拆分。公共前缀只执行一次，汇合后的指令沿各分支独立运行。

边 = 控制流：
  * 同一条分支内的顺序
  * 分支点 → 各分支入口（边上写条件/选项）
  * 事件页 i → 页 i+1（边上写页条件）
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

from rpgcg import detect as detect_mod
from rpgcg import loaders
from rpgcg.model import GameData, Line
from rpgcg.simulate import Interpreter

MAX_LINES_PER_NODE = 14
MIN_LINES_PER_NODE = 2

_SCENE_MARK = re.compile(r"^[★☆〇○●◎《【\[]")


# --------------------------------------------------------------------------- 模型


def _display_blocks(line: Line) -> list[dict]:
    blocks = []
    # 每个可见分支记录到达它所需的判断结果。路径含公共事件调用位置。
    tests = {}
    previous = ""
    for label, block in zip(line.branch, line.branch_blocks):
        in_range = previous == "range" or bool(block.case)
        if block.command:
            tests[block.command] = block.positive
        if previous not in ("and", "range") and block.relation != "else-if":
            if block.case:
                group, variable, label = block.case
                blocks.append({"id": -group, "label": f"根据变量 {variable}"})
            elif previous == "else-if":
                label = "否则如果：" + label[3:] if block.positive else "否则"
            item = {"id": block.key, "label": label,
                    "structure": block.case[0] if block.case else block.structure}
            if tests:
                item["tests"] = tests
                if block.exhaustive or not block.positive:
                    item["required"] = True
            blocks.append(item)
        elif previous == "and":
            blocks[-1]["label"] += " 且 " + label.removeprefix("条件：")
        previous = block.relation
        if previous == "and" and in_range:
            previous = "range"
        if not previous:
            tests = {}
    return blocks


@dataclass
class Node:
    id: str
    unit: str  # 所属执行单元
    order: int  # 单元内顺序
    branch: list[str] = field(default_factory=list)
    lines: list[Line] = field(default_factory=list)
    cgs: list[str] = field(default_factory=list)
    ce: list[str] = field(default_factory=list)
    title: str = ""
    kind: str = "scene"
    source: dict = field(default_factory=dict)
    # 内容重复的节点：同一组只画一张卡（代表节点 group=[全部 id]），
    # 其它成员 hidden=True、rep=代表 id。数据仍然保留，因为每处的坐标不同，
    # 都要能单独回放（卡片下方的下拉列表就是选这个）。
    hidden: bool = False
    rep: str = ""
    group: list[str] = field(default_factory=list)

    @property
    def text(self) -> str:
        return "\n".join("".join(ln.text) for ln in self.lines if ln.text)

    @property
    def first_text(self) -> str:
        for ln in self.lines:
            t = "".join(ln.text).strip()
            if t:
                return t
        return ""

    def to_dict(self, line_cache=None) -> dict:
        # 汇合段共享同一个只读 lines 列表，序列化时也只生成一次图层和条件块。
        cached = line_cache.get(id(self.lines)) if line_cache is not None else None
        d = {
            "id": self.id,
            "unit": self.unit,
            "order": self.order,
            "branch": list(self.branch),
            "title": self.title,
            "kind": self.kind,
            "cgs": list(self.cgs),
            "ce": list(self.ce),
            "source": dict(self.source),
            "firstText": self.first_text,
            "lineCount": len(self.lines),
            "lines": cached if cached is not None else [
                {
                    # cmd 是这条对话在「执行单元指令表」里的下标（101 的位置），
                    # dp 是它套了几层公共事件（117 inline 的深度）。
                    # 引擎回放时靠这两个数认出「面板上的第 n 句」到底是哪条指令：
                    # 条件分支/选项会把没走到的句子也算进 lines，靠序号对不上。
                    "cmd": ln.src.get("cmd"),
                    "dp": len(ln.src.get("ce") or []),
                    "calls": ln.src.get("calls", []),
                    "t": list(ln.text),
                    "c": list(ln.comments),
                    "b": list(ln.branch),
                    "blocks": _display_blocks(ln),
                    "p": [p.to_dict() for p in ln.pics],
                    "balloon": list(ln.balloon),
                }
                for ln in self.lines
            ],
        }
        if line_cache is not None:
            line_cache[id(self.lines)] = d["lines"]
        if self.hidden:
            d["hidden"] = True
            d["rep"] = self.rep
        if self.group:
            d["group"] = list(self.group)
        return d


@dataclass
class Graph:
    game: GameData
    nodes: list[Node] = field(default_factory=list)
    edges: list[dict] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


# --------------------------------------------------------------------------- 切分


def _split_unit(
    unit_key: str,
    ctx: dict,
    lines: list[Line],
    entry: dict | None = None,
    cmds: list[dict] | None = None,
) -> list[Node]:
    """先保留整页，待跨页关系确定后再拆分选项。"""
    if not lines:
        return []
    node = Node(
        id=unit_key,
        unit=unit_key,
        order=0,
        branch=[],
        lines=list(lines),
        source=_source_of(ctx, lines, entry, cmds),
    )
    _refresh(node)
    return [node]


_DIR_DX = {1: -1, 2: 0, 3: 1, 4: -1, 6: 1, 7: -1, 8: 0, 9: 1}
_DIR_DY = {1: 1, 2: 1, 3: 1, 4: 0, 6: 0, 7: -1, 8: -1, 9: -1}


def _first_message_at(cmds: list[dict]) -> int:
    for i, c in enumerate(cmds or []):
        if int(c.get("code", 0)) == 101:
            return i
    return len(cmds or [])


def _landing(ctx: dict, cmds: list[dict] | None, entry: dict | None):
    """这一页开始播放时，玩家应该站在哪。

    返回 (px, py, anchor, why)：
      * px/py 不是 None → 精确落点（201 传送点 / 每图进图落点）
      * anchor 不是 None 且 px/py 是 None → 「大致应该在这附近」，
        由引擎自己去挑最近能站的格子（NPC 脚下不一定能站）
    """
    try:
        map_id = int(ctx.get("map") or 0)
    except (TypeError, ValueError):
        map_id = 0

    # 1) 第一句对话之前就 201 把自己传送到这张图：用作者写的坐标
    head = (cmds or [])[:_first_message_at(cmds)]
    for c in head:
        if int(c.get("code", 0)) != 201:
            continue
        p = c.get("parameters") or []
        try:
            if len(p) >= 4 and int(p[0]) == 0 and int(p[1]) == map_id:
                return int(p[2]), int(p[3]), None, "transfer"
        except (TypeError, ValueError):
            continue

    # 2) 事件页：走到事件格上（玩家触碰）或站到事件正前方（决定键触发）
    trig = int(ctx.get("trigger") or 0)
    ex, ey = ctx.get("evx"), ctx.get("evy")
    if ex is not None and ey is not None:
        try:
            ex, ey = int(ex), int(ey)
        except (TypeError, ValueError):
            ex = ey = None
    if ex is not None and not (ex == 0 and ey == 0) and trig in (0, 1, 2):
        if trig == 1:
            # 低于或高于角色的事件即使有火焰等图像，也是在事件格上触发。
            blocks_tile = ctx.get("hasSprite") and ctx.get("priorityType", 1) == 1
            return None, None, [ex, ey], ("touch-front" if blocks_tile else "touch")
        d = int(ctx.get("evdir") or 2)
        return None, None, [ex + _DIR_DX.get(d, 0), ey + _DIR_DY.get(d, 1)], "front"

    # 3) 自动/并行（控制器事件）或事件在 (0,0)：沿用「这张图第一次被走进去」的落点
    if entry:
        e = entry.get(map_id)
        if e and e[0] is not None:
            return int(e[0]), int(e[1]), [int(e[0]), int(e[1])], "entry"
    return None, None, None, "none"


def _cmd_targets(game: GameData, cmds: list[dict], seen: set[int] | None = None) -> list[int]:
    """一页里 205（设置移动路线）的目标事件号，公共事件跟着内联展开。

    205 的参数：p[0] < 0 = 玩家，0 = 本事件，> 0 = 指定事件。
    """
    out: list[int] = []
    seen = seen if seen is not None else set()
    for c in cmds or []:
        code = int(c.get("code", 0))
        p = c.get("parameters") or []
        if code == 205:
            if not p:
                continue
            try:
                tid = int(p[0])
            except (TypeError, ValueError):
                continue
            if tid > 0:
                out.append(tid)
        elif code == 117:
            if not p:
                continue
            try:
                cid = int(p[0])
            except (TypeError, ValueError):
                continue
            if cid in seen:
                continue
            seen.add(cid)
            ce = game.common_events.get(cid)
            if ce:
                out.extend(_cmd_targets(game, ce.get("list") or [], seen))
    return out


def _face_hint(game: GameData, ctx: dict, cmds: list[dict]) -> int:
    """隐形踩点格该朝哪：指向这一页移动路线「在操作的那个人」。

    3-5-1 那四个踩点事件的页朝向一律是「下」，可它们分列大叔上下两侧：
    站在下面那两格时按页朝向就是背对大叔，开场那句 `move forward` 还会把人
    往反方向带走两格。作者自己在 ev42 那页写了「把玩家转成朝上」，说明意图
    就是「先面朝场景主体再开始」——这里按同一意图推出来。

    只给 land == "touch"（隐形踩点格）用；返回 0 表示推不出来。
    """
    targets = _cmd_targets(game, cmds)
    if not targets:
        return 0
    # 出现次数多的更可信：同一个人往往被连着操作好几次（变速、走路）
    best = max(set(targets), key=lambda t: (targets.count(t), -t))
    if best == int(ctx.get("event") or 0):
        return 0
    try:
        ex, ey = int(ctx.get("evx")), int(ctx.get("evy"))
    except (TypeError, ValueError):
        return 0
    m = game.maps.get(int(ctx.get("map") or 0)) or {}
    ev = None
    for e in m.get("events") or []:
        if e and int(e.get("id") or 0) == best:
            ev = e
            break
    if not ev:
        return 0
    dx = int(ev.get("x") or 0) - ex
    dy = int(ev.get("y") or 0) - ey
    if dx == 0 and dy == 0:
        return 0
    if abs(dy) >= abs(dx):
        return 2 if dy > 0 else 8
    return 6 if dx > 0 else 4


def _source_of(
    ctx: dict,
    lines: list[Line],
    entry: dict | None = None,
    cmds: list[dict] | None = None,
) -> dict:
    """来源信息。

    src.map 必须是「事件指令所在的地图」——回放时要拿它去取 $dataMap.events[id].pages[页]，
    取错地图就是 no-page。

    落点按**节点**算，不再是「一张图一个点」（那会让同一张图的几十个节点全站在
    地图入口）：玩家触碰的页站事件格上，决定键的页站事件正前方，自动/并行页才回退到
    进图落点；页里自己写了 201 的用 201 的坐标。
    """
    src = dict(ctx)
    src["startCmd"] = 0
    px, py, anchor, why = _landing(ctx, cmds, entry)
    if px is not None:
        src["px"], src["py"] = px, py
    else:
        src.pop("px", None)
        src.pop("py", None)
    src["anchor"] = anchor
    src["land"] = why
    ces: list[str] = []
    for ln in lines:
        for ce in ln.src.get("ce") or []:
            if ce and ce not in ces:
                ces.append(ce)
    src["ce"] = ces
    return src


def _map_entries(game: GameData) -> dict[int, tuple[int, int, int]]:
    """从起始地图出发，沿「场所移动」推一遍：每张地图第一次是被从哪里放进去的。

    这游戏没有单独的转移表，但 201 指令链就是玩家真实走过的路线：
    System.json 指定起点 → 每张地图上最早的一条出图传送 → 目标地图的落点。
    """
    start_map = int(game.system.get("startMapId") or 0)
    start_x = int(game.system.get("startX") or 0)
    start_y = int(game.system.get("startY") or 0)
    entry: dict[int, tuple[int, int, int]] = {}
    if start_map:
        entry[start_map] = (start_x, start_y, -1)

    # 按来源地图收集出图传送：(to, x, y, 排序键)
    edges: dict[int, list[tuple[int, int, int, tuple]]] = {}
    for mid in sorted(game.maps):
        for ev in game.maps[mid].get("events") or []:
            if not ev:
                continue
            for pi, pg in enumerate(ev.get("pages") or []):
                for cmd in pg.get("list") or []:
                    if int(cmd.get("code", 0)) != 201:
                        continue
                    p = cmd.get("parameters") or []
                    if len(p) < 4 or int(p[0]) != 0:
                        continue
                    edges.setdefault(mid, []).append(
                        (int(p[1]), int(p[2]), int(p[3]), (ev.get("id") or 0, pi))
                    )

    # BFS：每张图取「最早能到达它的那条传送」
    from collections import deque

    q = deque([start_map])
    seen = {start_map}
    while q:
        cur = q.popleft()
        for to, x, y, _k in sorted(edges.get(cur, ()), key=lambda e: e[3]):
            if to in seen:
                continue
            seen.add(to)
            entry[to] = (x, y, cur)
            q.append(to)
    return entry


def _is_boundary(cur: list[Line], ln: Line) -> bool:
    # 分支变了 → 断
    if list(ln.branch) != list(cur[-1].branch):
        return True
    # 硬转场 → 断
    if ln.hard_break_before:
        return True
    # 作者写了场景标题 → 断（但要够长，别把一句旁白切成两半）
    for c in ln.comments:
        if _SCENE_MARK.match(c) and len(cur) >= MIN_LINES_PER_NODE:
            return True
    return False


def _mergeable(prev: Node, cur: list[Line], branch: list[str]) -> bool:
    return (
        not cur
        and prev.branch == branch
        and len(prev.lines) + len(cur) <= MAX_LINES_PER_NODE
    )


def _refresh(node: Node) -> None:
    cgs: list[str] = []
    ces: list[str] = []
    for ln in node.lines:
        for p in ln.pics:
            if p.name and p.name not in cgs:
                cgs.append(p.name)
        for c in ln.src.get("ce") or []:
            if c not in ces:
                ces.append(c)
    node.cgs = cgs
    node.ce = ces
    node.kind = "scene" if cgs else "talk"
    node.title = _title(node)


def _title(node: Node) -> str:
    for ln in node.lines[:2]:
        for c in ln.comments:
            if _SCENE_MARK.match(c):
                return _clean(c)
    if node.ce:
        return _clean(node.ce[-1])
    src = node.source
    name = (src.get("eventName") or "").strip()
    if name and name not in ("事件", "EV", "event") and not re.fullmatch(r"事件\s*\d+", name):
        return _clean(name)
    if node.cgs:
        return _clean(re.sub(r"^\d+[_\-\s]*", "", node.cgs[0]))
    text = node.first_text
    if text:
        t = re.sub(r"^[^\w\u3040-\u30ff\u4e00-\u9fff]+", "", text)
        return t[:16] + ("…" if len(t) > 16 else "")
    return f"节点{node.order}"


def _clean(text: str) -> str:
    for ch in "★☆〇○●◎《》【】[]":
        text = text.replace(ch, "")
    text = text.strip(" 　:：-—·")
    text = re.sub(r"\s+", " ", text)
    return text.rstrip("。、，！？!?…♡~～\"'”’』」")[:50] or "未命名"


# --------------------------------------------------------------------------- 连边


def _build_edges(graph: Graph) -> None:
    by_unit: dict[str, list[Node]] = {}
    for n in graph.nodes:
        by_unit.setdefault(n.unit, []).append(n)

    edges: list[dict] = []
    for unit, nodes in by_unit.items():
        nodes.sort(key=lambda n: n.order)
        last_at_path: dict[tuple, Node] = {}
        for node in nodes:
            path = tuple(node.branch)
            # 1) 同路径顺序边
            prev_same = last_at_path.get(path)
            if prev_same is not None and prev_same is not node:
                edges.append({"from": prev_same.id, "to": node.id, "kind": "next", "label": ""})
            else:
                # 2) 分支入口：找最长前缀（只找严格前缀 —— 整条路径已经在上面
                # 的「同路径顺序边」里处理过了；从 len-1 起找，分支的第一个节点
                # 才会连到选项点，否则每个分支入口都会变成孤立节点）
                parent = None
                for k in range(len(path) - 1, -1, -1):
                    p = path[:k]
                    cand = last_at_path.get(p)
                    if cand is not None:
                        parent = (p, cand)
                        break
                if parent is not None:
                    p, cand = parent
                    label = path[len(p)] if len(path) > len(p) else ""
                    edges.append(
                        {"from": cand.id, "to": node.id, "kind": "branch", "label": label}
                    )
            last_at_path[path] = node

    graph.edges = edges


def _reaches(adj: dict[str, set[str]], src: str, dst: str) -> bool:
    """src 能否沿现有边走到 dst（用来自检新加的一条边会不会成环）。"""
    if src == dst:
        return True
    stack = [src]
    seen = {src}
    while stack:
        v = stack.pop()
        for w in adj.get(v, ()):
            if w == dst:
                return True
            if w not in seen:
                seen.add(w)
                stack.append(w)
    return False


START_ID = "__start__"


def _dup_key(n: Node):
    """「内容完全一样」的指纹：对话正文 + 注释 + CG + 页条件。"""
    cond = (n.source or {}).get("conditions") or {}
    return (
        tuple(tuple(ln.text) for ln in n.lines),
        tuple(tuple(ln.comments) for ln in n.lines),
        tuple(n.cgs),
        (
            bool(cond.get("switch1Valid")), cond.get("switch1Id") or 0,
            bool(cond.get("switch2Valid")), cond.get("switch2Id") or 0,
            bool(cond.get("selfSwitchValid")), cond.get("selfSwitchCh") or "",
        ),
    )


def _merge_duplicates(graph: Graph) -> None:
    """内容一样的多个节点合成「一张卡 + 下拉选位置」。

    作者会把同一个事件复制到地图上好几个格子（街头遭遇、市民），
    每份是独立的 event、坐标不同，所以数据不能删——删了就没法在那些位置回放。
    这里只给它们分组：代表节点 group=[全部 id]，其余 hidden=True + rep=代表 id。
    前端只画代表卡，卡下方的下拉列表选具体哪一处。
    """
    groups: dict[tuple, list[Node]] = {}
    for n in graph.nodes:
        if n.source.get("hasChoices"):
            continue
        groups.setdefault(_dup_key(n), []).append(n)

    for members in groups.values():
        if len(members) < 2:
            continue
        # 同一个执行单元里的两页内容一样也不合并：它们是同一事件的先后页
        if len({m.unit for m in members}) != len(members):
            continue
        members.sort(key=lambda n: (
            (n.source or {}).get("map") or 0,
            (n.source or {}).get("event") or 0,
            (n.source or {}).get("page") or 0,
        ))
        _group_cards(members)


def _group_cards(members: list[Node]) -> None:
    rep = members[0]
    rep.group = [m.id for m in members]
    for m in members[1:]:
        m.hidden = True
        m.rep = rep.id


def _comparison_segment(node: Node) -> list[dict]:
    """仅比较根节点时跳过开场的主角定向路线，不修改回放指令。"""
    segment = node.source["segment"]
    if node.id != node.unit:
        return segment
    start = 0
    while start < len(segment):
        cmd = segment[start]
        params = cmd.get("parameters") or []
        if cmd["code"] != 205 or cmd.get("indent") or len(params) < 2 or params[0] != -1:
            break
        route = params[1]
        if not isinstance(route, dict) or route.get("repeat"):
            break
        steps = [step["code"] for step in route.get("list", []) if step.get("code")]
        if not steps or any(code not in (16, 17, 18, 19) for code in steps):
            break
        start += 1
        # 505 是编辑器为这条路线写出的逐步副本。
        while start < len(segment) and segment[start]["code"] == 505:
            start += 1
    return segment[start:] if start else segment


def _merge_choice_trees(graph: Graph) -> None:
    """按完整选项树合并显示。保留原始边、节点深度和回放父链。"""
    trees: dict[str, list[Node]] = {}
    for node in graph.nodes:
        if node.source.get("hasChoices"):
            trees.setdefault(node.unit, []).append(node)

    groups = {}
    segment_ids, segment_keys = {}, {}
    for tree in trees.values():
        tree.sort(key=lambda n: n.order)
        root = tree[0].source
        # 指令段包含无对白分支的动作。按相对路径比较，避免事件 ID 和落点影响匹配。
        parts = []
        for node in tree:
            choice = node.source.get("choice") or {}
            targets = [(idx, target[len(node.unit):]) for idx, target in choice.get("targets", {}).items()]
            # 汇合段可能被整棵树反复引用。只将其完整内容比较一次，树键中用编号代替。
            # 根节点额外忽略定向，不能与子节点共用同一条比较结果。
            identity = (id(node.source["segment"]), node.id == node.unit)
            if identity not in segment_ids:
                value = json.dumps(_comparison_segment(node), sort_keys=True, ensure_ascii=False)
                segment_ids[identity] = segment_keys.setdefault(value, len(segment_keys))
            parts.append((node.id[len(node.unit):], node.branch, segment_ids[identity],
                          choice.get("params"), targets))
        key = json.dumps([root.get("conditions"), root.get("trigger"), parts],
                         sort_keys=True, ensure_ascii=False)
        groups.setdefault(key, []).append(tree)

    for matches in groups.values():
        if len(matches) > 1:
            for members in zip(*matches):
                _group_cards(list(members))


def _remap_edges(graph: Graph) -> None:
    """合并重复节点之后，把边的端点改到代表节点，去掉自环和重复边。

    6 个僵尸变体各自连了同一条边，合并后就成了 6 条一模一样的边；
    `node_parents()`、图上绘制、导出都要用干净的那一份。
    """
    rep = {n.id: (n.rep or n.id) for n in graph.nodes}
    out: list[dict] = []
    seen: set = set()
    for e in graph.edges:
        a = rep.get(e["from"], e["from"])
        b = rep.get(e["to"], e["to"])
        if a == b:
            continue
        key = (a, b, e["kind"], e.get("label") or "")
        if key in seen:
            continue
        seen.add(key)
        d = dict(e)
        d["from"], d["to"] = a, b
        out.append(d)
    graph.edges = out


def _add_start_node(graph: Graph) -> None:
    """没有前置的节点统一挂到一个虚拟「起点」上。

    以前用 `_build_order_edges` 按（地图,事件,页）把无前置节点串成一条虚线链，
    于是 8 个「市民」被硬连成 102→103→…→108 并推到图的最末端，看起来像主线。
    那条链是假的：这些页没有页条件、也不在任何页链里，就是「走上去就触发」。

    现在改成：加一个不可播的虚拟节点 `__start__`（起点），
    虚线连到所有（按代表节点算）没有真实入边的节点。图里只有一个起点，
    但这些节点之间**没有**任何顺序关系。
    """
    rep_of = {n.id: (n.rep or n.id) for n in graph.nodes}
    incoming = {rep_of.get(e["to"], e["to"]) for e in graph.edges}

    roots = [n for n in graph.nodes if not n.hidden and n.id not in incoming]
    if not roots:
        return

    roots.sort(key=lambda n: (
        (n.source or {}).get("map") or 0,
        (n.source or {}).get("event") or 0,
        (n.source or {}).get("page") or 0,
    ))
    start = Node(
        id=START_ID,
        unit=START_ID,
        order=-1,
        lines=[],
        title="起点",
        kind="start",
        source={"virtual": True, "map": 0, "page": 0},
    )
    for n in roots:
        graph.edges.append(
            {"from": START_ID, "to": n.id, "kind": "entry", "label": "独立入口（无前置）"}
        )
    graph.nodes.append(start)


def _build_switch_edges(graph: Graph, unit_info) -> None:
    """A 打开开关 S，B 的某页要求 S 开启 → A 末节点 → B 首节点。

    这是这个游戏真正的推进关系（作者用开关当章节锁）。

    关键：开关也可能是**没有台词的页**打开的（地图上的踩点格 → 调公共事件 →
    设开关）。这种页不构成节点，边就断了（`m3e35p4` 只剩「起点」就是这个原因）。
    所以这里做「穿透」：设置者没有台词，就沿它自己的 needs 继续往上找，
    最多 MAX_HOPS 跳，连到第一个有台词的节点。
    """
    MAX_HOPS = 4
    by_unit: dict[str, Node] = {}
    for n in graph.nodes:
        by_unit[n.unit] = n

    setters: dict[int, list[tuple[int, str]]] = {}
    needs_of: dict[str, list[int]] = {}
    for unit_key, ctx, _lines, on, _cmds in unit_info:
        order = (ctx.get("map") or 0) * 100000 + (ctx.get("event") or 0) * 100 + (ctx.get("page") or 0)
        needs_of[unit_key] = list(ctx.get("needs") or [])
        for sw in on:
            setters.setdefault(sw, []).append((order, unit_key))
    candidates = {sw: sorted(set(items))[-2:] for sw, items in setters.items()}
    # 重复边和成环检查都使用同一张邻接表，新加入的开关边必须立即可见。
    adj: dict[str, set[str]] = {}
    for edge in graph.edges:
        adj.setdefault(edge["from"], set()).add(edge["to"])

    def resolve(sw: int, hops: int, seen: set, chain: list[str]) -> list[tuple[str, int, list[str]]]:
        """打开 sw 的**有台词**单元 [(unit, 穿透了几跳, 途经的无台词页)]。"""
        out: list[tuple[str, int, list[str]]] = []
        for _o, u in candidates.get(sw, ()):
            if u in seen:
                continue
            if u in by_unit:
                out.append((u, hops, list(chain)))
            elif hops < MAX_HOPS:
                seen.add(u)
                chain.append(u)
                for sw2 in needs_of.get(u, []):
                    out.extend(resolve(sw2, hops + 1, seen, chain))
                chain.pop()
        return out

    def add_edge(src_node: Node, target: Node, sw: int, hops: int, chain: list[str]) -> None:
        if src_node is target or target.id in adj.get(src_node.id, ()):
            return
        if _reaches(adj, target.id, src_node.id):
            return
        edge = {
            "from": src_node.id,
            "to": target.id,
            "kind": "switch",
            "switchId": sw,
            "label": f"开关{sw}开启" + (f"（经 {hops} 跳无台词页）" if hops else ""),
        }
        units = []
        for unit in reversed(chain):
            match = re.fullmatch(r"m(\d+)e(\d+)p(\d+)", unit)
            if match:
                units.append(list(map(int, match.groups())))
        if units:
            edge["pre"] = units
        graph.edges.append(edge)
        adj.setdefault(src_node.id, set()).add(target.id)

    for unit_key, ctx, _lines, _on, _cmds in unit_info:
        target = by_unit.get(unit_key)
        if target is None:
            continue
        for sw in needs_of.get(unit_key, []):
            for src_unit, hops, chain in resolve(sw, 0, {unit_key}, []):
                src_node = by_unit.get(src_unit)
                if src_node is None:
                    continue
                add_edge(src_node, target, sw, hops, chain)


def _build_page_edges(graph: Graph) -> None:
    """同一事件的页 i 末节点 → 页 i+1 首节点（带页条件）。"""
    by_page: dict[tuple, list[Node]] = {}
    for n in graph.nodes:
        src = n.source
        if not src.get("map") or src.get("event") is None:
            continue
        by_page.setdefault((src["map"], src["event"], src.get("page")), []).append(n)

    for (map_id, ev_id, page), nodes in by_page.items():
        nxt = by_page.get((map_id, ev_id, page + 1))
        if not nxt:
            continue
        a = sorted(nodes, key=lambda n: n.order)[-1]
        b = sorted(nxt, key=lambda n: n.order)[0]
        graph.edges.append(
            {"from": a.id, "to": b.id, "kind": "page", "label": f"页条件满足 → 第{page + 2}页"}
        )


# --------------------------------------------------------------------------- 分层


def _scc(ids: list[str], adj: dict[str, list[str]]) -> list[list[str]]:
    """强连通分量（Kosaraju，迭代写，不爆栈）。"""
    visited: set[str] = set()
    post: list[str] = []
    for root in ids:
        if root in visited:
            continue
        visited.add(root)
        stack: list[tuple[str, int]] = [(root, 0)]
        while stack:
            v, i = stack[-1]
            if i < len(adj[v]):
                stack[-1] = (v, i + 1)
                w = adj[v][i]
                if w not in visited:
                    visited.add(w)
                    stack.append((w, 0))
            else:
                post.append(v)
                stack.pop()

    radj: dict[str, list[str]] = {v: [] for v in ids}
    for v in ids:
        for w in adj[v]:
            radj[w].append(v)

    comps: list[list[str]] = []
    seen: set[str] = set()
    for root in reversed(post):
        if root in seen:
            continue
        seen.add(root)
        comp: list[str] = []
        stack = [root]
        while stack:
            v = stack.pop()
            comp.append(v)
            for w in radj[v]:
                if w not in seen:
                    seen.add(w)
                    stack.append(w)
        comps.append(comp)
    return comps


def _directed_depths(adj: dict[str, list[str]]) -> dict[str, int]:
    """先按拓扑序计算最长路，只对环及其下游做强连通分量分解。"""
    from collections import deque

    indeg = dict.fromkeys(adj, 0)
    for outs in adj.values():
        for d in outs:
            indeg[d] += 1
    depth = dict.fromkeys(adj, 0)
    q = deque(c for c, d in indeg.items() if d == 0)
    while q:
        c = q.popleft()
        for d in adj[c]:
            if depth[d] < depth[c] + 1:
                depth[d] = depth[c] + 1
            indeg[d] -= 1
            if indeg[d] == 0:
                q.append(d)
    remaining = [n for n, count in indeg.items() if count]
    if remaining:
        # 剩余节点的出边只会指向剩余节点。Kosaraju 按缩点后的拓扑序返回各分量。
        for component in _scc(remaining, adj):
            level = max(depth[n] for n in component)
            members = set(component)
            for n in component:
                depth[n] = level
                for child in adj[n]:
                    if child not in members and depth[child] <= level:
                        depth[child] = level + 1
    return depth


def _ranks(graph: Graph) -> dict[str, int]:
    """构图阶段用于选择主父的深度。"""
    adj: dict[str, list[str]] = {n.id: [] for n in graph.nodes}
    for e in graph.edges:
        a, b = e.get("from"), e.get("to")
        if a in adj and b in adj:
            adj[a].append(b)
    return _directed_depths(adj)


def display_layout(graph: dict) -> dict:
    """为默认布局及两种连线优先布局计算层级。"""
    nodes = graph.get("nodes", [])
    visible = {
        n["id"]: n for n in nodes
        if not n.get("hidden") and n.get("kind") != "start" and not (n.get("source") or {}).get("virtual")
    }
    reps = {n["id"]: n.get("rep") or n["id"] for n in nodes}
    adj: dict[str, list[str]] = {nid: [] for nid in visible}
    links: list[tuple[int, str, str]] = []
    switches: dict[tuple[str, str], dict[str, list[int]]] = {}
    edges = graph.get("edges", [])
    for index, edge in enumerate(edges):
        kind = edge.get("kind")
        if kind in ("entry", "order") or (edge.get("weak") and kind not in ("page", "switch")):
            continue
        a, b = reps.get(edge.get("from")), reps.get(edge.get("to"))
        if a not in adj or b not in adj or a == b:
            continue
        adj[a].append(b)
        links.append((index, a, b))
        if kind == "switch" and not edge.get("weak"):
            match = re.search(r"开关(\d+)", edge.get("label") or "")
            if match:
                sources = switches.setdefault((b, match[1]), {})
                sources.setdefault(a, []).append(index)

    # 沿用完整关系的深度选择主 OR，避免删去备选关系后反复重判主来源。
    reference_depth = _directed_depths(adj)

    def source_key(nid: str) -> tuple:
        source = visible[nid].get("source") or {}
        return (reference_depth[nid], source.get("map") or 0, source.get("event") or 0,
                source.get("page") or 0, nid)

    roles = {}
    for sources in switches.values():
        if len(sources) < 2:
            continue
        primary = min(sources, key=source_key)
        for nid, indexes in sources.items():
            for index in indexes:
                roles[index] = "main" if nid == primary else "other"

    retained = [(i, a, b) for i, a, b in links if roles.get(i) != "other"]
    layout_adj: dict[str, list[str]] = {nid: [] for nid in visible}
    for _, a, b in retained:
        layout_adj[a].append(b)
    depth = _directed_depths(layout_adj) if roles else reference_depth

    def prefer(preferred: str, fallback: str) -> dict:
        incoming, outgoing = set(), set()
        for index, a, b in retained:
            edge = edges[index]
            if edge.get("kind") == preferred and not edge.get("weak"):
                outgoing.add(a)
                incoming.add(b)
        omitted = {
            index for index, a, b in links
            if edges[index].get("kind") == fallback and a in outgoing and b in incoming
        }
        if not omitted:
            return {"displayDepth": depth, "omittedEdges": []}
        preferred_adj: dict[str, list[str]] = {nid: [] for nid in visible}
        for index, a, b in retained:
            if index not in omitted:
                preferred_adj[a].append(b)
        return {"displayDepth": _directed_depths(preferred_adj), "omittedEdges": sorted(omitted)}

    return {
        "displayDepth": depth,
        "orEdgeRoles": roles,
        "simplifiedLayout": prefer("switch", "page"),
        "pageFirstLayout": prefer("page", "switch"),
    }


def _node_key(n: Node) -> tuple:
    s = n.source or {}
    return (s.get("map") or 0, s.get("event") or 0, s.get("page") or 0, n.id)


def _tree_parents(graph: Graph, ranks: dict[str, int]) -> dict[str, str]:
    """给每个节点选一个「主父」——只用来定位，边上仍然是全部关系。

    优先级：开关（绿）> 页（紫）。
      * 同一个开关被多个父打开（OR）→ 取**最浅**的（最早能走到）
      * 多个不同开关（AND）→ 取**最深**的（最后一道门）
      * 平手按 (地图,事件,页) 稳定排序
    只接受 `ranks[父] < ranks[子]` 的候选，保证不会成环。
    """
    by = {n.id: n for n in graph.nodes}
    greens: dict[str, list[tuple[int, str]]] = {}
    pages: dict[str, list[str]] = {}
    entries: dict[str, list[str]] = {}
    for e in graph.edges:
        kind = e.get("kind")
        a, b = e.get("from"), e.get("to")
        if b not in by or a not in by:
            continue
        if kind == "switch":
            m = re.search(r"开关(\d+)", e.get("label") or "")
            greens.setdefault(b, []).append((int(m.group(1)) if m else -1, a))
        elif kind == "page":
            pages.setdefault(b, []).append(a)
        elif kind == "entry":
            entries.setdefault(b, []).append(a)

    parent: dict[str, str] = {}
    for nid in by:
        rn = ranks.get(nid, 0)
        cands = [(sw, p) for sw, p in greens.get(nid, []) if ranks.get(p, -1) < rn]
        if cands:
            sws = {sw for sw, _ in cands}
            if len(sws) == 1:                       # OR：取最浅
                cands.sort(key=lambda x: (ranks[x[1]], x[1]))
            else:                                    # AND：取最深
                cands.sort(key=lambda x: (-ranks[x[1]], x[1]))
            parent[nid] = cands[0][1]
            continue
        cands2 = [p for p in pages.get(nid, []) if ranks.get(p, -1) < rn]
        if cands2:
            parent[nid] = sorted(cands2, key=lambda p: (ranks[p], p))[0]
            continue
        # 入口（起点虚线）：最后才用，但必须有，否则起点和它的子节点会挤在同一层，
        # 虚线就变成横跨整张图的一条长线。
        if entries.get(nid):
            parent[nid] = sorted(entries[nid], key=lambda p: _node_key(by[p]))[0]
    return parent


def _layout(graph: Graph) -> dict[str, dict]:
    """以主父为轴的树布局：子节点以父节点为对称中心，层深 = 父深 + 1。

    和以前「整排以 x=0 居中」不同：位置完全由父节点决定，
    单子节点就是一条竖线，兄弟围绕父节点铺开。
    开关子节点（绿线）排在中间，页/入口子节点分到两侧。
    """
    ranks = _ranks(graph)
    parent = _tree_parents(graph, ranks)
    by = {n.id: n for n in graph.nodes}

    children: dict[str, list[str]] = {}
    for c, p in parent.items():
        children.setdefault(p, []).append(c)

    green_of: dict[str, set] = {}
    for e in graph.edges:
        if e.get("kind") == "switch":
            green_of.setdefault(e["to"], set()).add(e["from"])

    for p, kids in children.items():
        greens, others = [], []
        for child in kids:
            if p in green_of.get(child, ()):
                greens.append(child)
            else:
                others.append(child)
        greens.sort(key=lambda c: _node_key(by[c]))
        others.sort(key=lambda c: _node_key(by[c]))
        half = len(others) // 2
        children[p] = others[:half] + greens + others[half:]

    # 叶子按深度优先顺序各占一列。倒序用首尾子节点居中，不必递归求子树宽度。
    roots = [nid for nid in by if nid not in parent and not by[nid].hidden]
    roots.sort(key=lambda r: _node_key(by[r]))
    stack = list(reversed(roots))
    depth = dict.fromkeys(by, 0)
    x = {}
    internal = []
    cursor = 0.5
    while stack:
        nid = stack.pop()
        kids = children.get(nid)
        if not kids:
            x[nid] = cursor
            cursor += 1
            continue
        internal.append(nid)
        for child in reversed(kids):
            depth[child] = depth[nid] + 1
            stack.append(child)
    for nid in reversed(internal):
        kids = children[nid]
        x[nid] = (x[kids[0]] + x[kids[-1]]) / 2.0

    pos = {nid: {"depth": depth[nid], "x": x.get(nid, 0.0)} for nid in by}
    for n in graph.nodes:
        if n.hidden:
            pos[n.id] = dict(pos.get(n.rep) or {"depth": 0, "x": 0.0})
    return pos


# --------------------------------------------------------------------------- 入口


_STRING = r"""(?:'[^'\\\r\n]*'|"[^"\\\r\n]*")"""
_PICTURE_PRELOAD = re.compile(
    rf"ImageManager\.(?:load|p[0-9]{{3,}})Picture\(\s*{_STRING}\s*\);?")
_PICTURE_ACTION = re.compile(r"\$gameScreen\.(showPicture|movePicture|erasePicture)\((.*)\);?")
_PICTURE_ARG = re.compile(
    rf"(?:{_STRING}|-?\d+(?:\.\d+)?|true|false|\$gameVariables\.value\(\d+\))")


def _picture_script(script: str) -> bool:
    """只识别单条图片操作，未知表达式留给静态预览。"""
    script = script.strip()
    if _PICTURE_PRELOAD.fullmatch(script):
        return True
    action = _PICTURE_ACTION.fullmatch(script)
    if not action:
        return False
    args = action[2].split(",")
    if len(args) != {"showPicture": 9, "movePicture": 9, "erasePicture": 1}[action[1]]:
        return False
    return all(_PICTURE_ARG.fullmatch(term.strip()) for arg in args for term in arg.split("+"))


def _needs_map(code: int, params: list) -> bool:
    if code in (355, 655):
        return not (params and isinstance(params[0], str) and _picture_script(params[0]))
    if code == 111:
        return bool(params and params[0] in (2, 6, 12))
    if code == 122 and len(params) >= 5:
        # 游戏数据 7 的子项 0 是地图 ID，金币、步数等不依赖地图。
        return params[3] == 4 or (params[3] == 3 and (
            params[4] == 5 or (params[4] == 7 and (len(params) < 6 or params[5] == 0))))
    return code in (123, 201, 202, 203, 204, 205, 206, 211, 212, 213, 214, 282, 283, 284, 285, 356, 357)


def _common_preview(game: GameData, ce_id: int) -> dict:
    needs_map = False
    pictures = set()
    for command in _common_commands(game, ce_id, set()):
        code = command.get("code")
        params = command.get("parameters") or []
        if code == 231 and len(params) > 1 and isinstance(params[1], str) and params[1]:
            pictures.add(params[1])
        if _needs_map(code, params):
            needs_map = True
    return {"needsMap": needs_map, "commonPictures": sorted(pictures)}


def refresh_common_previews(www, payload: dict) -> None:
    """升级旧缓存的公共事件，保留节点和布局。"""
    nodes = [n for n in payload["nodes"] if (n.get("source") or {}).get("commonId")]
    if not nodes:
        return
    game = GameData(www, www / "data", www / "img")
    events = json.loads((game.data_dir / "CommonEvents.json").read_text("utf-8-sig"))
    game.common_events = {event["id"]: event for event in events if event}
    interp = Interpreter(game, audit_images=False)
    for node in nodes:
        src = node["source"]
        if src["commonId"] not in game.common_events:
            raise ValueError("公共事件列表已变化")
        src.update(_common_preview(game, src["commonId"]))
        if node.get("lines"):
            # 旧版 232 的透明度被当作混合模式，静态预览前重算逐句图片。
            lines = interp.run(game.common_events[src["commonId"]]["list"], src)
            if interp.steps and any(isinstance(step, dict) for step in interp.steps):
                src["staticSteps"] = interp.steps
            if len(lines) != len(node["lines"]):
                raise ValueError("公共事件对白已变化")
            for cached, line in zip(node["lines"], lines):
                cached["p"] = [p.to_dict() for p in line.pics]


def _iter_units(game: GameData):
    """枚举所有执行单元：(ctx, cmds, page)。"""
    for map_id in sorted(game.maps):
        m = game.maps[map_id]
        map_name = game.map_infos.get(map_id, "")
        for ev in m.get("events") or []:
            if not ev:
                continue
            for pi, page in enumerate(ev.get("pages") or []):
                cmds = page.get("list") or []
                yield (
                    {
                        "map": map_id,
                        "mapName": map_name,
                        "event": ev.get("id"),
                        "eventName": (ev.get("name") or "").strip(),
                        "page": pi,
                        "unit": "map",
                        "conditions": page.get("conditions") or {},
                        # 落点用：触发器 + 事件自己的坐标/朝向（都只占几个字节）
                        "trigger": page.get("trigger", 0),
                        "evx": ev.get("x"),
                        "evy": ev.get("y"),
                        "evdir": ev.get("direction", 2),
                        "priorityType": page.get("priorityType", 1),
                        # 同层的可见 NPC 通常需要站在相邻格。
                        "hasSprite": bool((page.get("image") or {}).get("characterName")),
                    },
                    cmds,
                    page,
                )

    called = _called_common_events(game)
    for ce_id in sorted(game.common_events):
        if ce_id in called:
            continue
        ce = game.common_events[ce_id]
        cmds = ce.get("list") or []
        yield (
            {
                "map": 0,
                "mapName": "",
                "event": 0,
                "eventName": (ce.get("name") or "").strip(),
                "page": 0,
                "unit": "common",
                "commonId": ce_id,
                **_common_preview(game, ce_id),
                "conditions": {},
            },
            cmds,
            None,
        )


def _common_commands(game: GameData, ce_id: int, seen: set[int]):
    if ce_id in seen:
        return
    seen.add(ce_id)
    event = game.common_events.get(ce_id) or {}
    for command in event.get("list") or []:
        yield command
        params = command.get("parameters") or []
        if command.get("code") == 117 and params and isinstance(params[0], int):
            yield from _common_commands(game, params[0], seen)


def _called_common_events(game: GameData) -> set[int]:
    called: set[int] = set()
    lists = []
    for m in game.maps.values():
        for ev in m.get("events") or []:
            if not ev:
                continue
            for page in ev.get("pages") or []:
                lists.append(page.get("list") or [])
    for ce in game.common_events.values():
        lists.append(ce.get("list") or [])
    for cmds in lists:
        for cmd in cmds:
            if int(cmd.get("code", 0)) == 117:
                p = cmd.get("parameters") or []
                if p and isinstance(p[0], int) and p[0] > 0:
                    called.add(p[0])
    return called


def _required_switches(conds: dict) -> set[int]:
    out: set[int] = set()
    if conds.get("switch1Valid") and conds.get("switch1Id"):
        out.add(int(conds["switch1Id"]))
    if conds.get("switch2Valid") and conds.get("switch2Id"):
        out.add(int(conds["switch2Id"]))
    return out


def _switches_turned_on(cmds: list[dict]) -> set[int]:
    """121 的参数是 [起始id, 结束id, 值]，引擎里 value===0 才是打开。"""
    out: set[int] = set()
    for c in cmds or []:
        if int(c.get("code", 0)) != 121:
            continue
        p = c.get("parameters") or []
        if len(p) < 3:
            continue
        try:
            a, b, v = int(p[0]), int(p[1]), int(p[2])
        except (TypeError, ValueError):
            continue
        if v != 0:
            continue  # 1 = 关闭，不算推进
        for sid in range(min(a, b), max(a, b) + 1):
            out.add(sid)
    return out


def _fix_transfer_routes(graph: Graph, unit_info) -> None:
    """识别同一个开关触发、靠页末传送依次播放的自动事件。"""
    units = {key: (ctx, cmds) for key, ctx, _, _, cmds in unit_info}
    by_id = {n.id: n for n in graph.nodes}
    exits: dict[str, list] = {}
    for node in graph.nodes:
        ctx, cmds = units[node.unit]
        map_id = ctx.get("map")
        if map_id and any(
            c["code"] == 201 and len(p := c.get("parameters", [])) >= 5
            and p[4] and (p[0] == 1 or p[1] == map_id)
            for c in cmds
        ):
            node.source["updatesTransferDirection"] = True
        last = next((c for c in reversed(cmds) if c["code"]), None)
        if last and last["code"] == 201 and last.get("indent", 0) == 0:
            p = last.get("parameters", [])
            if len(p) >= 6 and p[0] == 0 and p[1] != map_id:
                exits[node.id] = p

    arrivals: dict[str, dict[int, list[Node]]] = {}
    for edge in graph.edges:
        if edge["kind"] != "switch" or edge.get("pre") or edge["from"] not in exits:
            continue
        node = by_id[edge["to"]]
        src = node.source
        cond = src.get("conditions", {})
        if src.get("trigger") == 3 and src.get("needs") and not any(
            cond.get(key) for key in ("selfSwitchValid", "variableValid", "itemValid", "actorValid")
        ):
            arrivals.setdefault(edge["from"], {}).setdefault(src["map"], []).append(node)

    routes: dict[str, dict[str, list]] = {}
    for origin, by_map in arrivals.items():
        first = by_map.get(exits[origin][1], [])
        if len(first) != 1 or first[0].id not in exits:
            continue
        sender = first[0]
        transfer = exits[sender.id]
        targets = by_map.get(transfer[1], [])
        if len(targets) != 1:
            continue
        target = targets[0]
        if target.source["needs"] == sender.source["needs"] and target.source["land"] != "transfer":
            routes.setdefault(target.id, {})[sender.id] = transfer

    for target, candidates in routes.items():
        if len(candidates) != 1:
            continue
        parent, (_, _, x, y, direction, _) = next(iter(candidates.items()))
        by_id[target].source.update(
            replayParent=parent, px=x, py=y, anchor=[x, y], land="transfer", dir=direction,
        )


def _fix_landing(graph: Graph, unit_info) -> None:
    """跨地图节点的落点：优先用「主父那一页里指向本图的那条 201」的目标格。

    作者进房间是走门（街道的门 -> 201 -> 房间门口），BFS 猜的入口常常是床/墙角：
    `m6e2p1` 就是这么站在床上的，后面的「向上 3 格」路线于是从床上穿墙过去。
    """
    cmds_of = {u[0]: (u[4] if len(u) > 4 else []) for u in unit_info}
    by_unit = {n.unit: n for n in graph.nodes}
    ranks = _ranks(graph)
    parent = _tree_parents(graph, ranks)
    for nid, pid in parent.items():
        dst = by_unit.get(nid)
        src = by_unit.get(pid)
        if not dst or not src:
            continue
        # 传送只负责进图，手动触发的事件还需要走到各自的触发位置。
        if (dst.source or {}).get("land") in ("touch", "touch-front", "front", "transfer"):
            continue
        dm = (dst.source or {}).get("map")
        sm = (src.source or {}).get("map")
        if not dm or not sm or dm == sm:
            continue
        for c in cmds_of.get(pid) or []:
            if c.get("code") != 201:
                continue
            p = c.get("parameters") or []
            if len(p) >= 4 and p[1] == dm:
                dst.source["px"], dst.source["py"] = p[2], p[3]
                dst.source["anchor"] = [p[2], p[3]]
                dst.source["land"] = "transfer"
                if len(p) >= 5:
                    dst.source["dir"] = p[4]      # 作者写的「进门朝哪」
                break


def _choice_commands(game, commands, stack=()):
    """只展开有选项的公共事件，其余调用保留原生解释器层级。"""
    result = []
    for cmd in commands:
        if cmd["code"] == 117 and not cmd.get("indent") and cmd.get("parameters"):
            key = cmd["parameters"][0]
            if key not in stack and len(stack) < 16:
                body = (game.common_events.get(key) or {}).get("list", [])
                if body and any(c["code"] == 102 for c in _common_commands(game, key, set())):
                    inner = _choice_commands(game, body, stack + (key,))
                    if any(c["code"] == 102 and not c.get("indent") for c in inner):
                        result.extend(inner[:-1] if inner[-1]["code"] == 0 else inner)
                        continue
        result.append(cmd)
    return result


def _choice_parts(commands, *, lowered=None, limit=None):
    """只在当前执行层切开，不能把条件块内未经判定的选项提升为必选。"""
    for start, cmd in enumerate(commands):
        if cmd["code"] != 102 or cmd.get("indent"):
            continue
        markers = []
        for end in range(start + 1, len(commands)):
            row = commands[end]
            if row.get("indent"):
                continue
            if row["code"] in (402, 403):
                markers.append(end)
            elif row["code"] == 404:
                options = []
                labels = (cmd.get("parameters") or [[]])[0] or []
                overflow = limit is not None and len(markers) > limit
                for i, at in enumerate(markers):
                    marker = commands[at]
                    if marker["code"] == 403:
                        idx = -2
                        label = "取消"
                    else:
                        idx = (marker.get("parameters") or [i])[0]
                        if not isinstance(idx, int) or not 0 <= idx < len(labels):
                            return commands, []
                        label = f"{idx + 1}. {labels[idx]}"
                    if overflow:
                        # 仍校验所有选项编号，但不为将被丢弃的子节点复制指令。
                        continue
                    stop = markers[i + 1] if i + 1 < len(markers) else end
                    body = []
                    for c in commands[at + 1:stop]:
                        # 同一页的汇合段可能从多条路径进入，降一层的结果只读共享。
                        if lowered is None:
                            body.append(dict(c, indent=max(0, c.get("indent", 0) - 1)))
                        else:
                            key = id(c)
                            if key not in lowered:
                                lowered[key] = dict(c, indent=max(0, c.get("indent", 0) - 1))
                            body.append(lowered[key])
                    if body and body[-1]["code"] == 0:
                        body.pop()
                    options.append((idx, label, body + commands[end + 1:]))
                if overflow:
                    return commands, None
                if options:
                    return commands[:start], options
                break
    return commands, []


def _choice_segment(commands, *, lowered=None, limit=None):
    """条件内的选择保留原判断，只有走到标记才停下并弹窗。"""
    prefix, options = _choice_parts(commands, lowered=lowered, limit=limit)
    if options is None:
        return commands, None, None
    if options:
        return prefix, options, {"params": commands[len(prefix)]["parameters"]}
    stack = {}
    for start, cmd in enumerate(commands):
        depth = cmd.get("indent", 0)
        code = cmd["code"]
        if code == 111:
            stack[depth] = (start, True)
        elif code == 411 and depth in stack:
            stack[depth] = (stack[depth][0], False)
        elif code == 412:
            stack.pop(depth, None)
        if code != 102 or not depth or any(d not in stack for d in range(depth)):
            continue
        end = next((j for j in range(start + 1, len(commands))
                    if commands[j]["code"] == 404 and commands[j].get("indent", 0) == depth), None)
        if end is None:
            continue
        block = [dict(c, indent=c.get("indent", 0) - depth) for c in commands[start:end + 1]]
        _, branches = _choice_parts(block)
        if not branches:
            continue
        # 选择后只继承当前条件臂的剩余指令和逐层汇合段，跳过同级 else。
        tail = []
        level = depth
        skipping = False
        for row in commands[end + 1:]:
            indent = row.get("indent", 0)
            if level and indent == level - 1 and row["code"] == 411:
                skipping = True
            elif level and indent == level - 1 and row["code"] == 412:
                level -= 1
                skipping = False
            elif not skipping and (not level or row["code"] or indent > level):
                tail.append(dict(row, indent=max(0, indent - level)))
        if level:
            continue
        marker = {"code": 115, "indent": depth, "parameters": []}
        segment = commands[:start] + [marker] + commands[end + 1:]
        guards = {str(stack[d][0]): stack[d][1] for d in range(depth)}
        return segment, [(i, label, body + tail) for i, label, body in branches], {
            "params": cmd["parameters"], "at": start, "guards": guards}
    return commands, [], None


def _terminated_segment(commands):
    segment = list(commands)
    if not segment or segment[-1]["code"] != 0 or segment[-1].get("indent"):
        segment.append({"code": 0, "indent": 0, "parameters": []})
    return segment, json.dumps(segment, ensure_ascii=False)


def _expand_choices(graph, pages):
    """每条路径保留自己的汇合段，避免用兄弟分支的出口作为入口。"""
    exits = {}
    branches = []
    interp = Interpreter(graph.game, audit_images=False)
    for root in list(graph.nodes):
        if root.id not in pages:
            continue
        queue = [(root, pages[root.id], set(), {})]
        splits = {}
        lowered = {}
        segments = {}
        leaves = []
        for node, commands, inherited, pictures in queue:
            # 空分支和汇合段经常共用相同的指令对象。队列持有这些对象直到整页结束。
            # 只复用拆分结果，每个选择仍有独立的目标表和入口画面。
            path = (bool(node.branch), tuple(map(id, commands)))
            if path not in splits:
                expanded = _choice_commands(graph.game, commands) if node.branch else commands
                prefix, options, choice = _choice_segment(expanded, lowered=lowered, limit=256 - len(queue))
                splits[path] = expanded, _terminated_segment(prefix), options, choice
            expanded, (segment, segment_key), options, choice = splits[path]
            if options is None or len(queue) + len(options) > 256:
                graph.game.warnings.append(f"{node.id} 选项路径过多，剩余部分保留原事件")
                if options is not None:
                    segment, segment_key = _terminated_segment(expanded)
                    splits[path] = expanded, (segment, segment_key), None, None
                options = []
            # 汇合段常被多个选项重复引用。仅在同一棵树、指令和入口图层都一致时复用。
            key = segment_key, json.dumps([pic.to_dict() for pic in pictures.values()], ensure_ascii=False)
            if key not in segments:
                lines = interp.run(segment, node.source, initial_pics=pictures)
                segments[key] = segment, lines, interp.steps, interp.switch_writes, interp.pics
            segment, node.lines, steps, writes, exit_pictures = segments[key]
            node.source.pop("staticSteps", None)
            if steps and any(isinstance(step, dict) for step in steps):
                node.source["staticSteps"] = steps
            switches = inherited | writes
            node.source["segment"] = segment
            node.source["turns_on"] = sorted(switches)
            _refresh(node)
            if node.branch:
                node.title = node.branch[-1]
            elif not node.lines:
                node.title = "选择 · " + root.id
            if not options:
                leaves.append(node)
                continue
            # 生成只执行 segment，预览额外使用原生 102 的窗口参数。
            choice = {**choice, "targets": {}}
            for i, (idx, label, rest) in enumerate(options, 1):
                source = dict(root.source, replayParent=node.id, choiceParent=node.id)
                source.pop("segment", None)
                source.pop("choice", None)
                child = Node(id=f"{node.id}-c{i}", unit=root.unit, order=len(queue),
                             branch=node.branch + [label], source=source)
                choice["targets"][str(idx)] = child.id
                graph.nodes.append(child)
                branches.append({"from": node.id, "to": child.id, "kind": "branch", "label": label})
                queue.append((child, rest, switches, exit_pictures))
            node.source["choice"] = choice
        exits[root.id] = leaves

    edges = []
    for edge in graph.edges:
        leaves = exits.get(edge["from"])
        if not leaves or edge["kind"] not in ("page", "switch"):
            edges.append(edge)
            continue
        switch = edge.get("switchId")
        for leaf in leaves:
            if switch is not None and switch not in leaf.source["turns_on"]:
                continue
            edges.append({**edge, "from": leaf.id})
    graph.edges = edges + branches


def build(game_root: str) -> Graph:
    game = detect_mod.detect(game_root)
    loaders.load(game)

    interp = Interpreter(game, audit_images=False)
    graph = Graph(game=game)

    unit_info: list[tuple[str, dict, list[Line], set[int], list[dict]]] = []
    pages = {}
    entries = _map_entries(game)
    for idx, (ctx, cmds, page) in enumerate(_iter_units(game)):
        unit_key = _unit_key(ctx, idx)
        needs = _required_switches(ctx.get("conditions") or {})
        lines = interp.run(cmds, ctx)
        if interp.steps and any(isinstance(step, dict) for step in interp.steps):
            ctx["staticSteps"] = interp.steps
        on = set(interp.switch_writes)  # 含被内联的公共事件里写的开关
        ctx["needs"] = sorted(needs)
        ctx["turns_on"] = sorted(on)
        unit_info.append((unit_key, ctx, lines, on, cmds))
        if lines:
            made = _split_unit(unit_key, ctx, lines, entries, cmds)
            # 隐形踩点格：朝向按「这一页在操作的那个事件」补一个提示，
            # 否则站在 NPC 下方时按页朝向（一律朝下）就是背对。
            if made and (made[0].source or {}).get("land") == "touch":
                face = _face_hint(game, ctx, cmds)
                if face:
                    made[0].source["face"] = face
            if ctx.get("map") or ctx.get("commonId"):
                commands = _choice_commands(game, cmds)
                if _choice_segment(commands)[1]:
                    pages[unit_key] = commands
                    made[0].source["hasChoices"] = True
            graph.nodes.extend(made)

    _build_edges(graph)
    _build_page_edges(graph)
    _build_switch_edges(graph, unit_info)
    # 内容重复的合成一张卡（数据保留，hidden 标出来）
    _merge_duplicates(graph)
    # 边改到代表节点、去重（6 个变体各连一条 → 合并后 1 条）
    _remap_edges(graph)
    _fix_transfer_routes(graph, unit_info)
    # 没有前置的挂到虚拟起点（不再按事件号硬串「接着」）
    _add_start_node(graph)
    # 跨地图的落点改成「父页 201 的目标格」（走门，不是床上）
    _fix_landing(graph, unit_info)
    del unit_info  # 选项树会替换整页对白，释放旧行和未使用的上下文。

    _expand_choices(graph, pages)
    pos = _layout(graph)
    for n in graph.nodes:
        n.pos = pos.get(n.id, {"depth": 0, "x": 0})  # type: ignore[attr-defined]

    _merge_choice_trees(graph)
    graph.warnings = list(game.warnings) + list(interp.warnings)
    return graph


def _unit_key(ctx: dict, idx: int) -> str:
    if ctx.get("map"):
        return f"m{ctx['map']}e{ctx.get('event')}p{ctx.get('page')}"
    return f"ce{idx}"


def to_payload(graph: Graph) -> dict:
    nodes = []
    line_cache = {}
    for n in graph.nodes:
        d = n.to_dict(line_cache)
        d["pos"] = getattr(n, "pos", {"depth": 0, "x": 0})
        nodes.append(d)
    return {
        "game": {
            "title": graph.game.title,
            "engine": graph.game.engine,
            "version": graph.game.version,
            "width": graph.game.screen_width,
            "height": graph.game.screen_height,
        },
        "nodes": nodes,
        "edges": graph.edges,
        "warnings": list(dict.fromkeys(graph.warnings)),
    }
