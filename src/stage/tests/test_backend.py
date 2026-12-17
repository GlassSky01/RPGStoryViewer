import json
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from stage import bundle, server


class BundleTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "bundle.json"
        self.line = {"cmd": 0, "t": ["对白"], "p": [{"name": "image"}]}
        self.script = 'x = {"segment":[],"choice":{},"firstText":"引号"}'
        self.nodes = [
            {"id": str(i), "source": {"map": 1, "segment": [
                {"code": 355, "parameters": [self.script, param]}]},
             "firstText": self.script, "lines": [self.line]}
            for i, param in enumerate([True, True, 1])
        ]
        self.nodes[0]["source"]["choice"] = {"targets": {"0": "1"}}
        self.nodes.append({"id": "3", "source": {"map": 1}, "lines": []})
        self.graph = {"nodes": self.nodes, "edges": []}

    def write(self, version, graph):
        data = {"format": bundle.BUNDLE_FORMAT, "version": version, "gameId": "g", "graph": graph}
        self.path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf8")

    def test_segment_and_line_round_trip_is_lossless(self):
        signatures = [server.node_sig(n) for n in self.nodes]
        packed = bundle.indexed_graph(self.graph)
        self.assertEqual(len(packed["segmentPool"]), 2)
        self.assertEqual(len(packed["linePool"]), 1)
        self.assertEqual([n["source"].get("segment") for n in packed["nodes"]], [0, 0, 1, None])
        self.write(bundle.BUNDLE_VERSION, packed)
        self.assertIsNone(bundle.read_bundle(self.path, "other"))
        actual = bundle.read_bundle(self.path, "g")["graph"]
        self.assertEqual(actual, self.graph)
        self.assertEqual([server.node_sig(n) for n in actual["nodes"]], signatures)
        index = server.GraphIndex(actual)
        self.assertEqual([index.signature(n["id"]) for n in actual["nodes"]], signatures)
        self.assertIs(actual["nodes"][0]["source"]["segment"], actual["nodes"][1]["source"]["segment"])
        cards = bundle.indexed_graph(actual, cards=True)
        self.assertNotIn("segmentPool", cards)
        self.assertNotIn("segment", cards["nodes"][0]["source"])
        self.assertEqual(cards["linePool"], [{"t": ["对白"]}])

    def test_chunked_bundle_matches_compact_json_at_array_boundaries(self):
        for count in (0, 128, 129, 256, 257):
            doc = {"title": "中文🎮", "graph": {"nodes": self.nodes[:1] * count, "edges": []}}
            expected = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode()
            self.assertEqual(b"".join(bundle.graph_chunks(doc)), expected)

    def test_old_bundles_preserve_choices_scripts_and_signatures(self):
        self.write(24, self.graph)
        self.assertEqual(bundle.read_bundle(self.path, "g")["graph"], self.graph)
        packed = {"nodes": [dict(n, lines=[0] if n["lines"] else []) for n in self.nodes],
                  "linePool": [self.line], "edges": []}
        self.write(25, packed)
        with self.path.open("rb") as stream:
            fast = bundle._read_large_v25(stream)["graph"]
        self.assertEqual(fast, packed)
        self.assertIs(fast["nodes"][0]["source"]["segment"], fast["nodes"][1]["source"]["segment"])
        self.assertEqual(bundle.read_bundle(self.path, "g")["graph"], self.graph)
        with patch.object(bundle, "LARGE_V25_BYTES", 0):
            self.assertEqual(bundle.read_bundle(self.path, "g")["graph"], self.graph)

    def test_nonstandard_legacy_field_order_falls_back_to_json_reader(self):
        node = {"id": "root", "firstText": "before", "source": {"map": 1, "segment": [{"code": 0}]},
                "lines": []}
        self.write(25, {"nodes": [node], "edges": [], "linePool": []})
        with patch.object(bundle, "LARGE_V25_BYTES", 0):
            self.assertEqual(bundle.read_bundle(self.path, "g")["graph"]["nodes"], [node])


class GenerationTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.graph = {
            "nodes": [{"id": "root", "source": {"map": 1}, "pos": {"depth": 0}},
                      {"id": "child", "source": {"map": 2, "choiceParent": "root"},
                       "pos": {"depth": 1}}],
            "edges": [{"from": "root", "to": "child", "weak": True, "pre": [[1, 1, 0]]},
                      {"from": "root", "to": "child", "pre": [[1, 2, 0]]},
                      {"from": "root", "to": "child", "pre": [[1, 3, 0]]}],
        }
        self.game = {"www": self.root, "root": self.root, "id": "g", "title": "test"}
        self.states = {server.BASE_ID: {"in": {"m": 1}}}
        state = patch.multiple(server.State, graph=self.graph, game=self.game,
                               states=self.states, _index=server.GraphIndex({}))
        state.start()
        self.addCleanup(state.stop)
        self.handler = Mock(path="/api/state")
        self.handler._json.side_effect = lambda doc, status=200: (status, doc)

    def save(self, key, **snapshot):
        self.handler._body_json.return_value = {"id": key, "state": snapshot}
        return server.Handler.do_POST(self.handler)

    def test_index_reused_across_generation_preview_and_saves(self):
        with patch.object(server, "node_parents", wraps=server.node_parents) as parents, \
             patch.object(server, "node_sig", wraps=server.node_sig) as sig:
            self.assertEqual(server.pending_info()["pending"], ["root", "child"])
            self.assertTrue(server.Handler._gen(self.handler, "root")[1]["needsExit"])
            self.assertEqual(server.Handler._gen(self.handler, "child")[1]["need"], "root")
            self.assertEqual(self.save("root", **{"in": {"m": 1}})[0], 400)
            for m in [2, 3]:
                self.assertEqual(self.save("root", **{"in": {"m": 1}, "out": {"m": m}})[0], 200)
                result = server.Handler._gen(self.handler, "child")[1]
                self.assertEqual(result["parentState"], {"m": m})
                self.assertEqual(result["pre"], [[1, 2, 0]])
                self.assertFalse(result["needsExit"])
                self.assertEqual(server.Handler._node(self.handler, "child")[1]["state"], {"m": m})
            sig.assert_called_once()
            self.assertEqual(self.save("child", **{"in": {"m": 4}})[0], 200)
            self.assertEqual(server.pending_info()["pending"], [])
            parents.assert_called_once()
            server.State.graph = {"nodes": [], "edges": []}
            self.assertEqual(server.Handler._gen(self.handler, "child")[0], 404)
            self.assertEqual(server.pending_info()["total"], 0)

    def test_compaction_in_stage_preserves_valid_records_and_unicode(self):
        path = server.states_path(self.root)
        for i in [1, 2]:
            self.save("child", **{"in": {"m": i, "text": "a\u2028b"}})
        with path.open("ab") as stream:
            stream.write(b'{"id":"child","state":{}}\n\xff\n{"id":')
        before = server.states_load(self.root, self.graph)
        self.assertEqual(before["child"]["in"], {"m": 2, "text": "a\u2028b"})
        self.assertTrue(server.write_stage()["ok"])
        self.assertEqual(len(path.read_bytes().splitlines()), 1)
        self.assertEqual(server.states_load(self.root, self.graph), before)

    def test_switch_during_post_does_not_write_to_either_game(self):
        def switch():
            server.State.game = dict(self.game, id="next")
            return {"id": "child", "state": {"in": {"m": 1}}}

        self.handler._body_json.side_effect = switch
        self.assertEqual(server.Handler.do_POST(self.handler)[0], 409)
        self.assertFalse(server.states_path(self.root).exists())
        self.assertNotIn("child", self.states)

    def test_previous_game_cannot_post_after_switch(self):
        self.handler._body_json.return_value = {"gameId": "previous", "id": "child", "state": {"in": {"m": 1}}}
        self.assertEqual(server.Handler.do_POST(self.handler)[0], 409)
        self.assertFalse(server.states_path(self.root).exists())
        self.assertNotIn("child", self.states)

    def test_view_write_after_switch_and_legacy_client(self):
        self.handler.path = "/api/view?layout=simplified"
        view = {"x": 20, "y": 0, "k": 0.1}
        self.handler._body_json.return_value = {"gameId": "previous", "view": view}
        self.assertFalse(server.Handler.do_POST(self.handler)[1]["ok"])
        self.assertIsNone(server.read_view("simplified"))
        self.handler._body_json.return_value = {"view": view}
        self.assertTrue(server.Handler.do_POST(self.handler)[1]["ok"])
        self.assertEqual(server.read_view("simplified"), view)
        self.handler._body_json.return_value = {"gameId": "g", "view": {**view, "x": 41}}
        self.assertTrue(server.Handler.do_POST(self.handler)[1]["ok"])
        self.assertEqual(server.read_view("simplified")["x"], 41)

    def test_aborted_response_does_not_trigger_a_second_write(self):
        for during_headers in (True, False):
            handler = Mock(command="POST", close_connection=False)
            output = handler.end_headers if during_headers else handler.wfile.write
            output.side_effect = ConnectionAbortedError()
            server.Handler._bytes(handler, b"{}", "application/json")
            self.assertTrue(handler.close_connection)
            output.assert_called_once()
            handler.send_response.assert_called_once_with(200)

    def test_interrupted_record_and_later_stale_signature_do_not_hide_valid_data(self):
        path = server.states_path(self.root)
        path.parent.mkdir()
        path.write_bytes(b'{"id":')
        self.save("child", **{"in": {"m": 4}})
        server.states_append(self.root, "child", {"in": {"m": 9}}, sig="stale")
        server.states_compact(self.root, server.State.index())
        self.assertEqual(server.states_load(self.root, self.graph)["child"]["in"], {"m": 4})


class HttpTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        game = {"www": self.root, "root": self.root, "id": "g", "pictureAliases": {"alias": "p001"}}
        state = patch.multiple(server.State, graph={}, game=game, states={}, _index=server.GraphIndex({}))
        state.start()
        self.addCleanup(state.stop)

        class QuietHandler(server.Handler):
            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        thread = threading.Thread(target=self.httpd.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.httpd.shutdown)

    def request(self, path, method="GET", **headers):
        conn = HTTPConnection(*self.httpd.server_address, timeout=5)
        try:
            conn.request(method, path, headers=headers)
            response = conn.getresponse()
            return response.status, response.headers, response.read()
        finally:
            conn.close()

    def test_stream_large_files_and_seek(self):
        data = bytes(range(256)) * 3000
        (self.root / "clip.webm").write_bytes(data)
        path = "/game/clip.webm"
        with patch.object(Path, "read_bytes", side_effect=AssertionError("whole-file read")):
            for value, start, stop in [("bytes=1-300000", 1, 300001), ("bytes=10-", 10, len(data)),
                                       ("bytes=-5", len(data) - 5, len(data)), ("bytes=0-0", 0, 1),
                                       ("bytes=767999-900000", len(data) - 1, len(data))]:
                with self.subTest(value=value):
                    status, headers, body = self.request(path, Range=value)
                    self.assertEqual(status, 206)
                    self.assertEqual(headers["Content-Range"], f"bytes {start}-{stop - 1}/{len(data)}")
                    self.assertEqual(int(headers["Content-Length"]), stop - start)
                    self.assertEqual(body, data[start:stop])
            self.assertEqual(self.request(path)[2], data)
            status, headers, body = self.request(path, Range="bytes=900000-")
            self.assertEqual((status, headers["Content-Range"], body), (416, f"bytes */{len(data)}", b""))
            status, headers, body = self.request(path, method="HEAD")
            self.assertEqual((status, headers["Accept-Ranges"], body), (200, "bytes", b""))
            self.assertEqual(int(headers["Content-Length"]), len(data))

    def test_head_uses_the_same_picture_alias_as_get(self):
        pics = self.root / "img" / "pictures"
        pics.mkdir(parents=True)
        (pics / "p001.png").write_bytes(b"image")
        path = "/game/img/pictures/alias.png"
        self.assertEqual(self.request(path)[2], b"image")
        status, headers, body = self.request(path, method="HEAD")
        self.assertEqual((status, headers["Content-Length"], body), (200, "5", b""))

    def test_layout_is_shared_but_saved_data_is_fresh(self):
        server.State.graph = {"nodes": [{"id": "a", "source": {"map": 1}, "lines": []}], "edges": []}
        from stage import graph
        with patch.object(graph, "display_layout", wraps=graph.display_layout) as layout:
            path = "/data/graph.json?view=cards"
            self.assertEqual(json.loads(self.request(path)[2])["savedPositions"], {})
            snapshot = {"time": 12, "base": {"a": [8, 10]}}
            server.save_positions({"gameId": "g", "mode": "default", "snapshot": snapshot})
            server.save_condition({"gameId": "g", "node": "a", "key": "1", "enabled": True, "index": 0})
            cards = json.loads(self.request(path)[2])
            self.assertEqual(cards["savedPositions"]["default"], snapshot)
            full = json.loads(self.request("/data/graph.json")[2])
            self.assertTrue(full["conditions"]["a"]["1"]["enabled"])
            self.assertNotIn("linePool", full)
            self.assertEqual(full["displayDepth"], cards["displayDepth"])
            layout.assert_called_once()

    def test_large_full_graph_export_keeps_replay_data(self):
        nodes = [{"id": str(i), "source": {"map": 1, "segment": [{"code": 0}]},
                  "lines": [{"cmd": 1, "t": ["台词"], "p": [{"name": "image"}]}]}
                 for i in range(2001)]
        server.State.graph = {"nodes": nodes, "edges": []}
        status, headers, data = self.request("/data/graph.json")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["nodes"], nodes)
        cards = json.loads(self.request("/data/graph.json?view=cards")[2])
        self.assertEqual(cards["linePool"], [{"t": ["台词"]}])
        self.assertNotIn("segment", cards["nodes"][0]["source"])
