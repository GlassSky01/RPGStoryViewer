"""每个游戏的自定义图。只引用可播节点，不复制剧情数据和原图的依赖边。"""

from __future__ import annotations

import json
import re
from pathlib import Path


def _point(xy) -> bool:
    # 保证在前端按网格逐格枚举时，坐标加一仍能精确前进。
    return (isinstance(xy, list) and len(xy) == 2
            and all(type(v) in (int, float) and abs(v) < 2**53 for v in xy))


def _document(value, nodes: dict, *, loading: bool) -> dict | None:
    """图重新解析后，过滤已不存在的节点。新写入的引用必须全部有效。"""
    if (not isinstance(value, dict) or type(value.get("time")) is not int
            or value["time"] < 0 or not isinstance(value.get("graphs"), list)):
        return None
    graphs, keys = [], set()
    for graph in value["graphs"]:
        if not isinstance(graph, dict):
            return None
        key, name = graph.get("id"), graph.get("name")
        members, queue = graph.get("nodes"), graph.get("playlist")
        positions = graph.get("positions", {})
        if (not isinstance(key, str) or not re.fullmatch(r"[\w-]{1,80}", key) or key in keys
                or not isinstance(name, str) or not 1 <= len(name.strip()) <= 60
                or not isinstance(members, list) or not isinstance(queue, list)
                or not isinstance(positions, dict)):
            return None
        keys.add(key)
        present, ordered = set(), []
        for nid in members:
            if not isinstance(nid, str) or nid in present:
                return None
            node = nodes.get(nid)
            if not node or node.get("kind") == "start" or (node.get("source") or {}).get("virtual"):
                if loading:
                    continue
                return None
            present.add(nid)
            ordered.append(nid)
        if any(not isinstance(nid, str) or (not loading and nid not in present) for nid in queue):
            return None
        if not loading and any(nid not in present or not _point(xy) for nid, xy in positions.items()):
            return None
        graphs.append({
            "id": key, "name": name.strip(), "nodes": ordered,
            "positions": {nid: xy for nid, xy in positions.items() if nid in present and _point(xy)},
            "playlist": [nid for nid in queue if nid in present],
        })
    return {"time": value["time"], "graphs": graphs}


def read(folder: Path, nodes: dict) -> dict:
    try:
        data = json.loads((folder / "custom-graphs.json").read_text(encoding="utf-8"))
        doc = _document(data, nodes, loading=True)
        if doc is not None:
            return doc
    except (OSError, ValueError):
        pass
    return {"time": 0, "graphs": []}


def save(folder: Path, nodes: dict, value) -> bool:
    doc = _document(value, nodes, loading=False)
    if doc is None:
        return False
    path = folder / "custom-graphs.json"
    try:
        if path.is_file():
            old = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(old, dict) or type(old.get("time")) is not int or old["time"] > doc["time"]:
                return False
            if old["time"] == doc["time"]:
                return old == doc
        folder.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        temp.replace(path)
        return True
    except (OSError, ValueError):
        return False
