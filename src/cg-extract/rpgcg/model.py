"""内部数据模型。

所有 loader 都产出这里的结构，后续阶段（simulate / segment / export）只依赖它，
不关心原始引擎长什么样。加新引擎只需要多写一个 loader。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional


# --------------------------------------------------------------------------- 图片


@dataclass
class Picture:
    """一个图片槽位在某一时刻的状态（对应 MV 的 $gameScreen picture）。"""

    slot: int
    name: str
    x: float = 0.0
    y: float = 0.0
    scale_x: float = 100.0
    scale_y: float = 100.0
    opacity: int = 255
    blend: int = 0
    origin: int = 0  # 0 = 左上, 1 = 中心
    dynamic: bool = False  # 坐标来自变量，静态分析不确定

    def to_dict(self) -> dict:
        return {
            "slot": self.slot,
            "name": self.name,
            "x": self.x,
            "y": self.y,
            "sx": self.scale_x,
            "sy": self.scale_y,
            "opacity": self.opacity,
            "blend": self.blend,
            "origin": self.origin,
            "dynamic": self.dynamic,
        }

    @property
    def visible(self) -> bool:
        return self.opacity > 0

    def clone(self) -> "Picture":
        return Picture(
            slot=self.slot,
            name=self.name,
            x=self.x,
            y=self.y,
            scale_x=self.scale_x,
            scale_y=self.scale_y,
            opacity=self.opacity,
            blend=self.blend,
            origin=self.origin,
            dynamic=self.dynamic,
        )


# --------------------------------------------------------------------------- 文本


@dataclass
class BranchBlock:
    key: int
    relation: str
    structure: int
    command: str = ""
    positive: bool = True
    exhaustive: bool = False
    # 同一组共用首个判断的编号，保留各自的原始支路编号。
    case: tuple[int, int, str] | None = None


@dataclass
class Line:
    """一条对话（= 游戏里一次「按空格继续」）。"""

    text: list[str] = field(default_factory=list)
    face: str = ""  # 对话框头像文件名（本工具 v1 只记录，不裁剪）
    face_index: int = 0
    pics: list[Picture] = field(default_factory=list)  # 此刻屏上可见的图片
    balloon: list[int] = field(default_factory=list)  # 气泡表情 id
    se: list[str] = field(default_factory=list)  # 此刻播放的音效
    comments: list[str] = field(default_factory=list)  # 作者写的舞台注释 / 标题
    branch: list[str] = field(default_factory=list)  # 条件分支路径，如 ["条件1", "选项：进去"]
    hard_break_before: bool = False  # 之前发生了换图/转场，必须切段
    followed_by_choice: bool = False  # 这句之后立刻出选项（作者常用「看图→问一句」的换装确认）
    src: dict = field(default_factory=dict)  # 来源定位

    # 每层支路的独立编号、与下一层的显示关系。原始 branch 保持不变。
    branch_blocks: list[BranchBlock] = field(default_factory=list)

    @property
    def sig(self) -> tuple[str, ...]:
        """屏上图片签名，用来判断「还是同一张图」。"""
        return tuple(sorted(p.name for p in self.pics))

    @property
    def illustrated(self) -> bool:
        return bool(self.pics)

    def to_dict(self) -> dict:
        return {
            "t": list(self.text),
            "face": self.face,
            "faceIndex": self.face_index,
            "p": [p.to_dict() for p in self.pics],
            "balloon": list(self.balloon),
            "se": list(self.se),
            "c": list(self.comments),
            "b": list(self.branch),
            "brk": self.hard_break_before,
            "choice": self.followed_by_choice,
            "src": dict(self.src),
        }


# --------------------------------------------------------------------------- 片段


@dataclass
class Segment:
    """一段「有图有文」的剧情。"""

    lines: list[Line] = field(default_factory=list)
    cgs: list[str] = field(default_factory=list)  # 本段涉及的图片名（按出场顺序）
    comments: list[str] = field(default_factory=list)
    lead: list[str] = field(default_factory=list)  # 段首的舞台说明（用于命名）
    sources: list[dict] = field(default_factory=list)  # 触发点（可能多个）
    key: str = ""  # 内容哈希，用于去重
    title: str = ""
    kind: str = "scene"  # scene = 剧情；preview = 换装/选项预览
    index: int = 0

    @property
    def line_count(self) -> int:
        return len(self.lines)

    @property
    def text_char_count(self) -> int:
        return sum(len(t) for ln in self.lines for t in ln.text)

    def to_dict(self) -> dict:
        return {
            "index": self.index,
            "key": self.key,
            "title": self.title,
            "kind": self.kind,
            "cgs": list(self.cgs),
            "comments": list(self.comments),
            "lead": list(self.lead),
            "sources": [dict(s) for s in self.sources],
            "lines": [ln.to_dict() for ln in self.lines],
        }


# --------------------------------------------------------------------------- 游戏


@dataclass
class GameData:
    """一个已加载的游戏工程。"""

    root: Path
    data_dir: Path
    img_dir: Path
    engine: str = "unknown"
    version: str = ""
    title: str = ""
    screen_width: int = 816
    screen_height: int = 624
    encrypted: bool = False
    encryption_key: bytes = b""
    maps: dict[int, dict] = field(default_factory=dict)
    map_infos: dict[int, str] = field(default_factory=dict)
    common_events: dict[int, dict] = field(default_factory=dict)
    system: dict = field(default_factory=dict)
    plugins: list[dict] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    # ---- 资源查找 -----------------------------------------------------
    IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".rpgmvp")

    def find_image(self, name: str, kind: str = "pictures") -> Optional[Path]:
        """按 MV 规则找图片：先精确，再补扩展名。"""
        if not name:
            return None
        base = self.img_dir / kind
        p = base / name
        if p.is_file():
            return p
        for ext in self.IMAGE_EXTS:
            p = base / (name + ext)
            if p.is_file():
                return p
        # 兼容子目录引用（如 "pictures/foo"）
        p = self.img_dir / name
        if p.is_file():
            return p
        for ext in self.IMAGE_EXTS:
            p = self.img_dir / (name + ext)
            if p.is_file():
                return p
        return None

    def list_images(self, kind: str = "pictures") -> list[str]:
        base = self.img_dir / kind
        if not base.is_dir():
            return []
        out = []
        for f in sorted(base.iterdir()):
            if f.is_file() and f.suffix.lower() in self.IMAGE_EXTS:
                out.append(f.stem)
        return out
