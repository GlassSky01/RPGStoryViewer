"""构建 CLI。

    python -m stage build <游戏目录> [-o 输出目录]

只产出 graph.json（节点 + 边 + 坐标）。渲染由本地服务在浏览器里实时完成。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _utf8() -> None:
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:
            pass


def _code_mtime() -> float:
    """解析器自身的最新修改时间（stage/ 与 rpgcg/）。"""
    newest = 0.0
    roots = [Path(__file__).resolve().parent]
    projects = Path(__file__).resolve().parents[2]
    roots.append(projects / "cg-extract" / "rpgcg")
    for root in roots:
        if not root.is_dir():
            continue
        for p in root.rglob("*.py"):
            try:
                newest = max(newest, p.stat().st_mtime)
            except OSError:
                pass
    return newest


def cmd_run(args: argparse.Namespace) -> int:
    """一条龙：打开游戏 → 起服务。"""
    from . import server

    game = args.game
    if not game:
        print("输入游戏路径（或直接把 Game.exe 拖到窗口里）：")
        game = input("> ").strip().strip('"').strip("'")
    if not game:
        print("没有游戏路径，退出。")
        return 2

    return server.main(
        ["--port", str(args.port), "--open", game] + (["--no-open"] if args.no_open else [])
    )


def cmd_build(args: argparse.Namespace) -> int:
    from . import graph as gm

    print(f"[1/3] 解析游戏：{args.game}")
    g = gm.build(args.game)
    game = g.game
    print(f"      {game.engine} {game.version}｜{game.title or '(无标题)'}")

    out = Path(args.out).resolve()
    _write_graph(g, out)

    kinds: dict[str, int] = {}
    for n in g.nodes:
        kinds[n.kind] = kinds.get(n.kind, 0) + 1

    print(f"[2/3] 节点：{len(g.nodes)} 个 {kinds}")
    print(f"      边：{len(g.edges)} 条")
    print(f"[3/3] 写出：{out / 'data' / 'graph.json'}")

    if g.warnings:
        print()
        for w in dict.fromkeys(g.warnings):
            print(f"  ⚠ {w}")
    return 0


def build_graph(game_root: str):
    from . import graph as gm

    return gm.build(game_root)


def _write_graph(g, out: Path) -> None:
    from . import graph as gm
    from .bundle import graph_chunks

    (out / "data").mkdir(parents=True, exist_ok=True)
    payload = gm.to_payload(g)
    with (out / "data" / "graph.json").open("wb") as stream:
        stream.writelines(graph_chunks(payload))
    game = g.game
    www = game.data_dir.parent
    (out / "data" / "env.json").write_text(
        json.dumps(
            {
                "www": str(www),
                "gameRoot": str(game.root),
                "title": game.title,
                "screen": [game.screen_width, game.screen_height],
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )


def main(argv: list[str] | None = None) -> int:
    _utf8()
    p = argparse.ArgumentParser(prog="stage", description="剧情节点图 + 真引擎回放")
    sub = p.add_subparsers(dest="cmd", required=True)

    b = sub.add_parser("build", help="解析游戏，生成节点图数据")
    b.add_argument("game")
    b.add_argument("-o", "--out", default="out")
    b.set_defaults(func=cmd_build)

    r = sub.add_parser("run", help="一条龙：需要时先解析，然后起服务")
    r.add_argument("game", nargs="?", default=None)
    r.add_argument("-o", "--out", default="out")
    r.add_argument("--port", type=int, default=8765)
    r.add_argument("--no-open", action="store_true")
    r.add_argument("--rebuild", action="store_true")
    r.set_defaults(func=cmd_run)

    s = sub.add_parser("serve", help="起本地服务，在浏览器里跑真引擎回放")
    s.add_argument("game", nargs="?", default="", help="启动时直接打开的游戏路径")
    s.add_argument("--port", type=int, default=8765)
    s.add_argument("--no-open", action="store_true")

    def _serve(args):
        from . import server

        return server.main(
            ["--port", str(args.port), "--no-open"]
            + (["--open", args.game] if args.game else [])
        )

    s.set_defaults(func=_serve)

    sh = sub.add_parser("shot", help="用 CDP 打开某个节点并截图（自动化验证用）")
    sh.add_argument("node")
    sh.add_argument("-o", "--out", default="_shot.png")
    sh.add_argument("--url", default="http://127.0.0.1:8765")
    sh.add_argument("--wait", type=float, default=25.0)

    def _shot(args):
        from . import shot

        return shot.main([args.node, "-o", args.out, "--url", args.url, "--wait", str(args.wait)])

    sh.set_defaults(func=_shot)

    args = p.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
