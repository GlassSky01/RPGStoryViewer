"""MV/MZ 图片解密（.rpgmvp / .png_ 等）。

MV 加密格式：16 字节伪头 + 用 encryptionKey 循环 XOR 的原始图像。
伪头固定为：52 50 47 4D 56 00 00 00 00 03 01 00 00 00 00 00

v1 默认不启用（样本未加密），保留给以后遇到加密工程时用。
"""

from __future__ import annotations

from pathlib import Path

MV_HEADER = bytes([0x52, 0x50, 0x47, 0x4D, 0x56, 0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00])

ENCRYPTED_EXTS = {".rpgmvp", ".rpgmvo", ".png_", ".m4a_", ".ogg_"}


def is_encrypted_file(path: Path) -> bool:
    return path.suffix.lower() in ENCRYPTED_EXTS


def decrypt(data: bytes, key: bytes) -> bytes:
    if not key:
        raise ValueError("缺少 encryptionKey，无法解密")
    if data[:16] == MV_HEADER:
        body = data[16:]
    else:
        body = data
    klen = len(key)
    out = bytearray(len(body))
    for i, b in enumerate(body):
        out[i] = b ^ key[i % klen]
    return bytes(out)


def decrypt_file(path: Path, key: bytes, out_path: Path) -> Path:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(decrypt(path.read_bytes(), key))
    return out_path
