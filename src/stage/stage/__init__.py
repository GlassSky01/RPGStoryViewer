"""stage —— 剧情节点图 + 真引擎回放。

复用 ../cg-extract 里的 rpgcg 包（数据解析 / 抽象执行器 / 指令表）。
"""

from __future__ import annotations

import sys
from pathlib import Path


def _ensure_rpgcg() -> None:
    """把第一个项目放进 import 路径。"""
    here = Path(__file__).resolve()
    # projects/stage/stage/__init__.py -> projects/
    projects = here.parents[2]
    cand = projects / "cg-extract"
    if (cand / "rpgcg").is_dir() and str(cand) not in sys.path:
        sys.path.insert(0, str(cand))


_ensure_rpgcg()

__version__ = "0.1.0"
