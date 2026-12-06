# StoryGraph — RPG Maker 剧情节点图

把 RPG Maker MV / MZ 游戏解析成剧情图。含对白的地图事件页各自生成节点，点击可在游戏原引擎中回放。桌面版通过 Electron 提供拖拽导入。

## 目录

```
StoryGraph\
├─ src\
│  ├─ stage\            服务端 + 浏览器驱动 + Web UI
│  │  ├─ stage\         server.py（HTTP/图/状态） driver.js（注入游戏页） graph.py（构图）
│  │  │                 cdp.py（无头 Chrome） build.py（CLI）
│  │  ├─ web\           index.html / app.js（节点图界面）
│  │  ├─ start.bat      双击起服务（端口 8765）
│  │  └─ README.md      这个子项目的细节
│  └─ cg-extract\       解析器 rpgcg（数据读取 / 抽象执行器 / 指令表）
│                       ⚠ 必须和 stage 同级，stage 里按 parents[2] 找它
├─ desktop\             Electron 外壳（main.js / preload.js / pack.js）
│  ├─ node_modules\     打包要用（约 395 MB）
│  └─ resources\server\ PyInstaller 产物，由 pack_server.py 写入
├─ build\               打包中间产物（pyi\、pyi_dist\）
├─ tools\               日常工具：clean_game.py（做干净测试版）等
├─ pack_server.py       服务端 → desktop\resources\server\stage-server.exe
├─ serve_entry.py       PyInstaller 入口
└─ NOTES.md             铁律、踩过的坑、已知限制（改东西前先看）
```

桌面版用法见 [desktop/README.md](desktop/README.md)，命令行与回放实现见 [src/stage/README.md](src/stage/README.md)。使用时请准备自己的 RPG Maker MV 或 MZ 游戏。

## 常用命令

以下命令分别从项目根目录执行。浏览器版通过命令行传入游戏路径，再打开终端打印的 `STAGE_URL`。拖拽导入使用桌面版。

```powershell
# 浏览器版
cd src\stage
python -m stage serve --port 8765 "D:\Games\某游戏"
```

```powershell
# 桌面开发版
cd desktop
npm ci
npm start
```

```powershell
# 先打包服务端，再打包桌面应用
python -m pip install PyInstaller
python pack_server.py
cd desktop
npm ci
npm run pack
```

浏览器版使用 Python。桌面开发和打包还需要 Node.js 与 npm。项目在 Windows 上使用 Python 3.12 和 Node.js 24 开发。

如需创建测试副本，先把游戏完整复制到另一个目录，再用以下命令处理副本中的文本、图片和音效。细节见 [实现笔记](NOTES.md#242-干净测试版文本--图片--音频中性化)。

```powershell
python -m pip install Pillow numpy soundfile
python tools\clean_game.py "D:\Games\某游戏" "D:\Games\某游戏-clean"
```

## 数据放哪

| 东西 | 位置 |
|---|---|
| 图的缓存 / 回放快照 / 视图 | 与游戏的 `data` 目录同级的 `.stage\`。有 `www` 的游戏用 `<游戏>\www\.stage\`，根目录布局用 `<游戏>\.stage\` |
| 最近打开列表 | `%LOCALAPPDATA%\RPG剧情图\recent.json` |
| 打包成品 | `desktop\dist\剧情节点图-win32-x64\` |
