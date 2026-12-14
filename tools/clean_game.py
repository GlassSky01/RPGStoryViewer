# -*- coding: utf-8 -*-
"""把游戏改成「干净测试版」：图片/音频中性化 + 数据里的引用同步改 + 文本等长替换。

    python clean_game.py <原游戏目录> <副本目录>

副本目录原地改写（图片、音频、data/*.json、js/plugins.js）；原目录只读。
映射表写到 <副本>_clean_map.json。
"""
import argparse
import io
import subprocess
import sys
import tempfile
import json
import re
import shutil
from pathlib import Path

import numpy as np
import soundfile as sf
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "cg-extract"))
from rpgcg.crypto import decrypt, encrypt, is_encrypted_file

BG, FG = (38, 52, 74), (235, 240, 250)
FONT = r"C:\Windows\Fonts\msgothic.ttc"
KANA = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホ"
ESC = re.compile(r"\\[A-Za-z]+\[[^\]]*\]|\\.", re.S)

PHOTO_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".png_", ".rpgmvp")
VIDEO_EXT = (".mp4", ".webm")
AUDIO_EXT = (".ogg", ".m4a", ".wav", ".mp3", ".ogg_", ".m4a_", ".rpgmvo", ".rpgmvm")


def scan(root: Path, sub: str, exts):
    d = root / sub
    if not d.is_dir():
        return []
    return sorted(p for p in d.rglob("*") if p.is_file() and p.suffix.lower() in exts)


def _plate(w: int, h: int, label: str):
    out = Image.new("RGB", (w, h), BG)
    d = ImageDraw.Draw(out)
    size = max(14, min(w, h) // 10)
    try:
        font = ImageFont.truetype(FONT, size)
    except OSError:
        font = ImageFont.load_default()
    l, t, r, b = d.textbbox((0, 0), label, font=font)
    d.text(((w - (r - l)) // 2 - l, (h - (b - t)) // 2 - t), label, fill=FG, font=font)
    return out


def clean_pictures(src: Path, dst: Path, mapping: dict, key: bytes) -> int:
    sub = "img/pictures"
    files = scan(src, sub, PHOTO_EXT)
    outdir = dst / sub
    outdir.mkdir(parents=True, exist_ok=True)
    for i, p in enumerate(files, 1):
        rel = p.relative_to(src / sub).with_suffix("").as_posix()
        if rel in mapping["pic"]:
            raise ValueError(f"图片资源重名：{rel}")
        name = "p%03d" % i
        encrypted = is_encrypted_file(p)
        with p.open("rb") as stream:
            source = io.BytesIO(decrypt(stream.read(), key)) if encrypted else stream
            with Image.open(source) as im:
                size = im.size
        buf = io.BytesIO()
        _plate(*size, name).save(buf, format="PNG")
        raw = buf.getvalue()
        suffix = p.suffix.lower() if encrypted else ".png"
        (outdir / (name + suffix)).write_bytes(encrypt(raw, key) if encrypted else raw)
        mapping["pic"][rel] = name
    return len(files)


def clean_videos(src: Path, dst: Path, mapping: dict) -> int:
    files = [(sub, p) for sub in ("movies", "img/pictures")
             for p in scan(src, sub, VIDEO_EXT)]
    if not files:
        return 0
    try:
        import imageio_ffmpeg as ff
    except ImportError:
        raise ValueError("发现视频，请先运行 python -m pip install imageio-ffmpeg") from None
    names = mapping["movie"]
    for sub, p in files:
        rel = p.relative_to(src / sub).with_suffix("").as_posix()
        name = names.setdefault(rel, mapping["pic"].get(rel, "v%03d" % (len(names) + 1)))
        suffix = p.suffix.lower()
        target = dst / sub / (name + suffix)
        target.parent.mkdir(parents=True, exist_ok=True)
        frames = ff.read_frames(str(p))
        try:
            meta = next(frames)
        finally:
            frames.close()
        w, h = meta["size"]
        duration = meta["duration"]
        if not 0 < duration < float("inf"):
            raise ValueError(f"无法确定视频时长：{p}")
        codec = ["libvpx", "-deadline", "realtime"] if suffix == ".webm" else ["libx264", "-preset", "ultrafast"]
        subprocess.run([ff.get_ffmpeg_exe(), "-v", "error", "-f", "lavfi", "-i",
                        f"color=c=0x26344a:s={w}x{h}:r=10:d={duration}", "-an",
                        "-c:v", *codec, str(target)], check=True)
    return len(files)


def silent_audio(suffix: str) -> bytes:
    if suffix in (".m4a", ".m4a_", ".rpgmvm"):
        import imageio_ffmpeg as ff
        return subprocess.check_output([ff.get_ffmpeg_exe(), "-v", "error", "-f", "lavfi",
            "-i", "anullsrc=r=44100:cl=mono", "-t", "0.25", "-c:a", "aac",
            "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"])
    buf = io.BytesIO()
    fmt = {".wav": "WAV", ".mp3": "MP3"}.get(suffix, "OGG")
    sf.write(buf, np.zeros(11025, dtype="float32"), 44100, format=fmt)
    return buf.getvalue()


def clean_audio(src: Path, dst: Path, mapping: dict, key: bytes, copy: Path, mute_all: bool):
    # 同名 SE/BGS 以及同一音频的多种格式共用新名，避免引用表相互覆盖。
    names = {**mapping["pic"], **mapping["movie"]}
    silence, moves = {}, []
    n = 0
    for kind, prefix in (("se", "s"), ("bgm", "b"), ("bgs", "g"), ("me", "m")):
        sub = "audio/" + kind
        for i, p in enumerate(scan(src, sub, AUDIO_EXT), 1):
            rel = p.relative_to(src / sub).with_suffix("").as_posix()
            name = names.setdefault(rel, "%s%03d" % (prefix, i))
            suffix = p.suffix.lower()
            target = dst / sub / (name + suffix)
            target.parent.mkdir(parents=True, exist_ok=True)
            if kind == "se" or mute_all:
                if suffix not in silence:
                    raw = silent_audio(suffix)
                    silence[suffix] = encrypt(raw, key) if is_encrypted_file(p) else raw
                target.write_bytes(silence[suffix])
            else:
                # 仅改副本中的文件名，保持背景音频字节不变。
                original = copy / p.relative_to(src)
                if not original.is_file():
                    raise ValueError(f"副本缺少音频，请重新完整复制游戏：{original}")
                moves.append((original, target))
            mapping[kind][rel] = name
            n += 1
    return n, moves


def gibberish(s: str) -> str:
    out, last = [], 0
    for m in ESC.finditer(s):
        out.append(_fill(s[last:m.start()]))
        out.append(m.group(0))
        last = m.end()
    out.append(_fill(s[last:]))
    return "".join(out)


def _fill(s: str) -> str:
    r = []
    for i, ch in enumerate(s):
        o = ord(ch)
        if "a" <= ch <= "z":
            r.append(chr(97 + i % 26))
        elif "A" <= ch <= "Z":
            r.append(chr(65 + i % 26))
        elif "0" <= ch <= "9":
            r.append(chr(48 + i % 10))
        elif 0x3040 <= o <= 0x30FF or 0x4E00 <= o <= 0x9FFF or 0xFF00 <= o <= 0xFFEF:
            r.append(KANA[i % len(KANA)])
        else:
            r.append(ch)
    return "".join(r)


TEXT_KEYS = ("name", "nickname", "description", "message1", "message2", "message3",
             "message4", "gameTitle", "profile", "displayName")


def walk_text(o):
    if isinstance(o, dict):
        # 音频/图片描述对象（{name, volume, pitch, pan}）里的 name 是资源名，
        # 换了就是 404 → 标题画面 BGM 加载失败，主循环直接停住（实测）。
        if isinstance(o.get("name"), str) and any(k in o for k in ("volume", "pitch", "pan")):
            return
        for k, v in list(o.items()):
            if k in TEXT_KEYS and isinstance(v, str) and v:
                o[k] = gibberish(v)
            elif k in TEXT_KEYS and isinstance(v, list) and all(isinstance(x, str) for x in v):
                o[k] = [gibberish(x) for x in v]
            else:
                walk_text(v)
    elif isinstance(o, list):
        for v in o:
            walk_text(v)


def walk_cmds(o):
    if isinstance(o, dict):
        code = o.get("code")
        p = o.get("parameters")
        if code in (401, 405, 408, 108, 320, 324, 325) and isinstance(p, list) and p and isinstance(p[0], str):
            p[0] = gibberish(p[0])
        elif code == 102 and isinstance(p, list) and p and isinstance(p[0], list):
            p[0] = [gibberish(x) if isinstance(x, str) else x for x in p[0]]
        elif code == 105 and isinstance(p, list) and p and isinstance(p[0], str):
            p[0] = gibberish(p[0])
        for v in o.values():
            walk_cmds(v)
    elif isinstance(o, list):
        for v in o:
            walk_cmds(v)


def clean_text(data: Path) -> int:
    n = 0
    for f in sorted(data.glob("*.json")):
        j = json.loads(f.read_text(encoding="utf-8-sig"))
        walk_cmds(j)
        walk_text(j)
        # System.json 里还有编辑器的开关/变量名（调试菜单会显示）
        if f.name == "System.json":
            for key in ("switches", "variables"):
                arr = j.get(key)
                if isinstance(arr, list):
                    j[key] = [gibberish(x) if isinstance(x, str) else x for x in arr]
        f.write_text(json.dumps(j, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        n += 1
    return n


JS_STRING = re.compile(r"""(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")""")


def rewrite_refs(data: Path, mapping: dict) -> int:
    """所有字符串按「旧名 → 新名」精确替换。

    只看 231/241/250 会漏：地图的 bgm/bgs（Map*.json 顶层）、
    System.json 的 titleBgm/battleBgm/gameoverMe…、插件里的同名参数，
    都是同一个名字但不在指令里。漏一个就是启动时 404 → 主循环停住（标题画面卡死）。
    """
    tbl = {}
    for k in mapping:
        tbl.update(mapping[k])
    n = 0

    def replace_literal(match):
        nonlocal n
        literal = match[0]
        name = literal[1:-1]
        # 不改方法名、变量名或动态拼接的文件名前缀。
        if (name not in tbl or match.string[match.end():].lstrip().startswith("+")
                or match.string[:match.start()].rstrip().endswith("+")):
            return literal
        n += 1
        return literal[0] + tbl[name] + literal[-1]

    for f in sorted(data.glob("*.json")):
        j = json.loads(f.read_text(encoding="utf-8-sig"))

        def walk(o):
            nonlocal n
            if isinstance(o, dict):
                code = o.get("code")
                p = o.get("parameters")
                if code in (355, 655) and isinstance(p, list) and p and isinstance(p[0], str):
                    p[0] = JS_STRING.sub(replace_literal, p[0])
                    return
                for k, v in list(o.items()):
                    if isinstance(v, str) and v in tbl:
                        o[k] = tbl[v]
                        n += 1
                    else:
                        walk(v)
            elif isinstance(o, list):
                for i, v in enumerate(o):
                    if isinstance(v, str) and v in tbl:
                        o[i] = tbl[v]
                        n += 1
                    else:
                        walk(v)

        walk(j)
        f.write_text(json.dumps(j, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return n


def clean_states(web: Path, mapping: dict) -> int:
    """快照里也存着图片名/音频名（$gameScreen 的 pictures、au.bgm/bgs），一起改。"""
    p = web / ".stage" / "states.jsonl"
    if not p.is_file():
        return 0
    tbl = {}
    for k in mapping:
        tbl.update(mapping[k])
    n = 0

    def walk(o):
        nonlocal n
        if isinstance(o, dict):
            for k, v in list(o.items()):
                if isinstance(v, str) and v in tbl:
                    o[k] = tbl[v]
                    n += 1
                else:
                    walk(v)
        elif isinstance(o, list):
            for i, v in enumerate(o):
                if isinstance(v, str) and v in tbl:
                    o[i] = tbl[v]
                    n += 1
                else:
                    walk(v)

    out = []
    for ln in p.read_text(encoding="utf-8").splitlines():
        if not ln.strip():
            continue
        doc = json.loads(ln)
        walk(doc)
        out.append(json.dumps(doc, ensure_ascii=False))
    p.write_text("\n".join(out) + "\n", encoding="utf-8")
    return n


def rewrite_plugins(web: Path, mapping: dict) -> int:
    f = web / "js" / "plugins.js"
    if not f.is_file():
        return 0
    text = f.read_text(encoding="utf-8-sig", errors="replace")
    m = re.search(r"var \$plugins\s*=\s*(\[.*?\]);", text, re.S)
    if not m:
        return 0
    try:
        arr = json.loads(m.group(1))
    except Exception:
        return 0
    allm = {}
    for k in mapping:
        allm.update(mapping[k])
    n = 0

    def walk(o):
        nonlocal n
        if isinstance(o, dict):
            for k, v in list(o.items()):
                if isinstance(v, str) and v in allm:
                    o[k] = allm[v]
                    n += 1
                else:
                    walk(v)
        elif isinstance(o, list):
            for i, v in enumerate(o):
                if isinstance(v, str) and v in allm:
                    o[i] = allm[v]
                    n += 1
                else:
                    walk(v)

    walk(arr)
    f.write_text(text[:m.start(1)] + json.dumps(arr, ensure_ascii=False) + text[m.end(1):],
                 encoding="utf-8")
    return n


def main() -> int:
    parser = argparse.ArgumentParser(description="处理已复制的 RPG Maker MV / MZ 测试副本。")
    parser.add_argument("source", type=Path)
    parser.add_argument("copy", type=Path)
    parser.add_argument("--mute-all", action="store_true", help="将四类音频全部替换为静音")
    args = parser.parse_args()
    src, dst = args.source.resolve(), args.copy.resolve()
    if src == dst or src in dst.parents or dst in src.parents:
        parser.error("原游戏和副本必须位于互不包含的目录中。")

    web_src = src if (src / "data" / "System.json").is_file() else src / "www"
    web_dst = dst if (dst / "data" / "System.json").is_file() else dst / "www"
    if not (web_src / "data" / "System.json").is_file():
        parser.error(f"原游戏缺少 data/System.json：{src}")
    if not (web_dst / "data" / "System.json").is_file():
        parser.error(f"副本缺少 data/System.json，请先复制游戏：{dst}")
    system = json.loads((web_src / "data/System.json").read_text("utf-8-sig"))
    dest_system = json.loads((web_dst / "data/System.json").read_text("utf-8-sig"))
    for field in ("encryptionKey", "hasEncryptedAudio", "hasEncryptedImages"):
        if system.get(field) != dest_system.get(field):
            parser.error(f"原游戏与副本加密设置不一致：{field}")
    key = bytes.fromhex(system.get("encryptionKey") or "")
    mapping = {kind: {} for kind in ("pic", "se", "bgm", "bgs", "me", "movie")}

    # 所有转换成功后才写回。只移除有替代品的文件，保留未知格式。
    with tempfile.TemporaryDirectory(dir=web_dst.parent) as tmp:
        stage = Path(tmp)
        data = stage / "data"
        data.mkdir()
        for f in (web_dst / "data").glob("*.json"):
            shutil.copyfile(f, data / f.name)
        for rel in ("js/plugins.js", ".stage/states.jsonl"):
            if (web_dst / rel).is_file():
                (stage / rel).parent.mkdir(exist_ok=True)
                shutil.copyfile(web_dst / rel, stage / rel)

        npics = clean_pictures(web_src, stage, mapping, key)
        nvideo = clean_videos(web_src, stage, mapping)
        naud, moves = clean_audio(web_src, stage, mapping, key, web_dst, args.mute_all)
        if not (npics or naud or nvideo):
            parser.error("未识别到可处理的图片、视频或音频，副本未修改。")
        nref = rewrite_refs(data, mapping)
        nst = clean_states(stage, mapping)
        nplug = rewrite_plugins(stage, mapping)
        nfile = clean_text(data)

        for original, target in moves:
            try:
                target.hardlink_to(original)
            except OSError:  # exFAT 等不支持硬链接
                shutil.copyfile(original, target)
        old = set()
        groups = [("img/pictures", PHOTO_EXT, "pic"), ("img/pictures", VIDEO_EXT, "movie"),
                  ("movies", VIDEO_EXT, "movie")]
        groups.extend((f"audio/{k}", AUDIO_EXT, k) for k in ("se", "bgm", "bgs", "me"))
        for sub, exts, kind in groups:
            for p in scan(web_src, sub, exts):
                stem = p.relative_to(web_src / sub).with_suffix("").as_posix()
                suffix = ".png" if kind == "pic" and not is_encrypted_file(p) else p.suffix.lower()
                output = stage / sub / (mapping[kind][stem] + suffix)
                if not output.is_file() or not output.stat().st_size:
                    raise ValueError(f"缺少转换后的资源：{output}")
                old.add(p.relative_to(web_src))
        outputs = {p.relative_to(stage) for p in stage.rglob("*") if p.is_file()}
        for rel in outputs:
            target = web_dst / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            (stage / rel).replace(target)
        for rel in old - outputs:
            (web_dst / rel).unlink(missing_ok=True)
        # 图缓存中仍有原始文本和资源名，下次导入时重建。
        for cache in ("bundle.json", "meta.json"):
            (web_dst / ".stage" / cache).unlink(missing_ok=True)

    out = dst.parent / (dst.name + "_clean_map.json")
    out.write_text(json.dumps(mapping, ensure_ascii=False, indent=1), encoding="utf-8")
    print("pics %d, videos %d, audio %d, refs %d, states %d, plugin %d, json %d"
          % (npics, nvideo, naud, nref, nst, nplug, nfile))
    print("map:", out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
