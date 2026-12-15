r"""本地服务：就地挂载游戏目录，解析剧情，把产物写进 www\.stage\。

    python -m stage serve [--port 8765]

设计：不复制任何素材。游戏目录被当作只读素材源直接挂载到 /game/，
生成的剧情图写回 <游戏>\www\.stage\，删掉那个目录就完全还原。
"""

from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import shutil
import sys
import tempfile
import threading
import traceback
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

APP_NAME = "RPG剧情图"
APP_VERSION = "1.0.0"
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
# 25 = 相同对白和图层只存一份，24 的节点结构兼容
BUNDLE_VERSION = 25
# state 6 = in 改成「父节点出口的原样继承」（不再每次重新进图）+ 落点按节点算，
#           旧 in 里玩家全站在地图入口，不能再信
# state 7 = 布局改成「以主父为轴的树」+ 穿透边的 pre 指令，父链和入口状态都变了
# state 11 = 按地图顺序执行前置页，修正跨地图手动触发页的入口画面
# state 12 = MV 换图等待读取完成，重跑受影响的前置页和继承链
# state 13 = 恢复同图传送朝向，重跑受影响的传送、串图和错误地图快照
# state 14 = 重跑改为站在事件格上的踩点及其后续节点
# state 15 = 分支共用选择前的出口，重新计算下游继承链
# state 16 = 重跑可能在循环或公共事件中途截断的出口及其下游
# 17 = 按实际传送后的地图保存出口
STATE_VERSION = 17
GAME_PICKER_LOCK = threading.Lock()

FROZEN = bool(getattr(sys, "frozen", False))
if FROZEN:
    _MEI = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
    WEB = _MEI / "web"
    DRIVER_JS = _MEI / "driver.js"
else:
    _HERE = Path(__file__).resolve().parent
    _PROJ = _HERE.parent
    WEB = _PROJ / "web"
    DRIVER_JS = _HERE / "driver.js"

GAME_SCRIPTS = [
    "js/libs/pixi.js",
    "js/libs/pixi-tilemap.js",
    "js/libs/pixi-picture.js",
    "js/libs/fpsmeter.js",
    "js/libs/lz-string.js",
    "js/libs/iphone-inline-video.browser.js",
    "js/rpg_core.js",
    "js/rpg_managers.js",
    "js/rpg_objects.js",
    "js/rpg_scenes.js",
    "js/rpg_sprites.js",
    "js/rpg_windows.js",
    "js/plugins.js",
]

# ---------------------------------------------------------------- 引擎脚本表
# 上面那张 GAME_SCRIPTS 是 MV 的手抄表，MZ 一上来就全 404，所以现在**问游戏自己**：
#   * MV：index.html 里把 <script src> 全列出来（最后一个是 js/main.js）
#   * MZ：index.html 只有 js/main.js，真正的表在 main.js 的 `const scriptUrls = [...]`
# 多出来的好处是插件/自定义脚本也能跟着走，不用维护这张表。
_SCRIPT_SRC = re.compile(r'<script[^>]*\ssrc\s*=\s*"([^"]+)"', re.I)
_LINK_TAG = re.compile(r"<link\b[^>]*>", re.I)
_HREF_ATTR = re.compile(r'\shref\s*=\s*"([^"]+)"', re.I)
_REL_ATTR = re.compile(r'\srel\s*=\s*"([^"]*)"', re.I)
_MAIN_URLS = re.compile(r"scriptUrls\s*=\s*\[([^\]]*)\]", re.S)
_URL_STR = re.compile(r"""["']([^"']+)["']""")


def _read_text(p: Path) -> str:
    try:
        return p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def _local_url(u: str) -> bool:
    u = (u or "").strip()
    if not u or u.startswith("#"):
        return False
    return not re.match(r"^(?:[a-z]+:)?//", u, re.I) and not u.startswith("data:")


def _has_file(www: Path, u: str) -> bool:
    try:
        return (www / u.lstrip("/")).is_file()
    except OSError:
        return False


def game_styles(www: Path) -> list[str]:
    """页面要带的 css：以 index.html 里 `rel="stylesheet"` 的 <link> 为准。"""
    out: list[str] = []
    for tag in _LINK_TAG.findall(_read_text(www / "index.html")):
        rel = _REL_ATTR.search(tag)
        href = _HREF_ATTR.search(tag)
        if not rel or "stylesheet" not in rel.group(1).lower() or not href:
            continue
        u = href.group(1)
        if _local_url(u) and _has_file(www, u):
            out.append(u.lstrip("/"))
    if not out:
        for c in ("fonts/gamefont.css", "css/game.css"):
            if (www / c).is_file():
                out.append(c)
    return out


def game_scripts(www: Path) -> tuple[list[str], str, str]:
    """→ (引擎脚本, boot 脚本, 模式)。

    模式 `page`：index.html 自己列了脚本（MV），页面按它逐个加载，最后 boot。
    模式 `main`：index.html 只有 boot，脚本表在 boot 里（MZ）——这种 boot 自己
    会去异步加载，页面不能重复加载，否则类被重定义、driver 的补丁白打。
    """
    idx = _read_text(www / "index.html")
    scripts = [s.lstrip("/") for s in _SCRIPT_SRC.findall(idx)
               if _local_url(s) and _has_file(www, s)]
    if len(scripts) >= 2:
        return scripts[:-1], scripts[-1], "page"
    boot = scripts[0] if scripts else "js/main.js"
    m = _MAIN_URLS.search(_read_text(www / boot))
    urls: list[str] = []
    if m:
        urls = [u.lstrip("/") for u in _URL_STR.findall(m.group(1))
                if _local_url(u) and _has_file(www, u)]
    return urls, boot, "main"

PAGE = """<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>stage</title>
<!--STYLES-->
<style>
  html,body{margin:0;padding:0;background:#000;overflow:hidden;}
  canvas{display:block;}
</style>
</head>
<body>
<!--SCRIPTS-->
<div id="stage-status" style="display:none"></div>
<div id="stage-shot" style="display:none"></div>
</body>
</html>
"""


def _driver_ver() -> str:
    """driver.js 的版本号（mtime），拼到 <script src> 上防浏览器用缓存。"""
    try:
        return str(int(DRIVER_JS.stat().st_mtime))
    except OSError:
        return '0'


def _stage_page(www: Path | None = None, picture_aliases: dict | None = None) -> bytes:
    """拼预览页：脚本表/样式都从游戏自己的文件里取（见 game_scripts）。"""
    css: list[str] = []
    scripts: list[str] = []
    boot = "js/main.js"
    mode = "page"
    if www is not None:
        try:
            w = Path(www)
            css = game_styles(w)
            scripts, boot, mode = game_scripts(w)
        except OSError:
            pass

    styles = "\n".join(f'<link rel="stylesheet" href="/game/{c}">' for c in css)
    tag = lambda u: f'<script src="/game/{u}"></script>'
    if mode == "page":
        # MV：index.html 自己列了脚本 → 引擎类先到，再打补丁，最后 boot
        body = "\n".join(tag(s) for s in scripts)
        body += "\n" + '<script src="/driver.js?v=%s"></script>' % _driver_ver()
        body += "\n" + tag(boot)
    else:
        # MZ：脚本由 main.js 自己异步加载（重复加载会把类重定义掉）。
        # 所以只挂 boot，等类齐了再插 driver —— 即时补丁那时才有东西可打。
        body = tag(boot) + """
<script>
(function () {
  var n = 0;
  (function poll() {
    if (window.PluginManager && window.Game_Interpreter && window.Window_Message &&
        window.Scene_Boot && window.SceneManager) {
      var s = document.createElement('script');
      s.src = '/driver.js?v=__DRIVER_VER__';
      document.body.appendChild(s);
    } else if (n++ < 3000) {
      setTimeout(poll, 10);
    }
  })();
})();
</script>"""
    body = body.replace('__DRIVER_VER__', _driver_ver())
    if www:
        folder = www / "img" / "characters"
        names = [p.relative_to(folder).with_suffix("").as_posix()
                 for p in folder.rglob("*")
                 if p.suffix.lower() in {".png", ".png_", ".rpgmvp"} and p.is_file()]
        manifest = json.dumps(names).replace("<", "\\u003c")
        body = f"<script>window.stageCharacters={manifest};</script>\n" + body
        # 旧版 clean_game 把同名图片 load 替换进了 ImageManager.loadPicture。
        load = (picture_aliases or {}).get("load")
        if load and re.fullmatch(r"p[0-9]{3,}", load):
            body = f"<script>window.stageLoadAlias='{load}Picture';</script>\n" + body
    return PAGE.replace("<!--STYLES-->", styles).replace("<!--SCRIPTS-->", body).encode("utf-8")


# ---------------------------------------------------------------- 路径工具

def data_dir() -> Path:
    p = os.environ.get("STAGE_DATA_DIR")
    if p:
        return Path(p)
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
    if base:
        return Path(base) / APP_NAME
    return Path.home() / ("." + APP_NAME)


def _probe(d: Path):
    """d 是游戏根 / www 目录 / data 目录，返回 (game_root, www)。

    两种布局：MV 打包带 `www\\`；MV 解包 / **MZ** 是根目录直接放 data、js。
    判引擎只看 js 里有没有内核文件——MV 是 `rpg_core.js`，MZ 是 `rmmz_core.js`。
    （只放开「能不能导入」，构图能出；MZ 的真引擎回放还没支持，见 NOTES §6。）
    """
    try:
        if d.name.lower() == "www":
            if (d / "data" / "System.json").is_file():
                return d.parent, d
            return None, None
        w = d / "www"
        if (w / "data" / "System.json").is_file():
            return d, w
        if (d / "data" / "System.json").is_file() and (
            (d / "js" / "rpg_core.js").is_file() or (d / "js" / "rmmz_core.js").is_file()
        ):
            return d, d
    except OSError:
        pass
    return None, None


def resolve_game(raw: str):
    """把用户拖进来的路径（文件 / 目录 / 目录里的一层子目录）解析成游戏根。"""
    if not raw:
        return None
    p = Path(str(raw).strip().strip('"'))
    try:
        if p.is_file():
            p = p.parent
        p = p.resolve()
    except (OSError, ValueError):
        return None
    if not p.is_dir():
        return None

    cur = p
    for _ in range(8):
        root, www = _probe(cur)
        if www:
            return root, www
        if cur.parent == cur:
            break
        cur = cur.parent

    # 拖进来的可能是「游戏的上一级目录」
    try:
        for child in sorted(p.iterdir()):
            if child.is_dir():
                root, www = _probe(child)
                if www:
                    return root, www
    except OSError:
        pass
    return None


def pick_game_folder() -> str:
    """在服务端所在的 Windows 桌面打开目录选择窗口。"""
    from tkinter import TclError, Tk, filedialog

    try:
        window = Tk()
        try:
            window.withdraw()
            window.attributes("-topmost", True)
            return filedialog.askdirectory(
                parent=window, title="选择 RPG Maker 游戏文件夹", mustexist=True
            )
        finally:
            window.destroy()
    except TclError as exc:
        raise RuntimeError("无法打开 Windows 文件夹选择窗口") from exc


def game_id(root: Path) -> str:
    return hashlib.sha1(str(root).lower().encode("utf-8")).hexdigest()[:12]


def stage_dir(www: Path) -> Path:
    return www / ".stage"


# ---------------------------------------------------------------- 节点状态
# states.jsonl：一行一个节点 {id, state}。追加写，做完一个就能立即用，
# 中断后重启只要重读这个文件就知道哪些节点的状态已经生成过。

BASE_ID = "__base__"


def states_path(www: Path) -> Path:
    return stage_dir(www) / "states.jsonl"


def node_sig(node: dict) -> str:
    """一个节点的「定义指纹」：源地图/事件/页、起始指令、需要的开关一变就变。

    快照是按节点 id 存的，节点定义改了之后旧快照就对应不上了；用它来决定
    哪些快照还能用、哪些要重跑，改一个节点不用把整局 227 个全重来。
    """
    src = node.get("source") or {}
    key = json.dumps(
        [
            src.get("map"),
            src.get("event"),
            src.get("page"),
            src.get("needs"),
            src.get("turns_on"),
            node.get("lineCount"),
            src.get("segment"),
        ],
        ensure_ascii=False,
        sort_keys=True,
    )
    return hashlib.md5(key.encode("utf-8")).hexdigest()[:12]


def _map_event_ids(www: Path) -> dict[int, frozenset]:
    rosters = {}
    for path in (www / "data").glob("Map[0-9]*.json"):
        try:
            mid = int(path.stem[3:])
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            rosters[mid] = frozenset(ev["id"] for ev in data["events"] if ev)
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return rosters


def states_load(www: Path, graph: dict) -> dict:
    """读节点状态。所有节点都有入口快照，供后续节点继承的节点还需要出口快照。"""
    records: dict = {}
    p = states_path(www)
    if not p.is_file():
        return records
    sigs = {n["id"]: node_sig(n) for n in graph.get("nodes", [])}
    try:
        for line in p.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                doc = json.loads(line)
                sid = doc.get("id")
                st = doc.get("state")
                if not sid or not isinstance(st, dict) or not st.get("in"):
                    continue
                version = doc.get("v")
                if version not in (None, 11, 12, 13, 15, STATE_VERSION):
                    continue
                if doc.get("sig") and doc.get("sig") != sigs.get(sid):
                    continue
                records[sid] = (version, st)
            except Exception:
                continue
    except OSError:
        pass
    parents = node_parents(graph)
    # 图更新后，原先只需入口的节点可能成为新节点的父级。
    for sid in _exit_nodes(graph, parents):
        if sid in records and (records[sid][0] != STATE_VERSION or not records[sid][1].get("out")):
            records.pop(sid, None)

    out = {sid: state for sid, (version, state) in records.items() if version == STATE_VERSION}
    if len(out) == len(records):
        return out

    has_pre_v13 = any(version in (None, 11, 12) for version, _ in records.values())
    is_mv = has_pre_v13 and (www / "js" / "rpg_core.js").is_file()
    rebuild_v11 = mv_transfer_rebuild(graph) if is_mv else set()
    rosters = _map_event_ids(www) if is_mv else {}
    known_rosters = set(rosters.values())
    rebuild_v13 = {
        n["id"] for n in graph.get("nodes", [])
        if n["source"].get("updatesTransferDirection") or n["source"].get("replayParent")
    }
    rebuild_touch = {
        n["id"] for n in graph.get("nodes", [])
        if n["source"].get("land") == "touch" and n["source"].get("hasSprite")
    }
    for sid in [BASE_ID, *node_order(graph, parents)]:
        if sid in out or sid not in records or sid in rebuild_touch:
            continue
        version, state = records[sid]
        if version == 15:
            # 只复用不依赖任何旧出口的独立入口和新游戏基准。
            if not parents.get(sid):
                out[sid] = state
            continue
        if (version in (None, 11) and sid in rebuild_v11) or (version != 13 and sid in rebuild_v13):
            continue
        parent = parents.get(sid)
        # 父级刚升级重跑时，旧子级仍继承的是重跑前的出口状态。
        if parent and (parent not in out or records[parent][0] == STATE_VERSION):
            continue
        if version == 13:
            out[sid] = state
            continue
        for shot in (state.get("in"), state.get("out")):
            if not isinstance(shot, dict):
                continue
            mid, events = shot.get("m"), shot.get("ev")
            if not isinstance(mid, int) or mid not in rosters or not isinstance(events, list):
                continue
            ids = frozenset(row[0] for row in events if isinstance(row, list) and row and isinstance(row[0], int))
            # 比本图多出的事件恰好构成另一张图的完整名单，是旧版换图留下的数据。
            if ids - rosters[mid] and ids in known_rosters:
                break
        else:
            out[sid] = state
    return out


def states_append(www: Path, node_id: str, state: dict, sig: str | None = None) -> int:
    p = states_path(www)
    p.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(
        {"v": STATE_VERSION, "sig": sig or "", "id": node_id, "state": state},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    with open(p, "a", encoding="utf-8") as f:
        f.write(line + "\n")
    return len(line)


def states_compact(www: Path) -> None:
    """同一个节点写了多次时只留最后一条。"""
    p = states_path(www)
    if not p.is_file():
        return
    last: dict = {}
    try:
        for line in p.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                doc = json.loads(line)
            except Exception:
                continue
            if doc.get("id"):
                last[doc["id"]] = doc
    except OSError:
        return
    if not last:
        return
    tmp = p.with_suffix(".tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            for doc in last.values():
                f.write(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n")
        tmp.replace(p)
    except OSError:
        try:
            tmp.unlink()
        except OSError:
            pass


def _playable(n: dict) -> bool:
    """虚拟节点（起点）没有对话、没有状态，不参与生成/排序。"""
    return not (n.get("source") or {}).get("virtual")


def _generatable(n: dict) -> bool:
    src = n.get("source") or {}
    return _playable(n) and bool(src.get("map") or (src.get("commonId") and src.get("hasChoices")))


def node_order(graph: dict, parents: dict | None = None) -> list:
    """按深度排序：父节点一定排在子节点前面。

    独立公共事件的选项树在临时地图生成，其他独立事件直接预览。
    """
    nodes = [
        n
        for n in (graph.get("nodes") or [])
        if _generatable(n)
    ]
    ordered = [n["id"] for n in sorted(nodes, key=lambda n: ((n.get("pos") or {}).get("depth", 0),
                                                             n["id"]))]
    parents = node_parents(graph) if parents is None else parents
    remaining = set(ordered)
    result = []
    for nid in ordered:
        chain = []
        while nid in remaining:
            remaining.remove(nid)
            chain.append(nid)
            nid = parents.get(nid)
        result.extend(reversed(chain))
    return result


def node_parents(graph: dict) -> dict:
    """每个节点选一个「父」。优先取布局里的主父（深度正好差 1 的那条边），
    这样状态继承和画图用的是同一条父链。"""
    nodes = graph.get("nodes") or []
    depth = {n["id"]: (n.get("pos") or {}).get("depth", 0) for n in nodes}
    # 只有参与生成的节点能提供父级出口快照。
    unavailable = {n["id"] for n in nodes if not _generatable(n)}
    tree: dict = {}
    other: dict = {}
    for e in graph.get("edges") or []:
        if e.get("weak"):
            # 兜底虚线（order）不参与状态推导，只用来画图
            continue
        a, b = e.get("from"), e.get("to")
        if a not in depth or b not in depth:
            continue
        if a in unavailable or b in unavailable:
            continue
        if depth[a] >= depth[b]:
            continue
        if depth[b] == depth[a] + 1:
            if b not in tree or a < tree[b]:
                tree[b] = a
        if b not in other or depth[a] < depth[other[b]]:
            other[b] = a
    out = dict(other)
    out.update(tree)
    for node in nodes:
        parent = (node.get("source") or {}).get("replayParent")
        if parent not in depth or parent in unavailable:
            continue
        nid = node["id"]
        ancestor = parent
        while ancestor and ancestor != nid:
            ancestor = out.get(ancestor)
        if ancestor != nid:
            out[nid] = parent
    return out


def _exit_nodes(graph: dict, parents: dict) -> set[str]:
    """哪些节点的出口会被生成队列里的其他节点读取。"""
    return {
        parents[n["id"]] for n in graph.get("nodes", [])
        if n["id"] in parents and _generatable(n)
    }


def mv_transfer_rebuild(graph: dict) -> set[str]:
    """重跑旧版 MV 快照中包含跨图前置流程的节点，以及继承它们的节点。"""
    parent = node_parents(graph)
    node_maps = {n["id"]: (n.get("source") or {}).get("map") for n in graph.get("nodes", [])}
    rebuild = set()
    for edge in graph.get("edges", []):
        source, target = edge["from"], edge["to"]
        if not edge.get("pre") or parent.get(target) != source:
            continue
        maps = {node_maps[source], node_maps[target]}
        maps.update(unit[0] for unit in edge["pre"])
        if len(maps) > 1:
            rebuild.add(target)
    for node in node_order(graph, parent):
        if parent.get(node) in rebuild:
            rebuild.add(node)
    return rebuild


# ---------------------------------------------------------------- 状态

class State:
    lock = threading.RLock()
    game: dict | None = None      # {root, www, id, title, nodes, edges, staged, source}
    graph: dict = {}
    states: dict = {}             # nodeId -> 快照

    @classmethod
    def snapshot(cls) -> dict:
        g = cls.game
        if not g:
            return {"hasGame": False, "hasGraph": bool(cls.graph.get("nodes"))}
        return {
            "hasGame": True,
            "hasGraph": bool(cls.graph.get("nodes")),
            "gameId": g["id"],
            "title": g.get("title", ""),
            "root": str(g["root"]),
            "www": str(g["www"]),
            "nodes": sum(1 for n in (cls.graph.get("nodes") or []) if _playable(n)),
            "edges": len(cls.graph.get("edges") or []),
            "staged": g.get("staged", False),
            "stageDir": str(stage_dir(g["www"])),
            "source": g.get("source", "parse"),
        }


# ---------------------------------------------------------------- 最近打开

def view_path(layout: str = "default") -> Path:
    """在游戏的 .stage 目录中分别保存各套布局的缩放与平移。"""
    g = State.game or {}
    www = g.get("www")
    if not www:
        return Path()
    name = {"simplified": "view-simplified.json", "page-first": "view-page-first.json"}.get(layout, "view.json")
    return Path(www) / ".stage" / name


def read_view(layout: str = "default") -> dict | None:
    p = view_path(layout)
    if not str(p) or not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def save_view(view, layout: str = "default") -> bool:
    p = view_path(layout)
    if not str(p) or not isinstance(view, dict):
        return False
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(view, ensure_ascii=False), encoding="utf-8")
        return True
    except Exception:
        return False


def read_positions(game: dict | None) -> dict:
    if not game:
        return {}
    try:
        data = json.loads((stage_dir(game["www"]) / "positions.json").read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_positions(body: dict) -> bool:
    with State.lock:
        game = State.game
        mode, snapshot = body.get("mode"), body.get("snapshot")
        if not game or body.get("gameId") != game["id"] or mode not in ("default", "simplified", "page-first"):
            return False
        if not isinstance(snapshot, dict) or not isinstance(snapshot.get("time"), int):
            return False
        data = read_positions(game)
        old = data.get(mode)
        if isinstance(old, dict) and isinstance(old.get("time"), int) and old["time"] > snapshot["time"]:
            return True
        data[mode] = snapshot
        path = stage_dir(game["www"]) / "positions.json"
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temp = path.with_suffix(".tmp")
            temp.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
            temp.replace(path)
            return True
        except OSError:
            return False


def read_conditions(game: dict | None) -> dict:
    if not game:
        return {}
    path = stage_dir(game["www"]) / "conditions.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_condition(body: dict) -> bool:
    with State.lock:
        game = State.game
        if not game or body.get("gameId") != game["id"]:
            return False
        node = next((n for n in State.graph["nodes"] if n["id"] == body.get("node")), None)
        key, enabled, index = body.get("key"), body.get("enabled"), body.get("index")
        if not node or not isinstance(enabled, bool) or not isinstance(index, int):
            return False
        if not isinstance(key, str) or not key.isdecimal() or index < 0:
            return False
        data = read_conditions(game)
        if body.get("reset") is True:
            data.get(node["id"], {}).pop(key, None)
        else:
            data.setdefault(node["id"], {})[key] = {"enabled": enabled, "index": index}
        path = stage_dir(game["www"]) / "conditions.json"
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temp = path.with_suffix(".tmp")
            temp.write_text(json.dumps(data), encoding="utf-8")
            temp.replace(path)
            return True
        except OSError:
            return False


def recent_path() -> Path:
    return data_dir() / "recent.json"


def recent_load() -> list:
    try:
        doc = json.loads(recent_path().read_text(encoding="utf-8"))
        return doc if isinstance(doc, list) else []
    except Exception:
        return []


def recent_add(root: Path, www: Path, title: str) -> None:
    items = [x for x in recent_load() if str(x.get("root", "")).lower() != str(root).lower()]
    items.insert(0, {"root": str(root), "www": str(www), "title": title, "at": int(__import__("time").time())})
    del items[12:]
    try:
        recent_path().parent.mkdir(parents=True, exist_ok=True)
        recent_path().write_text(json.dumps(items, ensure_ascii=False, indent=1), encoding="utf-8")
    except OSError:
        pass


def recent_prune() -> list:
    """丢掉已经被删掉 / 移走的游戏。"""
    alive = []
    for it in recent_load():
        if resolve_game(it.get("root", "")):
            alive.append(it)
    return alive


def recent_remove(root: str) -> None:
    """把一条从最近打开里删掉（只动 recent.json，不碰游戏目录）。"""
    root = str(root or "").strip().lower()
    if not root:
        return
    items = [x for x in recent_load() if str(x.get("root", "")).strip().lower() != root]
    try:
        recent_path().parent.mkdir(parents=True, exist_ok=True)
        recent_path().write_text(json.dumps(items, ensure_ascii=False, indent=1), encoding="utf-8")
    except OSError:
        pass


# ---------------------------------------------------------------- 业务

def build_graph(root: Path):
    from . import graph as gm

    g = gm.build(str(root))
    payload = gm.to_payload(g)
    env = {
        "www": str(g.game.data_dir.parent),
        "gameRoot": str(g.game.root),
        "title": g.game.title,
        "screen": [g.game.screen_width, g.game.screen_height],
        "gameId": game_id(root),
    }
    return g, payload, env


def pending_info() -> dict:
    with State.lock:
        graph, states = State.graph, State.states
    order = node_order(graph)
    pending = [nid for nid in order if nid not in states]
    return {
        "ok": True,
        "total": len(order),
        "done": len(order) - len(pending),
        "pending": pending,
        "hasBase": bool((states.get(BASE_ID) or {}).get("in")),
    }


def clean_picture_aliases(root: Path) -> dict[str, str]:
    """清理工具无法静态改写脚本拼接的图片名。只接受工具生成的目标名。"""
    try:
        doc = json.loads(root.with_name(root.name + "_clean_map.json").read_text("utf-8-sig"))
    except (OSError, ValueError):
        return {}
    pics = doc.get("pic") if isinstance(doc, dict) else None
    if not isinstance(pics, dict):
        return {}
    aliases = {key: value for key, value in pics.items()
               if isinstance(value, str) and re.fullmatch(r"p[0-9]{3,}", value)}
    # 旧副本可能替换了拼接表达式中的一段，前后仍带文字和编号。
    originals = aliases.copy()
    for key, value in originals.items():
        for start in range(len(key)):
            for end in range(start + (4 if start else 1), len(key) + 1):
                part = originals.get(key[start:end])
                if part and (start or end < len(key)):
                    aliases.setdefault(key[:start] + part + key[end:], value)
    return aliases


def _read_bundle(path: Path, gid: str) -> dict | None:
    # 写入时版本在文件头。过期的大图不必先加载并反序列化再丢弃。
    with path.open("rb") as stream:
        header = stream.read(256)
        version = re.match(rb'\s*\{\s*"format"\s*:\s*"rpgcg-stage-bundle"\s*,\s*"version"\s*:\s*(\d+)\s*,', header)
        if version and int(version[1]) not in (24, BUNDLE_VERSION):
            return None
        stream.seek(0)
        doc = json.load(stream)
    if (doc.get("format") == BUNDLE_FORMAT and doc.get("version") in (24, BUNDLE_VERSION)
            and doc.get("gameId") == gid and isinstance(doc.get("graph"), dict)):
        graph = doc["graph"]
        if doc["version"] == BUNDLE_VERSION:
            pool = graph.pop("linePool")
            for node in graph["nodes"]:
                node["lines"] = [pool[i] for i in node["lines"]]
        return doc
    return None


def _indexed_graph(graph: dict, *, cards=False) -> dict:
    """缓存和首屏共用对白索引。回放接口继续使用完整节点。"""
    nodes, pool, buckets, by_identity = [], [], {}, {}
    for node in graph.get("nodes", []):
        src = node.get("source", {})
        if cards:
            src = {k: v for k, v in src.items() if k not in ("segment", "staticSteps", "commonPictures")}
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
    return {**graph, "nodes": nodes, "linePool": pool}


def open_game(raw: str) -> dict:
    hit = resolve_game(raw)
    if not hit:
        return {
            "ok": False,
            "error": "这个路径里没找到可打开的 RPG Maker MV / MZ 游戏，请确认所选文件夹或 Game.exe 的路径。",
        }
    root, www = hit
    gid = game_id(root)
    sd = stage_dir(www)
    graph_payload = None
    source = "parse"
    staged = False
    title = root.name

    bp = sd / "bundle.json"
    mp = sd / "meta.json"
    if bp.is_file():
        try:
            doc = _read_bundle(bp, gid)
            if doc is not None:
                graph_payload = doc.get("graph") or {}
                source = "stage"
                staged = doc["version"] == BUNDLE_VERSION
                title = doc.get("title") or title
        except Exception:
            graph_payload = None

    env = {}
    if graph_payload is None:
        try:
            g, graph_payload, env = build_graph(root)
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return {"ok": False, "error": f"解析失败：{exc}"}
        title = env.get("title") or title
    else:
        try:
            env = json.loads(mp.read_text(encoding="utf-8")) if mp.is_file() else {}
        except Exception:
            env = {}

    with State.lock:
        State.graph = graph_payload
        State.states = states_load(www, graph_payload)
        State.game = {
            "root": root,
            "www": www,
            "pictureAliases": clean_picture_aliases(root),
            "id": gid,
            "title": title or root.name,
            "staged": staged,
            "source": source,
        }
    recent_add(root, www, title or root.name)

    # 走缓存时 env 来自 meta.json，而 meta 里没有 screen（MZ 是 816×631，落到默认 624 会
    # 让预览 iframe 尺寸差一截），退回图里记的 game.width/height。
    screen = env.get("screen")
    if not screen:
        gj = (graph_payload or {}).get("game") or {}
        if gj.get("width") and gj.get("height"):
            screen = [gj["width"], gj["height"]]

    return {
        "ok": True,
        "title": State.game["title"],
        "gameId": gid,
        "root": str(root),
        "www": str(www),
        "nodes": sum(1 for n in (graph_payload.get("nodes") or []) if _playable(n)),
        "edges": len(graph_payload.get("edges") or []),
        "staged": staged,
        "stageDir": str(sd),
        "source": source,
        "screen": screen or [816, 624],
    }


def write_stage() -> dict:
    with State.lock:
        g = State.game
        graph_payload = State.graph
    if not g:
        return {"ok": False, "error": "还没有打开游戏"}
    if not graph_payload.get("nodes"):
        return {"ok": False, "error": "节点图是空的，没法写入"}

    sd = stage_dir(g["www"])
    try:
        sd.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        return {
            "ok": False,
            "error": f"写不进去：{exc}。\n如果游戏装在 Program Files 下，用管理员身份运行本程序再试。",
        }

    bundle = {
        "format": BUNDLE_FORMAT,
        "version": BUNDLE_VERSION,
        "gameId": g["id"],
        "title": g["title"],
        "root": str(g["root"]),
        "graph": _indexed_graph(graph_payload),
    }
    meta = {
        "app": APP_NAME,
        "appVersion": APP_VERSION,
        "format": BUNDLE_FORMAT,
        "version": BUNDLE_VERSION,
        "gameId": g["id"],
        "title": g["title"],
        "root": str(g["root"]),
        "www": str(g["www"]),
        "nodes": sum(1 for n in (graph_payload.get("nodes") or []) if _playable(n)),
        "edges": len(graph_payload.get("edges") or []),
        "builtAt": __import__("time").strftime("%Y-%m-%d %H:%M:%S"),
    }
    try:
        # 更新旧缓存时先写完整的临时文件，失败时仍可读取上一版。
        tmp = tempfile.NamedTemporaryFile(dir=sd, delete=False)
        temp_path = Path(tmp.name)
        try:
            with tmp:
                tmp.write(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            temp_path.replace(sd / "bundle.json")
        finally:
            temp_path.unlink(missing_ok=True)
        (sd / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        if DRIVER_JS.is_file():
            shutil.copyfile(DRIVER_JS, sd / "driver.js")
    except OSError as exc:
        return {"ok": False, "error": f"写入失败：{exc}"}

    try:
        states_compact(www)
    except Exception:
        pass

    total = sum(f.stat().st_size for f in sd.iterdir() if f.is_file())
    with State.lock:
        State.game["staged"] = True
    return {
        "ok": True,
        "dir": str(sd),
        "bytes": total,
        "files": sorted(f.name for f in sd.iterdir() if f.is_file()),
        "nodes": meta["nodes"],
        "edges": meta["edges"],
    }


def unstage() -> dict:
    with State.lock:
        g = State.game
    if not g:
        return {"ok": False, "error": "还没有打开游戏"}
    sd = stage_dir(g["www"])
    if not sd.is_dir():
        return {"ok": False, "error": "没有找到 .stage 目录"}
    try:
        shutil.rmtree(sd)
    except OSError as exc:
        return {"ok": False, "error": f"删除失败：{exc}"}
    with State.lock:
        State.game["staged"] = False
        State.states = {}
    return {"ok": True, "dir": str(sd)}


# ---------------------------------------------------------------- HTTP

class Handler(SimpleHTTPRequestHandler):
    server_version = f"stage/{APP_VERSION}"

    def log_message(self, fmt: str, *args) -> None:  # noqa: D401
        try:
            first = str(args[0]) if args else ""
            if "/game/img/" in first or "/game/audio/" in first or "/game/movies/" in first:
                return
        except Exception:
            pass
        sys.stderr.write("  %s\n" % (fmt % args))

    # ---- GET --------------------------------------------------------
    def do_GET(self) -> None:
        path = unquote(urlparse(self.path).path)
        try:
            if path in ("/", "/index.html"):
                return self._file(WEB / "index.html", "text/html; charset=utf-8")
            if path in ("/app.js", "/gen.js", "/app.css"):
                return self._file(WEB / path.lstrip("/"))
            if path == "/driver.js":
                return self._file(DRIVER_JS, "application/javascript; charset=utf-8")
            if path == "/data/graph.json":
                from .graph import display_layout

                graph = State.graph or {"nodes": [], "edges": [], "game": {}}
                if parse_qs(urlparse(self.path).query).get("view") == ["cards"]:
                    graph = _indexed_graph(graph, cards=True)
                    graph["savedPositions"] = read_positions(State.game)
                return self._json({**graph, **display_layout(graph), "stateParents": node_parents(graph),
                                   "conditions": read_conditions(State.game)})
            if path == "/api/ping":
                return self._json({"ok": True, "app": APP_NAME, "version": APP_VERSION})
            if path == "/api/state":
                return self._json(State.snapshot())
            if path == "/api/view":
                layout = parse_qs(urlparse(self.path).query).get("layout", ["default"])[0]
                return self._json({"view": read_view(layout)})
            if path == "/api/recent":
                return self._json({"items": recent_prune()})
            if path.startswith("/api/node/"):
                return self._node(path[len("/api/node/"):])
            if path == "/api/pending":
                return self._json(pending_info())
            if path.startswith("/api/gen/"):
                return self._gen(path[len("/api/gen/"):])
            if path == "/game/__stage.html":
                with State.lock:
                    g = State.game
                return self._bytes(
                    _stage_page(Path(g["www"]), g.get("pictureAliases")) if g else _stage_page(),
                    "text/html; charset=utf-8"
                )
            if path.startswith("/game/"):
                return self._game(path[len("/game/"):])
        except FileNotFoundError:
            return self.send_error(404, "not found")
        except Exception as exc:  # pragma: no cover
            traceback.print_exc()
            return self.send_error(500, str(exc))
        return self.send_error(404)

    def do_HEAD(self) -> None:
        path = unquote(urlparse(self.path).path)
        target = None
        if path.startswith("/game/") and State.game:
            base = Path(State.game["www"]).resolve()
            t = (base / path[len("/game/"):]).resolve()
            if str(t).startswith(str(base)) and t.is_file():
                target = t
        if target is None:
            return self.send_error(404)
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(target.stat().st_size))
        self.send_header("Accept-Ranges", "bytes")
        self.end_headers()

    # ---- POST -------------------------------------------------------
    def do_POST(self) -> None:
        path = unquote(urlparse(self.path).path)
        try:
            if path == "/api/open":
                body = self._body_json()
                return self._json(open_game(body.get("path", "")))
            if path == "/api/pick-game":
                return self._pick_game()
            if path == "/api/state":
                body = self._body_json()
                nid = str(body.get("id") or "")
                st = body.get("state")
                # 节点状态形如 {"in": 入口快照, "out": 出口快照}；
                # 基准状态只有一个，两边都填同一份
                if isinstance(st, dict) and not (st.get("in") or st.get("out")):
                    st = {"in": st, "out": st}
                if not nid or not isinstance(st, dict) or not st.get("in"):
                    return self._json({"ok": False, "error": "bad payload"}, status=400)
                with State.lock:
                    g = State.game
                    graph = State.graph
                if not g:
                    return self._json({"ok": False, "error": "没有打开游戏"}, status=400)
                if not st.get("out"):
                    parents = node_parents(graph)
                    if nid in _exit_nodes(graph, parents):
                        return self._json({"ok": False, "error": "缺少出口快照"}, status=400)
                sig = ""
                for n in (graph or {}).get("nodes") or []:
                    if n.get("id") == nid:
                        sig = node_sig(n)
                        break
                try:
                    n = states_append(g["www"], nid, st, sig)
                except OSError as exc:
                    return self._json({"ok": False, "error": str(exc)}, status=500)
                with State.lock:
                    State.states[nid] = st
                return self._json({"ok": True, "id": nid, "bytes": n, "done": len(State.states)})
            if path == "/api/log":
                body = self._body_json()
                with State.lock:
                    g = State.game
                if g:
                    try:
                        p = stage_dir(g["www"]) / "gen.log"
                        p.parent.mkdir(parents=True, exist_ok=True)
                        with open(p, "a", encoding="utf-8") as f:
                            f.write(json.dumps(body, ensure_ascii=False) + "\n")
                    except OSError:
                        pass
                return self._json({"ok": True})
            if path == "/api/englog":
                # 引擎自己喷的错：缺素材、坏指令、插件异常。攒成 engine.log 方便事后看。
                body = self._body_json()
                items = body.get("items") or []
                with State.lock:
                    g = State.game
                if g and items:
                    try:
                        p = stage_dir(g["www"]) / "engine.log"
                        p.parent.mkdir(parents=True, exist_ok=True)
                        try:
                            if p.is_file() and p.stat().st_size > 2 * 1024 * 1024:
                                p.replace(p.with_suffix(".log.1"))
                        except OSError:
                            pass
                        node = str(body.get("node") or "")
                        with open(p, "a", encoding="utf-8") as f:
                            for it in items[:200]:
                                if not isinstance(it, dict):
                                    continue
                                f.write(
                                    json.dumps(
                                        {
                                            "node": node,
                                            "where": it.get("where"),
                                            "msg": str(it.get("msg"))[:300],
                                            "n": it.get("n") or 1,
                                        },
                                        ensure_ascii=False,
                                    )
                                    + "\n"
                                )
                    except OSError:
                        pass
                return self._json({"ok": True, "count": len(items)})
            if path == "/api/englog/clear":
                with State.lock:
                    g = State.game
                if g:
                    try:
                        p = stage_dir(g["www"]) / "engine.log"
                        if p.is_file():
                            p.unlink()
                    except OSError:
                        pass
                return self._json({"ok": True})
            if path == "/api/stage":
                return self._json(write_stage())
            if path == "/api/recent/remove":
                body = self._body_json()
                recent_remove(str(body.get("root") or ""))
                return self._json({"ok": True, "items": recent_prune()})
            if path == "/api/condition":
                return self._json({"ok": save_condition(self._body_json())})
            if path == "/api/positions":
                return self._json({"ok": save_positions(self._body_json())})
            if path == "/api/view":
                body = self._body_json()
                layout = parse_qs(urlparse(self.path).query).get("layout", ["default"])[0]
                return self._json({"ok": save_view(body.get("view"), layout)})
            if path == "/api/close":
                with State.lock:
                    State.game = None
                    State.graph = {}
                    State.states = {}
                return self._json({"ok": True})
            if path == "/api/unstage":
                return self._json(unstage())
        except Exception as exc:  # pragma: no cover
            traceback.print_exc()
            return self._json({"ok": False, "error": str(exc)}, status=500)
        return self.send_error(404)

    def _pick_game(self) -> None:
        port = self.server.server_port
        origin = self.headers.get("Origin")
        if origin not in (f"http://127.0.0.1:{port}", f"http://localhost:{port}"):
            return self._json({"ok": False, "error": "请从 RPGStoryViewer 首页打开选择窗口"}, status=403)
        if sys.platform != "win32":
            return self._json({"ok": False, "error": "此系统无法打开文件夹选择窗口，请输入游戏路径"})
        if not GAME_PICKER_LOCK.acquire(blocking=False):
            return self._json({"ok": False, "error": "文件夹选择窗口已打开"}, status=409)
        try:
            return self._json({"ok": True, "path": pick_game_folder()})
        except (ImportError, OSError, RuntimeError):
            traceback.print_exc()
            return self._json({"ok": False, "error": "无法打开系统选择窗口，请输入游戏路径"}, status=500)
        finally:
            GAME_PICKER_LOCK.release()

    def _body_json(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        if not raw:
            return {}
        try:
            doc = json.loads(raw.decode("utf-8-sig"))
            return doc if isinstance(doc, dict) else {}
        except Exception:
            return {}

    # ---- 基础 --------------------------------------------------------
    def _node(self, node_id: str) -> None:
        for n in State.graph.get("nodes", []):
            if n["id"] == node_id:
                out = dict(n)
                src = n.get("source") or {}
                if State.game and src.get("commonId"):
                    picture_dir = State.game["www"] / "img" / "pictures"
                    out["missingPictures"] = [
                        name for name in src.get("commonPictures", [])
                        if not any((picture_dir / (name + ext)).is_file()
                                   for ext in (".png", ".png_", ".rpgmvp"))
                    ]
                st = State.states.get(node_id)
                if src.get("choiceParent"):
                    parent = State.states.get(src["choiceParent"]) or {}
                    if parent.get("out"):
                        out["state"] = parent["out"]
                        return self._json(out)
                if st:
                    # 预览用入口快照：节点起点那一刻的世界
                    out["state"] = st.get("in") or st
                return self._json(out)
        return self.send_error(404, "node not found")

    def _gen(self, node_id: str) -> None:
        with State.lock:
            graph, states, g = State.graph, State.states, State.game
        if not g:
            return self._json({"ok": False, "error": "没有打开游戏"}, status=400)
        node = next((n for n in (graph.get("nodes") or []) if n["id"] == node_id), None)
        if node is None:
            return self._json({"ok": False, "error": "没有这个节点"}, status=404)
        if not _playable(node):
            return self._json({"ok": False, "error": "这是虚拟起点，不能生成"}, status=400)
        parents = node_parents(graph)
        pid = parents.get(node_id)
        if pid:
            ps = states.get(pid)
            # 父节点的出口状态 = 这个节点的起点
            pstate = (ps or {}).get("out")
            if pstate is None:
                return self._json({"ok": False, "error": "父节点还没生成", "need": pid})
        else:
            # 深度 0 的节点从「新游戏 + 起始地图」那份基准状态出发
            base = states.get(BASE_ID) or {}
            pstate = base.get("in") or base.get("out")
            if not pstate:
                return self._json({"ok": False, "error": "先要基准状态", "need": BASE_ID})
        parent_edge = next(
            (e for e in graph.get("edges", []) if e["from"] == pid and e["to"] == node_id and not e.get("weak")),
            {},
        )
        return self._json({
            "ok": True, "node": node, "parent": pid, "parentState": pstate,
            "pre": parent_edge.get("pre", []),
            "needsExit": node_id in _exit_nodes(graph, parents),
        })

    def _game(self, rel: str) -> None:
        game = State.game
        if not game:
            return self.send_error(404, "还没有打开游戏")
        base = Path(game["www"]).resolve()
        target = (base / rel).resolve()
        if rel.startswith("img/pictures/") and target.suffix.lower() in (".png", ".png_", ".rpgmvp"):
            name = rel[len("img/pictures/"):-len(target.suffix)]
            alias = game.get("pictureAliases", {}).get(name)
            if alias and not target.is_file():
                target = (base / "img/pictures" / (alias + target.suffix)).resolve()
        if base not in target.parents:
            return self.send_error(403)
        if rel == "js/plugins/TerraxLighting.js":
            # 部分 MV 版本无条件安装 Quasi ABS 扩展。保留光照，仅在依赖存在时挂接。
            data = target.read_bytes().replace(
                b"Skill_Sequencer.prototype.update = function() {",
                b"if (typeof Skill_Sequencer !== 'undefined' && typeof QuasiABS !== 'undefined') "
                b"Skill_Sequencer.prototype.update = function() {", 1)
            return self._bytes(data, "application/javascript; charset=utf-8")
        return self._file(target)

    def _file(self, path: Path, ctype: str | None = None) -> None:
        path = Path(path)
        if not path.is_file():
            raise FileNotFoundError(path)
        data = path.read_bytes()
        if ctype is None:
            ctype = mimetypes.guess_type(str(path))[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype == "application/javascript":
                ctype += "; charset=utf-8"
        return self._bytes(data, ctype)

    def _json(self, obj, status: int = 200) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        return self._bytes(body, "application/json; charset=utf-8", status)

    def _bytes(self, data: bytes, ctype: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass


def serve(port: int, open_browser: bool = True, initial: str | None = None) -> None:
    if initial:
        try:
            res = open_game(initial)
            if not res.get("ok"):
                print("  ! " + res.get("error", "打开失败"))
        except Exception:
            traceback.print_exc()

    httpd = None
    for p in range(port, port + 60):
        try:
            httpd = ThreadingHTTPServer(("127.0.0.1", p), Handler)
            port = p
            break
        except OSError:
            continue
    if httpd is None:
        raise SystemExit("没有可用端口")

    snap = State.snapshot()
    print(f"  {APP_NAME} {APP_VERSION}")
    if snap.get("hasGame"):
        print(f"  游戏：{snap['title']} · {snap['nodes']} 节点 · {snap['www']}")
    print(f"  STAGE_URL=http://127.0.0.1:{port}/", flush=True)

    if open_browser:
        url = f"http://127.0.0.1:{port}/"
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  已停止")
    finally:
        httpd.server_close()


def main(argv: list[str] | None = None) -> int:
    import argparse

    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:
            pass

    ap = argparse.ArgumentParser(prog="stage")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-open", action="store_true")
    ap.add_argument("--open", default="", help="启动时直接打开这个游戏路径")
    args = ap.parse_args(argv)

    serve(args.port, not args.no_open, args.open or None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
