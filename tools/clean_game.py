# -*- coding: utf-8 -*-
"""把游戏改成「干净测试版」：图片/音频中性化 + 数据里的引用同步改 + 文本等长替换。

    python clean_game.py <原游戏目录> <副本目录>

副本目录原地改写（图片、音频、data/*.json、js/plugins.js）；原目录只读。
映射表写到 <副本>_clean_map.json。
"""
import argparse
import json
import re
import shutil
from pathlib import Path

import numpy as np
import soundfile as sf
from PIL import Image, ImageDraw, ImageFont

BG, FG = (38, 52, 74), (235, 240, 250)
FONT = r"C:\Windows\Fonts\msgothic.ttc"
KANA = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホ"
ESC = re.compile(r"\\[A-Za-z]+\[[^\]]*\]|\\.", re.S)

PHOTO_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp")
AUDIO_EXT = (".ogg", ".m4a", ".wav", ".mp3")


def scan(root: Path, sub: str, exts):
    d = root / sub
    if not d.is_dir():
        return []
    return sorted(p for p in d.rglob("*") if p.suffix.lower() in exts)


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


def clean_pictures(src: Path, dst: Path, mapping: dict) -> int:
    files = scan(src, "img/pictures", PHOTO_EXT)
    outdir = dst / "img" / "pictures"
    if outdir.is_dir():
        shutil.rmtree(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    n = 0
    for i, p in enumerate(files, 1):
        name = "p%03d" % i
        try:
            w, h = Image.open(p).size
        except Exception:
            continue
        _plate(w, h, name).save(outdir / (name + ".png"))
        rel = p.relative_to(src / "img" / "pictures").as_posix()
        mapping["pic"][rel.rsplit(".", 1)[0]] = name
        n += 1
    return n


def clean_audio(src: Path, dst: Path, mapping: dict) -> int:
    n = 0
    for sub, kind, prefix, silence in (
        ("audio/se", "se", "s", True),
        ("audio/bgm", "bgm", "b", False),
        ("audio/bgs", "bgs", "g", False),
        ("audio/me", "me", "m", False),
    ):
        files = scan(src, sub, AUDIO_EXT)
        outdir = dst / sub
        if outdir.is_dir():
            shutil.rmtree(outdir)
        outdir.mkdir(parents=True, exist_ok=True)
        for i, p in enumerate(files, 1):
            name = "%s%03d" % (prefix, i)
            tgt = outdir / (name + p.suffix.lower())
            if silence:
                sf.write(str(tgt), np.zeros(11025, dtype="float32"), 44100,
                         format="OGG", subtype="VORBIS")
            else:
                shutil.copyfile(p, tgt)
            # 引用里可能带子目录（如 "追加/xxx"），键要用相对路径去扩展名
            rel = p.relative_to(src / sub).as_posix().rsplit(".", 1)[0]
            mapping[kind][rel] = name
            n += 1
    return n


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
        try:
            j = json.loads(f.read_text(encoding="utf-8-sig"))
        except Exception:
            continue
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


def rewrite_refs(data: Path, mapping: dict) -> int:
    """所有字符串按「旧名 → 新名」精确替换。

    只看 231/241/250 会漏：地图的 bgm/bgs（Map*.json 顶层）、
    System.json 的 titleBgm/battleBgm/gameoverMe…、插件里的同名参数，
    都是同一个名字但不在指令里。漏一个就是启动时 404 → 主循环停住（标题画面卡死）。
    """
    tbl = {}
    for k in ("pic", "se", "bgm", "bgs", "me"):
        tbl.update(mapping[k])
    n = 0
    for f in sorted(data.glob("*.json")):
        try:
            j = json.loads(f.read_text(encoding="utf-8-sig"))
        except Exception:
            continue

        def walk(o):
            nonlocal n
            if isinstance(o, dict):
                code = o.get("code")
                p = o.get("parameters")
                if code in (355, 655) and isinstance(p, list) and p and isinstance(p[0], str):
                    s = p[0]
                    for old in sorted(tbl, key=len, reverse=True):
                        if len(old) >= 4 and old in s:
                            s = s.replace(old, tbl[old])
                            n += 1
                    p[0] = s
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
    for k in ("pic", "se", "bgm", "bgs", "me"):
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
    for k in ("pic", "se", "bgm", "bgs", "me"):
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
    data = web_dst / "data"
    mapping = {"pic": {}, "se": {}, "bgm": {}, "bgs": {}, "me": {}}

    npics = clean_pictures(web_src, web_dst, mapping)
    naud = clean_audio(web_src, web_dst, mapping)
    nref = rewrite_refs(data, mapping)
    nst = clean_states(web_dst, mapping)
    nplug = rewrite_plugins(web_dst, mapping)
    nfile = clean_text(data)

    out = dst.parent / (dst.name + "_clean_map.json")
    out.write_text(json.dumps(mapping, ensure_ascii=False, indent=1), encoding="utf-8")
    print("pics %d, audio %d, refs %d, states %d, plugin %d, json %d"
          % (npics, naud, nref, nst, nplug, nfile))
    print("map:", out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
