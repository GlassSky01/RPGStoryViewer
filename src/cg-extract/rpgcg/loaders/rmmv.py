"""RPG Maker MV 加载器。

MV 的数据文件是明文 JSON（若被 Translator++ 等重写也可能是），直接读即可。
图片若加密则是 .rpgmvp，见 crypto.py。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Optional

from ..model import GameData


def _load_json(path: Path) -> Any:
    try:
        with path.open("r", encoding="utf-8-sig") as f:
            return json.load(f)
    except FileNotFoundError:
        return None
    except json.JSONDecodeError as e:
        raise ValueError(f"JSON 解析失败：{path} :: {e}") from e


def load(game: GameData) -> None:
    data = game.data_dir

    # ---- 地图 -----------------------------------------------------------
    game.maps = {}
    for f in sorted(data.glob("Map[0-9]*.json")):
        stem = f.stem
        if not stem[3:].isdigit():
            continue  # MapInfos 等
        map_id = int(stem[3:])
        m = _load_json(f)
        if not isinstance(m, dict):
            game.warnings.append(f"地图读取失败，已跳过：{f.name}")
            continue
        game.maps[map_id] = m

    # ---- 地图信息（名字） -------------------------------------------------
    infos = _load_json(data / "MapInfos.json")
    game.map_infos = {}
    if isinstance(infos, list):
        for info in infos:
            if isinstance(info, dict) and info.get("id"):
                game.map_infos[int(info["id"])] = (info.get("name") or "").strip()
    else:
        game.warnings.append("MapInfos.json 缺失或格式异常：地图将用编号代替名称。")

    # ---- 公共事件 --------------------------------------------------------
    ce = _load_json(data / "CommonEvents.json")
    game.common_events = {}
    if isinstance(ce, list):
        for e in ce:
            if isinstance(e, dict) and e.get("id"):
                game.common_events[int(e["id"])] = e
    else:
        game.warnings.append("CommonEvents.json 缺失：公共事件里的剧情将无法展开。")

    # 顺手补上每个地图的 displayName（有的版本 MapInfos 名字为空）
    for map_id, m in game.maps.items():
        name = (m.get("displayName") or "").strip()
        if name and not game.map_infos.get(map_id):
            game.map_infos[map_id] = name

    # ---- 插件（判断有没有立绘类插件） --------------------------------------
    game.plugins = []
    plugins_js = game.data_dir.parent / "js" / "plugins.js"
    if plugins_js.is_file():
        try:
            text = plugins_js.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = ""
        if text:
            import re

            # plugins.js 偶尔是乱码/损坏的，宽松抽取 name 字段
            for m in re.finditer(r'"name"\s*:\s*"([^"]+)"', text):
                game.plugins.append({"name": m.group(1)})

    _check_coverage(game)


def _check_coverage(game: GameData) -> None:
    """粗查：有没有图片指令存在但数据缺失之类的问题。"""
    if not game.maps:
        game.warnings.append("没有读到任何地图数据。")
    if not (game.img_dir / "pictures").is_dir():
        game.warnings.append("img/pictures 不存在：ShowPicture 指令将全部无图可用。")
