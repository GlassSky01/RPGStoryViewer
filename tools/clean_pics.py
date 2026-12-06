# -*- coding: utf-8 -*-
"""最简版：把 img/pictures 下的图换成「纯色底 + 居中文件名」，原地覆盖。

    python clean_pics.py <图片目录> [<图片目录> ...]

注意：原地覆盖，**先确保改的是副本**（备份/原始目录另存）。
"""
import argparse
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

BG = (38, 52, 74)
FG = (235, 240, 250)
FONT = r"C:\Windows\Fonts\msgothic.ttc"

parser = argparse.ArgumentParser(description="原地替换图片，请传入测试副本的图片目录。")
parser.add_argument("directories", metavar="DIRECTORY", nargs="+", type=Path)
args = parser.parse_args()
for root in args.directories:
    if not root.is_dir():
        parser.error(f"图片目录不存在或不是目录：{root}")

n = 0
for root in args.directories:
    for p in root.rglob("*"):
        if not p.is_file() or p.suffix.lower() not in (".png", ".jpg", ".jpeg", ".webp"):
            continue
        with Image.open(p) as im:
            w, h = im.size
        out = Image.new("RGB", (w, h), BG)
        d = ImageDraw.Draw(out)
        size = max(14, min(w, h) // 10)
        try:
            font = ImageFont.truetype(FONT, size)
        except OSError:
            font = ImageFont.load_default()
        label = p.stem[:20]
        l, t, r, b = d.textbbox((0, 0), label, font=font)
        d.text(((w - (r - l)) // 2 - l, (h - (b - t)) // 2 - t), label, fill=FG, font=font)
        out.save(p)
        n += 1
print("replaced", n)
