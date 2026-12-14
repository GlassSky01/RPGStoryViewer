import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools import clean_game as clean


class CleanGameTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.src = Path(temp.name) / "游戏"
        self.dst = Path(temp.name) / "副本"
        self.key = bytes(range(16))
        for folder in ("data", "img/pictures", "audio/se", "audio/bgs"):
            (self.src / folder).mkdir(parents=True)
        system = {"encryptionKey": self.key.hex(), "hasEncryptedImages": True,
                  "hasEncryptedAudio": True}
        (self.src / "data/System.json").write_text(json.dumps(system), encoding="utf8")

    def convert(self):
        shutil.copytree(self.src, self.dst)
        with patch.object(sys, "argv", ["clean_game", str(self.src), str(self.dst)]):
            clean.main()

    def test_encrypted_media(self):
        buf = io.BytesIO()
        clean.Image.new("RGB", (60, 90)).save(buf, "PNG")
        raw = buf.getvalue()
        pic = self.src / "img/pictures/example.png_"
        pic.write_bytes(clean.encrypt(raw, self.key))
        self.assertEqual(pic.read_bytes()[32:], raw[16:])
        for kind in ("se", "bgs"):
            (self.src / f"audio/{kind}/shared.ogg_").write_bytes(b"fixture")
        (self.src / "data/Map001.json").write_text(
            '{"bgm":null,"bgs":{"name":"shared","volume":90},"picture":"example"}',
            encoding="utf8")
        self.convert()
        data = json.loads((self.dst / "data/Map001.json").read_text("utf8"))
        name = data["bgs"]["name"]
        self.assertEqual((self.dst / f"audio/bgs/{name}.ogg_").read_bytes(), b"fixture")
        se = (self.dst / f"audio/se/{name}.ogg_").read_bytes()
        samples, _ = clean.sf.read(io.BytesIO(clean.decrypt(se, self.key)))
        self.assertFalse(samples.any())
        out = self.dst / "img/pictures" / (data["picture"] + ".png_")
        with clean.Image.open(io.BytesIO(clean.decrypt(out.read_bytes(), self.key))) as im:
            self.assertEqual(im.size, (60, 90))
            im.verify()
        self.assertTrue(pic.exists())
        self.assertFalse((self.dst / pic.relative_to(self.src)).exists())

    def test_resource_names_do_not_rewrite_script_identifiers_or_prefixes(self):
        data = self.src / "data"
        path = data / "Map001.json"
        script = """ImageManager.loadPicture('load'); show("prefix" + n, "prefix1");"""
        path.write_text(json.dumps({"code": 355, "parameters": [script]}), encoding="utf8")
        mapping = {"pic": {"load": "p001", "prefix": "p002", "prefix1": "p003"}}
        self.assertEqual(clean.rewrite_refs(data, mapping), 2)
        result = json.loads(path.read_text("utf8"))["parameters"][0]
        self.assertEqual(result, """ImageManager.loadPicture('p001'); show("prefix" + n, "p003");""")

    def test_invalid_picture_leaves_copy_intact(self):
        folder = Path("img/pictures")
        (self.src / folder / "bad.png_").write_bytes(b"bad header")
        (self.src / folder / "unknown.bin").write_bytes(b"keep")
        with self.assertRaises(ValueError):
            self.convert()
        for path in self.src.rglob("*"):
            if path.is_file():
                self.assertEqual(path.read_bytes(), (self.dst / path.relative_to(self.src)).read_bytes())
