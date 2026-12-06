"""引擎探测：找出游戏根目录、数据目录、图像目录，并判断引擎与版本。

宁可明确报「不支持」，也不要静默解析出空结果。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Optional

from .model import GameData

# 常见可执行名（NW.js 打包 / MV 部署）
_EXE_HINTS = ("Game.exe", "nw.exe", "RPGMV.exe", "www.exe")

_DATA_MARKERS = ("System.json", "MapInfos.json", "CommonEvents.json")


class UnsupportedGame(Exception):
    pass


def _read_json(path: Path) -> Optional[dict]:
    try:
        with path.open("r", encoding="utf-8-sig") as f:
            return json.load(f)
    except Exception:
        return None


def _find_data_dir(root: Path) -> Optional[Path]:
    """数据目录可能在 <root>/data 或 <root>/www/data。"""
    for cand in (root / "www" / "data", root / "data"):
        if cand.is_dir() and all((cand / m).exists() for m in _DATA_MARKERS):
            return cand
    # 兜底：向下两层找 System.json
    for depth in (1, 2, 3):
        for p in root.glob("/".join(["*"] * depth) + "/System.json"):
            d = p.parent
            if (d / "MapInfos.json").exists():
                return d
    return None


def _version_from_core(js_dir: Path) -> tuple[str, str]:
    """从 rpg_core.js 里读 RPGMAKER_NAME / VERSION。"""
    core = js_dir / "rpg_core.js"
    if not core.is_file():
        return "", ""
    try:
        text = core.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return "", ""
    name = ""
    version = ""
    m = re.search(r"Utils\.RPGMAKER_NAME\s*=\s*['\"]([^'\"]+)['\"]", text)
    if m:
        name = m.group(1)
    m = re.search(r"Utils\.RPGMAKER_VERSION\s*=\s*['\"]([^'\"]+)['\"]", text)
    if m:
        version = m.group(1)
    return name, version


def detect(root: Path | str) -> GameData:
    root = Path(root).expanduser().resolve()
    if not root.is_dir():
        raise UnsupportedGame(f"目录不存在：{root}")

    data_dir = _find_data_dir(root)
    if data_dir is None:
        raise UnsupportedGame(
            "未找到 RPG Maker 数据目录（需要同时存在 System.json / MapInfos.json / CommonEvents.json）。\n"
            f"已检查：{root / 'www' / 'data'}、{root / 'data'}"
        )

    game_root = data_dir.parent  # <...>/www 或 <...>/
    img_dir = data_dir.parent / "img"
    js_dir = data_dir.parent / "js"

    system = _read_json(data_dir / "System.json") or {}

    engine_name, version = _version_from_core(js_dir)
    # MZ 的 core 文件名不同
    if not engine_name and (js_dir / "rmmz_core.js").is_file():
        engine_name, version = "MZ", ""

    engine = "rmmv"
    if engine_name.upper() == "MZ" or (js_dir / "rmmz_core.js").is_file():
        engine = "rmmz"
    elif engine_name.upper() not in ("MV", "") and not (js_dir / "rpg_core.js").is_file():
        raise UnsupportedGame(f"识别到未知引擎：{engine_name!r}")

    # 加密
    enc_key = system.get("encryptionKey") or ""
    encrypted = bool(system.get("hasEncryptedImages") or system.get("hasEncryptedAudio"))

    game = GameData(
        root=root,
        data_dir=data_dir,
        img_dir=img_dir,
        engine=engine,
        version=version,
        title=(system.get("gameTitle") or "").strip(),
        screen_width=int(system.get("advanced", {}).get("screenWidth") or 816),
        screen_height=int(system.get("advanced", {}).get("screenHeight") or 624),
        encrypted=encrypted,
        encryption_key=enc_key.encode("utf-8") if isinstance(enc_key, str) else b"",
        system=system,
    )
    game.extra = {"game_root": str(game_root), "engine_name": engine_name}

    # ---- 附加检查与告警 -------------------------------------------------
    if engine != "rmmv":
        game.warnings.append(f"引擎为 {engine}，当前版本只完整支持 rmmv，结果可能不完整。")

    if encrypted:
        game.warnings.append(
            "工程标记了加密（hasEncryptedImages），图片可能是 .rpgmvp 需要解密；v1 未实现解密，相关图片会缺失。"
        )

    if not img_dir.is_dir():
        game.warnings.append(f"未找到图像目录：{img_dir}")

    # 翻译痕迹（Translator++ 等）
    plugins_js = js_dir / "plugins.js"
    if plugins_js.is_file():
        try:
            text = plugins_js.read_text(encoding="utf-8", errors="replace")
            if "Translator" in text:
                game.warnings.append("检测到 Translator++ 改写痕迹：数据里的文本可能是已翻译版本。")
        except OSError:
            pass

    # NW.js 版本提示（仅信息）
    for exe in _EXE_HINTS:
        if (root / exe).exists():
            game.extra["launcher"] = exe
            break

    return game


def summary(game: GameData) -> str:
    lines = [
        f"引擎      : {game.engine} {game.version}".rstrip(),
        f"标题      : {game.title or '(无)'}",
        f"数据目录  : {game.data_dir}",
        f"图像目录  : {game.img_dir}",
        f"分辨率    : {game.screen_width}x{game.screen_height}",
        f"加密      : {'是' if game.encrypted else '否'}",
        f"地图      : {len(game.maps)} 张 / 公共事件 {len(game.common_events)} 个",
        f"CG(pictures): {len(game.list_images('pictures'))} 张",
    ]
    for w in game.warnings:
        lines.append(f"⚠  {w}")
    return "\n".join(lines)
