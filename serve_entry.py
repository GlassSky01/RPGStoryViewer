"""PyInstaller 入口：把本地服务端打成单个 exe。"""

import sys

from stage.server import main

if __name__ == "__main__":
    raise SystemExit(main())
