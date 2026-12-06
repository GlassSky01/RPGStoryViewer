# stage

`stage` 提供本地 HTTP 服务、剧情图和引擎回放。支持 RPG Maker MV / MZ，预览 iframe 加载游戏自己的引擎脚本、插件和素材。缓存、回放快照和视图保存在与游戏 `data` 同级的 `.stage`。

## 用法

桌面拖拽导入见 [桌面版说明](../../desktop/README.md)。从项目根目录运行浏览器版：

```powershell
cd src\stage
python -m stage serve --port 8765
```

打开终端打印的 `STAGE_URL`，点击首页箭头可弹出本机 Windows 文件夹选择窗口。也可在下方输入游戏目录或 `Game.exe` 的路径，或从最近打开列表进入游戏。启动命令接受可选的游戏路径位置参数，用于直接打开游戏。

以下命令也在 `src\stage` 下执行：

```powershell
# 解析并导出到 out\data\graph.json
python -m stage build "D:\Games\某游戏"

# 服务已启动且游戏已打开时，将示例节点截图保存到 _shot.png
python -m stage shot m7e4p1 --url http://127.0.0.1:8765
```

截图命令中的节点 ID 和 URL 按实际游戏与终端输出替换。

## 主要接口

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/`、`/app.js`、`/driver.js` | 节点图界面与回放驱动 |
| GET | `/api/state`、`/api/recent` | 当前游戏信息与最近打开列表 |
| GET | `/data/graph.json` | 当前节点图 |
| GET | `/api/node/<id>` | 节点数据与可用的入口快照 |
| GET | `/api/pending`、`/api/gen/<id>` | 待生成队列与单节点生成参数 |
| GET | `/game/__stage.html`、`/game/*` | 预览页面与游戏原文件 |
| POST | `/api/open` | 按 `{path}` 打开游戏，优先读取匹配的缓存 |
| POST | `/api/pick-game` | 从本机首页打开 Windows 文件夹选择窗口，返回选择的路径 |
| POST | `/api/stage` | 把当前图写入游戏的 `.stage` |
| POST | `/api/state` | 保存回放快照 |
| GET / POST | `/api/view` | 读取或保存图的平移与缩放 |
| POST | `/api/close` | 关闭当前游戏并清空服务端内存中的图和快照 |
| POST | `/api/unstage` | 删除当前游戏的 `.stage` |

## 构图与回放

1. [rpgcg](../cg-extract/rpgcg/README.md) 识别引擎、加载地图与公共事件数据，并用抽象解释器提取对白和开关信息。
2. [graph.py](stage/graph.py) 为有对白的地图事件页生成节点，构建页切换和开关依赖等关系，合并重复卡片并计算布局。没有前置的节点连到虚拟起点。地图落点以 `System.json` 的起点和场所移动指令为依据。
3. [app.js](web/app.js) 在后台生成缺失的快照并写入 `.stage/states.jsonl`。生成时可跳过对白窗口，记录事件页开始前的 `in` 和跑完后的 `out`。有可用父节点快照时，用父节点的 `out` 作为子节点的起点。
4. [driver.js](stage/driver.js) 在预览时恢复可用的入口快照，并从事件页开头用原引擎执行。页内跳转按对白指令位置定位，优先复用内存中的检查点。

对白列表包含静态解析得到的各个分支。预览只经过当前条件和选项命中的对白，独立公共事件也可能缺少可回放的地图入口。详见 [实现笔记](../../NOTES.md#6-已知限制)。
