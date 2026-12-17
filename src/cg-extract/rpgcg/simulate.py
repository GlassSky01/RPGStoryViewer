"""抽象执行器。

不运行游戏，只「走一遍事件指令列表」，同时维护：

  * 屏幕状态   —— 图片槽位表，处理 231/232/233/234/235
  * 对话缓冲   —— 把 101 + 401*n 合成一条 LineRecord
  * 分支栈     —— 111/411/412 与 102/402/404 的全部支路都走
  * 调用展开   —— 117 调用公共事件时递归 inline

产出 list[Line]，每条 Line 自带「此刻屏上有哪些图」。
"""

from __future__ import annotations

from collections import Counter
from typing import Iterable, Optional

from . import opcodes as op
from .model import BranchBlock, GameData, Line, Picture

MAX_INLINE_DEPTH = 6

# 无对白公共事件的条件分支都会被静态遍历。只重放会影响后续对白的操作，
# 不能缓存最终图片，因为每个调用点的初始槽位不同。
_EFFECT_CODES = op.BREAKING | {
    op.COMMENT, op.COMMENT_CONT, op.SHOW_PICTURE, op.MOVE_PICTURE, op.ERASE_PICTURE,
    op.ROTATE_PICTURE, op.TINT_PICTURE, op.SHOW_BALLOON_ICON, op.PLAY_SE, 121,
}


class Interpreter:
    def __init__(self, game: GameData, warnings: Optional[list[str]] = None, *, audit_images: bool = True):
        self.game = game
        # 剧情图只使用指令产生的图层。仅静态提取报告需要扫描文件和脚本中的资源名。
        self.audit_images = audit_images
        self.warnings = warnings if warnings is not None else []
        self.all_picture_names: set[str] = set()  # 所有被引用过的图（用于孤儿资源报告）
        self.pic_file_ok: dict[str, bool] = {}
        self.unresolved: set[str] = set()
        self.ignored_codes: Counter = Counter()
        self._scanned_scripts: set[str] = set()
        self._common_effects = {}

        self.lines: list[Line] = []
        self.pics: dict[int, Picture] = {}
        self.pending_comments: list[str] = []
        self.pending_balloons: list[int] = []
        self.pending_se: list[str] = []
        self.pending_break = False
        self.branch: list[str] = []
        self.ctx: dict = {}
        self.ce_names: list[str] = []
        self.ce_stack: list[int] = []
        self.cur: Optional[Line] = None
        # 本次执行里被打开的开关（含内联公共事件里的），用于画剧情推进图
        self.switch_writes: set[int] = set()
        # 最近一次「场所移动」目标 (mapId, x, y)，用来推断玩家真正站在哪
        self.transfer: Optional[tuple[int, int, int]] = None

    # ------------------------------------------------------------------ 公开

    def run(self, cmds: list[dict], ctx: dict, *, initial_pics=None) -> list[Line]:
        """跑一个「执行单元」（一页事件 / 一个公共事件），返回对话行。"""
        self.lines = []
        self.steps = [] if ctx.get("needsMap") and ctx.get("commonId") else None
        self.pics = {k: pic.clone() for k, pic in (initial_pics or {}).items()}
        self.pending_comments = []
        self.pending_balloons = []
        self.pending_se = []
        self.pending_break = False
        self.branch = []
        self.branch_blocks = []
        self.call_path = []
        self.block_id = 0
        self.ctx = ctx
        self.ce_names = []
        self.ce_stack = []
        self._effects = []
        self._dialogue_seen = 0
        self.cur = None
        self.switch_writes = set()
        self.transfer = None

        self._walk(cmds, depth=0)
        return self.lines

    # ------------------------------------------------------------------ 内部

    def _snapshot(self) -> list[Picture]:
        return [p.clone() for p in self.pics.values() if p.visible]

    def _new_line(self, cmd_idx: int) -> Line:
        src = dict(self.ctx, cmd=cmd_idx, ce=list(self.ce_names), calls=list(self.call_path))
        if self.transfer:
            src["map"], src["px"], src["py"] = self.transfer
        line = Line(
            pics=self._snapshot(),
            balloon=list(self.pending_balloons),
            se=list(self.pending_se),
            comments=list(self.pending_comments),
            branch=list(self.branch),
            branch_blocks=list(self.branch_blocks),
            hard_break_before=self.pending_break,
            src=src,
        )
        self.pending_comments = []
        self.pending_balloons = []
        self.pending_se = []
        self.pending_break = False
        if self.steps is not None:
            self.steps.append(len(self.lines))
        self.lines.append(line)
        self.cur = line
        return line

    def _walk(self, cmds: Iterable[dict], depth: int, base: int = 0) -> None:
        """走一遍指令表。

        base 是 cmds 在原表里的起始下标：条件分支/选项/循环是拿「切片」递归的，
        不带上这个偏移的话，记下来的 cmd 只是分支内部的序号，
        回放时拿去定位就会指到别的指令上（跳转会乱跑）。
        """
        cmds = list(cmds or [])
        siblings = []
        i = 0
        n = len(cmds)
        while i < n:
            cmd = cmds[i]
            code = int(cmd.get("code", 0))
            params = cmd.get("parameters") or []
            indent = int(cmd.get("indent") or 0)
            if self.ce_stack and code in _EFFECT_CODES:
                self._effects.append(cmd)
            if code in (op.SHOW_TEXT, op.SHOW_TEXT_LINE, op.SHOW_CHOICES):
                self._dialogue_seen += 1

            # ---- 文本 ----------------------------------------------------
            if code == op.SHOW_TEXT:
                face = str(params[0]) if len(params) > 0 else ""
                face_index = int(params[1]) if len(params) > 1 else 0
                line = self._new_line(base + i)
                line.face = face
                line.face_index = face_index
                i += 1
                continue

            if code == op.SHOW_TEXT_LINE:
                if self.cur is None:
                    # 孤儿 401：少见，兜底开一条
                    self._new_line(base + i)
                assert self.cur is not None
                self.cur.text.append(str(params[0]) if params else "")
                i += 1
                continue

            # ---- 注释 ----------------------------------------------------
            if code == op.COMMENT:
                text = str(params[0]) if params else ""
                if text.strip():
                    self.pending_comments.append(text)
                i += 1
                continue

            if code == op.COMMENT_CONT:
                text = str(params[0]) if params else ""
                if text.strip():
                    self.pending_comments.append(text)
                i += 1
                continue

            # ---- 图片 ----------------------------------------------------
            if code == op.SHOW_PICTURE:
                self._show_picture(params)
                self.pending_break = True  # 换图 = 新片段
                i += 1
                continue

            if code == op.MOVE_PICTURE:
                self._move_picture(params)
                i += 1
                continue

            if code == op.ERASE_PICTURE:
                slot = int(params[0]) if params else 0
                if slot == 0:
                    self.pics.clear()
                else:
                    self.pics.pop(slot, None)
                self.pending_break = True
                i += 1
                continue

            if code in (op.ROTATE_PICTURE, op.TINT_PICTURE):
                self._retint_picture(code, params)
                i += 1
                continue

            # ---- 气泡 / 音效 ----------------------------------------------
            if code == op.SHOW_BALLOON_ICON:
                balloon = int(params[1]) if len(params) > 1 else 0
                if self.cur is not None and not self.cur.text:
                    self.cur.balloon.append(balloon)
                else:
                    self.pending_balloons.append(balloon)
                i += 1
                continue

            if code == op.PLAY_SE:
                se = str(params[0]) if params else ""
                if self.cur is not None and not self.cur.text:
                    self.cur.se.append(se)
                else:
                    self.pending_se.append(se)
                i += 1
                continue

            if code in (op.PLAY_BGM, op.PLAY_BGS, op.PLAY_ME, op.FADE_OUT_BGM, op.STOP_SE):
                i += 1
                continue

            # ---- 公共事件 ------------------------------------------------
            if code == op.COMMON_EVENT:
                self._call_common_event(params, base + i, depth)
                i += 1
                continue

            # ---- 条件分支 ------------------------------------------------
            if code == op.IF:
                end = self._find_end_if(cmds, i, indent)
                branches = self._split_if(cmds, i, end, indent)
                structure = self.block_id + 1
                if self.branch_blocks and self.branch_blocks[-1].relation == "else-if":
                    structure = self.branch_blocks[-1].structure
                for label, sub, off in branches:
                    relation = ""
                    is_else = off != i + 1
                    if off + len(sub) == end and self._wraps_if(sub, indent + 1, allow_else=is_else):
                        relation = "else-if" if is_else else "and"
                    before = len(self.lines)
                    block = self._walk_branch(label, sub, depth, base + off, structure, relation)
                    block.command = ".".join(map(str, [*self.call_path, base + i]))
                    block.positive = not is_else
                    if not is_else and off + len(sub) == end and len(self.lines) > before:
                        siblings.append((i, end, block))
                i = end + 1
                continue

            if code in (op.ELSE, op.END_IF):
                # 由上面的 IF 处理；孤立出现说明数据异常
                i += 1
                continue

            # ---- 选项 ----------------------------------------------------
            if code == op.SHOW_CHOICES:
                if self.cur is not None:
                    self.cur.followed_by_choice = True
                i = self._walk_choices(cmds, i, indent, depth, base)
                continue

            # ---- 循环 ----------------------------------------------------
            if code == op.LOOP:
                end = self._find_matching(cmds, i, indent, op.LOOP, (413,))
                if end is None:
                    i += 1
                    continue
                self._walk(cmds[i + 1 : end], depth + 1, base + i + 1)
                i = end + 1
                continue

            # ---- 转场 / 流程 ----------------------------------------------
            if code in op.BREAKING:
                if code == op.TRANSFER_PLAYER:
                    self._note_transfer(params)
                self.pending_break = True
                self.pics.clear()
                i += 1
                continue

            if code == op.SCRIPT:
                self._scan_script(params, i)
                # 吃掉续行
                while i + 1 < n and int(cmds[i + 1].get("code", 0)) == op.SCRIPT_CONT:
                    i += 1
                    self._scan_script(cmds[i].get("parameters") or [], i)
                i += 1
                continue

            if code == op.SCRIPT_CONT:
                i += 1
                continue

            if code in (op.SET_MOVE_ROUTE, op.WAIT_MOVE_ROUTE, op.MOVE_ROUTE_STEP, op.WAIT):
                i += 1
                continue

            if code == 121:
                self._note_switches(params)
                i += 1
                continue

            if code == op.STOP:
                break

            self.ignored_codes[code] += 1
            i += 1

        if len(siblings) > 1:
            self._group_ranges(cmds, siblings)

    def _group_ranges(self, cmds, siblings):
        """按原始指令位置识别连续判断，整组互斥时才标记为同一变量的分支。"""
        group = []
        previous_end = -1
        variable = None

        def finish():
            if len(group) < 2:
                return
            ordered = sorted((lo, hi) for _, lo, hi in group)
            if any(a[1] >= b[0] for a, b in zip(ordered, ordered[1:])):
                return
            exhaustive = (ordered[0][0] == float("-inf") and ordered[-1][1] == float("inf")
                          and all(a[1] + 1 == b[0] for a, b in zip(ordered, ordered[1:])))
            for block, lo, hi in group:
                block.exhaustive = exhaustive
                block.case = (group[0][0].key, variable, _range_label(lo, hi))

        for start, end, block in siblings:
            interval = self._interval(cmds, start, end)
            if not interval or start != previous_end + 1 or variable != interval[0]:
                finish()
                group.clear()
            if interval:
                variable, lo, hi = interval
                group.append((block, lo, hi))
            previous_end = end
        finish()

    def _interval(self, cmds, start, end):
        # RPG Maker 的数字变量按整数存储，开区间可转换成相邻整数的闭区间。
        lo, hi = float("-inf"), float("inf")
        variable = None
        body = cmds[start:end + 1]
        while body:
            head = body[0]
            params = head.get("parameters") or []
            if len(params) < 5 or params[0] != 1 or params[2] != 0:
                return None
            _, key, _, value, cmp = params[:5]
            if not isinstance(value, int) or cmp not in (0, 1, 2, 3, 4):
                return None
            if variable is not None and key != variable:
                return None
            variable = key
            if cmp in (0, 1, 3):
                lo = max(lo, value + (cmp == 3))
            if cmp in (0, 2, 4):
                hi = min(hi, value - (cmp == 4))
            if lo > hi or body[-1]["code"] != op.END_IF:
                return None
            body = [c for c in body[1:-1] if c["code"]]
            if not self._wraps_if(body, head.get("indent", 0) + 1):
                break
        if self._may_write_variable(body, variable, set()):
            return None
        return variable, lo, hi

    def _may_write_variable(self, commands, key, seen):
        for cmd in commands:
            code = cmd["code"]
            p = cmd.get("parameters") or []
            if code == op.COMMON_EVENT:
                event = self.game.common_events.get(p[0]) if p else None
                if not event or p[0] in seen:
                    return True
                if self._may_write_variable(event.get("list", []), key, seen | {p[0]}):
                    return True
            if code == 122 and (len(p) < 4 or p[0] <= key <= p[1] or p[3] == 4):
                return True
            if code in (103, 104, 285) and (not p or p[0] == key):
                return True
            if code in (op.SCRIPT, op.SCRIPT_CONT, 356, 357) or (code == op.IF and p and p[0] == 12):
                return True
            if code == op.SET_MOVE_ROUTE and len(p) > 1 and isinstance(p[1], dict):
                if any(step.get("code") == 45 for step in p[1].get("list", [])):
                    return True
        return False

    # ------------------------------------------------------------------ 开关

    def _note_transfer(self, params: list) -> None:
        """201 场所移动：[direct, mapId, x, y, dir, fade]。direct=1 表示变量指定。"""
        if len(params) < 4:
            return
        try:
            direct = int(params[0])
            if direct != 0:
                self.transfer = None
                return
            self.transfer = (int(params[1]), int(params[2]), int(params[3]))
        except (TypeError, ValueError):
            return

    def _note_switches(self, params: list) -> None:
        """121 控制开关：[起始id, 结束id, 值]；引擎 command121 里 value===0 才是打开。"""
        if len(params) < 3:
            return
        try:
            a, b, v = int(params[0]), int(params[1]), int(params[2])
        except (TypeError, ValueError):
            return
        if v != 0:
            return          # 1 = 关闭，不算推进
        for sid in range(min(a, b), max(a, b) + 1):
            self.switch_writes.add(sid)

    # ------------------------------------------------------------------ 图片状态

    def _show_picture(self, params: list) -> None:
        try:
            slot = int(params[0])
        except (IndexError, TypeError, ValueError):
            return
        name = str(params[1]) if len(params) > 1 else ""
        origin = int(params[2]) if len(params) > 2 else 0
        direct = int(params[3]) if len(params) > 3 else 0
        dynamic = direct != 0
        if dynamic:
            x = y = 0.0
        else:
            x = float(params[4]) if len(params) > 4 else 0.0
            y = float(params[5]) if len(params) > 5 else 0.0

        self.pics[slot] = Picture(
            slot=slot,
            name=name,
            x=x,
            y=y,
            scale_x=float(params[6]) if len(params) > 6 else 100.0,
            scale_y=float(params[7]) if len(params) > 7 else 100.0,
            opacity=int(params[8]) if len(params) > 8 else 255,
            blend=int(params[9]) if len(params) > 9 else 0,
            origin=origin,
            dynamic=dynamic,
        )
        self._note_picture(name)

    def _move_picture(self, params: list) -> None:
        try:
            slot = int(params[0])
        except (IndexError, TypeError, ValueError):
            return
        pic = self.pics.get(slot)
        if pic is None:
            return
        # MV/MZ 的 232 保留了 231 的文件名占位，原点仍从索引 2 开始。
        if len(params) < 10:
            return
        pic.origin = int(params[2])
        pic.dynamic = int(params[3]) != 0
        if not pic.dynamic:
            pic.x, pic.y = float(params[4]), float(params[5])
        pic.scale_x, pic.scale_y = float(params[6]), float(params[7])
        pic.opacity = int(params[8])
        pic.blend = int(params[9])

    def _retint_picture(self, code: int, params: list) -> None:
        if code != op.TINT_PICTURE:
            return
        try:
            slot = int(params[0])
        except (IndexError, TypeError, ValueError):
            return
        pic = self.pics.get(slot)
        if pic is not None and len(params) > 1:
            # MV 的「色调」里 0 通常表示不变，这里只把非零值当作可见信号
            pass

    def _note_picture(self, name: str) -> None:
        if not self.audit_images or not name:
            return
        self.all_picture_names.add(name)
        if name not in self.pic_file_ok:
            self.pic_file_ok[name] = self.game.find_image(name, "pictures") is not None
            if not self.pic_file_ok[name]:
                self.unresolved.add(name)

    # ------------------------------------------------------------------ 脚本

    def _scan_script(self, params: list, idx: int) -> None:
        """启发式：脚本里若出现已知图片名，视为引用。"""
        if not self.audit_images or not params:
            return
        text = str(params[0]) if params else ""
        if not text or text in self._scanned_scripts:
            return
        # 图片引用是当前解释器的累计集合，同一行脚本只需扫一次资源表。
        self._scanned_scripts.add(text)
        # 只在脚本里出现已知图片名时才认，尽量不误报
        for name in self._picture_names_cache():
            if name and name in text:
                self._note_picture(name)

    def _picture_names_cache(self) -> list[str]:
        cache = getattr(self, "_pic_names", None)
        if cache is None:
            cache = self.game.list_images("pictures")
            self._pic_names = cache
        return cache

    # ------------------------------------------------------------------ 调用

    def _call_common_event(self, params: list, idx: int, depth: int) -> None:
        try:
            ce_id = int(params[0])
        except (IndexError, TypeError, ValueError):
            return
        if ce_id <= 0:
            return  # 变量指定，静态无法确定
        if depth >= MAX_INLINE_DEPTH:
            self.warnings.append(f"公共事件嵌套过深，已截断（CE{ce_id}）")
            return
        if ce_id in self.ce_stack:
            self.warnings.append(f"检测到公共事件递归调用，已截断（CE{ce_id}）")
            return
        ce = self.game.common_events.get(ce_id)
        if not ce:
            self.warnings.append(f"调用了不存在的公共事件 CE{ce_id}")
            return
        # 嵌套深度和调用链决定递归截断位置。含对白或选择的调用仍须逐次构建路径。
        key = (ce_id, depth, tuple(self.ce_stack))
        cached = self._common_effects.get(key)
        if cached is not None:
            effects, blocks, ignored, warnings = cached
            self.block_id += blocks
            self.ignored_codes.update(ignored)
            self.warnings.extend(warnings)
            if effects:
                self._walk(effects, depth + 1)
            return
        record = key not in self._common_effects
        if record:
            start, blocks = len(self._effects), self.block_id
            dialogue = self._dialogue_seen
            ignored, warning = self.ignored_codes.copy(), len(self.warnings)
        self.call_path.append(idx)
        self.ce_stack.append(ce_id)
        self.ce_names.append(_ce_label(ce_id, ce))
        try:
            self._walk(ce.get("list") or [], depth + 1)
            if record:
                self._common_effects[key] = None
                if self._dialogue_seen == dialogue:
                    self._common_effects[key] = (
                        self._effects[start:], self.block_id - blocks,
                        self.ignored_codes - ignored, self.warnings[warning:])
        finally:
            self.call_path.pop()
            self.ce_stack.pop()
            self.ce_names.pop()
            if not self.ce_stack:
                self._effects.clear()

    # ------------------------------------------------------------------ 分支

    @staticmethod
    def _find_matching(cmds: list[dict], start: int, indent: int, opener: int, closers: tuple[int, ...]) -> Optional[int]:
        depth = 0
        for j in range(start + 1, len(cmds)):
            c = int(cmds[j].get("code", 0))
            ci = int(cmds[j].get("indent") or 0)
            if c == opener and ci == indent:
                depth += 1
            elif c in closers and ci == indent:
                if depth == 0:
                    return j
                depth -= 1
        return None

    def _walk_branch(self, label, commands, depth, base, structure, relation=""):
        self.block_id += 1
        self.branch.append(label)
        block = BranchBlock(self.block_id, relation, structure)
        self.branch_blocks.append(block)
        try:
            self._walk(commands, depth + 1, base)
        finally:
            self.branch_blocks.pop()
            self.branch.pop()
        return block

    @classmethod
    def _wraps_if(cls, commands, indent, *, allow_else=False):
        # RPG Maker 用 0 结束支路。任何其他同级指令都会阻止合并。
        body = [c for c in commands if c.get("code")]
        if not body or body[0]["code"] != op.IF or body[0].get("indent") != indent:
            return False
        return (body[-1]["code"] == op.END_IF and body[-1].get("indent") == indent
                and cls._find_end_if(body, 0, indent) == len(body) - 1
                and (allow_else or not any(c["code"] == op.ELSE and c.get("indent") == indent for c in body)))

    @staticmethod
    def _find_end_if(cmds: list[dict], start: int, indent: int) -> int:
        depth = 0
        for j in range(start + 1, len(cmds)):
            c = int(cmds[j].get("code", 0))
            ci = int(cmds[j].get("indent") or 0)
            if ci != indent:
                continue
            if c == op.IF:
                depth += 1
            elif c == op.END_IF:
                if depth == 0:
                    return j
                depth -= 1
        return len(cmds) - 1

    def _split_if(self, cmds: list[dict], start: int, end: int, indent: int) -> list[tuple[str, list[dict], int]]:
        """把 IF..ELSE..END_IF 切成若干支路。

        返回 (标签, 支路指令, 支路在原表里的起始下标)。
        """
        head = cmds[start]
        cond = _describe_condition(head.get("parameters") or [])
        chunks: list[tuple[str, list[dict], int]] = []
        cur_label = f"条件：{cond}"
        cur: list[dict] = []
        cur_off = start + 1
        for j in range(start + 1, end):
            c = cmds[j]
            code = int(c.get("code", 0))
            ci = int(c.get("indent") or 0)
            if ci == indent and code == op.ELSE:
                chunks.append((cur_label, cur, cur_off))
                cur = []
                cur_off = j + 1
                cur_label = f"否则（{cond} 不成立）"
                continue
            if ci == indent and code in (op.END_IF,):
                continue
            cur.append(c)
        chunks.append((cur_label, cur, cur_off))
        # 空支路不必走
        return [
            (label, sub, off)
            for label, sub, off in chunks
            if any(int(x.get("code", 0)) not in (0,) for x in sub)
        ]

    def _walk_choices(self, cmds: list[dict], start: int, indent: int, depth: int, base: int = 0) -> int:
        """102 ... 402 x n ... 404。所有选项都走。

        注意：MV 里 402（When）的 indent 与 102（Show Choices）相同，
        分支正文才是 indent+1。按 +1 去找会整段跳过。
        """
        choices = cmds[start].get("parameters") or []
        texts = choices[0] if choices and isinstance(choices[0], list) else []
        if not texts:
            texts = [f"选项{i + 1}" for i in range(8)]
        end = self._find_matching(cmds, start, indent, op.SHOW_CHOICES, (op.END_CHOICES,))
        if end is None:
            return start + 1

        # 收集 402 / 403 分支
        idxs = [
            j
            for j in range(start + 1, end)
            if int(cmds[j].get("code", 0)) in (op.WHEN_CHOICE, op.WHEN_CANCEL)
            and int(cmds[j].get("indent") or 0) == indent
        ]
        if not idxs:
            return end + 1

        structure = self.block_id + 1
        # 静态回放保留完整选择树，包括没有对白的分支。数字叶子是对白下标。
        parent = self.steps
        if parent is not None:
            choice = {"params": [texts, *choices[1:]], "branches": {}}
            parent.append(choice)
        for k, j in enumerate(idxs):
            stop = idxs[k + 1] if k + 1 < len(idxs) else end
            code = int(cmds[j].get("code", 0))
            if code == op.WHEN_CANCEL:
                ci = -2
                label = "选项：取消"
            else:
                try:
                    ci = int(cmds[j].get("parameters", [0])[0])
                except (IndexError, TypeError, ValueError):
                    ci = k
                label = f"选项：{texts[ci] if 0 <= ci < len(texts) else f'#{ci}'}"
            if parent is not None:
                self.steps = choice["branches"][str(ci)] = []
            self._walk_branch(label, cmds[j + 1 : stop], depth, base + j + 1, structure)
            self.steps = parent
        return end + 1


# --------------------------------------------------------------------------- 工具


def _ce_label(ce_id: int, ce: dict) -> str:
    name = (ce.get("name") or "").strip()
    return f"{name}" if name else f"CE{ce_id}"


def _describe_condition(params: list) -> str:
    """把 111 的参数翻译成一句人话（尽力而为）。"""
    if not params:
        return "未知条件"
    kind = int(params[0]) if isinstance(params[0], int) else 0
    try:
        if kind == 0:
            # 开关：params[2] === 0 才是「开」（MV/MZ 的 command111 就是这么比的，
            # 0=ON / 1=OFF）。以前直接把 0/1 印出来，面板上「为 1」其实是关。
            return f"开关 {params[1]} 为 {'ON' if int(params[2]) == 0 else 'OFF'}"
        if kind == 1:
            # 变量：params[2] 是操作数类型（0 常量 / 1 变量），真正的比较符在 params[4]。
            # 以前把 params[2] 当比较符印，于是 `变量 1 >= 50` 显示成 `变量 1 == 50`。
            operand = f"{params[3]}" if int(params[2]) == 0 else f"变量 {params[3]}"
            cmp_op = params[4] if len(params) > 4 else 0
            return f"变量 {params[1]} {_cmp(int(cmp_op))} {operand}"
        if kind == 2:
            return f"独立开关 {params[1]} 为 {'ON' if int(params[2]) == 0 else 'OFF'}"
        if kind == 3:
            return f"计时器 {_cmp(params[1])} {params[2]} 秒"
        if kind == 4:
            return "角色处于队列中"
        if kind == 5:
            return f"角色 {params[1]} 已学会技能 {params[2]}"
        if kind == 6:
            return f"持有物品 {params[1]}"
        if kind == 7:
            return f"持有武器 {params[1]}"
        if kind == 8:
            return f"持有防具 {params[1]}"
        if kind == 9:
            return f"队伍金币 {_cmp(params[1])} {params[2]}"
        if kind == 12:
            return f"脚本：{params[1]}"
    except (IndexError, TypeError, ValueError):
        pass
    return f"条件类型 {kind}"


def _range_label(lo, hi):
    if lo == hi:
        return f"= {lo}"
    if lo == float("-inf"):
        return f"≤ {hi}"
    if hi == float("inf"):
        return f"≥ {lo}"
    return f"{lo} ～ {hi}"


def _cmp(op_code: int) -> str:
    return {0: "==", 1: ">=", 2: "<=", 3: ">", 4: "<", 5: "!="}.get(op_code, "?")
