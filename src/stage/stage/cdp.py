"""最小 Chrome DevTools Protocol 客户端（零依赖）。

只用标准库：HTTP 拿调试目标 → 自己实现 WebSocket 握手与帧收发 → 走 Runtime/Page 域。

为什么不用 --screenshot：
    Chrome 的 --screenshot + --virtual-time-budget 会干扰 requestAnimationFrame，
    RPG Maker 这类「每一帧都靠 rAF」的页面会被卡住不动。用 CDP 走真实时间才稳。
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any, Optional

CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_chrome() -> str:
    for p in CHROME_CANDIDATES:
        if Path(p).is_file():
            return p
    raise RuntimeError("找不到 Chrome / Edge 可执行文件")


# --------------------------------------------------------------------------- WS


class WebSocket:
    """够用就好的 RFC6455 客户端（文本帧）。"""

    def __init__(self, url: str, timeout: float = 20.0):
        # ws://host:port/path
        assert url.startswith("ws://"), url
        rest = url[5:]
        host_port, _, path = rest.partition("/")
        path = "/" + path
        host, _, port = host_port.partition(":")
        self.sock = socket.create_connection((host, int(port or 80)), timeout=timeout)
        self.sock.settimeout(timeout)

        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host_port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode())

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("ws handshake closed")
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        if b"101" not in head.split(b"\r\n")[0]:
            raise ConnectionError(head.decode("latin1"))
        expect = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
        ).decode()
        if expect.lower().encode() not in head.lower():
            raise ConnectionError("ws accept mismatch")
        self._rest = rest

    # -- 帧 -------------------------------------------------------------
    def _read_exact(self, n: int) -> bytes:
        out = self._rest
        self._rest = b""
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                raise ConnectionError("ws closed")
            out += chunk
        return out[:n], out[n:]

    def _read_frame(self):
        """返回 (fin, opcode, payload)。会正确处理被拆成多帧的消息。"""
        while True:
            buf = self._rest
            self._rest = b""
            while len(buf) < 2:
                buf += self.sock.recv(4096)
            b0, b1 = buf[0], buf[1]
            fin = bool(b0 & 0x80)
            opcode = b0 & 0x0F
            ln = b1 & 0x7F
            idx = 2
            if ln == 126:
                while len(buf) < idx + 2:
                    buf += self.sock.recv(4096)
                ln = struct.unpack(">H", buf[idx : idx + 2])[0]
                idx += 2
            elif ln == 127:
                while len(buf) < idx + 8:
                    buf += self.sock.recv(4096)
                ln = struct.unpack(">Q", buf[idx : idx + 8])[0]
                idx += 8
            while len(buf) < idx + ln:
                buf += self.sock.recv(65536)
            payload = buf[idx : idx + ln]
            self._rest = buf[idx + ln :]
            return fin, opcode, payload

    def recv(self) -> str:
        parts = []
        while True:
            fin, opcode, payload = self._read_frame()
            if opcode == 0x8:  # close
                raise ConnectionError("ws close frame")
            if opcode == 0x9:  # ping
                self._send(payload, opcode=0xA)
                continue
            if opcode == 0xA:  # pong
                continue
            parts.append(payload)
            if fin:
                break
        return b"".join(parts).decode("utf-8", "replace")

    def _send(self, data: bytes, opcode: int = 0x1) -> None:
        mask = os.urandom(4)
        n = len(data)
        header = bytes([0x80 | opcode])
        if n < 126:
            header += bytes([0x80 | n])
        elif n < 65536:
            header += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            header += bytes([0x80 | 127]) + struct.pack(">Q", n)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        self.sock.sendall(header + mask + masked)

    def send(self, text: str) -> None:
        self._send(text.encode("utf-8"))

    def close(self) -> None:
        try:
            self._send(b"", opcode=0x8)
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


# --------------------------------------------------------------------------- Browser


class Browser:
    """启动 Chrome → 连上目标页 → 发 CDP 命令。"""

    def __init__(self, width: int = 900, height: int = 700, port: int = 9333, headless: bool = True):
        self.port = port
        self.profile = Path(tempfile.mkdtemp(prefix="stage_cdp_"))
        args = [
            find_chrome(),
            f"--remote-debugging-port={port}",
            f"--user-data-dir={self.profile}",
            f"--window-size={width},{height}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
        ]
        if headless:
            args.append("--headless=new")
            # MZ 要软件 WebGL 才肯初始化（Pixi 5 用 failIfMajorPerformanceCaveat 试探，
            # 纯软件合成会被判成「不支持 WebGL」→ 黑屏 + "Failed to initialize graphics."）。
            # 但 SwiftShader 渲染慢，会让 t_sweep 那些定长等待的检查大面积假失败，
            # 所以只在 STAGE_SOFT_GL=1 时开；MV 保持原来的 --disable-gpu。
            if os.environ.get("STAGE_SOFT_GL") == "1":
                args.append("--use-gl=angle")
                args.append("--use-angle=swiftshader")
                args.append("--enable-unsafe-swiftshader")
            else:
                args.append("--disable-gpu")
        self.proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.ws: Optional[WebSocket] = None
        self._id = 0
        self._wait_target(port)

    def _wait_target(self, port: int, timeout: float = 20.0) -> None:
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1) as r:
                    targets = json.loads(r.read())
                pages = [t for t in targets if t.get("type") == "page"]
                if pages:
                    self.ws = WebSocket(pages[0]["webSocketDebuggerUrl"])
                    return
            except Exception as e:  # noqa: BLE001
                last = e
            time.sleep(0.25)
        raise RuntimeError(f"Chrome 调试端口没起来：{last}")

    # -- 命令 -----------------------------------------------------------
    def cmd(self, method: str, params: Optional[dict] = None, timeout: float = 30.0) -> dict:
        assert self.ws is not None
        self._id += 1
        mid = self._id
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        deadline = time.time() + timeout
        while time.time() < deadline:
            # 单次 recv 的 socket 超时默认只有 20s，而 eval 一个要跑十几秒的生成流程
            # （MZ 页面本来就慢）会在收到回复前先超时。按本次调用剩下的预算放宽。
            left = max(0.5, deadline - time.time())
            try:
                self.ws.sock.settimeout(min(left, 120.0))
            except Exception:  # noqa: BLE001
                pass
            msg = json.loads(self.ws.recv())
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})
        raise TimeoutError(method)

    def eval(self, expr: str, await_promise: bool = False, timeout: float = 30.0) -> Any:
        res = self.cmd(
            "Runtime.evaluate",
            {
                "expression": expr,
                "returnByValue": True,
                "awaitPromise": await_promise,
                "userGesture": True,
            },
            timeout=timeout,
        )
        if "exceptionDetails" in res:
            raise RuntimeError(res["exceptionDetails"].get("text", "eval error"))
        return res.get("result", {}).get("value")

    def goto(self, url: str) -> None:
        self.cmd("Page.navigate", {"url": url})
        time.sleep(0.4)

    def screenshot(self, path: Path) -> Path:
        res = self.cmd("Page.captureScreenshot", {"format": "png"}, timeout=30)
        Path(path).write_bytes(base64.b64decode(res["data"]))
        return Path(path)

    def close(self) -> None:
        try:
            if self.ws:
                self.ws.close()
        except Exception:
            pass
        try:
            self.proc.terminate()
            self.proc.wait(timeout=5)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass
        try:
            import shutil

            shutil.rmtree(self.profile, ignore_errors=True)
        except Exception:
            pass
