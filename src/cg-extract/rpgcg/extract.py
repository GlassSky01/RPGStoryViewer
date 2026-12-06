"""主流程：把游戏目录跑成片段列表。"""

from __future__ import annotations

from collections import Counter
from pathlib import Path
from typing import Optional

from . import detect as detect_mod
from . import loaders
from . import segment as segment_mod
from .model import GameData, Line, Segment
from .simulate import Interpreter


class Result:
    def __init__(self, game: GameData, segments: list[Segment], interp: Interpreter):
        self.game = game
        self.segments = segments
        self.interp = interp
        self.warnings: list[str] = []


def _leading_comments(cmds: list[dict]) -> list[str]:
    """取一个执行单元开头的连续注释（作者常把章节标题、场景说明写在这里）。"""
    out: list[str] = []
    for c in cmds or []:
        code = int(c.get("code", 0))
        if code in (108, 408):
            params = c.get("parameters") or [""]
            text = str(params[0]) if params else ""
            if text.strip():
                out.append(text)
            continue
        if code == 0:
            continue
        break
    return out


def _units(game: GameData, interp: Interpreter) -> list[tuple[dict, list[Line]]]:
    """枚举所有「执行单元」：每个地图事件的每一页 + 每个公共事件。"""
    units: list[tuple[dict, list[Line]]] = []

    # 先跑地图事件
    for map_id in sorted(game.maps):
        m = game.maps[map_id]
        map_name = game.map_infos.get(map_id, "")
        events = m.get("events") or []
        for ev in events:
            if not ev:
                continue
            ev_id = ev.get("id")
            ev_name = (ev.get("name") or "").strip()
            for pi, page in enumerate(ev.get("pages") or []):
                cmds = page.get("list") or []
                ctx = {
                    "map": map_id,
                    "mapName": map_name,
                    "event": ev_id,
                    "eventName": ev_name,
                    "page": pi,
                    "unit": "map",
                    "header": _leading_comments(cmds),
                }
                lines = interp.run(cmds, ctx)
                if lines:
                    units.append((ctx, lines))

    # 公共事件：只跑「没有被任何事件调用过」的，避免重复
    called = _called_common_events(game)
    for ce_id in sorted(game.common_events):
        if ce_id in called:
            continue
        ce = game.common_events[ce_id]
        cmds = ce.get("list") or []
        ctx = {
            "map": 0,
            "mapName": "",
            "event": 0,
            "eventName": (ce.get("name") or "").strip(),
            "page": 0,
            "unit": "common",
            "header": _leading_comments(cmds),
        }
        lines = interp.run(cmds, ctx)
        if lines:
            units.append((ctx, lines))

    return units


def _called_common_events(game: GameData) -> set[int]:
    """扫描所有事件，找出被 117 调用过的公共事件 id。"""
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


def run(root: str | Path, skip_common_standalone: bool = False) -> Result:
    game = detect_mod.detect(root)
    loaders.load(game)

    interp = Interpreter(game)
    units = _units(game, interp)
    segments = segment_mod.build(game, units, game.warnings)

    res = Result(game, segments, interp)
    res.warnings = list(game.warnings) + list(interp.warnings)
    return res


# --------------------------------------------------------------------------- 报告


def report(res: Result) -> str:
    game, interp = res.game, res.interp
    segs = res.segments

    referenced = set(interp.all_picture_names)
    existing = set(game.list_images("pictures"))
    missing = sorted(referenced - existing)
    orphan = sorted(existing - referenced)

    total_lines = sum(s.line_count for s in segs)
    total_chars = sum(s.text_char_count for s in segs)

    L: list[str] = []
    L.append("# 提取报告")
    L.append("")
    L.append(f"- 游戏：{game.title or '(无标题)'}")
    L.append(f"- 引擎：{game.engine} {game.version}".rstrip())
    L.append(f"- 片段：**{len(segs)}** 个")
    L.append(f"- 对话行：{total_lines} 行 / {total_chars} 字")
    L.append(f"- 引用 CG：{len(referenced)} 张（工程内 {len(existing)} 张）")
    L.append("")

    if missing:
        L.append("## ⚠ 引用了但找不到文件")
        L.append("")
        for m in missing:
            L.append(f"- `{m}`")
        L.append("")

    if orphan:
        L.append("## ⚠ 存在但从未被引用（孤儿资源）")
        L.append("")
        for o in orphan:
            L.append(f"- `{o}`")
        L.append("")

    if res.warnings:
        L.append("## 告警")
        L.append("")
        seen = set()
        for w in res.warnings:
            if w in seen:
                continue
            seen.add(w)
            L.append(f"- {w}")
        L.append("")

    if interp.ignored_codes:
        from . import opcodes as op

        L.append("## 未处理指令统计")
        L.append("")
        for code, n in interp.ignored_codes.most_common():
            L.append(f"- `{code}` {op.name(code)} × {n}")
        L.append("")

    L.append("## 片段清单")
    L.append("")
    L.append("| # | 标题 | CG | 行数 | 触发点 |")
    L.append("|---|---|---|---:|---|")
    for s in segs:
        src = s.sources[0] if s.sources else {}
        where = f"Map{src.get('map'):03d}/ev{src.get('event')}/p{src.get('page')}" if src.get("map") else f"CE·{src.get('eventName')}"
        if len(s.sources) > 1:
            where += f" 等{len(s.sources)}处"
        cgs = "、".join(s.cgs[:3]) + ("…" if len(s.cgs) > 3 else "")
        L.append(f"| {s.index} | {s.title} | {cgs} | {s.line_count} | {where} |")
    L.append("")

    return "\n".join(L)
