"""命令行入口。

    python -m rpgcg probe  <游戏目录>
    python -m rpgcg extract <游戏目录> [-o 输出目录] [--scenes-only]
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import detect as detect_mod


def _force_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:
            pass


def cmd_probe(args: argparse.Namespace) -> int:
    from . import loaders

    game = detect_mod.detect(args.game)
    loaders.load(game)
    print(detect_mod.summary(game))
    return 0


def cmd_extract(args: argparse.Namespace) -> int:
    from . import extract, export

    print(f"[1/4] 探测引擎：{args.game}")
    res = extract.run(args.game)
    game = res.game
    print(f"      {game.engine} {game.version}｜{game.title or '(无标题)'}")

    print(f"[2/4] 加载数据：{len(game.maps)} 张地图 / {len(game.common_events)} 个公共事件")

    if args.scenes_only:
        res.segments = [s for s in res.segments if s.kind == "scene"]

    scenes = [s for s in res.segments if s.kind == "scene"]
    previews = [s for s in res.segments if s.kind != "scene"]
    print(f"[3/4] 提取片段：{len(res.segments)} 个（剧情 {len(scenes)} / 预览 {len(previews)}）")

    out = Path(args.out) if args.out else Path.cwd() / f"{_slug(game.title) or 'output'}_story"
    print(f"[4/4] 写出：{out}")
    export.export(res, out)

    print()
    print(f"完成。打开 {out / 'index.html'}")
    if res.warnings:
        print()
        print("告警：")
        for w in dict.fromkeys(res.warnings):
            print(f"  - {w}")
    return 0


def _slug(text: str) -> str:
    import re

    t = re.sub(r'[\\/:*?"<>|\s]+', "_", (text or "").strip())
    return t[:30].strip("_")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="rpgcg",
        description="从 RPG Maker 游戏里提取「带图片的剧情片段」",
    )
    sub = p.add_subparsers(dest="cmd", required=True)

    pp = sub.add_parser("probe", help="只探测引擎与资源，不导出")
    pp.add_argument("game", help="游戏根目录（含 www/ 或 data/）")
    pp.set_defaults(func=cmd_probe)

    pe = sub.add_parser("extract", help="提取并导出")
    pe.add_argument("game", help="游戏根目录（含 www/ 或 data/）")
    pe.add_argument("-o", "--out", help="输出目录（默认：<当前目录>/<游戏名>_story）")
    pe.add_argument(
        "--scenes-only",
        action="store_true",
        help="只导出「剧情」片段，丢掉换装/选项预览类的小片段",
    )
    pe.set_defaults(func=cmd_extract)

    return p


def main(argv: list[str] | None = None) -> int:
    _force_utf8()
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except detect_mod.UnsupportedGame as e:
        print(f"不支持的游戏：{e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
