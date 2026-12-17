# Web 服务

## 启动与导入

从项目根目录运行以下命令。

```powershell
cd src\stage
python -m stage serve --port 8765
```

浏览器打开终端打印的 `STAGE_URL`。首页箭头会在服务所在的 Windows 桌面弹出文件夹选择窗口。也可在输入框粘贴游戏目录或 `Game.exe` 的完整路径，支持资源管理器复制的带引号路径。服务监听 `127.0.0.1`。

## 命令行

以下命令在 `src\stage` 运行。

```powershell
python -m stage serve --port 8765 "D:\Games\Example"
python -m stage build "D:\Games\Example" -o out
python -m stage shot m7e4p1 --url http://127.0.0.1:8765
```

`serve` 可在启动时打开指定游戏，`build` 导出 `out/data/graph.json`。`shot` 需要已打开游戏的服务与 Chrome 或 Edge。请使用实际节点 ID 和服务地址，截图默认写入 `_shot.png`。

## 本地数据

| 文件 | 用途 |
|---|---|
| `.stage/bundle.json`、`meta.json` | 剧情图和缓存元信息 |
| `.stage/states.jsonl` | 回放入口和出口快照 |
| `.stage/view*.json` | 各布局的平移与缩放 |
| `.stage/positions.json`、`.stage/positions-delta.json` | 首次拖动时固定的底图和后续拖动的偏移，迁移手动布局时一起复制 |
| `.stage/gen.log`、`engine.log` | 生成和引擎错误 |
| `%LOCALAPPDATA%\RPG剧情图\recent.json` | 最近打开记录 |

`.stage` 与游戏的 `data` 同级。游戏目录不可写入时仍可查看已解析的剧情图。设置 `STAGE_DATA_DIR` 可以指定最近打开记录所在的目录。

## HTTP 接口

| 操作 | 接口 |
|---|---|
| 打开或关闭游戏 | `POST /api/open`（`{path}`）、`POST /api/close` |
| 选择本机游戏文件夹 | `POST /api/pick-game` |
| 读取当前状态、最近记录和图 | `GET /api/state`、`/api/recent`、`/data/graph.json` |
| 读取节点与生成参数 | `GET /api/node/<id>`、`/api/pending`、`/api/gen/<id>` |
| 保存快照、图或视图 | `POST /api/state`、`/api/stage`、`/api/view` |
| 保存手动布局 | `POST /api/positions`，指定游戏、布局以及完整快照或本次移动的偏移 |
| 读取视图 | `GET /api/view` |
| 加载预览和游戏资源 | `GET /game/__stage.html`、`/game/*` |

`GET /data/graph.json?view=cards` 返回首屏所需的对白索引，完整指令段由节点接口提供。无参数的 `GET /data/graph.json` 返回完整剧情图，超过 2,000 个节点时分批发送，以连接关闭标识响应结束。游戏文件支持 `HEAD` 和单段 `Range` 请求，音视频可按需读取。

构图、快照和回放限制见 [开发维护](../../NOTES.md#回放约束)。
