# 实现笔记 · 注意事项

给以后改这个项目的人（也包括我自己）看的。前半是**铁律**：每一条都是踩过坑之后定的，
照着改不会再犯；后半是打包、排障和已知限制。

配套文档：`desktop/README.md`（怎么跑、怎么打包、产物结构）。

---

## 0. 一句话模型

> **一个节点 = 一个事件页。**
> 每个节点存两份快照：`in`（刚进页、一条指令没跑）和 `out`（整页跑完、传送落地）。
> 子节点的 `in` 就是父节点的 `out`。
> 回放 = 恢复 `in` + 从第 0 条真跑。

原来按 14 句硬切的做法已经废弃，原因见 §2.1。

---

## 1. 数据结构

### 节点

```
id      m<地图>e<事件>p<页>     （页号是 0 基，和 data 里 pages 的下标一致）
source  {map, event, page, needs[], turns_on[], startCmd:0, ce[]}
lines[] 整页的对话框（一个 101 算一条，不是一行 401）
        {t, c, b, p, balloon, cmd, dp}
          cmd = 这条 101 在**指令表原表**里的绝对下标（靠它定位「跳到第 n 句」）
          dp  = 套了几层公共事件（117 inline 的深度）
pos     {depth, x}             供客户端画图
```

`needs` = 这一页的开关条件；`turns_on` = 这一页会打开的开关（连公共事件里写的一起算）。

`lines` 是**静态表**：条件分支和选项的所有支路都在里面，实际播放只走其中一条。
所以「面板第 87 句」不等于「第 87 次对话框」——跳转一律换算成 `cmd` 再定位（见 §2.15）。

### 快照

一份 ≈ 3 KB，字段：

| 字段 | 内容 |
|---|---|
| `m` | 地图 id |
| `sw` / `va` / `ss` | 开关 / 变量 / 自开关 |
| `p` | 玩家 `[x, y, 方向, 透明]` |
| `ev` | 每个事件 `[id, 页, x, y, 方向, 图案, 被抹除]` |
| `sc` | 画面：图片、亮度、色调、淡入淡出、震屏、天气 |
| `pt` | 队伍：角色、金钱、道具、武器、防具 |
| `tm` | 计时器 |
| `au` | `{bgm, bgs}`（name/volume/pitch/pan）**必须有**，见 §2.11 |

### 落盘

```
<游戏资源目录>\.stage\    与 data 同级，有 www 时位于 www 下
  bundle.json    剧情图缓存（format/version/gameId/title/root/graph）
  meta.json      游戏路径、缓存版本、节点统计和生成时间
  driver.js      回放驱动（写入剧情图缓存时复制）
  states.jsonl   每行 {"v":STATE_VERSION,"sig":"…","id":"…","state":{"in":…,"out":…}}
  view.json      节点图的平移和缩放
  gen.log        生成失败记录
  engine.log     引擎自己报的错（缺素材、坏指令、插件异常）
```

### 页内检查点（只在内存）

`driver.js` 的 `S.cache`：节点内每读到一句之前存一份
`{l:第几句, i:指令下标, d:解释器深度, b:分支栈, n:缩进, st:快照}`。
往回翻直接摆回检查点（实测 0.1–0.9 s），往前继续跑。
**不落盘、不参与生成、换节点就清空、上限 300 份。**

- `l` 按「第几句」记，不是「第几次 startMessage」：快进时中间某些对话会被整段跳过
  （文本被 `$gameMessage.clear()` 清走），按消息次数记会错位。
- **摆回检查点时不截断后面的缓存**。截断的话「跳回去一次 → 再往前跳」就没缓存可读，
  只能从头再跑一遍。重跑同一句时 `pushCheckpoint` 用新的一份**替换**旧的，不会堆重复。
- 整页跑完时再补一份**结束缓存**，`l = lines.length`、`i = -1`（哨兵，不对应任何指令），
  对应界面上最后一句下面那个「（本节点结束）」占位块。`cur` 记着当时最后一条指令的位置，
  摆回去时把解释器停在表尾、直接报 `end`（不重新 `watchEnd`，否则会把在飞的跳转当成 miss）。
- 结束**不清缓存**，只有换节点（`stageGo`）才清。

### 跳转优先级（`seek`）

1. 目标句**有检查点** → 直接摆回去（往前跳也一样，不重跑）
2. 没有这一句的 → 从「当前位置之后、离它最近」的检查点起跑（已读部分不重播）
3. 目标在当前位置之后 → 从当前快进（要求解释器还活着）
4. 往回且这一段没缓存 → 从目标前面最近的检查点起跑
5. 一句都没有 → 整页重放

`jump(lines.length)` 就是点「（本节点结束）」占位块：有结束缓存就摆回去，
还没跑到过页尾时退到最后一句。

---

## 2. 铁律

### 2.1 子节点从父的 `out` 出发，绝不从父的 `in` 重跑

早期做法是「恢复父节点起点 → 从第 0 条重跑前缀」。父快照里父段已经生效过了，
再跑一遍就是重复执行——相对的移动路线（205 前进/右转）每叠一次多走一截，
表现是 NPC 一遍遍走同一条路、最后冲出地图边界；句子上也会多播一条（重复）。

### 2.2 `source.map` 必须是「事件指令所在的地图」

回放时要用它去取 `$dataMap.events[id].pages[页]`，取错地图就是 `no-page`。
节点的 `px/py` 用**地图的真实入口**（`_map_entries` 里那条 201 的落点），
不要用事件所在格——事件格往往在墙边/房顶，`pickSpot` 会把人挪偏两格。

### 2.3 兜底边（`order`）不许参与状态推导

当前构图用虚拟起点的 `entry` 边连接没有前置的节点。下文记录旧图中 `order` 边的处理。

`_build_order_edges` 按 `(地图, 事件, 页)` 编号串起来的「接着」虚线是**猜**的。
拿它当状态父节点，会把后面章节的开关带进前面的剧情，表现是
「后面才出现的 NPC 提前站在前面剧情里」。
所以这类边带 `weak: true`，**只画线**；`server.node_parents()` 直接跳过。
没有真实父节点的单元就退回基准状态（新游戏）+ 自己那页需要的开关。

### 2.4 生成时跳过对话，预览时不能跳

`phase === 'run'`（生成）里遇到 `101` 直接把下标跳到 401 后面，不生成窗口——
生成只关心「跑完拿到出口状态」，一页 87 句能省二十多秒。
`phase === 'node'`（预览）必须让窗口真开，否则什么都看不到。

### 2.5 `117 调用公共事件` 要顺着子解释器等

这种页往往只有两条指令（`117` + `0`），真正的内容在公共事件里。
MV 的 `command117` 是在父解释器里挂一个 `_childInterpreter`，
父的 `_list` 立刻跑完，只看父的 `isRunning()` 会在第一句就判定节点结束。
用 `chainRunning()` 顺着 `_childInterpreter` 一路看。同理页里 `ceil(394)` 那种长页
`itClear@2` 不是结束，是父跑完了。

### 2.6 `201 场所移动` 在生成/前缀阶段要吞掉

真换场景会把事件解释器一起换掉，后面的对白再也不会执行。
现在的做法：吞掉；如果目标就是当前地图，顺手 `$gamePlayer.locate(x, y)`。
代价：正文中途真的跨图的那种页，位置会不准（已知限制，见 §6.2）。

### 2.7 推进对话：不要手动 `terminateMessage()`，要「硬清窗口」

`Window_Message` 有 `pause` 标记（「文字显示完、等玩家按键」）。
`terminateMessage()` **只关窗、不清 `pause`，也不清 `_textState`**：
留下来的 `pause=true` 会让 `updateInput` 永远先返回 true，`canStart()` 再也到不了，
下一个对话框永远打不开；留下来的 `_textState` 还会在下一帧跑一遍 `onEndOfText`
→ `startPause()` → `pause=true`，同样卡死。

所以「跳转 / 跳过一句」统一用 `hardClearMessage(force)`：
`pause=false`、`_textState=null`、`_opening/_closing=false`、`_openness=0`、`$gameMessage.clear()`。
到站时再补一次 `unstickMessage()`（同上，但不动文本），保证目标句能开窗。

推进一句（`next()`）走 `S.step`：`ff=true` → `isTriggered()` 为真 → 让引擎自己走完
「文字显示完 → 等按键 → 关闭」这条正规流程；到站判定放在 §2.15 的钩子里做。

### 2.8 恢复快照时消息窗必须瞬间关闭

同一节点内地图没换，消息窗还开着上一条的内容，新的一句塞不进去（会停在上一条）。
恢复检查点时要把 `_openness`、`_opening`、`_closing`、`_textState` 一起清掉再继续。

### 2.9 快照里的图片要还原成 `Game_Picture` 实例

`snap()` 存的是 JSON。直接塞回 `$gameScreen._pictures` 会变成「没有 update 方法」的对象，
下一帧 `updatePictures` 抛 `picture.update is not a function`。
必须 `new Game_Picture()` 再把字段搬进去。

### 2.10 `Game_Event.event` 可能为 null

换地图那几帧「`$gameMap` 还是旧图、`$dataMap` 已是新图」同时成立，
旧事件对象会去新图里取同 id 的事件格（常常是 null），
`findProperPageIndex` 抛 `Cannot read properties of null (reading 'pages')`，
引擎跳进错误画面，整局作废。已给 `Game_Event.prototype.event` 和
`findProperPageIndex` 做空事件兜底。

### 2.11 快照必须带 BGM/BGS，并在场景就绪后压回

`Game_Map.autoplay()` 会在每次 `$gameMap.setup()` 之后用地图默认曲盖掉事件切的曲子。
不记 `au` 就会出现「这一节点换了曲子，下一节点又变回去」。
恢复顺序：先让场景起来 → 最后 `AudioManager.playBgm(s.au.bgm)`。

### 2.12 冷启动（`$gameMap.mapId() === 0`）不要直接摆快照

引擎刚启动时地图还是 0，摆快照会和启动流程自己那次进图打架
（`mapSetup:3` 之后又 `mapSetup:2`）。要么先 `enterMap` 让它落定，
要么在 `applySnapshot` 超时后强制定位再画一次。
另外 `DataManager.setupNewGame()` 之前 `$gameSwitches` 是 null，
这时 `applySnapshot` 会抛 `Cannot set properties of null (setting '_data')`——
生成/回放都要等 `stageReady`。

### 2.13 换场景前先关消息窗

旧场景的消息窗/选项窗残留着已销毁的 sprite，下一帧刷新抛 `reading 'bitmap'`。
`gotoScene()` 里已经先 `$gameMessage.clear()` + `messageWindow.close()`。

### 2.14 其它零碎

- `205` 移动路线被墙挡住时 `advanceMoveRouteIndex` 永远不推进 → 必须有预算，
  超了就强制把路线跳完（预览也会卡，不只是生成）。
- `$gameParty._items/_weapons/_armors` 在 MV 1.6 里是**对象**不是数组，`slice` 会炸。
- 生成和预览是**两台引擎**（`#gplayer` / `#player`），两边都会 `postMessage`，
  父页面要按 `e.source` 过滤，否则会互相改行号/加载状态。
- 生成引擎空闲时就把 `src='about:blank'` 卸掉，两台引擎同时开大约多占几百 MB。

### 2.15 节点内跳转：认「指令下标」，不认「句子序号」

一句话的身份证是 `(dp, cmd)`：`cmd` 是那条 101 在指令表里的绝对下标，`dp` 是第几层公共事件。

- **到站判定在 101 执行「之前」做**（`executeCommand` 钩子里 `arrived()`）：
  判的时候把 `S.ff` 关掉，这一句才会正常显示。放 `startMessage` 里判已经晚了——
  上一条留下的快进定时器可能把这条还没显示的文本一起清掉（表现：跳过去少几句）。
- **往回翻**：找 `l === 目标句` 的检查点；没有就找它前面最近的一份，摆回去再快进到目标。
  一句都没有（刚进节点、缓存被清）才从节点入口重放。
- **目标句不在实际走的分支里**：引擎会一路跑到页尾也到不了站，`watchEnd` 报 `miss`，
  外面提示「这一句在实际播放里没有走到」，停在最后一句。这是唯一正确的做法——
  面板没法替玩家选分支。
- **跳转前必须硬清窗口**（§2.7），否则新的一条塞不进去。
- **进图期间的跳转要排队**（`S.loading` → `S.pendingJump`）：并发两次 `playFromSnapshot`
  会互相覆盖回调，最后停在哪由先完成的那个说了算（表现：点了跳到 29，停在第一句）。

### 2.16 `cmd` 必须是「原表绝对下标」

`rpgcg/simulate.py` 走条件分支/选项/循环时是拿**切片**递归的。
`_walk(cmds, depth, base)` 的 `base` 不带上的话，分支里那些句子记的是分支内部序号，
回放时拿去定位就指到别的指令上——跳转乱跑、停在莫名其妙的位置。
（这一条以前一直错着，只是没人用 `cmd` 才没暴露。）

### 2.17 整页只有一条 `117` 时，直接跑公共事件的指令表

`unitListFor(node)`：页里除了 `117` 和 `0` 没别的，就把 `$dataCommonEvents[id].list`
当本节点的指令表跑。等价（`state` 本来就是这么跑出来的），换来的是
句子里的 `cmd` 和运行时下标一一对应，跳转不用跨解释器换算。

### 2.18 选项紧跟对话时，`402` 的分支号要补

`command101` 会顺手把后面的 `102` 吃掉（`setupChoices`），我们的 102 分支永远看不到，
`_branch` 一直是空。`402` 读不到分支号就会把所有支路都跳过 →
表现是「跳转后一路跑到节点结束，中间一句都不显示」。
钩子里对 `402/403` 兜底：`_branch[cmd.indent] ??= S.pickChoice`。

### 2.19 快进时等待一律跳过

`updateWait` 里 `phase === 'prefix' | 'run' | S.ff` 时直接清 `_waitCount` / `_waitMode`
并返回 false：230 的等几秒、等 60 帧的淡入淡出都不该在快进里耗时。
正常阅读时（都不满足）一律交回引擎，否则对话框会被瞬间跳过。

### 2.20 换节点先把上一个解释器停掉

`stageGo` 一拿到新节点就要 `stopReplay()` + `S.active = null` + `S.phase = 'idle'`：
上一个节点的解释器可能还挂着 `201/230`，`enterMap` 进图的那十几秒里它还在跑，
会抢场景、把 `201` 吞掉 → `enterMap` 等不到场景，15 s 后 `enter-scene-timeout`
（表现：切节点偶尔整块黑屏/一直「加载节点…」，再点一次又好了）。
`S.phase = 'idle'` 同时让传送补丁放行引擎自己进图用的 `reserveTransfer`。

### 2.21 消息窗的子窗口要一起关

选项窗（`_choiceWindow`）/数字窗/物品窗只要有一个 `active`，
`Window_Message.update` 的循环就在 `updateInput` 那一步 return，永远到不了 `canStart()`。
硬清窗口时必须把四个子窗口一起 `active=false` + `close()`，
否则「跳转后一句都不显示」——而且只有在之前正好弹过选项时才会复发，很难复现。

`reserveTransfer` 的拦截也只能拦「正在跑的那个解释器发出的 201」：
引擎自己启动时的 `setupNewGame()` 也走它，一刀切会让启动流程进不了图。

### 2.22 恢复快照摆事件位置必须用 `setPosition`

`screenX/screenY` 读的是 `_realX/_realY`，`updateMove` 每帧把 `_realX` 按
`distancePerFrame` 往 `_x` 拉。只写 `_x/_y` 的话，`_realX` 还停在被跳过的旧位置，
下一帧起 sprite 就一格格滑过去——表现是「主角瞬移到位，NPC 却平移过去」。

正确做法：`e.setPosition(x, y)`（它同时写 `_realX/_realY`），
并且把 `_moveRouteForcing / _moveRoute / _originalMoveRoute / _moveRouteIndex /
_waitCount / _jumpCount` 全部清掉——否则读缓存后 NPC 会接着把剩下的路线走完。
检查点只在一句对话之前拍，那时不可能有半截的移动路线，所以清掉是安全的。

### 2.23 节点结束时留「结束缓存」，别清缓存

`watchEnd` 判定整页跑完时 `pushEndCheckpoint()`：`l = lines.length`、`i = -1`，
界面最后一句下面那个「（本节点结束）」占位块就是它的入口。
摆回去时把解释器 `_index` 设成表尾（`isEnd` 分支），**不要**再 `watchEnd()`：
再盯一次会在解释器收摊时判定「目标没到站」→ 当成 miss，把正在进行的跳转打断。

节点跑完后 `S.cache` 必须留着：`jump()` 里原来那句「解释器没在跑就 `S.cache = []`
再整页重放」正是「跑完再点回前面又从头跑」的原因。现在只有在
`sameNode && seek(...)` 都失败（刚进节点、一句都没录）时才清。

### 2.24 恢复快照必须「强制重套事件页」，不能只赋 `_pageIndex` 再 `refresh()`

事件的页是有条件开关的（本作几乎全是 `switch1Valid` / 自开关），页一变
`Game_Event.refresh()` → `setupPage()`：页号 `>= 0` 走 `setupPageSettings()`（`setImage`），
页号 `< 0` 走 `clearPageSettings()`——**把图清成空**（`setImage('', 0)`、`setThrough(true)`）。
214「擦除事件」同理（`_erased=true` → 页号 -1 → 清空）。

坑：`refresh()` 只在 `this._pageIndex !== newPageIndex` 时才 `setupPage()`。
如果恢复时先把 `e._pageIndex = 快照页号` 赋回去，再 `refresh()`，算出来的页号**恰好相等**，
`setupPage()` 就被跳过——图还是空的，NPC 永远不回来。

症状：第一节点结尾叔叔（ev3）/ 哥哥（ev94）因为 `121` 关掉开关 1 而消失（页条件不符 → 清空），
跳回前面时页号恢复成 1、`_erased` 恢复成 0，但 `_characterName` 还是 `''`，
面板上就是「NPC 没了」。门（ev2）更直观：页号回到 0，图却还是页 2 的 `!Flame`。

正确做法（`applySnapshot` 里逐个事件）：

```js
var want = r[6] ? -1 : r[1];           // r[6] = 快照时的 _erased，r[1] = 页号
var same = (e._pageIndex === want) && 图也对得上;   // 图要比 _tileId / _characterName
e._erased = !!r[6];
if (!same) { e._pageIndex = want; e.setupPage(); }  // 强制重套
```

图也要比：`page().image.tileId > 0 ? '#'+tileId : characterName` 对
`e._tileId > 0 ? '#'+e._tileId : e._characterName`。这样「页号对、图是旧页的」也能修。
`_direction / _pattern` 必须放在 `setupPage()` **之后**赋值，否则会被页面的
`image.direction / image.pattern` 盖掉。

### 2.25 「节点落点」要按节点算，不能一张图一个点

`graph.py::_map_entries()` 是 BFS 出来的「每张图第一次被 201 送进去的那格」——
一张图只有一个。以前 `_source_of()` 直接拿它当每个节点的 `source.px/py`，
于是 map3 的 55 个节点全部站在 (15,5) 路口，事件却在 (34,13)、(27,32)…
实测 64/79 个节点离自己的事件超过 3 格，玩家触碰的 52 个页根本踩不到。

现在 `_source_of()` → `_landing()` 按节点给落点，并写三个字段：

| 字段 | 含义 |
|---|---|
| `px/py` | 精确落点（`201` 传送目标 / 每图进图落点），`null` 表示不精确 |
| `anchor` | 「大致应该在这附近」的格子，引擎 `pickSpot` 会挪到最近能站处 |
| `land` | `transfer` / `touch` / `front` / `entry` / `none`，排查用 |

规则：

1. 第一句之前有 `201` 把自己传进这张图 → 用它的坐标（`transfer`）；
2. 触发器 1（玩家触碰）→ `anchor` = 事件格（`touch`）；
3. 触发器 0/2（决定键/事件触碰）→ `anchor` = 事件正前方一格（按事件朝向，`front`）；
4. 自动/并行（3/4）或事件在 (0,0) → 回退到每图进图落点（`entry`）。

`enterMap(map, ev, sx, sy, needs, cb, tok, fail, spot)` 第 9 个参数就是 anchor：
没有精确坐标时先用它，再 `pickSpot` 挑最近能站的格子。

### 2.26 生成状态时「同图不要再进图」（父出口必须原样继承）

`stageGenerate.begin()` 原来是：`applySnapshot(parentState)` → 再 `enterMap(...)` → `S.in = snap()`。
`enterMap` 会 `reserveTransfer` 到 `px/py` 并 `$gameMap.setup()` 按地图数据重建事件，
把父出口里玩家的位置、NPC 走过之后的站位、事件的当前页**全部冲回作者摆的原样**——
所以每个节点的入口都成了「这张图刚进来的样子」，40 个有父节点的节点里只有 14 个
`in.p` 和父 `out.p` 相同（那 14 个是碰巧父出口也在入口格）。

现在 `begin()` 里：

```js
var sameMap = j.parentState && j.parentState.m === src.map;
if (sameMap) {
  补 needs 开关 → requestRefresh → beginUnitRun()      // 不再进图
} else {
  enterMap(..., src.anchor)                           // 跨图才进，落点按 2.25
}
```

同图时**世界**（开关/NPC/页面）继承父出口，但**玩家位置**要看这一页怎么触发的：
`land` 是 `touch/front/transfer` 就 `pickSpot(anchor)` 摆回触发点，
只有 `entry`（自动/并行页）才沿用父出口的位置。实测 51 个触碰页里 49 个正好落在事件格、
2 个因不可站挪 1 格；17 个 entry 页只有 1 个离 anchor 7 格（那是继承父位置，符合预期）。

### 2.27 开关写入的 0/1 以前读反了（父链全错）

`121` 控制开关的参数是 `[起始id, 结束id, 值]`，引擎里 `command121`：
`$gameSwitches.setValue(i, this._params[2] === 0)` —— **0 = 打开，1 = 关闭**。

`rpgcg/simulate.py::_note_switches()` 和 `graph.py::_switches_turned_on()` 里都写成
`if v == 0: return`，等于把「关掉」当成「打开」。后果：

* `turns_on` 记的是被关掉的开关；
* `_build_switch_edges()` 用 `turns_on` 连边 → 14 条 switch 父边**全部反向**
  （`m3e15p1 ← m3e20p1` 的父页其实在关 sw8，真正打开 sw8 的是 `m3e8p2`）；
* 39 个节点因此没有父节点，只能从 `__base__`（新游戏、开关全关）出发。

修正后重构图：边 87 → 108（switch 14 → 70），根节点 **39 → 18**，41 条父边逐条核对
父页 `121` 写入值全是 0，0 条反的。剩下 18 个根节点 = 16 个无条件页（各图“市民”、
`m3e102p0` 等）+ `m3e1p1`（sw1 由公共事件 CE1「初始设定」打开 = 开局）+ `m3e35p4`
（sw24 在 CE6「3-5-3」里打开，但调用 CE6 的那页没有对话、不构成节点）。

### 2.28 图上的「重复节点」「无前置节点」「连线」

这作有大量**内容逐字相同**的节点：79 个里 34 个（7 组）——15 个「市民/你好」、
6 个僵尸遭遇（69 句 + `01_キョンシーx`）、4 个牛コス、3 个バニー、若干 2 个一组。
作者把同一个事件复制到地图上多个格子（街头遭遇点），每份是独立 event、坐标不同，
所以**数据不能删**（删了那些位置就没法回放）。

做法：`graph.py::_merge_duplicates()` 按「正文 + 注释 + CG + 页条件」做指纹分组，
代表节点 `group=[全部 id]`，其余 `hidden=True` + `rep=代表 id`；`_layout()` 跳过 hidden，
位置直接抄代表节点的。前端只画代表卡，**卡下方一个下拉列表**选具体哪一处（`ev15 (24,7)`…），
点卡片就用选中的那个 id 播（`/api/node/<变体 id>` 照样有效）。

以前「市民」跑到图末尾是因为 `_build_order_edges()` 按 `(地图,事件,页)` 把没有入边的节点
串成一条 dashed「接着」链（102→103→…→108），而 `_layout()` 把这些 weak 边也算进 depth。
现在删掉那条链，改成 `_add_start_node()`：加一个**不可播的虚拟节点 `__start__`**，
虚线连到所有（按代表算）没有真实入边的节点。`__start__` 有 `source.virtual=True`，
`node_order/ pending_info / node_parents / _gen` 都跳过它，前端画成虚线框、`pointer-events:none`。

连线：同列（`|x1-x2| < 2`）画直线，其余保持原来的 S 曲线；重复节点的边按代表合并去重，
同一对节点只画一条。

拖动：节点卡按住拖动，偏移存 `localStorage['stage.pos.'+gameId]`，
`fx/fy` 计入 `sx()/sy()`，重开页面仍在；header 的「重置布局」按钮清掉偏移。

### 2.29 开关的「设置者」可能是没有台词的页（穿透边）

`_build_switch_edges()` 原来只连「有台词的节点 → 有台词的节点」。可是这个游戏里有一类
**踩点格**：页只有两条指令（`117` 调公共事件 + 结束），公共事件里全是 `121`/`205`，
一句台词都没有。它们不构成节点，于是「谁解锁了下一页」这条边就断了——
`m3e35p4`（情人酒店）只剩一条「起点」虚线就是这么来的。

真实链路（已核对）：

```
m3e39p1（有台词）--开关22--> ev43 p1「3-5-2」(无台词) --CE5 开开关23-->
ev54 p1「3-5-3」(无台词) --CE6 开开关24--> m3e35p4
```

现在 `resolve()` 会：设置者没有台词，就沿它自己的 `needs` 继续往上找，最多 `MAX_HOPS=4` 跳，
连到第一个有台词的节点；边标签写「开关24开启（经 2 跳无台词页）」。重构图后根节点 4 → 3，
`m3e35p4` 挂到 `m3e39p1` 下面。

注意：这一步只修**连线**，踩点页里那些 `205` 移动路线并不会在回放时执行。
要执行的话得给节点加 `pre`（播放前先快跑一遍踩点页），那是下一步。

父链变化会连带状态：这次只有 `m3e35p4`（无→m3e39p1）和 `m7e7p2`（m7e7p1→m4e1p5）两个
节点的父变了，重跑这两个就行（`dev/t_gen.py m3e35p4 m7e7p2`），不用整局重来。
`STATE_VERSION` 没有变，所以其余「父出口原样继承」的快照仍然有效。

### 2.30 布局定稿：以主父为轴的树（A）+ 无台词页的 pre 指令

布局从前面的「整排以 x=0 居中」换成**以主父为轴的树**：

- 主父优先级：**开关（绿）> 页（紫）**，都没有才挂起点；
- OR（同一个开关被多个父打开）取**最浅**的（最早能走到）；AND（不同开关）取**最深**的；
  平手按 `(地图,事件,页)`；只接受 `ranks[父] < ranks[子]`，保证不成环；
- 子节点以父节点为**对称中心**铺开，单子节点就是一条竖线；
- **开关子节点（绿线）排在中间**，页/入口子节点分到两侧（`others[:half] + greens + others[half:]`）；
- `pos.depth` = 树深（父 + 1），`node_parents()` 优先取「深度正好差 1」的那条边，
  保证状态继承和画图是同一条父链。

顺带把「穿透边」的副作用也补上：`source.pre` 记下途经的无台词页（例如
`m3e35p4` 的 `[[3,52,1],[3,83,1]]`）。生成状态时 `runPre()` 会在拍「入口」之前
把这几页的指令跑一遍（它们调 CE，里面有 `205` 移动路线），这样 NPC 才站在该站的位置；
跑完再 `placeAtEvent()` 摆玩家（触碰页站事件**当前**格），否则玩家会站在事件挪走前的旧位置。

坑 1：本作的 `MapXXX.json` **没有 `meta` 字段**，靠 `$dataMap.meta.id` 判断地图会失效。
坑 2：冷启动时引擎自己的「新游戏 + 起始地图」还会再 `setup` 一次，把我们的 `setup(3)` 盖掉，
快照里的事件表就只剩起始地图那几个（表现是 in/out 的 `ev` 只有 1 条）。
`dev/t_gen.py` 现在第一步先跑一次 `stageMakeBase`（和面板流程一致）把启动走完。

`STATE_VERSION` 6 → 7：布局变了，父链和入口状态全变，79 个节点重跑（约 6 分钟）。


### 2.31 落点：可通行 + 没人站着 + 能走到；朝向：201 / 事件朝向

穿模的根因是**图块通行度不包含角色占位**：NPC 站在大街上时那一格 `isPassable` 是 true，
光看通行度会把人摆到 NPC 身上。所以 `placeForNode()` 的候选顺序是：

```
touch        隐形踩点格 → 事件格（可通行 && 无角色）
touch-front  有立绘 NPC → 它朝向的前方一格
             其余三向 → BFS 3 圈 → 兜底事件格
```

判「可通行」用 `$gameMap.isPassable`；判「有没有人」遍历 `$gameMap.events()`
（**只看同角色优先级**的，隐形踩点页不算占位，见 §2.37）；
还要判**能不能走到事件格**（`walkReach()`：在通行度上做一次 BFS）——
有些格子本身可通行，但和事件被墙隔开，站过去就是隔着墙说话。
候选分两档：先给「能走到」的，一个都没有才退回「被墙隔开」的。

朝向：站事件格用事件朝向，站旁边就面朝事件（`_BACK`），`transfer` 用 201 的第 5 个参数。

以前 79 个节点里 67 个入口记录的是「朝下」，因为 `enterMap()` 写死了
`reserveTransfer(..., 2, 0)`、`locate()` 又不动朝向。现在：8(上) 42 / 2(下) 26 / 6(右) 9 / 4(左) 2。


构图侧只做粗判：`_iter_units()` 带 `hasSprite`（这一页有没有立绘），`_landing()` 据此给
`touch` / `touch-front`；精确挑格子留给生成时的引擎（见 §2.31）。


### 2.32 跨地图节点的落点：用「父页那条 201」的目标格

进房间是走门的：街道的门页里有一条 `201`（传送到本图的门口格），作者就是这么设计的。
`_source_of()` 用 BFS 猜出来的入口经常是床/墙角，于是 `m6e2p1` 一开始就站在床上
（(10,4)，而床本身是不可通行格），后面的「向上 3 格」路线就从床上穿墙过去。

`_fix_landing()`：主父在**别的地图**时，找父页里目标图 == 本节点地图的 `201`，
把目标格写成 `px/py/anchor`，`land` 改成 `transfer`（走 enterMap 的落点逻辑）。

```
m6e2p1  land=transfer anchor=(9,9)   ← 门
m6e2p2  land=transfer anchor=(10,6)
```

落地后第 0 句玩家在 (9,9) 门口，第 3 句走到 (9,6)，最后靠页内自带的 `201 → (10,4)` 上床。
落点变了，79 个节点的状态重跑一次（302 秒）。

### 2.33 顶栏：移除「移除剧情图」，加「关闭剧情图」

`#unstage`（删掉 `www\.stage`）换成了 `#closegraph`：

```js
$('#closegraph').onclick = function () {
  fetch('/api/close', { method: 'POST' })      // 服务端清空 State.game/graph/states
    .then(function () { location.href = location.pathname; });   // 重开页面 → 首页
};
```

**踩过的坑（都因为删了按钮但没删引用）**：

1. `refreshBar()` 里还写着 `$('#unstage').disabled = ...` → 元素不存在，抛异常被
   `openPath` 的 catch 接住，弹成「打开失败：Cannot set properties of null」；
2. `boot()` 首页分支同一句异常，把后面的 `loadRecent()` 跳过了 → **首页「最近打开」空掉**
   （记录本身没丢，是没渲染）；
3. 替换那段代码时把紧挨着的 `fitPlayer()` 一起删了 → `select()`/`openPath()` 报
   `fitPlayer is not defined`，预览也不缩放了。已补回（按 `.playerbox` 宽度缩放
   816×624 的 `.playerinner`），并挂到 `resize` 上。

删 UI 元素时，`grep '#元素id'` 把引用清干净，别只看 HTML。

### 2.34 视图持久化：存在游戏资源目录下的 `.stage\view.json`

`localStorage` 是**按 origin（host:port）**分的，而 Electron 每次启动 `stage-server`
都换随机端口（这次 2472、下次另一个），所以只存本地等于「每次重启都忘」。

- 存：`POST /api/view {view:{x,y,k}}` → `<www>/.stage/view.json`；
  `applyView()` 里防抖 400ms，本地 + 服务端都写；
- 读：`restoreView()` 先用 localStorage（快），再异步问服务端（跨端口/跨机器）；
- 按钮「适应窗口」也会写一次，否则点了适应刷新后又回到旧视图。

节点拖动偏移仍是 `localStorage['stage.pos.<gameId>']`（同样有端口问题，但影响小，先没搬）。

### 2.35 点节点太慢：时间线与消化的等待

最初「点一张卡 → 第一句出现」要 1.3~1.9 s。实测拆开（`trace()` 现在带毫秒戳）：

```
/api/node/<id>            6~7 ms      ← 网络/接口从来不是瓶颈
enter → data              28 ms       loadMapData
data  → mapSetup          38 ms       $gameMap.setup
mapSetup → scene          136 ms      gotoScene + Scene_Map 建 spriteset
scene → paint:start       210 ms      等 _mapLoaded（纯等待）
paint:end                 2 ms        ← 真正摆状态只要 2ms
ready 之前                固定 600 ms  ← 代码里的死等
```

消掉的固定等待：

| 位置 | 原来 | 现在 |
|---|---|---|
| `waitFor()` 轮询 | 50 ms | 20 ms |
| `applySnapshot` 完成回调 | 200 ms | 60 ms |
| `playFromSnapshot` 的 `notify('ready')` | 600 ms | 120 → 30 ms |
| 解释器就绪后 | 等场景下一帧才跑 | **立刻 `it.update()` 推到第一句** |
| `centerOn()`（面板） | 同步（挡消息） | `setTimeout(0)` 下一帧 |

效果（点节点 → 第一句）：

```
m3e35p4  386ms   m6e2p1 426ms   m4e1p3 500ms   m3e15p1 506ms   m3e1p12 630ms
m3e1p1  1150ms   ← 它自己页开头有 222 淡入（~0.5s），真实游戏也这样
```

**失败的尝试（已回退，别再试）**：把 `Scene_Base.prototype.startFadeIn` 置空想干掉换图黑场，
结果场景的 fade/busy 状态推进不了，消息再也出不来（所有节点 `-1`）。
只保留「加载遮罩改成右上角小胶囊、不盖住画面」这个改法。

另外：开发服务器上按过「关闭剧情图」后，`hasGame=false`，预览 iframe 起不来，
所有量测都会是 `-1`——量之前先确认 `/api/state` 里 `hasGame` 是 true。

### 2.36 加载遮罩

原来是一块不透明的黑（为了遮「先跳一下」），很影响观感。现在是右上角小胶囊
（`.loading` 改成 `top/right + border-radius:999px + 半透明`），**上一帧画面留着**，
新场景画出来直接替换，只在 `ready` 之前显示。


### 2.37 3-5-1 那四个踩点：两个背对 + `ev42` 卡死

四个隐形踩点事件（`m3e39p1/40/41/42`）围着药材大叔 `ev35`（(6,21)）分布上下两侧，
页里只有一句「调用公共事件 4」。现象：`ev42` 走到一半卡住，另外两个开场就背对大叔
（人往反方向走两格）。

三条独立的坑叠在一起：

1. **`205` 的 `-1` 是玩家，不是本事件**。引擎里 `Game_Interpreter.character()`：
   `param < 0 → $gamePlayer`，`param === 0 → $gameMap.event(this._eventId)`。
   所以 CE4 里那句 `move forward ×2` 走的是**玩家**，`ev35` 页里的 `target=0`
   才是大叔自己。判断路线归谁，别按「编辑器里写的是本事件」猜。
2. **隐形踩点格被当成了障碍**。`freeAt()` 原来「这一格上有任何事件就不行」，
   可玩家本来就该站上去（实机就是这么触发的）。于是 `pickFree()` 永远选不到事件格，
   退一格选「背面」，朝向再取 `_BACK[dir]`——`dir` 一律是 2（下），站点在大叔**下方**
   时「背面上方」正好朝着他（看起来正常），站点在**上方**时就变成背对。
3. **挡住的移动路线是永久死等**。`advanceMoveRouteIndex()` 只在
   `isMovementSucceeded()` 时才 `_moveRouteIndex++`；路线 `skippable: false`，
   所以走不动的那一句会每帧重试，`waitMode = 'route'` 永不释放。
   `ev42` 从「背面」往大叔走：第 1 步 (6,22) 成功，第 2 步目标是 (6,21) =
   大叔站的格 → `canPass` false → 卡死。原来那条 route 超时护栏只护 `S.active`（顶层），
   而这段等待发生在 `117` 进来的**子解释器**里，等于没护。

改法（都没动 `STATE_VERSION`，见下）：

* **构图**：`_face_hint()` 给 `land == "touch"` 的节点补 `source.face` —— 取这一页
  里 `205` 目标 > 0 的主导事件，从锚点指向它（`_cmd_targets()` 会内联展开 `117`）。
  四个节点得到 2/2/8/8，和大叔位置一致；`ev42` 那页作者自己写的
  `move forward -1 [turn up]` 正好印证了「先面朝场景主体」这个意图。
* **落点**：`freeAt()` 只把「同角色优先级」的事件当障碍（和引擎 `canPass` 一致，
  `ev.isNormalPriority()`）→ 隐形踩点格可站，`touch` 就站事件格上，和实机一样。
* **回放**：`placeForNode()` 抽成模块级 `placeByLanding(node)`，**生成和预览都调**。
  预览原来直接用快照里的玩家位置，落点规则一改旧快照就是脏的；现在每次开节点
  都按同一套规则再摆一次（对新鲜快照幂等）。效果：不用重跑 `states.jsonl`。
* **护栏**：`updateWait` 的 route 超时改成沿 `S.active._childInterpreter` 链生效
  （`inChain()`），被挡住最多等 120 帧就收，不会永久卡死。

验证：四个节点都能从第 0 句点到 `end`（11 句，`itClear@82`），玩家落点
`(6,18)/(5,18)/(5,24)/(6,24)`、朝向 2/2/8/8，走完两格停在
`(6,20)/(5,20)/(5,22)/(6,22)`——都在大叔前面一格，没有撞人；
全量 `t_sweep.py 2`：187 项、失败 0。


### 2.38 `m3e35p4` 站在卡车集装箱里：是**旧快照**错了，不是落点

现象：`m3e35p4`（情人酒店）一打开，玩家和大叔 `ev35` 都站在 (38,29)——地图右下角
那辆绿化货车的集装箱里，人被画在集装箱下面。

查下来跟落点规则没关系，是 `states.jsonl` 里那份快照本身就错：

```
旧 in : p=[38,29]  ev35=[35, 4, 38, 29, 8, ...]   ← 大叔在卡车里
新 in : p=[29,32]  ev35=[35, 4, 29, 33, 8, ...]   ← 酒店门口
```

`pre` 链是 CE5（3-5-2，大叔下走 8）+ CE6（3-5-3，右走 14），从 (15,25) 出发本该
(15,25) →下 8→ (15,33) →右 14→ **(29,33)**（酒店 INN 门口，面朝上）。旧快照里他却在
(38,29) = `(6,21) + 下4 + 右9 + 下4 + 右9 + 右14`，也就是**3-5-1 那段路线被跑了第二遍**、
CE5 那 8 格被整段吃掉——某次生成时 `pre` 跑在半成品的 `$dataMap` 上，路线被截断了。

修法就一条：**重跑状态**（`python t_gen.py m3e35p4`，再把它下游 28 个节点一起重跑）。
单独在浏览器里手工调 `stageGenerate()` 不行：页面刚 `stageReady` 时启动流程还在用
`setupNewGame()` 把地图拉回起始图（trace 里能同时看到 `mapSetup:3` 和 `mapSetup:2`），
这时 `runPre` 读到的 `$dataMap` 是上一张图的，`$dataMap.events[52]` 直接 undefined，
两个 `pre` 页 1ms 内「跑完」= 什么都没做。`t_gen.py` 有 `reload_page()` + 3 秒落定 + 重试，
走它才稳。

顺带记两条读快照的格式，排障时全靠它：

| 字段 | 含义 |
|---|---|
| `p: [x, y, dir, transparent]` | 玩家 |
| `ev: [[id, 页号, x, y, dir, 图案帧, 是否被擦除], ...]` | 每个事件 |

**教训**：`node_sig` 只看 `map/event/page/needs/turns_on/lineCount`，所以「快照里的 NPC
位置画错了」这类问题不会自动失效——加落点/`pre` 逻辑时靠预览时重摆玩家挡得住玩家，
挡不住 NPC。看到「某个节点里的 NPC 站得莫名其妙」，先怀疑快照，直接 dump 出来比一比。


### 2.39 预览页的脚本表：别手抄，问游戏自己

`_stage_page()` 以前挂的是手写的 `GAME_SCRIPTS`（13 个 MV 文件），MZ 一上来就是一片 404。
现在改成从游戏自己的文件里取（`game_scripts()` / `game_styles()`）：

| 布局 | 脚本表在哪 | 页面怎么拼 |
|---|---|---|
| MV | `index.html` 里一排 `<script src>`（最后一个是 `js/main.js`） | 脚本 → `/driver.js` → `main.js`（模式 `page`） |
| MZ | `index.html` 只有 `js/main.js`，真表在 `main.js` 的 `const scriptUrls = [...]` | **只挂 `main.js`**，等类齐了再插 `/driver.js`（模式 `main`） |

为什么 MZ 不能照 MV 那样「先自己把脚本 load 一遍」：MZ 的 `main.js` 本身就是 loader，
它会再 async append 一遍同样的 12 个文件 → 类被重定义，driver 打在前一组 prototype 上的
补丁全白费。所以 MZ 走「`main.js` 先跑，轮询到 `PluginManager`/`Game_Interpreter`/
`Window_Message`/`Scene_Boot` 都在了再注入 driver」。

两个踩坑记录：

* **headless 里 MZ 一定黑屏**（`Failed to initialize graphics.`）：MZ 的 PixiJS 5 用
  `failIfMajorPerformanceCaveat: true` 试探 WebGL，纯软件合成被判成「不支持 WebGL」。
  要 `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`
  （Chrome 128+ 还得显式允许不安全的软件 WebGL），而且不能带 `--disable-gpu`。
  MV 的 Pixi 4 没这个试探，所以以前用 `--disable-gpu` 一直没事。
  **但别把这组 flag 变成默认**：SwiftShader 慢，`t_sweep` 那种定长等待的检查会大面积
  假失败（实测 189 项里 104 项 FAIL，`line=0!=N,ff-on`）。所以现在是
  `STAGE_SOFT_GL=1` 才开，MV 一律走原来的 `--disable-gpu`（恢复后 64 项 0 失败）。
* **缓存里的 `screen` 丢失**：`meta.json` 没写 `screen`，走缓存时 MZ 会退回 816×624
  （实际 816×631）。`open_game()` 现在会退回图里记的 `game.width/height`。

MZ 现在的状态：**能进地图、能出第一句、能点下一句、能跳句**（实测 `m1e1p0`：
`Scene_Map` + 地图渲染 + 对话框 + `line` 0→1→2、`jump(2)` 直接到第 2 句），
`t_gen.py` 也能给 MZ 生成 `in/out` 快照了。下面是把它跑起来踩到的四处：

1. **`SceneManager.requestUpdate` 是 MV 的**，MZ 没有。`gotoScene()` 里那一句直接抛
   TypeError，把整个进图回调链打断——现象很怪：`Scene_Map` 都建出来了（MZ 的
   `changeScene()` 每帧自己换），但没有 `ready`、没有解释器、画面黑。改成
   `typeof requestUpdate === 'function'` 才调。
2. **MZ 只在窗口有焦点时才更新场景**。`SceneManager.updateScene` 里
   `isGameActive()` = `window.top.document.hasFocus()`：预览放在 iframe 里，宿主一失焦
   （或者无头浏览器）整个地图就停更——进图了、解释器也在，但一格都不走、第一句永远不出现。
   driver 里把 `SceneManager.isGameActive` 直接改成 `return true`。
3. **boot 对象没齐就 `setupNewGame()`**。MZ 的 `Scene_Boot` 自己会建 `$gameParty` 等，
   我们 `window.load` 时抢跑会撞在 `Cannot read properties of null (reading 'length')`。
   改成等 `$gameParty && $gameSwitches && $gameMap` 都在（MV 上就等价于我们再调一次）。
4. **没有快照的节点要单独兜住**。MZ 还没生成状态时 `node.state` 是 undefined，
   `playFromSnapshot()` 里 `applySnapshot(node.state)` 会在 `s.sw` 上炸；跳句也因为
   `S.ff` 被重置成 false 而完全没反应。现在：没状态就直接走「从页首跑到目标句」，
   并且 `S.ff = !!S.want` 保持住。

还没做的：MZ 的「选项/条件枢纽页」（整页是一串 `111/102/117`、分支 0 走不到别的支路）
在回放里会因为分支没走到而停在第 0 句——和 MV 的 §6.1 是同一类限制，不是 MZ 专有。
另外 MZ 的「下一句」偶尔会一次跨好几句（fast-forward 过冲），还没细调。

**跨图**那条已经修好了（270/270 全部能进，0 失败）。修它时又踩到三个：

1. **`ColorManager._windowskin` 没加载**：MZ 的窗口颜色是拿 Window 位图像素算的
   （`ColorManager.textColor → _windowskin.getPixel`）。正常在
   `Scene_Boot.loadSystemImages()` 里加载，我们抢跑 `setupNewGame()` 可能绕过它，
   于是任何窗口的 `createContents` 都抛 `Cannot read properties of undefined
   (reading 'getPixel')`，新 `Scene_Map` 永远 `isReady=false`。boot 里补一句
   `ColorManager.loadWindowskin()`（只在缺的时候调）。
2. **`SceneManager.prepareNextScene`**：`303`（名字输入）是 push + prepare；
   push 被我们挡掉后 `_nextScene` 是 null，`prepareNextScene` 直接
   `this._nextScene.prepare(...)` 炸。没有 nextScene 就跳过。
3. **`Game_Character.updateRoutineMove`**：恢复快照时我们会把事件的 `_moveRoute`
   清空，MV 那边有 `isMoveRouteForcing()` 挡着，MZ 的
   `Game_Event.updateStop → updateSelfMovement → moveTypeCustom` 不查非空，
   直接 `_moveRoute.list` 上炸。补一道非空保护，两个引擎都受益。

全量验证：**270/270 节点能进（0 失败）**；141 个多句节点里「下一句」有 39 处没按预期
前进（多为分支枢纽页 / 过冲）。MV 回归：64 个检查点 0 失败。

### 2.40 MZ 回放：踩到的九个坑（按发现顺序）

| # | 现象 | 根因 | 修法 |
|---|---|---|---|
| 1 | `setup: Cannot read properties of null (reading 'length')` | `window.load` 时抢在 MZ 的 `Scene_Boot` 之前 `setupNewGame()` | 等 `$gameParty && $gameSwitches && $gameMap` 齐了再走 |
| 2 | 进图后一格都不走、第一句永远不出现 | MZ 的 `SceneManager.updateScene` 只在 `window.top.document.hasFocus()` 时更新；预览在 iframe 里 | `SceneManager.isGameActive = () => true` |
| 3 | 进图回调链断在 `SceneManager.requestUpdate` | 那是 MV 的 API | 有 `requestUpdate` 才调，否则清零 fade 后直接 `changeScene()` |
| 4 | 跳句没反应 / `applySnapshot` 在 `s.sw` 上炸 | MZ 没有快照时 `node.state` 是 undefined；`S.ff` 又被重置成 false | 没状态就退回「从页首跑到目标句」，并保持 `S.ff = !!S.want` |
| 5 | 第二次跨图必超时 | (a) MZ 的「名字输入」会 `SceneManager.push(Scene_Name)` 抢场景；(b) 我们预 `loadMapData` 和 `Scene_Map.create()` 里的 load 互相顶掉；(c) 旧 `$dataMap` 被留着 → MZ 的 `isMapLoaded()` 以为新图到了 | push 在回放期间忽略；MZ 不预加载、只 reserveTransfer + 换场景；`loadDataFile` 的保护只在 MV 生效 |
| 6 | 跨图后 `Scene_Map` 永远 `isReady=false` | `ColorManager._windowskin` 没加载 → 建窗口时 `getPixel` 炸 | boot 里补 `ColorManager.loadWindowskin()`；`textColor` 再兜一层（缺就懒加载，失败返回白色） |
| 7 | `303 名字输入` 打断解释器链 | push 被拦，`prepareNextScene` 里 `_nextScene.prepare` 炸 | 没有 nextScene 就跳过 |
| 8 | 事件的自定义移动路线炸在 `_moveRoute.list` | 恢复快照把 `_moveRoute` 清空了，MZ 不查非空 | `updateRoutineMove` 加非空保护 |
| 9 | **画面全黑**（真 GPU 浏览器必现，headless 看不到） | 又是抢跑 `setupNewGame()`：MZ 的 `Scene_Boot.start` 没机会跑 `Graphics.resize(screenWidth, screenHeight)` → `Graphics._width/_height = 0` → canvas 的 CSS 尺寸 `0px` | MZ 等 `Scene_Boot` 自己 setup（要求 `Graphics._width > 0`），仍为 0 就手动 `Graphics.resize(...)` |

> **教训**：headless 跑通 ≠ 真机没问题。第 9 条是竞态——headless 页面加载慢，
> `Scene_Boot` 早就跑完了，所以一直没暴露；真 GPU 浏览器里同一份代码一片黑。
> 涉及「启动时序 / 画面尺寸」的改动，最后必须用**真窗口**
> （`stage.cdp.Browser(headless=False)`）再验一次，`t_ui_gpu.py` 就是干这个的。

`t_gen.py` 给 MZ 生成状态：270 个节点（290 减去 20 个纯公共事件节点——它们 map=0，
永远 `no-map`，`node_order()` 现在直接排除），约 12–25 秒/个。

### 2.41 节点「走不到头」：条件分支里的句子（m3e36p0）

现象：点第 2 句以后任何一句，画面弹回第 1 句；「下一句」点一次就直接「本节点结束」。
节点面板上明明有 22 句，实际只能看到第 1 句。

三层原因（数据 → 模型 → 回放）：

1. **状态**：这一页是「行商人每周的建言」——`变量 1 >= 50` → 道谢并打开开关 48/50；
   否则先说 `一先ずは…`，再按 `变量 2 == N`（N=1..20）走 20 个分支，每个分支用 `117`
   调一个公共事件（CE171–CE190）显示那一周的话。变量 2 是「第几周」，新游戏是 0，
   所以 20 个分支一个都不成立——**引擎里第 2..21 句根本不会出现**。
2. **模型**：这 20 句的文本在公共事件里，`rpgcg.simulate` 内联 CE 时 `cmd` 记的是 CE
   自己表里的下标（都是 0）、`dp` 是 1。于是 20 句的位置全是 `(0,1)`，而
   `restoreCheckpoint()` 对 `dp>0` 直接拒绝（父解释器的 `_index` 定位不到 CE 内部）。
3. **回放**：`watchEnd()` 发现目标句没到站就报 miss，然后回退到「目标前面最近的检查点」
   ＝第 1 句 → 重跑到页尾 → 再 miss。表现就是「点哪句都弹回第 1 句」。

修法（`driver.js`）：

- `seek()` 记 `S.wantLine`，到站后 `afterLine()` 直接用这句的序号（不再拿 `(d,cmd)`
  反查——20 句同坐标时高亮会跑到第 2 句，而画面显示的是第 21 句）。
- miss 不再回退：`applyState(wantLine)` 把这一句按剧本**静态摆**出来（`S.staticLine`），
  界面 toast「这一句在当前状态下不会出现，已按剧本静态显示」。
- 页跑完而 `S.line < lines.length - 1`：自动接着静态摆下一句（`S.endedAt` 防重入），
  不再先弹「本节点结束」；`next()` 在解释器已收摊时也走这条。
- 这一遍没出现的句子记进 `S.dead`（`S.seen` 记真执行过的；只看 `cache` 不行，跳转会清缓存），
  之后再点直接静态摆，不用每次从头快进再 miss。

验证：m3e36p0 从第 1 句一路到第 21 句（1 句真回放 + 20 句静态），跳 2/5/10/12/21
都是「点哪句摆哪句」（文本逐字比对 True）；m1e1p0 / m3e3p0 / m3e7p0 / m6e21p0 的
跳句、页尾、结束占位块回归全过。A/B 旧 driver：m1e7p0 的过冲是旧版就有的，
m3e3p0 旧版第 1 句点「下一句」直接 end，新版 1→2→3。

顺带修 `rpgcg/simulate.py::_describe_condition`：开关是 `params[2] === 0` 才是 ON
（以前直接印 0/1，面板上「为 1」其实是关）；变量的比较符在 `params[4]`
（以前拿 `params[2]` 当比较符，`变量 1 >= 50` 显示成 `== 50`）。改完重解析，
除 60 个节点的分支标签外逐字段一致；`node_sig` 不含标签，270 个快照照用。

> **代价**：静态摆只显示文本，不走那一支的演出（立绘/图片/音乐）。要真播得按
> 分支条件把变量摆成 `变量 N = M` 再跑——标签是给人看的，不能反过来当条件用
> （「开关 50 为 OFF」这种标签还带取反），要做就得让 graph 把原始 `111` 参数塞进 bundle。

### 2.42 干净测试版：文本 / 图片 / 音频中性化

先完整复制游戏目录，从项目根目录运行 `tools/clean_game.py`：

    python tools/clean_game.py <原游戏目录> <副本目录>

做四件事：图片改名 `p001…` 并生成「纯色底 + 居中编号」占位图（同尺寸）；
音频改名 `b/s/g/m001…`（SE 换成 0.25 s 静音 OGG，BGM/BGS/ME 只改名）；
data/*.json 与 plugins.js 里的引用按映射全量替换；可见文本等长替换成假名
（保 `\c[18] \V[2]` 这类转义、全角/半角/数字类别不变，所以换行位置不变）。
映射表落在 `<副本>_clean_map.json`。

踩到的坑（每一个都会让游戏**卡死在标题画面**，`Graphics.frameCount` 停在 2）：

1. **`{name, volume, pitch, pan}` 里的 name 是资源名**，不能当文本换——换了之后
   `System.titleBgm` 找不到文件，主循环直接停住。文本遍历要跳过这类对象。
2. **引用不只在 231/241/250 里**：`Map*.json` 顶层的 `bgm/bgs`、
   `System.json` 的 `titleBgm/battleBgm/victoryMe/...` 都是同一个名字，按 code 改必漏。
   改成「所有字符串精确等于旧名就换」。
3. **名字可能带子目录**（`追加/xxx`、`退避/xxx`、`タッチイベント用/xxx`、`ヒント用/xxx`）：
   映射键要用**相对路径去扩展名**，只用 `stem` 会漏掉带目录的引用。
4. **`.stage/states.jsonl` 里也存着媒体名**（`$gameScreen` 的 `pictures[]._name`、
   `au.bgm/bgs`）：只改 data 不改快照，回放恢复快照时会去加载已经不存在的旧图名 →
   「Failed to load audio/bgs/xxx.ogg」错误页。
5. **文本还有两处漏网**：`408`（108 注释的续行）和 `System.json` 的
   `switches/variables` 名字（调试菜单/节点标题会显示）。

曾用 MV 和 MZ 的测试副本验证导入、进图、对话与图片回放。`node_sig` 不含文本，已有快照可以复用。

> 注意 SE 是静音，所以音效/语音都没了；BGM/BGS/ME 保留（只改名）。
> 想留音效就把 `clean_audio` 里的 `silence=True` 关掉，只改名。


---

## 3. 缓存与版本

三个版本号，改错地方就会拿到旧数据：

| 常量 | 位置 | 什么时候加 1 |
|---|---|---|
| `BUNDLE_VERSION` | `stage/server.py` | 改了构图/分层/边，`bundle.json` 里的图就不对了；每句多带字段（如 `cmd/dp`）也要加 |
| `STATE_VERSION` | `stage/server.py` | 改了快照字段或含义（比如加 `au`、拆 in/out） |
| `node_sig`（自动） | `stage/server.py::node_sig` | 单个节点的 `map/event/page/needs/lineCount` 变了就自动变 |

当前：`BUNDLE_VERSION = 8`（内容重复节点合并 hidden/rep/group、虚拟起点 `__start__`、
落点字段）、`STATE_VERSION = 10`（布局改成以主父为轴的树、入口边也当父、`source.pre` 前置指令、
跨地图落点用父页 201 的目标格、落点按「可通行 + 无人 + 相邻可穿过」挑、朝向按 201/事件朝向记录）。
加 `cmd` 之类的**显示用字段不会动 `node_sig`**，所以已生成的 `states.jsonl` 仍然有效，
只重新解析图（几秒），不用重跑整局；但 `turns_on` 进了 `node_sig`，开关解析一改，
相关节点的指纹就会变、自动重跑。

`states_load()` 同时看 `v` 和 `sig`：版本不符整条丢弃，指纹不符只丢那一个节点。
所以**改一个节点不用把整局重跑**——但老行没有 `sig` 字段时会被当作可用（历史兼容）。

| `STATE_VERSION` | 含义 |
|---|---|
| 6 | `in` 改成「父节点出口原样继承」+ 落点按节点算 |
| 7 | 布局树化（主父为轴）、入口边也当父、`source.pre` |
| 8 | 落点按「可通行 + 无角色」挑、朝向记录 |
| 9 | 候选点加「能走到事件格」（后来的 BFS 版） |
| 10 | 改成「相邻 + 单步可穿过」、上层图块（屋顶）排除、兜底不再塞回事件格 |

`<www>/.stage/view.json` 不是版本化的状态，只是一份 `{x,y,k}`，删掉会回到「适应窗口」。

---

## 4. 流水线

```
解析                                  运行时
──────────────────────────────       ─────────────────────────────
data/*.json                           拖游戏进来
   ↓ rpgcg（解析 + 模拟）                ↓ /api/open
graph.py  节点 + 边 + 坐标            build_graph()（有缓存就用缓存）
   ↓                                   ↓
out/data/graph.json  （调试用）       #gplayer 后台生成 in/out → states.jsonl
                                       #player  预览（恢复 in 真跑）
```

打包（**顺序不能反**，网页和 driver 都塞在服务端 exe 里）：

```
python pack_server.py     # 仓库根：→ desktop/resources/server/stage-server.exe（20 MB）
cd desktop
node pack.js              # → desktop/dist/剧情节点图-win32-x64/（378 MB）
```

部署时将整个 `desktop/dist/剧情节点图-win32-x64/` 目录复制到目标位置。

### 打包补充

- 断网时 `@electron/packager` 会去 CDN 拉 electron 并超时。
  用本地缓存包：
  ```powershell
  $env:STAGE_ELECTRON_ZIP_DIR="C:\path\to\electron-cache"
  node pack.js
  ```
  （zip 可以从 `%LOCALAPPDATA%\electron\Cache\<hash>\` 里复制）
- 环境里带 `ELECTRON_RUN_AS_NODE=1` 会让 exe 退化成 node、秒退。

---

## 5. 排障

| 现象 | 先看哪 |
|---|---|
| 某些节点生成不出来 | `<游戏>\www\.stage\gen.log`（`{id, why, trace}`） |
| 界面里「引擎报错 N」 | `<游戏>\www\.stage\engine.log`（去重计数，最多滚到 2 MB） |
| 客户端起不来/白屏 | `%TEMP%\stage-electron.log` |
| 生成卡住 | `/api/pending` 看 done/total；`trace` 里 `unitStart:` `unit:` `snapTo:` 能定位阶段 |

常用接口：

```
GET  /api/state          {hasGame, gameId, root, www, nodes, edges, staged…}
GET  /api/pending        {total, done, pending[], hasBase}
GET  /api/node/<id>      节点 + 入口快照（预览用）
GET  /api/gen/<id>       节点 + 父节点出口快照（生成用）
POST /api/state          {id, state:{in, out}}
POST /api/open           {path}         解析游戏、写 www\.stage
POST /api/close          {}             清空当前游戏，回到首页
POST /api/unstage        {}             删掉 www\.stage
GET  /api/view           {view:{x,y,k}|null}   视图（缩放/平移），存在 <www>\.stage\view.json
POST /api/view           {view:{x,y,k}}
POST /api/log /api/englog 写上面两个日志
```

超时：前台 12 → 25 s 看门狗（单节点失败只跳过，不停队列）；
生成端整页跑 90 s 上限、卡住判定 `stall > 120 帧 且 > 2.5 s`。

### 开发期自检记录

以下是开发期间使用的本地 `dev/` 脚本记录。公开检出的版本可用 `python -m stage shot` 验证单个节点，命令见 [stage 说明](src/stage/README.md)。

| 脚本 | 干什么 |
|---|---|
| `t_sweep.py [每节点跳几次] [节点过滤]` | **全节点自检**：逐节点进图 → 跳「最后/中间/前段」几句 → 连点三次下一句，核对落点、`ff` 是否关掉、显示文字是否就是那一句。分支没走到的句子算 `miss`（不算失败） |
| `t_seq.py <节点...>` | 连续切节点，确认进图不超时（会抓出「上一个解释器没停」这类问题） |
| `t_walk.py walk\\|step\\|jump <节点> ...` | 单节点逐句跳 / 连点下一句 / 指定句号来回跳 |
| `t_shot.py <节点> <句> <png>` | 跳过去截图 + 记录每次 `startMessage` 的文本，肉眼核对 |
| `t_stuck.py <节点> <句...>` | dump `__STAGE` 全部关键字段（`waiting/loading/want/cur/waitMode/_textState`…），卡住时用 |
| `t_diag2.py <节点> <句>` | 逐帧事件流（101 执行 / add / clear / open / close / start / startPause），查「为什么这句不显示」 |
| `t_page.py` / `t_page2.py` / `t_ce2.py` | dump 事件页指令表 / 指令码直方图 / 公共事件指令表 |
| `t_npc7.py <节点> [端口]` | **NPC 消失回归**：进节点 → 跑到页尾 → 跳回第一句，dump 每个事件的 `pageIndex/_erased/characterName/sprite` + 三张截图（`npc_before/end/after.png`），并列出「刚进节点 vs 跳回」的差异 |
| `t_npc8.py` | 逐条点名：页尾那几条 `121` 执行时开关 1..10 与 ev2/ev3/ev94 的页、图、位置（查「NPC 是被哪条指令弄没的」） |
| `t_npc9.py [端口]` | 换节点来回（`m3e1p1` 跑完 → `m3e15p1` → 回 `m3e1p1`），确认走的是 `states.jsonl` 快照那条路也能把页/图摆对 |
| `t_gen.py [节点...]` | **批量生成状态**（平时是面板里自动跑的）：不给参数就补齐所有 pending，给了就只跑这些；父节点没生成会自动先补。直接打 `/api/gen` + `stageGenerate` + `POST /api/state` |
| `t_pos3.py <节点> [端口] [png]` | 打开节点后 dump 玩家格、镜头、最近事件，并截图（查「这一页到底在哪播」） |
| `t_pos19.py` | 验收：每个节点的 `in.p` 离 `anchor` 差几格，按 `land` 分类统计 |
| `t_ui2.py [端口]` | 前端自检：合并卡 ×N、下拉位置列表、选位置后点卡片播的是不是那一处、拖动节点 + 重新加载后位置是否保留 |
| `t_ui4.py [端口]` | 顶栏按钮 / 「关闭剧情图」回首页 / 缩放位置刷新后是否一致（这三件事的回归） |
| `t_ui5.py [端口]` | 首页「最近打开」有没有渲染、打开游戏是否报错（删按钮后 `#unstage` 空引用的回归） |
| `t_zoom.py [端口] [节点] [png] [缩放]` | 把某张卡滚到屏幕中央放大截图（看卡片/下拉的细节） |
| `t_timing2.py [端口]` | 量「点节点 → 第一句」的耗时（走面板 `__stageSelect`，逐节点打表） |
| `t_trace3.py [端口] [节点...]` | dump 带毫秒戳的 `trace()`（`enter/data/mapSetup/scene/paint/ready/line`），定位慢在哪一段 |
| `t_selectcost.py` | 面板 `select()` 的同步耗时（确认「慢」到底是不是面板渲染） |
| `t_verify_live.py` | 确认开发服务器提供的是最新 driver/app（`pickFree`、`it.update();`、`/api/view`…） |
| `t_probe.py` | 预览 iframe 有没有起来（`hasGo` / `map` / 遮罩文案），`-1` 类问题先用它 |
| `dev/t_evcheck.py` | 检查每个节点 in/out 的事件表条数是否等于该地图的事件数（冷启动踩坑的回归） |
| `dev/t_stale.py` | 检查「入口状态」是否还是父节点出口的原样（父链变了会露出来） |
| `dev/t_parent_diff.py` | 加穿透边前后，哪些节点的父变了（只重跑这些） |
| `dev/t_chain.py <节点>` | 沿「条件开关 ← 谁打开 ← 那页谁调用」往上爬，看真正的祖先是哪个有台词的节点 |
| `dev/t_silent.py` | 统计无台词页 / 它们打开的开关 / 各自解锁几个节点 |
| `dev/t_render_pos.py` | 按 `graph.json` 里已有的 `pos` 渲染整图（布局验收，不重算） |
| `dev/t_lay_focus2.py` | 放大某张卡附近并把每条紫线标上 `from→to`（确认「这条线连的到底是谁」） |
| `dev/t_wall.py <节点> [端口]` | 逐句检查角色是否站在不可通行格（穿墙/穿模排查） |
| `dev/t_scene_shot.py <节点> [端口] [步数]` | 逐句推进并截图（看角色和场景的相对位置） |

页面里 `window.__STAGE` 就是驱动的状态对象，随时可以直接读。

---

## 6. 已知限制

1. **分支页高亮**：面板列表包含所有分支，引擎按「自动选分支 0」走。
   点没走到的分支里的句子会报 `miss`（提示 + 停在最后一句），不会卡住。
   高亮跟着实际播放走（`cmd` 换算），但列表里那些句子永远不会变成当前句。
2. **正文中途跨图的页**：`201` 被吞掉，后续对白在原图上播，位置会不准。
3. **重新打开同一个节点**：页内检查点已清空，会从页首重放一次（快进，长页约 2–3 s）。
4. **引擎兼容性**：MV 和 MZ 均可导入、构图和预览。MZ 的启动时序、跨图切换和快照恢复适配见 §2.40。
   独立公共事件的 `map=0`，无法从地图进入，因此跳过快照生成。VX Ace、Wolf 和 RPG Maker XP 暂未支持。
5. 游戏装在 `C:\Program Files` 下时写 `.stage` 需要管理员权限。
6. 未签名 exe，首次运行可能弹 SmartScreen。

## 7. 提交规范

提交标题采用 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/v1.0.0/) 格式。

```text
<类型>(<范围>): <简短说明>
```

- 类型使用小写英文。常用类型有 `feat`（新增功能）、`fix`（修复问题）、`docs`（文档）、`refactor`（重构）、`test`（测试）和 `chore`（项目维护）。依赖与打包相关变更可用 `build`。
- 范围可省略。需要标出主要模块时使用 `web`、`desktop`、`server`、`graph` 或 `replay`。标题可用中文，写清本次改动带来的变化。
- 每次提交围绕一个目的。功能及其对应的文档、测试可以一起提交，独立的修复或维护分开提交。
- 需要说明背景、验证结果或升级方法时，在标题后空一行写正文。破坏兼容性的改动在冒号前加 `!`，并在正文说明如何迁移。

```text
feat(web): 支持选择文件夹和输入路径添加游戏
fix(replay): 修复切换地图后预览卡住的问题
docs: 补充浏览器版启动说明
```
