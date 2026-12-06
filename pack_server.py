"""把 stage 服务端打成 stage-server.exe，放进 desktop/resources/server/。

    python pack_server.py
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "src"
STAGE = SRC / "stage"
PARSER = SRC / "cg-extract"

DESKTOP = ROOT / "desktop"
OUT = DESKTOP / "resources" / "server"
WORK = ROOT / "build" / "pyi"
TMP_DIST = ROOT / "build" / "pyi_dist"


def main() -> int:
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:
            pass

    if not (STAGE / "stage" / "server.py").is_file():
        print("找不到 stage 包")
        return 2

    OUT.mkdir(parents=True, exist_ok=True)
    WORK.mkdir(parents=True, exist_ok=True)

    args = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onedir",
        "--name",
        "stage-server",
        "--paths",
        str(STAGE),
        "--paths",
        str(PARSER),
        "--add-data",
        f"{STAGE / 'web'};web",
        "--add-data",
        f"{STAGE / 'stage' / 'driver.js'};.",
        "--hidden-import",
        "stage.graph",
        "--hidden-import",
        "stage.server",
        "--collect-submodules",
        "stage",
        "--collect-submodules",
        "rpgcg",
        "--distpath",
        str(TMP_DIST),
        "--workpath",
        str(WORK),
        "--specpath",
        str(WORK),
        str(ROOT / "serve_entry.py"),
    ]

    print("[1/2] PyInstaller 打包中…（第一次要几分钟）")
    r = subprocess.run(args)
    if r.returncode != 0:
        print("打包失败")
        return r.returncode

    built = TMP_DIST / "stage-server"
    src_exe = built / "stage-server.exe"
    if not src_exe.is_file():
        print("没生成 exe")
        return 3

    # onedir：整个目录搬过去，启动不用解包到 %TEMP%
    if OUT.exists():
        shutil.rmtree(OUT, ignore_errors=True)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(built, OUT)
    exe = OUT / "stage-server.exe"
    total = sum(f.stat().st_size for f in OUT.rglob("*") if f.is_file())
    print(f"[2/2] 完成：{OUT}  {total / 1048576:.1f} MB")

    # 自检：能起来、能应答 ping
    import socket
    import time
    import urllib.request

    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()

    p = subprocess.Popen(
        [str(exe), "--port", str(port), "--no-open"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    ok = False
    deadline = time.time() + 60
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/ping", timeout=2) as resp:
                if resp.status == 200:
                    ok = True
                    break
        except Exception:
            time.sleep(0.5)
    p.terminate()
    try:
        p.wait(timeout=10)
    except Exception:
        p.kill()

    print("[自检] " + ("通过" if ok else "失败：exe 起不来"))
    return 0 if ok else 4


if __name__ == "__main__":
    raise SystemExit(main())
