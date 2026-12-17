import copy
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from stage import custom_graphs, server


class CustomGraphTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.folder = self.root / ".stage"
        self.game = {"www": self.root, "root": self.root, "id": "game"}
        self.graph = {"nodes": [
            {"id": "a", "source": {"map": 1}, "lines": []},
            {"id": "b", "source": {"map": 2}, "lines": [], "hidden": True, "rep": "a"},
            {"id": "start", "source": {"virtual": True}, "kind": "start", "lines": []}
        ], "edges": [{"from": "a", "to": "b", "kind": "page"}]}
        state = patch.multiple(server.State, game=self.game, graph=self.graph, _index=server.GraphIndex({}))
        state.start()
        self.addCleanup(state.stop)
        self.nodes = server.State.index().nodes
        self.data = {"time": 101, "graphs": [
            {"id": "drawing-1", "name": "开场", "nodes": ["a", "b"], "positions": {"b": [5, -42.5]},
             "playlist": ["b", "a", "a", "b", "a"]},
            {"id": "drawing-2", "name": "空白", "nodes": [], "positions": {}, "playlist": []}
        ]}

    def post(self, data, game="game"):
        handler = Mock(path="/api/custom-graphs")
        handler._body_json.return_value = {"gameId": game, "document": data}
        handler._json.side_effect = lambda doc: doc["ok"]
        return server.Handler.do_POST(handler)

    def test_round_trip_in_card_projection_preserves_order_and_original_graph(self):
        original = copy.deepcopy(self.graph)
        self.assertTrue(self.post(self.data))
        self.assertEqual(custom_graphs.read(self.folder, self.nodes), self.data)
        handler = Mock(path="/data/graph.json?view=cards")
        handler._json.side_effect = lambda doc: doc
        with patch.object(server.GraphIndex, "layout", {}):
            result = server.Handler.do_GET(handler)
        self.assertEqual(result["customGraphs"], self.data)
        self.assertEqual(self.graph, original)
        self.assertEqual(result["edges"], original["edges"])
        self.assertFalse((self.folder / "custom-graphs.tmp").exists())

    def test_stale_invalid_and_cross_game_writes_leave_saved_graphs_alone(self):
        self.assertTrue(self.post(self.data))
        self.assertFalse(self.post({"time": 100, "graphs": []}))
        self.assertTrue(self.post(self.data))
        self.assertFalse(self.post({"time": 101, "graphs": []}))
        self.assertFalse(self.post({"time": 103, "graphs": []}, "other"))
        for bad in ({"name": "  "}, {"id": "drawing-2"}, {"nodes": ["a", "a"]},
                    {"nodes": ["start"]}, {"nodes": ["a", "missing"]}, {"nodes": ["b"]},
                    {"playlist": ["unknown"]}, {"positions": {"b": [0, float("inf")]}},
                    {"positions": {"outside": [0, 1]}}, {"positions": {"a": [1e40, 1]}}):
            doc = copy.deepcopy(self.data)
            doc["graphs"][0].update(bad)
            self.assertFalse(self.post(doc), bad)
        self.assertEqual(custom_graphs.read(self.folder, self.nodes), self.data)
        self.assertTrue(self.post({"time": 105, "graphs": []}))
        self.assertFalse(self.post(self.data))
        self.assertEqual(custom_graphs.read(self.folder, self.nodes)["graphs"], [])

    def test_rebuild_ignores_unavailable_ids_without_rewriting_the_file(self):
        self.assertTrue(self.post(self.data))
        graph = custom_graphs.read(self.folder, {"a": self.nodes["a"]})["graphs"][0]
        self.assertEqual(graph["nodes"], ["a"])
        self.assertEqual(graph["playlist"], ["a", "a", "a"])
        self.assertEqual(graph["positions"], {})
        self.assertEqual(json.loads((self.folder / "custom-graphs.json").read_text(encoding="utf-8")), self.data)

    def test_interrupted_write_keeps_last_successful_snapshot(self):
        self.assertTrue(self.post(self.data))
        with patch.object(Path, "replace", side_effect=OSError("read only")):
            self.assertFalse(self.post({"time": 102, "graphs": []}))
        self.assertEqual(custom_graphs.read(self.folder, self.nodes), self.data)
