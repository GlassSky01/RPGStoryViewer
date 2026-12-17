import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from stage import graph, server


class LoadingTests(unittest.TestCase):
    def test_position_deltas_reuse_the_base_and_cannot_resurrect_a_reset(self):
        with TemporaryDirectory() as folder, patch.object(server.State, "game", {"id": "g", "www": Path(folder)}):
            game = server.State.game
            args = {"gameId": "g", "mode": "simplified"}
            snapshot = {"time": 11, "base": {"a": [1, 2], "b": [3, 4]}, "moved": {"a": [1, 0]}}
            patch_b = {"previous": 11, "time": 12, "moved": {"b": [-1.5, 4]}}
            patch_a = {"previous": 12, "time": 13, "moved": {"a": [9, 2]}}
            self.assertFalse(server.save_positions({**args, "delta": patch_b}))
            self.assertTrue(server.save_positions({**args, "snapshot": snapshot}))
            self.assertTrue(server.save_positions({**args, "mode": "default", "snapshot": snapshot}))
            path = Path(folder) / ".stage" / "positions.json"
            original = path.read_bytes()
            with patch.object(server, "_write_positions", wraps=server._write_positions) as write:
                self.assertFalse(server.save_positions({**args, "delta": patch_a}))
                self.assertTrue(server.save_positions({**args, "delta": patch_b}))
                self.assertTrue(server.save_positions({**args, "delta": patch_a}))
            self.assertEqual([c.args[0].name for c in write.call_args_list], ["positions-delta.json"] * 2)
            self.assertEqual(path.read_bytes(), original)
            self.assertFalse(server.save_positions({**args, "delta": patch_b}))
            self.assertTrue(server.save_positions({**args, "snapshot": {"time": 12}}))
            server._frozen_positions.cache_clear()
            positions = server.read_positions(game)
            self.assertEqual(positions["default"], snapshot)
            self.assertEqual(positions["simplified"], {
                "time": 13, "base": snapshot["base"], "moved": {"a": [9, 2], "b": [-1.5, 4]}})
            old_delta = path.with_name("positions-delta.json").read_bytes()
            self.assertTrue(server.save_positions({**args, "snapshot": {"time": 14}}))
            path.with_name("positions-delta.json").write_bytes(old_delta)
            self.assertFalse(server.save_positions({**args, "delta": {**patch_a, "previous": 13, "time": 15}}))
            self.assertEqual(server.read_positions(game)["simplified"], {"time": 14})
            self.assertEqual(server.read_positions(game)["default"], snapshot)

    def test_invalid_position_updates_leave_the_snapshot_intact(self):
        with TemporaryDirectory() as folder, patch.object(server.State, "game", {"id": "g", "www": Path(folder)}):
            args = {"gameId": "g", "mode": "page-first"}
            snapshot = {"time": 1, "base": {"a": [1, 2]}}
            self.assertTrue(server.save_positions({**args, "snapshot": snapshot}))
            for moved in ({}, {"b": [1, 2]}, {"a": [1]}, {"a": [True, 1]}, {"a": ["3", 2]}, {"a": [0, float("nan")]}):
                delta = {"time": 2, "previous": 1, "moved": moved}
                self.assertFalse(server.save_positions({**args, "delta": delta}))
            self.assertEqual(server.read_positions(server.State.game), {"page-first": snapshot})

    def test_positions_are_scoped_and_reset_survives_delayed_save(self):
        with TemporaryDirectory() as folder, patch.object(server.State, "game", {"id": "g", "www": Path(folder)}):
            body = {"gameId": "g", "mode": "default", "snapshot": {"time": 1, "base": {"a": [3, 4]}}}
            self.assertFalse(server.save_positions({**body, "gameId": "other"}))
            self.assertTrue(server.save_positions(body))
            self.assertTrue(server.save_positions({**body, "mode": "page-first"}))
            self.assertTrue(server.save_positions({**body, "snapshot": {"time": 2}}))
            self.assertTrue(server.save_positions(body))
            self.assertEqual(server.read_positions(server.State.game),
                             {"default": {"time": 2}, "page-first": body["snapshot"]})

    def test_old_bundle_is_replaced_and_second_open_uses_cache(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            sd = root / ".stage"
            sd.mkdir()
            path = sd / "bundle.json"
            path.write_text('{"format":"rpgcg-stage-bundle","version":21,"graph":{}}')
            line = {"cmd": 0, "t": ["hello"], "p": [{"name": "a"}]}
            node = {"id": "ce1", "source": {"segment": [{"code": 0}]},
                    "lines": [line, line, dict(line, p=[])]}
            payload = {"nodes": [node], "edges": []}
            with patch.object(server, "resolve_game", return_value=(root, root)), \
                 patch.object(server, "build_graph", return_value=(None, payload, {})) as build, \
                 patch.object(server, "recent_add"), \
                 patch.object(server.State, "graph", {}), patch.object(server.State, "game", None), \
                 patch.object(server.State, "states", {}):
                self.assertFalse(server.open_game(folder)["staged"])
                self.assertTrue(server.write_stage()["ok"])
                self.assertTrue(server.open_game(folder)["staged"])
                build.assert_called_once()
                self.assertEqual(server.State.graph, payload)
                view = server._indexed_graph(server.State.graph, cards=True)
                self.assertEqual(view["nodes"][0]["lines"], [0, 0, 1])
                self.assertNotIn("segment", view["nodes"][0]["source"])
                self.assertEqual(view["linePool"][0], {"t": ["hello"]})
                self.assertIn("segment", server.State.graph["nodes"][0]["source"])

    def test_common_effects_preserve_input_pictures_and_condition_ids(self):
        game = graph.GameData(Path("."), Path("."), Path("."))
        def cmd(code, *params):
            return {"code": code, "indent": 0, "parameters": list(params)}
        game.common_events[1] = {"list": [cmd(111, 0, 3, 0),
            dict(cmd(121, 2, 2, 0), indent=1), cmd(412),
            cmd(232, 1, 0, 0, 0, 12, 34, 100, 100, 255, 0)]}
        interp = graph.Interpreter(game)
        for name in ("first", "second"):
            rows = [cmd(231, 1, name), cmd(117, 1), cmd(111, 0, 4, 0),
                    cmd(101), cmd(401, "test"), cmd(412)]
            line = interp.run(rows, {})[0]
            self.assertEqual((line.pics[0].name, line.pics[0].x), (name, 12))
            self.assertEqual(interp.switch_writes, {2})
            self.assertEqual(line.branch_blocks[0].key, 2)


class CommonEventTests(unittest.TestCase):
    def test_static_nested_choices_keep_indices_cancel_and_empty_branch(self):
        interp = graph.Interpreter(graph.GameData(Path("."), Path("."), Path(".")))
        def cmd(code, indent, *params):
            return {"code": code, "indent": indent, "parameters": list(params)}

        rows = [
            cmd(101, 0), cmd(401, 0, "before"),
            cmd(102, 0, ["same", "same"], -2, 1, 0, 2),
            cmd(402, 0, 0), cmd(101, 1), cmd(401, 1, "first"),
            cmd(102, 1, ["ok"], -1), cmd(402, 1, 0),
            cmd(101, 2), cmd(401, 2, "nested"), cmd(404, 1),
            cmd(402, 0, 1), cmd(403, 0),
            cmd(101, 1), cmd(401, 1, "cancel"), cmd(404, 0),
            cmd(101, 0), cmd(401, 0, "after"),
        ]
        interp.run(rows, {"commonId": 45, "needsMap": True})
        self.assertEqual(interp.steps, [0, {
            "params": [["same", "same"], -2, 1, 0, 2],
            "branches": {"0": [1, {"params": [["ok"], -1], "branches": {"0": [2]}}],
                         "1": [], "-2": [3]},
        }, 4])
        interp.run(rows, {"commonId": 45, "needsMap": False})
        self.assertIsNone(interp.steps)

    def test_picture_move_uses_mv_mz_parameter_positions(self):
        game = graph.GameData(Path("."), Path("."), Path("."))
        interp = graph.Interpreter(game)
        interp._show_picture([1, "p001", 0, 0, 0, 0, 100, 100, 255, 0])
        interp._move_picture([1, 0, 1, 0, -12, 24, 80, 90, 180, 2, 30, True])
        pic = interp.pics[1]
        self.assertEqual((pic.origin, pic.dynamic, pic.x, pic.y), (1, False, -12, 24))
        self.assertEqual((pic.scale_x, pic.scale_y, pic.opacity, pic.blend), (80, 90, 180, 2))

    def test_upgrade_common_preview_preserves_node_and_layout(self):
        with TemporaryDirectory() as tmp:
            www = Path(tmp)
            (www / "data").mkdir()
            events = [None, {"id": 1, "list": [
                {"code": 355, "parameters": ["ImageManager.p237Picture('p618');"]},
                {"code": 231, "parameters": [1, "p618"]},
            ]}]
            (www / "data/CommonEvents.json").write_text(json.dumps(events), encoding="utf8")
            node = {"id": "ce427", "pos": {"x": 3}, "source": {"commonId": 1, "needsMap": True}}
            graph.refresh_common_previews(www, {"nodes": [node]})
            self.assertFalse(node["source"]["needsMap"])
            self.assertEqual(node["source"]["commonPictures"], ["p618"])
            self.assertEqual((node["id"], node["pos"]), ("ce427", {"x": 3}))

    def test_picture_only_commands(self):
        for script in [
            "ImageManager.loadPicture('poster');",
            "ImageManager.p237Picture('p618');",
            "$gameScreen.showPicture(1,'face'+ $gameVariables.value(1),0,-10,0,100,100,255,0);",
            "$gameScreen.erasePicture($gameVariables.value(386))",
        ]:
            with self.subTest(script=script):
                self.assertFalse(graph._needs_map(355, [script]))
        self.assertFalse(graph._needs_map(122, [34, 34, 0, 3, 7, 2, 0]))

    def test_unknown_and_map_dependent_commands(self):
        for code, params in [
            (355, ["ImageManager.loadPicture('a'); $gameMap.refresh();"]),
            (655, ["$gameMap.event(2).erase();"]),
            (355, ["$gameScreen.erasePicture($gamePlayer.x)"]),
            (122, [34, 34, 0, 3, 7, 0, 0]),
            (122, [34, 34, 0, 3, 5, 2, 0]),
            (356, ["unknown plugin"]),
            (201, []),
        ]:
            with self.subTest(code=code, params=params):
                self.assertTrue(graph._needs_map(code, params))

    def test_nested_common_event_requires_map(self):
        game = graph.GameData(Path("."), Path("."), Path("."))
        game.common_events = {
            1: {"list": [{"code": 117, "parameters": [2]}]},
            2: {"list": [{"code": 205, "parameters": [1]}]},
        }
        units = list(graph._iter_units(game))
        self.assertEqual(len(units), 1)
        self.assertTrue(units[0][0]["needsMap"])


class PreviewTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "copy"
        self.www = self.root / "www"
        self.pics = self.www / "img/pictures"
        self.pics.mkdir(parents=True)

    def test_dynamic_pictures_and_old_script_prefixes(self):
        mapping = {"load": "p001", "表情": "p002", "表情0": "p003", "bad": "../other",
                   "人物": "p004", "人物表情0": "p005", "人物表情": "p006", "甲人物表情0": "p007"}
        self.root.with_name("copy_clean_map.json").write_text(
            json.dumps({"pic": mapping}), encoding="utf8")
        aliases = server.clean_picture_aliases(self.root)
        self.assertNotIn("bad", aliases)
        self.assertIn(b"p001Picture", server._stage_page(self.www, aliases))
        handler = Mock()
        with patch.object(server.State, "game", {"www": self.www, "pictureAliases": aliases}):
            for name in ("表情0", "p0020"):
                server.Handler._game(handler, f"img/pictures/{name}.png")
                handler._file.assert_called_with(self.pics / "p003.png")
            server.Handler._game(handler, "img/pictures/p004表情0.png")
            handler._file.assert_called_with(self.pics / "p005.png")
            server.Handler._game(handler, "img/pictures/甲p0060.png")
            handler._file.assert_called_with(self.pics / "p007.png")
            (self.pics / "表情0.png").touch()
            server.Handler._game(handler, "img/pictures/表情0.png")
            handler._file.assert_called_with(self.pics / "表情0.png")

    def test_mapless_common_event_cannot_supply_snapshot(self):
        graph = {"nodes": [
            {"id": "ce471", "source": {"map": 0}},
            {"id": "m2e37p1", "source": {"map": 2}, "pos": {"depth": 1}},
        ], "edges": [{"from": "ce471", "to": "m2e37p1"}]}
        self.assertEqual(server.node_parents(graph), {})
        self.assertEqual(server.node_order(graph), ["m2e37p1"])

    def test_lighting_guard_does_not_change_plugin_on_disk(self):
        rel = "js/plugins/TerraxLighting.js"
        plugin = self.www / rel
        plugin.parent.mkdir(parents=True)
        source = b"Skill_Sequencer.prototype.update = function() {};"
        plugin.write_bytes(source)
        handler = Mock()
        with patch.object(server.State, "game", {"www": self.www}):
            server.Handler._game(handler, rel)
        self.assertIn(b"typeof Skill_Sequencer", handler._bytes.call_args.args[0])
        self.assertEqual(plugin.read_bytes(), source)

    def test_discard_old_exits_and_dependent_snapshots(self):
        nodes = [{"id": name, "source": {"map": 1}, "pos": {"depth": depth}}
                 for name, depth in [("parent", 0), ("child", 1), ("independent", 0)]]
        graph = {"nodes": nodes, "edges": [{"from": "parent", "to": "child"}]}
        path = server.states_path(self.www)
        path.parent.mkdir(exist_ok=True)
        state = {"in": {"m": 1}, "out": {"m": 1}}
        path.write_text("".join(json.dumps({"id": n["id"], "v": 15, "state": state}) + "\n"
                                for n in nodes), encoding="utf8")
        self.assertEqual(set(server.states_load(self.www, graph)), {"independent"})
        server.states_append(self.www, "parent", state)
        self.assertEqual(set(server.states_load(self.www, graph)), {"independent", "parent"})
