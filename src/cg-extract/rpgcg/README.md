# rpgcg 静态提取器

`rpgcg` 读取 RPG Maker MV / MZ 的游戏数据，将图片和对白导出为离线阅读页。[Web 服务](../../stage/README.md) 使用同一套解析器构建节点图，并在游戏原引擎中回放。

## 用法

从项目根目录运行以下命令。

```powershell
cd src\cg-extract
python -m rpgcg probe "D:\Games\Example"
python -m rpgcg extract "D:\Games\Example" -o "D:\Export\Example"
```

输入目录需包含 `data/` 或 `www/data/`。`probe` 只检查数据，`extract` 写入导出目录。传入 `--scenes-only` 可过滤预览片段。Windows 上也可把游戏文件夹拖到 `src\cg-extract\rpgcg.bat`，输出位于 `src\cg-extract\out\`。

## 导出结果

打开输出目录中的 `index.html` 离线阅读。逐段 Markdown 和 JSON 位于 `fragments/`，图片位于 `assets/pictures/`。`manifest.json` 保存片段索引，`report.md` 记录来源和资源检查结果。

静态提取会展开可识别的条件分支和公共事件。脚本动态生成的图片名、插件立绘和加密资源可能缺失。MZ 复用 MV 加载器，部分引擎指令的覆盖有限。
