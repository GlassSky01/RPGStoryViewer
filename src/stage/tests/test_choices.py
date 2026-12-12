"""从 src/stage 运行 python -m unittest discover -s tests。"""

import unittest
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
