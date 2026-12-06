"""loader 注册表。

每个引擎一个模块，暴露 load(game: GameData) -> None，把数据填进 game。
"""

from __future__ import annotations

from ..model import GameData


def load(game: GameData) -> None:
    """按 game.engine 分派到具体 loader。"""
    engine = game.engine
    if engine == "rmmv":
        from . import rmmv

        rmmv.load(game)
    elif engine == "rmmz":
        from . import rmmz

        rmmz.load(game)
    else:
        raise NotImplementedError(f"没有为引擎 {engine!r} 实现 loader")
