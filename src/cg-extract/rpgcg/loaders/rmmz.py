"""RPG Maker MZ 加载器（预留）。

MZ 的数据结构与 MV 高度相似，主要差异：
  * 指令码 101 的 params 结构略有不同（faceName / faceIndex 位置相同）
  * 部分新指令（357 插件指令扩展等）
  * 图片为 .png（MZ 默认不加密，加密封装为 .png_ 之类的第三方情况）
这里先复用 MV 的读取逻辑，等真的遇到 MZ 游戏再补细节。
"""

from __future__ import annotations

from ..model import GameData


def load(game: GameData) -> None:
    from . import rmmv

    game.warnings.append("MZ 支持尚为预览状态，命令覆盖可能不完整。")
    rmmv.load(game)
