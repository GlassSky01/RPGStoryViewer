# 剧情节点图 · 桌面版

将 RPG Maker MV / MZ 的 `Game.exe` 或游戏目录拖进窗口，即可在本地构图，并用游戏原引擎回放有地图入口的节点。应用从原目录读取素材，把缓存、快照和视图写到与游戏 `data` 同级的 `.stage`。

> 实现细节、踩过的坑、打包与排障注意事项：**[../NOTES.md](../NOTES.md)**

---

## 跑起来

### 开发模式（用本机 Python）

```bat
cd desktop
npm ci
npm start
```

`main.js` 会挑一个空闲端口，起 `python -m stage serve`，等它就绪后打开窗口。
窗口关掉子进程一起退出。

### 打包成 exe（不依赖本机 Python）

先用 PyInstaller 打包服务端，再用 Electron Packager 打包桌面应用。网页和回放驱动都随服务端打包，改动后需要重新打包服务端。

```powershell
python -m pip install PyInstaller
python pack_server.py
cd desktop
npm ci
npm run pack
```

从项目根目录执行上述命令。服务端生成到 `desktop\resources\server\`，桌面版生成到 `desktop\dist\剧情节点图-win32-x64\`。双击产物中的 `剧情节点图.exe` 即可运行。

---

## 用法

1. 双击 `剧情节点图.exe`
2. 把 `Game.exe`（或者整个游戏文件夹）拖进窗口任意位置
3. 等待节点图出现，应用会在后台生成缺少的回放快照。
4. 点击左侧节点，在右侧回放。
5. 点击右上角「关闭剧情图」回到首页。下次打开可继续使用磁盘上的缓存。

Electron 通过 `webUtils.getPathForFile()` 读取拖入项的磁盘路径。

---

## 写到游戏目录里的东西

有 `www` 的游戏使用 `<游戏>\www\.stage\`，根目录布局的游戏使用 `<游戏>\.stage\`。

| 文件 | 内容 |
|---|---|
| `bundle.json` | 节点、边、布局和台词 |
| `meta.json` | 游戏路径、缓存版本和生成时间 |
| `driver.js` | 写入缓存时附带的回放驱动 |
| `states.jsonl` | 已生成的回放快照 |
| `view.json` | 节点图的平移和缩放 |
| `gen.log`、`engine.log` | 发生相应错误时写入的日志 |

---

## 结构

| 文件 | 作用 |
|---|---|
| `main.js` | 启动服务端和窗口，管理端口与子进程。日志写入 `%TEMP%\stage-electron.log` |
| `preload.js` | 只暴露 `stageApp.getPathForFile`（拖拽取真实路径） |
| `pack.js` | 用 `@electron/packager` 出成品 |
| `resources/server/` | `stage-server.exe` + `_internal/`（PyInstaller onedir，网页也在里面） |

代码体积：Electron 45 + Chromium 156，成品 **378 MB**，其中 exe 本身 239 MB。
想小一点只能换非 Chromium 的壳（.NET + WebView2 约 2 MB），代价是要装 .NET SDK 才能编译。

服务端源码在 `../src/stage/`，剧情解析在 `../src/cg-extract/rpgcg/`。

---

## 起不来怎么查

`main.js` 第一行就往 `%TEMP%\stage-electron.log` 写东西，所以：

| 日志里有什么 | 说明 |
|---|---|
| 日志文件未创建 | Electron 尚未运行主进程脚本。可以将完整的应用目录放到当前用户可访问的位置再重试 |
| `module loaded` 之后没有新记录 | 检查主进程启动阶段的错误 |
| `boot` 有、`server ready` 没有 | 服务端没起来；`resources\server\stage-server.exe` 单独跑一遍看报错 |

另外：`ELECTRON_RUN_AS_NODE=1` 出现在环境变量里会让 exe 退化成 node，直接秒退。

## 已知限制

- 支持 **RPG Maker MV / MZ**。分支与跨地图回放的限制见 [实现笔记](../NOTES.md#6-已知限制)。
- 写入 `.stage` 需要游戏目录的写权限。写入失败时仍可查看内存中的节点图。
- 未签名 exe，首次运行 Windows 可能弹 SmartScreen，选「仍要运行」。
