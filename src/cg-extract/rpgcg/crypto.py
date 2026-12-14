"""RPG Maker MV/MZ 资源封装。固定头之后只有前 16 字节与密钥异或。"""

from __future__ import annotations

from pathlib import Path

MV_HEADER = bytes([0x52, 0x50, 0x47, 0x4D, 0x56, 0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00])

ENCRYPTED_EXTS = {".rpgmvp", ".rpgmvo", ".rpgmvm", ".png_", ".m4a_", ".ogg_"}


def is_encrypted_file(path: Path) -> bool:
    return path.suffix.lower() in ENCRYPTED_EXTS


def _xor_prefix(body: bytes, key: bytes) -> bytes:
    if len(key) != 16 or len(body) < 16:
        raise ValueError("需要 16 字节的 encryptionKey 和至少 16 字节的资源内容")
    return bytes(a ^ b for a, b in zip(body[:16], key)) + body[16:]


def decrypt(data: bytes, key: bytes) -> bytes:
    if not data.startswith(MV_HEADER):
        raise ValueError("无效的 RPG Maker 资源头")
    return _xor_prefix(data[16:], key)


def encrypt(data: bytes, key: bytes) -> bytes:
    return MV_HEADER + _xor_prefix(data, key)


def decrypt_file(path: Path, key: bytes, out_path: Path) -> Path:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(decrypt(path.read_bytes(), key))
    return out_path
