"""从 src/stage 运行 python -m unittest discover -s tests。"""

import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch
from pathlib import Path

from stage import graph, server


def cmd(code, indent=0, *params):
    return {"code": code, "indent": indent, "parameters": list(params)}


def say(text, indent=0):
    return [cmd(101, indent, "", 0, 0, 2), cmd(401, indent, text)]


class ChoiceTests(unittest.TestCase):
    def setUp(self):
        self.game = graph.GameData(Path("."), Path("."), Path("."))
        root = graph.Node("root", "root", 0, source={"map": 1})
        self.graph = graph.Graph(self.game, [root])

    def expand(self, commands):
        page = graph._choice_commands(self.game, commands)
        graph._expand_choices(self.graph, {"root": page})
        return {n.id: n for n in self.graph.nodes}

    def blocks(self, commands):
        lines = graph.Interpreter(self.game).run(commands, {})
        return [graph._display_blocks(line) for line in lines]

    def test_exclusive_wrapper_and_identical_siblings(self):
        group = [cmd(111, 0, 0, 1, 0), cmd(111, 1, 0, 2, 0),
                 *say("first", 2), *say("next", 2), cmd(0, 2), cmd(412, 1), cmd(0, 1), cmd(412)]
        a, b, c, d = self.blocks(group + group)
        self.assertEqual(a, b)
        self.assertEqual(c, d)
        self.assertEqual(len(a), 1)
        self.assertIn(" 且 ", a[0]["label"])
        self.assertEqual(a[0]["label"], c[0]["label"])
        self.assertNotEqual(a[0]["id"], c[0]["id"])
        self.assertNotEqual(a[0]["structure"], c[0]["structure"])

    def test_preview_condition_addresses(self):
        self.game.common_events[1] = {"name": "repeat", "list": [
            cmd(111, 0, 0, 1, 0), cmd(111, 1, 0, 2, 0), *say("a", 2),
            cmd(0, 2), cmd(412, 1), cmd(0, 1), cmd(412), cmd(0),
        ]}
        calls = [cmd(117, 0, 1), cmd(117, 0, 1)]
        a, b = self.blocks(calls)
        self.assertEqual(a[0]["tests"], {"0.0": True, "0.1": True})
        self.assertEqual(b[0]["tests"], {"1.0": True, "1.1": True})
        self.assertFalse(a[0].get("required"))

    def test_partial_wrapper_keeps_depth(self):
        outer = [cmd(111, 0, 0, 1, 0)]
        inner = [cmd(111, 1, 0, 2, 0), *say("inside", 2), cmd(0, 2), cmd(412, 1)]
        for extra in ([cmd(121, 1, 7, 7, 0)], say("outside", 1), [cmd(411), *say("else", 1)]):
            blocks = self.blocks(outer + inner + extra + [cmd(412)])
            self.assertEqual(len(blocks[0]), 2)
        blocks = self.blocks(outer + inner + inner + [cmd(412)])
        self.assertEqual(len(blocks[0]), 2)
        self.assertEqual(blocks[0][0], blocks[1][0])
        self.assertNotEqual(blocks[0][1], blocks[1][1])

    def test_else_if_chain(self):
        chain = [cmd(111, 0, 0, 1, 0), *say("a", 1), cmd(411),
                 cmd(111, 1, 0, 2, 0), *say("b", 2), cmd(411, 1),
                 cmd(111, 2, 0, 3, 0), *say("c", 3), cmd(411, 2), *say("d", 3),
                 cmd(412, 2), cmd(0, 2), cmd(412, 1), cmd(0, 1), cmd(412)]
        blocks = self.blocks(chain)
        self.assertEqual([len(path) for path in blocks], [1, 1, 1, 1])
        self.assertEqual([path[0]["label"].split("：")[0] for path in blocks],
                         ["条件", "否则如果", "否则如果", "否则"])
        self.assertEqual(len({path[0]["id"] for path in blocks}), 4)
        self.assertEqual(len({path[0]["structure"] for path in blocks}), 1)
        self.assertTrue(blocks[-1][0]["required"])
        self.assertEqual(list(blocks[2][0]["tests"].values()), [False, False, True])
        self.assertEqual(list(blocks[-1][0]["tests"].values()), [False, False, False])
        chain.insert(4, cmd(121, 1, 7, 7, 0))
        self.assertEqual([len(path) for path in self.blocks(chain)], [1, 2, 2, 2])

    def test_disjoint_intervals_keep_source_order(self):
        commands = [
            cmd(111, 0, 1, 2, 0, 60, 1), *say("high", 1), cmd(412),
            cmd(111, 0, 1, 2, 0, 30, 4), *say("low", 1), cmd(412),
            cmd(111, 0, 1, 2, 0, 30, 1), cmd(111, 1, 1, 2, 0, 60, 4),
            *say("middle", 2), cmd(0, 2), cmd(412, 1), cmd(0, 1), cmd(412),
        ]
        paths = self.blocks(commands)
        self.assertEqual([p[1]["label"] for p in paths], ["≥ 60", "≤ 29", "30 ～ 59"])
        self.assertEqual(len({p[0]["id"] for p in paths}), 1)
        self.assertEqual(len({p[1]["structure"] for p in paths}), 1)
        self.assertTrue(all(len(p) == 2 for p in paths))
        self.assertTrue(all(path[1]["required"] for path in paths))
        self.assertEqual(len(paths[-1][1]["tests"]), 2)
        commands[4]["parameters"][3] = 29
        self.assertFalse(any(path[1].get("required") for path in self.blocks(commands)))
        commands[4]["parameters"][3] = 30
        commands[4]["parameters"][4] = 2  # ≤ 30 与中间区间共享端点
        self.assertTrue(all(len(p) == 1 for p in self.blocks(commands)))

    def test_equalities_and_writes(self):
        first = [cmd(111, 0, 1, 2, 0, 8, 0), *say("a", 1), cmd(117, 1, 1), cmd(412)]
        second = [cmd(111, 0, 1, 2, 0, 9, 0), *say("b", 1), cmd(412)]
        self.game.common_events[1] = {"list": [cmd(117, 0, 2)]}
        self.game.common_events[2] = {"list": [cmd(121, 0, 2, 2, 0)]}
        self.assertEqual([p[1]["label"] for p in self.blocks(first + second)], ["= 8", "= 9"])
        self.assertEqual(len(self.blocks(first + first)[0]), 1)
        self.assertEqual(len(self.blocks(first + [cmd(230)] + second)[0]), 1)
        for write in (cmd(122, 0, 1, 3, 0, 0, 10), cmd(355), cmd(117, 0, 1)):
            self.game.common_events[2]["list"] = [write]
            self.assertEqual(len(self.blocks(first + second)[0]), 1)

    def test_saved_conditions_are_scoped_to_game_and_node(self):
        with TemporaryDirectory() as folder:
            game = {"id": "test", "www": Path(folder)}
            graph_data = {"nodes": [{"id": "first"}, {"id": "second"}]}
            with patch.object(server.State, "game", game), patch.object(server.State, "graph", graph_data):
                record = dict(gameId="test", node="first", key="1", enabled=False, index=2)
                self.assertTrue(server.save_condition(record))
                self.assertTrue(server.save_condition(dict(record, node="second", enabled=True)))
                self.assertFalse(server.save_condition(dict(record, gameId="other")))
                saved = server.read_conditions(game)
                self.assertEqual(saved["first"]["1"], {"enabled": False, "index": 2})
                self.assertTrue(saved["second"]["1"]["enabled"])
                self.assertTrue(server.save_condition(dict(record, reset=True)))
                saved = server.read_conditions(game)
                self.assertNotIn("1", saved["first"])
                self.assertTrue(saved["second"]["1"]["enabled"])

    def test_only_ignore_initial_player_facing(self):
        def route(target, *codes):
            steps = [{"code": code} for code in codes]
            return [cmd(205, 0, target, {"list": steps + [{"code": 0}]}),
                    *(cmd(505, 0, step) for step in steps)]

        lines = say("same")
        facing = route(-1, 19)
        original = facing + lines
        node = graph.Node("a", "a", 0, source={"segment": original})
        self.assertEqual(graph._comparison_segment(node), lines)
        self.assertEqual(node.source["segment"], facing + lines)
        for segment in (lines + facing, route(2, 19) + lines, route(-1, 19, 1) + lines):
            node.source["segment"] = segment
            self.assertEqual(graph._comparison_segment(node), segment)
        child = graph.Node("a-c1", "a", 1, source={"segment": original})
        self.assertEqual(graph._comparison_segment(child), original)

    def test_merge_only_complete_matching_choice_trees(self):
        def page(switch):
            return [
                *say("same"), cmd(102, 0, ["go"]), cmd(402, 0, 0),
                cmd(102, 1, ["yes", "no"]), cmd(402, 1, 0),
                cmd(121, 2, switch, switch, 0), cmd(0, 2),
                cmd(402, 1, 1), cmd(0, 2), cmd(404, 1), cmd(0, 1), cmd(404), cmd(0),
            ]

        pages = {"a": page(1), "b": page(1), "c": page(2)}
        self.graph.nodes = [
            graph.Node(key, key, 0, source={"map": 1, "event": i, "evy": i, "hasChoices": True})
            for i, key in enumerate(pages, 1)
        ]
        graph._expand_choices(self.graph, pages)
        before = server.node_parents(graph.to_payload(self.graph))
        graph._merge_choice_trees(self.graph)
        by_id = {node.id: node for node in self.graph.nodes}
        for suffix in ("", "-c1", "-c1-c1", "-c1-c2"):
            self.assertEqual(by_id["a" + suffix].group, ["a" + suffix, "b" + suffix])
            self.assertEqual(by_id["b" + suffix].rep, "a" + suffix)
            self.assertTrue(by_id["b" + suffix].hidden)
            self.assertFalse(by_id["c" + suffix].hidden)
        self.assertEqual(by_id["b-c1"].source["choice"]["targets"]["0"], "b-c1-c1")
        self.assertEqual(before, server.node_parents(graph.to_payload(self.graph)))

    def test_nested_and_cancel(self):
        nodes = self.expand([
            *say("before"), cmd(102, 0, ["same", "same"]), cmd(402, 0, 0),
            *say("first", 1), cmd(102, 1, ["inside"]), cmd(402, 1, 0),
            *say("nested", 2), cmd(0, 2), cmd(403, 1), cmd(0, 2), cmd(404, 1),
            cmd(0, 1), cmd(402, 0, 1), *say("second", 1), cmd(0, 1),
            cmd(404), *say("after"), cmd(0),
        ])
        self.assertEqual({key: n.text.splitlines() for key, n in nodes.items()}, {
            "root": ["before"], "root-c1": ["first"], "root-c2": ["second", "after"],
            "root-c1-c1": ["nested", "after"], "root-c1-c2": ["after"],
        })
        self.assertNotEqual(nodes["root-c1"].title, nodes["root-c2"].title)
        self.assertEqual(nodes["root"].source["choice"]["targets"], {"0": "root-c1", "1": "root-c2"})
        self.assertEqual(nodes["root-c1"].source["choice"]["targets"]["-2"], "root-c1-c2")
        self.assertNotIn("choice", nodes["root-c1-c2"].source)
        self.assertNotIn(102, [c["code"] for c in nodes["root"].source["segment"]])
        payload = graph.to_payload(self.graph)
        parents = server.node_parents(payload)
        self.assertEqual(server._exit_nodes(payload, parents), {"root", "root-c1"})
        for n in nodes.values():
            if n.branch:
                self.assertEqual(parents[n.id], n.source["choiceParent"])
            for line in n.lines:
                self.assertEqual(n.source["segment"][line.src["cmd"]]["code"], 101)

    def test_shared_choice_tail_keeps_separate_targets(self):
        nodes = self.expand([
            cmd(102, 0, ["left", "right"]), cmd(402, 0, 0), cmd(0, 1),
            cmd(402, 0, 1), cmd(0, 1), cmd(404), *say("shared"),
            cmd(102, 0, ["next"]), cmd(402, 0, 0), *say("end", 1), cmd(404), cmd(0),
        ])
        left, right = nodes["root-c1"].source, nodes["root-c2"].source
        self.assertIs(left["segment"], right["segment"])
        self.assertEqual(left["choice"]["targets"], {"0": "root-c1-c1"})
        self.assertEqual(right["choice"]["targets"], {"0": "root-c2-c1"})
        self.assertEqual(nodes["root-c2-c1"].source["replayParent"], "root-c2")

    def test_topological_depth_preserves_cycle_entries_and_parallel_edges(self):
        adj = {"a": ["b", "b", "d"], "b": ["c"], "c": ["d"], "d": ["c", "e"],
               "e": ["e", "f"], "f": [], "alone": []}
        self.assertEqual(graph._directed_depths(adj),
                         {"a": 0, "b": 1, "c": 2, "d": 2, "e": 3, "f": 4, "alone": 0})

    def test_deep_tree_does_not_recurse_or_reset_depth(self):
        nodes = [graph.Node(str(i), str(i), 0) for i in range(1500)]
        self.graph.nodes = nodes[::-1]
        self.graph.edges = [{"kind": "page", "from": a.id, "to": b.id} for a, b in zip(nodes, nodes[1:])]
        pos = graph._layout(self.graph)
        self.assertEqual(pos["1499"], {"x": 0.5, "depth": 1499})

    def test_overflow_keeps_original_segment_and_warning(self):
        labels = [str(i) for i in range(256)]
        commands = [cmd(102, 0, labels), *[cmd(402, 0, i) for i in range(256)], cmd(404), cmd(0)]
        nodes = self.expand(commands)
        self.assertEqual(list(nodes), ["root"])
        self.assertEqual(nodes["root"].source["segment"], commands)
        self.assertTrue(any("root 选项路径过多" in w for w in self.game.warnings))

    def test_stage_does_not_scan_images_but_extractor_still_reports_them(self):
        commands = [cmd(231, 0, 1, "hero"), cmd(355, 0, 'show("script_image")'), *say("line"), cmd(0)]
        with patch.object(self.game, "find_image", return_value=None) as find, \
             patch.object(self.game, "list_images", return_value=["script_image"]) as images:
            node = self.expand(commands)["root"]
            self.assertEqual(node.cgs, ["hero"])
            find.assert_not_called()
            images.assert_not_called()
            interp = graph.Interpreter(self.game)
            interp.run(commands, {})
            self.assertEqual(interp.unresolved, {"hero", "script_image"})

    def test_switch_edges_see_new_edges_and_skip_cycles(self):
        self.graph.nodes = [graph.Node(n, n, 0) for n in "abcd"]
        self.graph.edges = [{"from": "a", "to": "b", "kind": "page"}]
        units = [
            ("b", {"needs": [1]}, [], {2}, []),
            ("c", {"needs": [2, 2]}, [], {3}, []),
            ("d", {"needs": [3]}, [], {4}, []),
            ("a", {"needs": [4]}, [], {1}, []),
        ]
        graph._build_switch_edges(self.graph, units)
        self.assertEqual([(e["from"], e["to"]) for e in self.graph.edges],
                         [("a", "b"), ("b", "c"), ("c", "d")])

    def test_common_event_and_switch(self):
        self.game.common_events[1] = {"list": [
            cmd(102, 0, ["yes", "no"]), cmd(402, 0, 0), cmd(121, 1, 7, 7, 0),
            cmd(0, 1), cmd(402, 0, 1), cmd(0, 1), cmd(404), cmd(0),
        ]}
        self.graph.edges.append({"from": "root", "to": "other", "kind": "switch", "switchId": 7})
        nodes = self.expand([cmd(117, 0, 1), *say("tail"), cmd(0)])
        self.assertFalse(nodes["root"].lines)
        self.assertEqual(nodes["root-c2"].text, "tail")
        self.assertEqual([e["from"] for e in self.graph.edges if e["kind"] == "switch"], ["root-c1"])

    def test_conditional_choice_is_not_unconditional(self):
        commands = [cmd(111), cmd(102, 1, ["x"]), cmd(402, 1, 0), cmd(404, 1), cmd(412)]
        self.assertEqual(graph._choice_parts(commands), (commands, []))

    def test_common_event_choice_tree_keeps_condition_and_join(self):
        self.graph.nodes[0].source = {"map": 0, "commonId": 45, "hasChoices": True}
        nodes = self.expand([
            *say("start"), cmd(102, 0, ["a", "b"]), cmd(402, 0, 0),
            cmd(111, 1, 0, 3, 0), *say("on", 2),
            cmd(102, 2, ["nested"]), cmd(402, 2, 0), *say("yes", 3),
            cmd(0, 3), cmd(404, 2), *say("after", 2), cmd(0, 2),
            cmd(411, 1), *say("off", 2), cmd(0, 2), cmd(412, 1),
            cmd(0, 1), cmd(402, 0, 1), *say("b", 1), cmd(0, 1),
            cmd(404), *say("tail"), cmd(0)])
        self.assertEqual(nodes["root"].text, "start")
        parent = nodes["root-c1"].source
        self.assertEqual(parent["choice"]["guards"], {"0": True})
        self.assertEqual(parent["segment"][parent["choice"]["at"]]["code"], 115)
        self.assertIn("off", nodes["root-c1"].text)
        self.assertEqual(nodes["root-c1-c1"].text, "yes\nafter\ntail")
        self.assertEqual(nodes["root-c2"].text, "b\ntail")
        data = {"nodes": [n.to_dict() for n in nodes.values()], "edges": self.graph.edges}
        self.assertEqual(server.node_parents(data)["root-c1-c1"], "root-c1")
        self.assertEqual(set(server.node_order(data)), set(nodes))
