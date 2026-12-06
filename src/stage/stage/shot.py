"""用 CDP 验证：打开某个节点，等到渲染完成，截图。

    python -m stage shot <节点id> [-o 图片] [--url 根地址]
"""

from __future__ import annotations

import argparse
import time
from pathlib import Path

from .cdp import Browser


def shot(node_id: str, out: Path, base: str = "http://127.0.0.1:8769", wait: float = 25.0) -> Path:
    b = Browser(width=900, height=760)
    try:
        b.cmd("Page.enable")
        b.goto(f"{base}/game/__stage.html?node={node_id}")
        deadline = time.time() + wait
        state = None
        while time.time() < deadline:
            time.sleep(0.4)
            try:
                state = b.eval(
                    "(function(){var e=document.getElementById('stage-status');"
                    "return e?e.textContent:'';})()"
                )
            except Exception:
                continue
            if state and ("|ready|" in state or "|error|" in state):
                break
        # 再给渲染一点时间
        time.sleep(1.2)
        b.screenshot(out)
        print("state:", state)
        return out
    finally:
        b.close()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="stage shot")
    ap.add_argument("node")
    ap.add_argument("-o", "--out", default="_shot.png")
    ap.add_argument("--url", default="http://127.0.0.1:8769")
    ap.add_argument("--wait", type=float, default=25.0)
    a = ap.parse_args(argv)
    p = shot(a.node, Path(a.out), a.url, a.wait)
    print("saved:", p, p.stat().st_size, "bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
