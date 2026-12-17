"""剧情图磁盘缓存和首屏数据共用的只读对白、指令段索引。"""

from __future__ import annotations

import json
import mmap
import re
from collections.abc import Iterator
from pathlib import Path

BUNDLE_FORMAT = "rpgcg-stage-bundle"
# bundle 5 = 每句多带 cmd/dp（跳转靠指令下标而不是句子序号）
# bundle 6 = cmd 改成「原表里的绝对下标」（分支里的句子以前记的是分支内序号）
# 节点定义变了（整页合并、状态拆成 in/out）就加 1，老快照会被丢掉重跑
# bundle 7 = 节点多了 trigger/evx/evy/evdir + 落点 anchor（同图继承父状态）
# bundle 8 = 内容重复节点合并（hidden/rep/group）+ 虚拟起点 __start__，
#            去掉「接着」虚线（无前置节点统一挂起点）
# bundle 9 = 前置页随父边保存，跨地图的手动触发事件保留自身落点
# bundle 10 = 识别共享开关的自动事件之间的传送顺序
# bundle 11 = 独立公共事件记录数据库 ID 和预览所需的上下文
# bundle 12 = 有图像的踩点事件按页优先级选落点
# bundle 13 = 玩家选项拆分为独立指令段
# bundle 14 = 对白条件块的独立编号及显示层级
# bundle 15 = 展平仅包裹条件块的否则分支
# bundle 16 = 同一变量的互斥区间分组
# bundle 17 = 保留原生选项窗口参数及子节点映射
# bundle 18 = 标记同一条件结构的各条支路
# bundle 19 = 条件预览的判断路径与必选标记
# bundle 20 = 选项树按对应分支合并显示
# bundle 21 = 分支树比较忽略开场主角定向
# bundle 22 = 区分图片脚本和需要地图环境的独立公共事件
# bundle 23 = 静态公共事件保留选项树
# bundle 24 = 独立公共事件和条件内选项拆分为分支节点
# 25 = 相同对白和图层只存一份
# 26 = 相同选项指令段只存一份，读回后节点结构和快照指纹不变
BUNDLE_VERSION = 26
READABLE_BUNDLES = (24, 25, BUNDLE_VERSION)
LARGE_V25_BYTES = 32 * 1024 * 1024


def graph_chunks(payload: dict) -> Iterator[bytes]:
    """分批编码图的大数组，避免同时持有完整的 Unicode 和 UTF-8 副本。"""
    encode = json.JSONEncoder(ensure_ascii=False, separators=(",", ":")).encode
    yield b"{"
    for i, (key, value) in enumerate(payload.items()):
        yield (("," if i else "") + encode(key) + ":").encode("utf-8")
        if key == "graph" and isinstance(value, dict):
            yield from graph_chunks(value)
        elif isinstance(value, list) and len(value) > 128:
            yield b"["
            for offset in range(0, len(value), 128):
                if offset:
                    yield b","
                yield encode(value[offset:offset + 128])[1:-1].encode("utf-8")
            yield b"]"
        else:
            yield encode(value).encode("utf-8")
    yield b"}"


def _read_large_v25(stream) -> dict | None:
    """只优化旧版写入器的紧凑格式，先按原始字节去重，再由 JSON 解析器校验。"""
    # 旧格式的 segment 是 source 的最后一项，或紧挨 choice。
    # 分隔符包含未转义的双引号，不会误匹配对白或脚本字符串。
    marker = b',"segment":'
    reduced = bytearray()
    segments, refs = {}, []
    with mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        pos = 0
        while (at := data.find(marker + b"[", pos)) >= 0:
            start = at + len(marker)
            end = data.find(b'},"firstText":', start)
            if end < 0:
                return None
            choice = data.find(b',"choice":', start, end)
            if choice >= 0:
                end = choice
            raw = data[start:end]
            if raw not in segments:
                segments[raw] = json.loads(raw)
            reduced.extend(data[pos:start])
            refs.append(segments[raw])
            reduced.extend(b"null")
            pos = end
        reduced.extend(data[pos:])
    doc = json.loads(reduced)
    sources = [n["source"] for n in doc["graph"]["nodes"] if "segment" in n.get("source", {})]
    if len(sources) != len(refs) or any(src["segment"] is not None for src in sources):
        return None
    for src, segment in zip(sources, refs):
        src["segment"] = segment
    return doc


def read_bundle(path: Path, gid: str) -> dict | None:
    # 写入时版本在文件头。过期的大图不必先加载并反序列化再丢弃。
    with path.open("rb") as stream:
        header = stream.read(256)
        version = re.match(rb'\s*\{\s*"format"\s*:\s*"rpgcg-stage-bundle"\s*,\s*"version"\s*:\s*(\d+)\s*,', header)
        if version:
            if int(version[1]) not in READABLE_BUNDLES:
                return None
            game = re.match(rb'\s*"gameId"\s*:\s*"([a-f0-9]+)"', header[version.end():])
            if game and game[1].decode("ascii") != gid:
                return None
        stream.seek(0)
        doc = None
        if version and int(version[1]) == 25 and path.stat().st_size > LARGE_V25_BYTES:
            try:
                doc = _read_large_v25(stream)
            except (OSError, ValueError):
                # 文件无法映射或不符合旧写入器的紧凑格式时，走普通 JSON。
                stream.seek(0)
        if doc is None:
            doc = json.load(stream)
    if (doc.get("format") == BUNDLE_FORMAT and doc.get("version") in READABLE_BUNDLES
            and doc.get("gameId") == gid and isinstance(doc.get("graph"), dict)):
        graph = doc["graph"]
        if doc["version"] >= 25:
            pool = graph.pop("linePool")
            segments = graph.pop("segmentPool") if doc["version"] >= 26 else None
            for node in graph["nodes"]:
                node["lines"] = [pool[i] for i in node["lines"]]
                src = node.get("source") or {}
                if segments is not None and "segment" in src:
                    src["segment"] = segments[src["segment"]]
        return doc
    return None


def indexed_graph(graph: dict, *, cards=False) -> dict:
    """缓存和首屏共用对白索引。回放接口继续使用完整节点。"""
    nodes, pool, buckets, by_identity = [], [], {}, {}
    segments, segment_ids, segment_keys = [], {}, {}
    for node in graph.get("nodes", []):
        src = node.get("source", {})
        if cards:
            src = {k: v for k, v in src.items() if k not in ("segment", "staticSteps", "commonPictures")}
        elif "segment" in src:
            segment = src["segment"]
            index = segment_ids.get(id(segment))
            if index is None:
                # 精确比较序列化结果，区分 true、1 等 Python 中相等的值。
                key = json.dumps(segment, ensure_ascii=False, separators=(",", ":"))
                index = segment_keys.setdefault(key, len(segments))
                if index == len(segments):
                    segments.append(segment)
                segment_ids[id(segment)] = index
            src = {**src, "segment": index}
        indices = []
        for line in node.get("lines", []):
            # 缓存恢复后各分支共享同一对白对象，省去重复构造键和比较图片。
            index = by_identity.get(id(line))
            if index is not None:
                indices.append(index)
                continue
            # 先按常用字段分桶，再比较完整内容，保留同文不同画面和分支。
            key = (line.get("cmd"), tuple(line.get("t", ())), tuple(line.get("calls", ())))
            bucket = buckets.setdefault(key, [])
            for i in bucket:
                if pool[i] == line:
                    break
            else:
                i = len(pool)
                pool.append(line)
                bucket.append(i)
            by_identity[id(line)] = i
            indices.append(i)
        nodes.append({**node, "source": src, "lines": indices})
    if cards:
        pool = [{k: line[k] for k in ("t", "c", "blocks") if line.get(k)} for line in pool]
    result = {**graph, "nodes": nodes, "linePool": pool}
    if not cards:
        result["segmentPool"] = segments
    return result
