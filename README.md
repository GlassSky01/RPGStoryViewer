# RPGStoryViewer

RPGStoryViewer 将 RPG Maker MV / MZ 游戏的对白事件页整理成剧情图，并在游戏原引擎中回放选中的节点。

## 快速开始

在 Windows 上安装 Python，并在项目根目录运行以下命令。

```powershell
cd src\stage
python -m stage serve --port 8765
```

打开终端打印的 `STAGE_URL`，点击首页箭头选择游戏文件夹，或粘贴游戏目录或 `Game.exe` 的路径。图加载后，点击左侧节点即可回放。桌面版也支持拖拽导入。

在左上角点「新建图」，再点「添加节点」即可浏览初始图。点卡片预览剧情，点卡片上的「＋」选中，确认后回到自定义图。可拖动排列卡片，用「点选添加」编排播放顺序。同一节点可以重复播放。详见[自定义节点图与播放列表](src/stage/README.md#自定义节点图与播放列表)。

剧情图、自定义图、播放列表、回放快照和视图保存在与游戏 `data` 目录同级的 `.stage` 中。

## 文档

| 文档 | 内容 |
|---|---|
| [桌面版](desktop/README.md) | 开发启动、导入、打包与启动排障 |
| [Web 服务](src/stage/README.md) | 浏览器导入、CLI 与 HTTP 接口 |
| [静态剧情提取器](src/cg-extract/rpgcg/README.md) | 从游戏数据导出可离线阅读的片段 |
| [开发维护](NOTES.md) | 构图与回放约束、缓存、验证与提交规范 |
