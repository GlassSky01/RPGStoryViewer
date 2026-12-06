# rpgcg

从 **RPG Maker MV / MZ** 游戏里提取「带图片的剧情片段」：把散落在事件指令流里的
`显示图片` + `对话文本` 还原成一段段可读的剧情，并生成一个离线可用的回放页面。

不运行游戏、不注入进程、不改动原文件 —— 纯静态解析 `data/*.json`。

---

## 用法

```bash
# 探测（不导出）
python -m rpgcg probe "D:\Games\某游戏"

# 提取 + 导出
python -m rpgcg extract "D:\Games\某游戏" -o "D:\out\某游戏"

# 只要「剧情」，丢掉换装预览类的小片段
python -m rpgcg extract "D:\Games\某游戏" -o "D:\out\某游戏" --scenes-only
```

游戏目录可以是：

- 含 `www/data/` 的部署版（NW.js 打包的 `Game.exe` 旁边那个 `www`）
- 含 `data/` 的工程目录
- 直接把 `www` 目录本身扔进去也行

Windows 上也可以把游戏文件夹**拖到 `rpgcg.bat` 上**。

---

## 输出

```
out/
  index.html              目录 + 回放器（单文件，双击即开，可离线）
  data/fragments.js       全部片段数据
  assets/pictures/        用到的 CG（去重，只拷一份）
  fragments/001_标题/
      scene.md            带插图位置的阅读版
      scene.json          机器可读（行级：台词/分支/图片坐标/来源）
  manifest.json           索引
  report.md               提取报告 + 校验
```

回放器操作：`空格/→` 下一句，`←` 上一句，`Esc` 返回目录；
支持 `index.html#seg=16` 深链到指定片段；`自动播放` 按 2.6 秒一句推进。

---

## 它是怎么工作的

```
detect  →  loaders  →  simulate  →  segment  →  export
探测引擎     读数据      抽象执行     切片段      写文件
```

### 1. detect（探测）

找 `System.json / MapInfos.json / CommonEvents.json`，读 `rpg_core.js` 里的
`Utils.RPGMAKER_NAME/VERSION`，识别 MV / MZ、分辨率、是否加密、有无翻译痕迹。
探测失败会明确报错，不会静默产出空结果。

### 2. loaders（读取）

`rmmv.py` 把地图事件、公共事件、地图名装进统一的 `GameData`。
MZ 复用同一套逻辑（`rmmz.py` 目前是预览状态）。

### 3. simulate（抽象执行器 —— 核心）

不跑游戏，只**走一遍指令列表**，维护：

- **屏幕状态**：图片槽位表，处理 `231 显示 / 232 移动 / 233 旋转 / 234 色调 / 235 消除`
- **对话缓冲**：把 `101 + 401*n` 合成一条对话行，附带气泡、音效、舞台注释
- **分支展开**：`111/411/412` 条件分支与 `102/402/404` 选项**所有支路都走**
- **调用展开**：`117 调用公共事件` 递归 inline（带深度与环检测）

所以公共事件里写的剧情也能被正确提取，并且被多个事件调用时只算一份。

### 4. segment（切片段）

- 一段 = 屏上有图的连续对话
- 换图 / 图被擦除 / 转场 / 事件页结束 → 断开
- 同一张图中间闪断一两行（淡出淡入）不断开
- 内容哈希去重：同一段被 N 个事件调用 → 1 个片段 + N 个触发点
- 标题优先级：`★/〇/《` 舞台注释 > 公共事件名 > 事件名 > CG 文件名 > 地图名
- 自动区分 `剧情` 与 `预览`（"给你看一眼然后弹选项"的换装小片段）

### 5. export（导出）

拷贝用到的 CG、写 Markdown/JSON、生成单文件 HTML 回放器、写报告。

---

## 报告里会自动检查

- 引用了但**找不到文件**的图片
- 存在但**从未被引用**的孤儿资源
- 未处理指令的出现次数（`121 操作开关`、`222 淡入画面` 等），方便判断有没有漏
- 每段的来源定位（地图 / 事件 / 页 / 公共事件链）

---

## 局限

- **动态内容覆盖不到**：`355 脚本` 里拼出来的图片名、变量控制的分支，静态分析只能尽力而为，
  遇到会记进报告的告警里。
- **只认 `显示图片`**：对话框头像（`101` 的 faceName）只记录不裁剪；立绘插件
  （用 `355` 脚本画立绘的那种）需要额外的插件适配层。
- **`icon/` 之外的图片类别**（`parallaxes`、`titles1`、`battlebacks`）不参与剧情提取。
- MZ 尚未逐条对齐指令差异。

---

## 目录结构

```
rpgcg/
  detect.py      引擎探测
  model.py       内部数据模型（Picture / Line / Segment / GameData）
  opcodes.py     指令码表
  simulate.py    抽象执行器
  segment.py     切分 / 去重 / 命名
  export.py      导出
  extract.py     主流程 + 报告
  cli.py         命令行
  crypto.py      .rpgmvp 解密（预留）
  loaders/
    rmmv.py
    rmmz.py
```

要支持新引擎，只需要写一个 `loaders/xxx.py` 暴露 `load(game)`，
把数据填进 `GameData`，后面整条流水线可以直接复用。
