"""片段切分、去重、命名。

输入是「执行单元」产出的 Line 流，输出 Segment 列表。

切分原则：
  1. 一段 = 屏上有图的连续对话；
  2. 换图 / 图全被擦掉 / 转场 / 事件页结束 都要断；
  3. 同一张图中间闪断一行（淡出淡入、插一句旁白）不断开；
  4. 内容相同的段（公共事件被多个事件调用）只保留一份，但记下全部触发点。
"""

from __future__ import annotations

import hashlib
import re
from typing import Iterable, Optional

from .model import GameData, Line, Segment

# 作者写在注释里的舞台标记，适合当片段标题
_TITLE_MARK = re.compile(r"^[★☆〇○●◎《【\[]")
_SCENE_MARK = re.compile(r"^(★|〇|○|●|《)")

# 允许在同一个片段内部「忍耐」的无图行数
MAX_GAP_LINES = 1


def _norm(text: Iterable[str]) -> str:
    return "\n".join(t.strip() for t in text if t and t.strip())


def _key_of(lines: list[Line]) -> str:
    """内容指纹：文本 + 图片签名。用于跨事件去重。"""
    h = hashlib.sha1()
    for ln in lines:
        h.update(_norm(ln.text).encode("utf-8"))
        h.update(b"\x00")
        h.update(",".join(sorted(p.name for p in ln.pics)).encode("utf-8"))
        h.update(b"\x00")
    return h.hexdigest()[:16]


# --------------------------------------------------------------------------- 主流程


def build(game: GameData, units: list[tuple[dict, list[Line]]], warnings: Optional[list[str]] = None) -> list[Segment]:
    """units: [(ctx, lines)]，ctx 里记录 map/event/page 等来源信息。"""
    warnings = warnings if warnings is not None else []

    segments: list[Segment] = []
    for ctx, lines in units:
        header = list(ctx.get("header") or [])
        for seg in _split(lines, header):
            seg.sources.append(_source_of(ctx, seg))
            segments.append(seg)

    segments = _merge_duplicates(segments)
    segments = [s for s in segments if _keep(s)]

    # 排序：按来源地图/事件/页，保持「游戏里出现的顺序」
    segments.sort(key=lambda s: (
        _src_sort_key(s.sources[0]) if s.sources else (999, 999, 999, 999)
    ))
    for i, seg in enumerate(segments, 1):
        seg.index = i
        seg.kind = "preview" if _is_preview(seg) else "scene"
        seg.title = _title_for(game, seg)

    _disambiguate(segments)

    return segments


def _dedupe(items: list[str]) -> list[str]:
    seen = set()
    out = []
    for x in items:
        if x and x not in seen:
            seen.add(x)
            out.append(x)
    return out


def _is_preview(seg: Segment) -> bool:
    """「换装/看一眼就问你」的小片段：图刚出来说一两句，紧接选项。"""
    if not seg.lines:
        return False
    return seg.lines[-1].followed_by_choice and seg.line_count <= 4


# --------------------------------------------------------------------------- 切分


def _split(lines: list[Line], header: Optional[list[str]] = None) -> list[Segment]:
    """把一条 Line 流切成若干「屏上有图」的段。"""
    header = header or []
    out: list[Segment] = []
    cur: list[Line] = []
    cur_sig: tuple[str, ...] = ()
    gap = 0

    def flush() -> None:
        nonlocal cur, cur_sig, gap
        if cur and cur_sig:
            out.append(_make_segment(cur, header))
        cur = []
        cur_sig = ()
        gap = 0

    for ln in lines:
        sig = ln.sig
        if not sig:
            # 无图行：如果正处在一段里，容忍少量；否则直接丢弃
            if cur_sig and gap < MAX_GAP_LINES:
                cur.append(ln)
                gap += 1
                continue
            flush()
            continue

        if not cur_sig:
            # 开新段
            cur = [ln]
            cur_sig = sig
            gap = 0
            continue

        if sig == cur_sig and not ln.hard_break_before:
            cur.append(ln)
            gap = 0
            continue

        if ln.hard_break_before:
            flush()
            cur = [ln]
            cur_sig = sig
            gap = 0
            continue

        # 图变了（可能是同场景换图、也可能是淡入淡出中间态）
        flush()
        cur = [ln]
        cur_sig = sig
        gap = 0

    flush()

    # 掐掉段尾的无图行
    for seg in out:
        while seg.lines and not seg.lines[-1].sig:
            seg.lines.pop()
    return [s for s in out if s.lines]


def _make_segment(lines: list[Line], header: list[str]) -> Segment:
    cgs: list[str] = []
    comments: list[str] = []
    lead: list[str] = list(header)
    for ln in lines:
        for p in ln.pics:
            if p.name and p.name not in cgs:
                cgs.append(p.name)
        for c in ln.comments:
            if c not in comments:
                comments.append(c)
    # 段首两三行的注释才是「这段要讲什么」，段中间的 ★ 是过渡提示
    for ln in lines[:2]:
        for c in ln.comments:
            if c not in lead:
                lead.append(c)
    return Segment(
        lines=list(lines),
        cgs=cgs,
        comments=_dedupe(header + comments),
        lead=_dedupe(lead),
        key=_key_of(lines),
    )


# --------------------------------------------------------------------------- 合并


def _merge_duplicates(segments: list[Segment]) -> list[Segment]:
    by_key: dict[str, Segment] = {}
    order: list[str] = []
    for seg in segments:
        old = by_key.get(seg.key)
        if old is None:
            by_key[seg.key] = seg
            order.append(seg.key)
        else:
            # 合并来源，去重
            for src in seg.sources:
                if src not in old.sources:
                    old.sources.append(src)
            for c in seg.comments:
                if c not in old.comments:
                    old.comments.append(c)
            for c in seg.lead:
                if c not in old.lead:
                    old.lead.append(c)
    return [by_key[k] for k in order]


def _keep(seg: Segment) -> bool:
    """过滤噪声：只有图没有字的不算剧情；只有一行标点的也算。"""
    text = "".join(_norm(ln.text) for ln in seg.lines)
    text = re.sub(r"[\s♡「」『』（）()…。、！？!?~～\-—・★☆]", "", text)
    return len(text) >= 4


# --------------------------------------------------------------------------- 命名


def _source_of(ctx: dict, seg: Segment) -> dict:
    ces: list[str] = []
    for ln in seg.lines:
        for ce in ln.src.get("ce") or []:
            if ce and ce not in ces:
                ces.append(ce)
    return {
        "map": ctx.get("map"),
        "mapName": ctx.get("mapName"),
        "event": ctx.get("event"),
        "eventName": ctx.get("eventName"),
        "page": ctx.get("page"),
        "ce": ces,
        "label": ctx.get("label", ""),
    }


def _src_sort_key(src: dict) -> tuple:
    return (
        src.get("map") or 0,
        src.get("event") or 0,
        src.get("page") or 0,
        0 if src.get("ce") else 1,
    )


def _title_for(game: GameData, seg: Segment) -> str:
    """标题优先级：作者标记注释 > 公共事件名 > 事件名 > CG 名 > 地图名。"""
    # 1) 段首注释里的 ★ / 〇 / 《 标记
    for c in seg.lead:
        if _SCENE_MARK.match(c):
            return _clean(c)

    cg = _short_cg(seg.cgs[0]) if seg.cgs else ""

    # 2) 公共事件名（作者常用 "3-2-2" 这类编号当章节名）
    for src in seg.sources:
        for ce in src.get("ce") or []:
            if ce and not ce.startswith("CE") and not _is_generic(ce):
                base = _clean(str(ce))
                return f"{base}·{cg}" if cg else base

    # 3) 事件名（作者常写 "3-7-1：大叔"）
    for src in seg.sources:
        name = (src.get("eventName") or "").strip()
        if name and not _is_generic(name):
            base = _clean(name)
            return f"{base}·{cg}" if cg else base

    # 4) CG 文件名（作者的资源名通常自带剧情说明）
    if cg:
        return cg

    # 5) 地图名 + 事件号
    for src in seg.sources:
        map_name = (src.get("mapName") or "").strip()
        if map_name:
            return _clean(f"{map_name} 事件{src.get('event')}")

    return f"片段{seg.index}"


_GENERIC_NAMES = {"事件", "EV", "event", "Event", "EV001", "新しいイベント", "新事件"}


def _is_generic(name: str) -> bool:
    n = name.strip()
    if not n:
        return True
    if n in _GENERIC_NAMES:
        return True
    # "事件1" / "事件2" 这种自动生成的
    return bool(re.fullmatch(r"事件\s*\d+", n))


def _disambiguate(segments: list[Segment]) -> None:
    """重名标题补上可区分的尾巴，否则目录里一排同名没法看。"""
    counts: dict[str, int] = {}
    for s in segments:
        counts[s.title] = counts.get(s.title, 0) + 1

    seq: dict[str, int] = {}
    for s in segments:
        if counts.get(s.title, 0) <= 1:
            continue
        tag = _short_cg(s.cgs[0]) if s.cgs else ""
        base = s.title
        if not tag:
            s.title = f"{base}（{s.index}）"
            continue
        if base.endswith(tag):
            n = seq.get(base, 0) + 1
            seq[base] = n
            s.title = f"{base}（{n}）"
            continue
        cand = f"{base}·{tag}"
        n = seq.get(cand, 0) + 1
        seq[cand] = n
        s.title = cand if n == 1 else f"{cand}（{n}）"


def _short_cg(name: str) -> str:
    """把 13_路地裏でエッチx 这种资源名变成可读标题。"""
    n = re.sub(r"^\d+[_\-\s]*", "", name or "")
    n = re.sub(r"x$", "", n) if len(n) > 2 and n.endswith("x") else n
    n = n.strip(" _-·.")
    return n or (name or "")


def _clean(text: str) -> str:
    text = text.strip()
    for ch in "★☆〇○●◎《》【】[]":
        text = text.replace(ch, "")
    text = text.strip(" 　:：-—·")
    text = re.sub(r"\s+", " ", text)
    text = text.rstrip("。、，！？!?…♡~～\"'”’』」")
    return text[:60] or "未命名"
