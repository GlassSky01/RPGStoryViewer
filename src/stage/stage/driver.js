/*
 * 注入到游戏页里的驱动。
 *
 * 两种回放模式：
 *   event —— 从节点在事件页里的起始指令开始，**真的跑事件指令**
 *            （205 移动路线、213 气泡、230 等待、221/222 淡入淡出都会执行），
 *            对话结束靠玩家点击推进，和实际游玩一致。
 *   state —— 指令下标不可用时（内容来自内联的公共事件）退化成「逐句摆状态」。
 *
 * 窗口、字体、地图瓦片、图片缩放全由引擎自己渲染。
 */

(function () {
  var S = (window.__STAGE = {
    node: null,
    lines: [],
    mode: 'event',
    line: 0,
    msgCount: 0,
    target: 0,
    ff: false,
    done: false,
    playing: false,
    autoOnReady: false, // 读取节点、切换地图期间仍可切换播放/停止
    paused: false,
    timer: null,
    error: null,
    trace: [],
    suppress: false,
    cache: [],          // 节点内每读一句存一份内存快照（往回翻用）
    // ---- 句子 ↔ 指令
    // lines 是静态表（条件分支里没走到的句子也在里面），引擎实际跑的是指令表；
    // 所以「跳到第几句」必须换算成「跳到哪条指令」，不能拿句子序号当消息序号。
    pos: null,          // 每句在指令表里的位置 {c: 下标, d: 公共事件深度}
    posNode: null,      // pos 是按哪个节点算的
    cur: null,          // 最近一条真正执行过的 101 的位置
    want: null,         // 正在快进去的目标位置；没到就一直 ff
    wantLine: null,     // 这次要跳到第几句（到了用它定位高亮，别靠 (d,cmd) 反查）
    forceLine: null,    // 到站那一条执行完，高亮直接落在这句上
    staticLine: null,   // 正停在「引擎走不到、静态摆出来」的那一句
    dead: {},           // 这个节点里已经证明引擎走不到的句子（下次直接静态摆）
    seen: {},           // 这个节点里引擎真正执行过的句子（判断哪些是走不到的）
    endedAt: null,      // 页跑完时停在的那一句（防止「页尾→静态下一句」反复触发）
    step: false,        // 「下一句」模式：跑到下一条 101 就停
    unit: null,         // 当前节点的指令表 {id, list, ce}
    waiting: false,     // 正在摆状态/重放，第一条对话还没出来（先别报 ready）
    loading: false,     // stageGo 还在进地图，这时候的跳转先排队
    pendingJump: null,  // 进图完成前点的句子
    missCount: 0,       // 目标句没走到（在没选的分支里）的次数，测试/排障用
    // ---- 事件内重放（prefix = 从事件页第 0 条跑到节点起点）
    phase: 'idle',      // idle | prefix | node | legacy
    active: null,       // 当前由我们驱动的解释器
    startCmd: 0,
    prefixSteps: 0,
    prefixStart: 0,
    pickChoice: 0,
  });

  var SHOT = /[?&]shot=1/.test(location.search);

  // ---------------------------------------------------------------- 错误采集
  // 生成时是真引擎在跑，作者数据里的缺图、缺插件、坏指令都会往控制台喷。
  // 页面看不到控制台，所以这里挂一层兜底，把错误攒起来让外面取走落盘。

  var ERRS = [];

  function captureErr(where, msg) {
    var s = String(msg == null ? '' : msg).replace(/\s+/g, ' ').slice(0, 300);
    if (!s) return;
    if (ERRS.length > 300) ERRS.shift();
    if (ERRS.length && ERRS[ERRS.length - 1].where === where && ERRS[ERRS.length - 1].msg === s) {
      ERRS[ERRS.length - 1].n = (ERRS[ERRS.length - 1].n || 1) + 1;
      return;
    }
    ERRS.push({ at: Date.now(), where: where, msg: s });
  }

  function hookErrors() {
    try {
      window.addEventListener(
        'error',
        function (e) {
          if (!e) return;
          var src = '';
          try {
            if (e.filename) src = ' @' + String(e.filename).replace(location.origin, '') + ':' + (e.lineno || 0);
          } catch (x) {}
          var t = e.target;
          if (t && t !== window && (t.src || t.href)) {
            captureErr('resource', (t.tagName || '?') + ' ' + String(t.src || t.href).replace(location.origin, ''));
            return;
          }
          captureErr('error', (e.message || 'error') + src);
        },
        true
      );
      window.addEventListener('unhandledrejection', function (e) {
        var r = e && e.reason;
        captureErr('reject', (r && (r.stack || r.message)) || r || 'reject');
      });
      var ce = console.error;
      console.error = function () {
        try {
          captureErr('console', Array.prototype.map.call(arguments, function (a) {
            return a && a.stack ? a.stack : a;
          }).join(' '));
        } catch (x) {}
        return ce.apply(console, arguments);
      };
      var cw = console.warn;
      console.warn = function () {
        try { captureErr('warn', Array.prototype.join.call(arguments, ' ')); } catch (x) {}
        return cw.apply(console, arguments);
      };
    } catch (e) {}
  }

  window.stageErrors = function () {
    var out = ERRS;
    ERRS = [];
    return out;
  };

  hookErrors();

  function trace(x) {
    // 带上相对启动的毫秒数，排障/测耗时用（不影响逻辑）
    var t = S.traceBase || (S.traceBase = (window.performance && performance.now) ? performance.now() : Date.now());
    var now = (window.performance && performance.now) ? performance.now() : Date.now();
    if (S.trace.length >= 40) S.trace.shift();
    S.trace.push(Math.round(now - t) + 'ms ' + x);
  }

  // ---------------------------------------------------------------- 通信

  function notify(kind, line) {
    if (S.playlist && kind === 'line') S.nextAt = previewNow() + 2200;
    if (S.playlist && S.playing && (kind === 'end' || kind === 'error')) play(false);
    trace('notify:' + kind + (line === undefined ? '' : '@' + line));
    // line 可以显式给：报 end 的时候界面要停在「本节点结束」那个占位块上
    // （它的下标是 lines.length，比最后一句大 1）
    var ln = line === undefined || line === null ? S.line : line;
    try {
      var el = document.getElementById('stage-status');
      if (el) {
        el.textContent =
          'stage|' + (kind || '') + '|' + (S.node ? S.node.id : '-') + '|' + ln + '|' +
          (S.error || '') + '|sys=' + (window.$gameSystem ? 1 : 0) + '|msg=' + (window.$gameMessage ? 1 : 0) +
          '|T=' + S.trace.join(',');
      }
    } catch (e) {}
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage(
      {
        type: 'stage',
        kind: kind || 'update',
        requestId: S.requestId,
        node: S.node ? S.node.id : null,
        line: ln,
        total: S.lines.length,
        error: S.error,
        missingPictures: kind === 'ready' && S.node ? S.node.missingPictures : undefined,
        title: S.node ? S.node.title : '',
        playing: S.playing,
        // 这一句是不是「引擎走不到、按剧本静态摆出来」的
        static: S.staticLine !== null && S.staticLine !== undefined,
        fallback: S.fallback,
      },
      '*'
    );
  }

  function waitFor(cond, cb, ms, onFail) {
    var t0 = previewNow();
    var id = setInterval(function () {
      if (S.paused) return;
      var ok = false;
      try {
        ok = cond();
      } catch (e) {}
      if (ok) {
        clearInterval(id);
        cb();
      } else if (previewNow() - t0 > (ms || 20000)) {
        clearInterval(id);
        S.error = 'timeout';
        notify('error');
        // 超时必须通知调用方，否则整条生成链会无声挂住，外面只看得到一个不动的进度条
        if (onFail) {
          try {
            onFail();
          } catch (e) {}
        }
      }
    }, 20);
  }

  // ---------------------------------------------------------------- 启动补丁

  function patchBoot() {
    trace('patch');

    // 纯装饰的启动画面插件会把 Scene_Boot.start 整个换掉，导致 setupNewGame 不执行
    try {
      if (window.$plugins && $plugins.length) {
        var before = $plugins.length;
        window.$plugins = $plugins.filter(function (p) {
          return !/MadeWithMv/i.test(p.name || '');
        });
        if ($plugins.length !== before) trace('noSplashPlugin');
      }
    } catch (e) {}

    if (window.DataManager && typeof (window.SceneManager || {}).requestUpdate === 'function') {
      patchMVMapLoading();
    }

    if (window.Graphics) {
      Graphics._cssFontLoading = false;
      Graphics.isFontLoaded = function () {
        return true;
      };
      try {
        document.fonts.load('28px "GameFont"');
      } catch (e) {}
    }
    if (window.stageCharacters && window.ImageManager && ImageManager.loadCharacter) {
      var characters = new Set(window.stageCharacters.map(function (s) { return s.toLowerCase(); }));
      var warned = new Set();
      var loadCharacter = ImageManager.loadCharacter;
      ImageManager.loadCharacter = function (name) {
        if (!name || characters.has(String(name).toLowerCase())) {
          return loadCharacter.apply(this, arguments);
        }
        if (!warned.has(name)) {
          warned.add(name);
          window.parent.postMessage({ type: 'stage', kind: 'missingCharacter', name: name }, '*');
        }
        return loadCharacter.call(this, '');
      };
    }
    if (window.ImageManager && ImageManager.loadPicture) {
      var alias = window.stageLoadAlias;
      if (alias && !ImageManager[alias]) {
        ImageManager[alias] = function () { return this.loadPicture.apply(this, arguments); };
      }
      var loadPicture = ImageManager.loadPicture;
      ImageManager.loadPicture = function (name) {
        var missing = S.node && S.node.missingPictures;
        if (missing && $gameMap && $gameMap.mapId() === 0 && missing.indexOf(name) >= 0) {
          return loadPicture.call(this, '');
        }
        return loadPicture.apply(this, arguments);
      };
    }

    // autorun / 并行事件会抢 $gameMap._interpreter（它们的头一条往往是 211 隐藏玩家），
    // 这里只禁执行逻辑，事件图像照常。
    if (window.Game_Event) {
      Game_Event.prototype.start = function () {};
      Game_Event.prototype.updateParallel = function () {};
      Game_Event.prototype.checkEventTriggerTouch = function () {};
      trace('muteEvents');

      // 换地图的几帧里，「$gameMap 还是旧地图、$dataMap 已经是新地图」同时成立，
      // 旧地图的事件对象会去新地图的 events[同 id] 取数据 —— 那格常常是 null，
      // findProperPageIndex 直接抛 TypeError，引擎跳进错误画面，整局作废。
      // 给一个空事件兜底，让这几十毫秒的窗口无害通过。
      if (Game_Event.prototype.event) {
        var origEvent = Game_Event.prototype.event;
        Game_Event.prototype.event = function () {
          var e = null;
          try {
            e = origEvent.call(this);
          } catch (x) {
            e = null;
          }
          if (e && e.pages) return e;
          if (!this._stageEmptyEvent) {
            this._stageEmptyEvent = { id: 0, name: '', x: 0, y: 0, note: '', pages: [] };
          }
          return this._stageEmptyEvent;
        };
      }
      if (Game_Event.prototype.findProperPageIndex) {
        var origPageIdx = Game_Event.prototype.findProperPageIndex;
        Game_Event.prototype.findProperPageIndex = function () {
          try {
            if (!this.event().pages) return -1;
          } catch (x) {
            return -1;
          }
          return origPageIdx.apply(this, arguments);
        };
      }
      trace('patchGameEvent');
    }

    // 空地图只运行预览指定的公共事件，禁止自动执行和并行公共事件抢占。
    if (window.Game_Map && Game_Map.prototype.setupStartingEvent) {
      var setupStartingEvent = Game_Map.prototype.setupStartingEvent;
      Game_Map.prototype.setupStartingEvent = function () {
        return this.mapId() !== 0 && setupStartingEvent.apply(this, arguments);
      };
    }
    if (window.Game_CommonEvent && Game_CommonEvent.prototype.update) {
      var updateCommonEvent = Game_CommonEvent.prototype.update;
      Game_CommonEvent.prototype.update = function () {
        if ($gameMap.mapId() !== 0) updateCommonEvent.apply(this, arguments);
      };
    }

    if (window.Scene_Map) {
      Scene_Map.prototype.updateDestination = function () {};
      if (typeof (window.SceneManager || {}).requestUpdate === 'function') {
        var terminateMap = Scene_Map.prototype.terminate;
        Scene_Map.prototype.terminate = function () {
          // 超时或切换目标时，当前地图可能还没创建图层和地图名窗口。
          if (!this._spriteset || !this._mapNameWindow) return Scene_Base.prototype.terminate.call(this);
          return terminateMap.apply(this, arguments);
        };
      }
    }
    if (window.Game_Player) {
      Game_Player.prototype.moveByInput = function () {};
      // 只在临时地图上隐藏玩家，不把隐藏标志带进原剧情的目标地图。
      var playerTransparent = Game_Player.prototype.isTransparent;
      Game_Player.prototype.isTransparent = function () {
        return (window.$gameMap && $gameMap.mapId() === 0) || playerTransparent.call(this);
      };
    }

    // MZ 的 SceneManager.updateScene 只在 `window.top.document.hasFocus()` 为真时才
    // 调 scene.update()。预览是放在 iframe 里的，宿主窗口一没焦点（或者 CDP 的无头
    // 环境）整个地图就停更：进图了、解释器也在，但永远不前进一格、第一句永远不出现。
    // 我们要的是「脚本照跑」，所以直接告诉引擎「一直有焦点」。
    if (window.SceneManager && typeof SceneManager.isGameActive === 'function') {
      SceneManager.isGameActive = function () {
        return true;
      };
      trace('alwaysActive');
    }
    // 回放期间不许引擎自己压场景：MZ 的「名字输入」(303) 会 push 一个 Scene_Name，
    // 把我们的 Scene_Map 顶掉（实测：第二次跨图时 _nextScene 还挂着 Scene_Name，
    // 地图换不过去一直超时）。
    // 恢复快照时我们会把事件的 _moveRoute 清空（不让旧路线继续走），但 MZ 的
    // Game_Event.updateStop → updateSelfMovement → moveTypeCustom → updateRoutineMove
    // 不会再查一次非空，直接 `_moveRoute.list` 上炸（MV 里有 isMoveRouteForcing 挡着）。
    // 这里补一道非空保护，两个引擎都受益。
    if (window.Game_Character && typeof Game_Character.prototype.updateRoutineMove === 'function') {
      var origUrm = Game_Character.prototype.updateRoutineMove;
      Game_Character.prototype.updateRoutineMove = function () {
        if (!this._moveRoute) return;
        return origUrm.apply(this, arguments);
      };
    }
    // MZ 的窗口颜色是拿 Window 位图像素算的（ColorManager.textColor →
    // `_windowskin.getPixel`）。正常由 Scene_Boot.loadSystemImages() 加载，但窗口可能
    // 在那之前就被创建（我们抢跑 setupNewGame、或换场景的时序），于是每次建窗口都抛
    // `Cannot read properties of undefined (reading 'getPixel')` —— Scene_Map 永远
    // isReady=false，预览直接卡死。这里兜住：缺了就现补，补不上返回白色，绝不打断引擎。
    if (window.ColorManager && typeof ColorManager.textColor === 'function') {
      var origTextColor = ColorManager.textColor;
      ColorManager.textColor = function (n) {
        if (!this._windowskin) {
          try {
            this.loadWindowskin();
            trace('windowskin(lazy)');
          } catch (e) {}
        }
        try {
          return origTextColor.call(this, n);
        } catch (e) {
          return '#ffffff';
        }
      };
    }
    if (window.SceneManager && typeof SceneManager.push === 'function') {
      var origPush = SceneManager.push;
      SceneManager.push = function (cls) {
        if (S.active || S.busy || S.loading) {
          trace('skipPush');
          return;
        }
        return origPush.apply(this, arguments);
      };
      // 303（名字输入）是 push(Scene_Name) + prepareNextScene(参数)：push 被我们挡掉
      // 之后 `_nextScene` 是 null，prepareNextScene 里 `this._nextScene.prepare(...)`
      // 会抛 TypeError，把解释器链打断。没有 nextScene 就没什么可准备的。
      if (typeof SceneManager.prepareNextScene === 'function') {
        var origPrep = SceneManager.prepareNextScene;
        SceneManager.prepareNextScene = function () {
          if (!SceneManager._nextScene) {
            trace('skipPrepare');
            return;
          }
          return origPrep.apply(this, arguments);
        };
      }
    }

    // MV 在 driver 之后加载插件。等插件注册完再一起替换标题方法，避免
    // WindowChange 等插件在空标题场景上调用 centerSprite(undefined)。
    function blankTitle() {
      if (!window.Scene_Title) return;
      Scene_Title.prototype.create = function () {
        Scene_Base.prototype.create.call(this);
      };
      Scene_Title.prototype.start = function () {
        Scene_Base.prototype.start.call(this);
      };
      Scene_Title.prototype.update = function () {
        Scene_Base.prototype.update.call(this);
      };
      // isBusy 会去问 this._commandWindow.isClosing()，窗口被掏空了会炸
      Scene_Title.prototype.isBusy = function () {
        return Scene_Base.prototype.isBusy.call(this);
      };
      trace('blankTitle');
    }
    if (typeof (window.SceneManager || {}).requestUpdate === 'function' && document.readyState !== 'complete') {
      window.addEventListener('load', blankTitle, { once: true });
    } else {
      blankTitle();
    }

    // ---- 把事件页里的指令「真的跑起来」时用到的两个钩子 -------------------
    if (window.Window_Message) {
      var origStart = Window_Message.prototype.startMessage;
      Window_Message.prototype.startMessage = function () {
        origStart.call(this);
        this.pause = false;
        if (!S.node) return;
        S.msgCount++;

        // 快进时中间的对白直接跳过，不等它开窗关窗。定时机里必须重新看 S.ff：
        // 目标句可能已经在这一帧里到了，那时候上一条留下的定时器
        // 会把刚排队好的目标句一起清掉（表现就是「跳过去少几句」）。
        if (S.ff) {
          setTimeout(function () {
            try {
              if (S.ff) hardClearMessage(true);
            } catch (e) {}
          }, 10);
        }
      };

      var origTrig = Window_Message.prototype.isTriggered;
      Window_Message.prototype.isTriggered = function () {
        if (S.ff) return true;
        return origTrig.call(this);
      };

      // 静态预览的解释器只有一句。让引擎先处理打字加速和分页，
      // 仅在用户确认了最后一页时接上下一句。
      var origInput = Window_Message.prototype.updateInput;
      Window_Message.prototype.updateInput = function () {
        var atEnd = this.pause && !this._textState && S.staticLine != null &&
          S.node && !S.loading && !S.genMode && !S.ff && !S.paused;
        var handled = origInput.call(this);
        if (atEnd && !this.pause && !$gameMessage.isBusy()) next();
        return handled;
      };
    }

    patchInterpreter();
  }

  function patchMVMapLoading() {
    var loadDataFile = DataManager.loadDataFile;
    var isMapLoaded = DataManager.isMapLoaded;
    var makeEmptyMap = DataManager.makeEmptyMap;
    var latestRequest = 0;
    var mapLoading = false;
    DataManager.loadDataFile = function (name, src) {
      if (name !== '$dataMap') return loadDataFile.apply(this, arguments);
      // 旧场景仍可能读取 $dataMap。保留旧对象，但新场景必须等本次请求成功。
      var request = ++latestRequest;
      mapLoading = true;
      var url = 'data/' + src;
      var retry = this._mapLoader;
      var xhr = new XMLHttpRequest();
      var failed = function () {
        if (request !== latestRequest) return;
        if (retry) retry();
        else DataManager._errorUrl = DataManager._errorUrl || url;
      };
      xhr.open('GET', url);
      xhr.overrideMimeType('application/json');
      xhr.onerror = failed;
      xhr.onload = function () {
        if (request !== latestRequest) return;
        if (xhr.status >= 400) return failed();
        window.$dataMap = JSON.parse(xhr.responseText);
        DataManager.onLoad(window.$dataMap);
        mapLoading = false;
      };
      xhr.send();
    };
    DataManager.isMapLoaded = function () {
      return isMapLoaded.apply(this, arguments) && !mapLoading;
    };
    DataManager.makeEmptyMap = function () {
      latestRequest++;
      mapLoading = false;
      return makeEmptyMap.apply(this, arguments);
    };
  }

  // ---------------------------------------------------------------- 事件内重放补丁
  // 「从事件页第 0 条真跑到节点起点」要在这些地方加速或跳过：
  //   101/401 对话       整段跳过，不生成窗口（command101 自己会越过 401，得手动挪下标）
  //   102 选项           按节点记录的分支自动选，交给 402 去跳其余分支
  //   230 等待 / 长等待   直接清零，淡入淡出这类短等待保留
  //   205/505 移动路线    每帧走一整格，让「往前走一步」一帧到位
  //   201 场所移动        保留原生传送等待，地图就绪后继续
  function finishScroll() {
    var map = $gameMap;
    if (!map.isScrolling()) return;
    var step = map.scrollDistance();
    if (!(step > 0) || !isFinite(step) || !isFinite(map._scrollRest)) return;
    // 引擎每帧走一整步，包括最后一帧。doScroll 处理地图边界和循环。
    var distance = Math.ceil(map._scrollRest / step) * step;
    if (map.isLoopHorizontal() && map._scrollDirection === 4 && distance > map.width()) {
      // 循环向左的原生方法只补一次地图宽度。分开整圈，避免大距离得到负坐标。
      var loops = Math.floor(distance / map.width());
      if (map._parallaxLoopX) map._parallaxX -= loops * map.width();
      distance %= map.width();
    } else if (map.isLoopVertical() && map._scrollDirection === 8 && distance > map.height()) {
      var loops = Math.floor(distance / map.height());
      if (map._parallaxLoopY) map._parallaxY -= loops * map.height();
      distance %= map.height();
    }
    map.doScroll(map._scrollDirection, distance);
    map._scrollRest = 0;
  }

  function finishPictureMove(picture) {
    if (!picture || !(picture._duration > 0)) return;
    picture._x = picture._targetX;
    picture._y = picture._targetY;
    picture._scaleX = picture._targetScaleX;
    picture._scaleY = picture._targetScaleY;
    picture._opacity = picture._targetOpacity;
    picture._duration = 0;
  }

  function finishPictureTone(picture) {
    if (!picture || !(picture._toneDuration > 0)) return;
    picture._tone = picture._toneTarget.slice();
    picture._toneDuration = 0;
  }

  function settleGenerationVisuals() {
    finishScroll();
    $gameScreen._pictures.forEach(function (picture) {
      finishPictureMove(picture);
      finishPictureTone(picture);
    });
  }

  function patchInterpreter() {
    if (!window.Game_Interpreter) return;

    if (Game_Interpreter.prototype.clear) {
      var origClear = Game_Interpreter.prototype.clear;
      Game_Interpreter.prototype.clear = function () {
        if (this === S.active) trace('itClear@' + this._index);
        return origClear.apply(this, arguments);
      };
    }
    if (window.Game_Map && Game_Map.prototype.setup) {
      var origMapSetup = Game_Map.prototype.setup;
      Game_Map.prototype.setup = function () {
        trace('mapSetup:' + arguments[0]);
        return origMapSetup.apply(this, arguments);
      };
    }

    // 101 可能吸收后面的 102。等原生指令和插件完成选项设置后再接管跳转。
    // 按目标对白在当前解释器中的位置选路，同名选项也能区分。
    function commonChoice(it, index) {
      var target = S.want && S.want.key || S.enterKey;
      if (!target) return 0;
      var stop = Number(String(target).split('.')[depthOf(it)]);
      var choice = 0, indent = it._list[index].indent;
      for (var j = index + 1; j < stop && j < it._list.length; j++) {
        var cmd = it._list[j];
        if (cmd.indent !== indent) continue;
        if (cmd.code === 404) return 0;
        if (cmd.code === 402) choice = cmd.parameters[0];
        if (cmd.code === 403) choice = -2;
      }
      return choice;
    }

    function bindChoice(it) {
      if (!$gameMessage.isChoice()) return;
      if (S.node.source.commonId && !S.ff) S.hadChoice = true;
      var cmd = it._list[it._index - 1];
      if (!cmd || cmd.code !== 102) return;
      if (!cmd.stageChoice && S.node.source.commonId && S.ff && !S.step) {
        it._branch[cmd.indent || 0] = commonChoice(it, it._index - 1);
        hardClearMessage(true);
        return;
      }
      if (S.step || cmd.stageChoice) {
        S.ff = false;
        S.step = false;
        if (S.playing && !S.playlist) play(false);
      }
      if (!cmd.stageChoice || it !== S.active) return;
      var node = S.node, tok = S.tok, original = $gameMessage._choiceCallback;
      var indent = it._indent;
      $gameMessage.setChoiceCallback(function (index) {
        if (S.node !== node || S.tok !== tok) return;
        if (original) original.call(this, index);
        var selected = it._branch[indent];
        var target = node.source.choice.targets[selected == null ? index : selected];
        if (target) {
          S.liveChoice = { parent: node.id, target: target, state: snap() };
          it._index = it._list.length;
        }
        if (target) window.parent.postMessage({
          type: 'stage', kind: 'choice', node: node.id, target: target, requestId: S.requestId
        }, '*');
      });
    }

    // 用调用点区分同一公共事件的多次执行，根页直接运行 117 时补上第 0 条。
    function commandKey(it) {
      var path = S.unit && S.unit.ce ? [0] : [];
      for (var parent = S.active; parent && parent !== it; parent = parent._childInterpreter) {
        path.push(parent._index - 1);
      }
      path.push(it._index);
      return path.join('.');
    }

    // 生成时第一次按默认路径走。循环再次到达同一选项时，优先走直接
    // 执行「跳出循环」的分支，不能把内层条件或嵌套选项的退出当成必然退出。
    function generationChoice(it, cmd) {
      var key = commandKey(it);
      // “继续”有时会再次调用尚未返回的上层公共事件。生成器可走作者
      // 指定的取消选项，避免重复进入同一段。正常预览仍由玩家选择。
      var cancel = cmd.parameters[1];
      if (cancel > 0 && cancel < cmd.parameters[0].length) {
        var first = false;
        for (var j = it._index + 1; j < it._list.length; j++) {
          var branch = it._list[j];
          if (branch.indent === cmd.indent) {
            if (branch.code !== 402 || branch.parameters[0] !== 0) break;
            first = true;
          } else if (first && branch.indent === cmd.indent + 1 && branch.code === 117) {
            var called = $dataCommonEvents[branch.parameters[0]];
            for (var parent = S.active; called && parent; parent = parent._childInterpreter) {
              if (parent._list === called.list) {
                trace('recursiveChoice:' + key + ':' + cancel);
                return cancel;
              }
            }
          }
        }
      }
      if (S.genChoices.has(key)) {
        var choice = null;
        var switches = new Map();
        for (var i = it._index + 1; i < it._list.length; i++) {
          var next = it._list[i];
          if (next.indent === cmd.indent) {
            if (next.code === 404) {
              // 有些循环在选项结束后统一检查退出开关：404 → 111 → 113。
              var test = it._list[i + 1], exit = it._list[i + 2];
              if (test && test.code === 111 && test.indent === cmd.indent &&
                  test.parameters[0] === 0 && exit && exit.code === 113 &&
                  exit.indent === cmd.indent + 1) {
                var flag = test.parameters[1];
                for (var entry of switches) {
                  if (entry[1].get(flag) === test.parameters[2]) return entry[0];
                }
              }
              break;
            }
            choice = next.code === 402 ? next.parameters[0] : null;
          } else if (choice !== null && next.indent === cmd.indent + 1) {
            if (next.code === 113) {
              trace('loopExit:' + key + ':' + choice);
              return choice;
            }
            if (next.code === 121 && next.parameters[0] === next.parameters[1]) {
              if (!switches.has(choice)) switches.set(choice, new Map());
              switches.get(choice).set(next.parameters[0], next.parameters[2]);
            }
          }
        }
      }
      S.genChoices.add(key);
      return S.pickChoice || 0;
    }

    var origExec = Game_Interpreter.prototype.executeCommand;
    function executeNode(it, cmd) {
      if (!cmd || S.phase !== 'node' || !S.node.source.commonId || S.genMode) return origExec.call(it);
      var index = it._index, code = cmd.code, params = cmd.parameters || [];
      // 空地图只有玩家，没有原地图的事件。不要给不存在的角色安排异步动作。
      var target = code === 203 || code === 205 || code === 212 || code === 213;
      try {
        if (!target || it.character(params[0])) return origExec.call(it);
        trace('noCharacter:' + code + '@' + index);
      } catch (err) {
        captureErr('warn', 'common ' + code + '@' + index + ': ' + err);
        // 脚本和插件可能依赖调用地图。只跳过失败的整条语句，保留后续对白。
        if (!target && [122, 201, 204, 214, 285, 355, 356, 357].indexOf(code) < 0) {
          fallbackCommon(code + '@' + index);
          return false;
        }
        it._waitMode = '';
        it._waitCount = 0;
      }
      it._index = index + 1;
      var tail = { 355: 655, 357: 657, 205: 505 }[code];
      while (tail && it._list[it._index] && it._list[it._index].code === tail) it._index++;
      return true;
    }
    Game_Interpreter.prototype.executeCommand = function () {
      // 117 调公共事件时，真正的指令跑在子解释器里；判定要顺着解释器栈找
      var inChain = false;
      var pn = S.genPre || S.active;
      var gd = 0;
      while (pn && gd++ < 20) {
        if (pn === this) {
          inChain = true;
          break;
        }
        pn = pn._childInterpreter;
      }
      if (!inChain) return origExec.call(this);

      if (S.genPre || S.phase === 'run') {
        // 生成：整页只是要「跑完得到出口状态」，对话不显示——直接跳过 101+401，
        // 省掉每个对话框开窗/关窗的时间（一页 87 句能省二十多秒）
        var cr = this._list[this._index];
        // 生成分支入口时只固定通向该选择的外层判断，普通播放仍由引擎决定。
        var guards = S.node.source.choice && S.node.source.choice.guards;
        if (this === S.active && !S.genPre && cr && cr.code === 111 &&
            guards && typeof guards[this._index] === 'boolean') {
          this._indent = cr.indent || 0;
          this._branch[this._indent] = guards[this._index];
          if (!this._branch[this._indent]) this.skipBranch();
          this._index++;
          return true;
        }
        if (!S.genPre && cr && cr.code === 101) {
          var kk = this._index + 1;
          while (kk < this._list.length && this._list[kk].code === 401) kk++;
          this._index = kk;
          return true;
        }
        if (!S.genPre && cr && cr.code === 102) {
          this._branch[cr.indent || 0] = generationChoice(this, cr);
          this._index++;
          return true;
        }
        if (!cr) return origExec.call(this);
        if (cr.code === 204) finishScroll();
        var result = origExec.call(this);
        if (cr.code === 204 && result) finishScroll();
        var params = cr.parameters;
        if (cr.code === 230 && S.phase === 'run' && this !== S.active) {
          // 深层公共事件的纯等待也要快进。保留一次让帧，不改变移动路线等等待模式。
          this._waitCount = Math.min(this._waitCount, 1);
        } else if (cr.code === 232 && params[11]) {
          finishPictureMove($gameScreen.picture(params[0]));
          this._waitCount = 0;
        } else if (cr.code === 234 && params[3]) {
          finishPictureTone($gameScreen.picture(params[0]));
          this._waitCount = 0;
        }
        return result;
      }

      if (S.phase !== 'prefix') {
        var c0 = this._list[this._index];
        if (c0 && c0.code === 111 && S.phase === 'node' && S.previewRules) {
          var address = commandKey(this);
          if (S.enterKey === address) {
            // 从判断指令开始恢复原速，保留条件块内首句之前的动作。
            S.enterKey = null;
            S.ff = false;
            unstickMessage();
          }
          var forced = S.previewRules[address];
          if (typeof forced === 'boolean') {
            this._indent = c0.indent || 0;
            this._branch[this._indent] = forced;
            if (!forced) this.skipBranch();
            this._index++;
            return true;
          }
        }
        if (c0 && c0.code === 102 && S.ff && !S.step && !c0.stageChoice) {
          this._branch[c0.indent || 0] = S.node.source.commonId ? commonChoice(this, this._index) : 0;
          this._index++;
          return true;
        }
        if (c0 && c0.code === 102) {
          var before = this._index;
          var result102 = executeNode(this, c0);
          if (before !== this._index) bindChoice(this);
          return result102;
        }
        if (c0 && c0.code === 101) {
          var dp0 = depthOf(this);
          var ci0 = this._index;
          // 到站要在「这条 101 执行之前」判：执行之后对话框才排队，
          // 那时关 ff 已经晚一步，快进定时器可能把这条也收掉。
          var key = commandKey(this);
          if (arrived(dp0, ci0, key)) {
            S.ff = false;
            // 到站的就是要找的第几句：记下来，afterLine 直接用它，不再按 (d,cmd) 反查
            if (S.wantLine !== null && S.wantLine !== undefined) {
              S.forceLine = S.wantLine;
            }
            S.want = null;
            S.wantLine = null;
            S.step = false;
            unstickMessage();
            trace('arrive@' + ci0);
          }
          // 每读到一句就在内存里留一份「这句还没显示」的世界，
          // 往回翻的时候直接摆回去，不用从页首重放
          if (!S.genMode) pushCheckpoint(this, dp0, ci0, key);
          var r0 = executeNode(this, c0);
          if (S.fallback) return false;
          // command101 在消息还没空出来时会「不推进下标」原地重试，
          // 只有下标真的变了才算这一句被执行过
          if (this._index !== ci0) {
            bindChoice(this);
            afterLine(dp0, ci0, key);
          }
          return r0;
        }
        return executeNode(this, c0);
      }
      if (this !== S.active) return origExec.call(this);

      if (this._index >= S.startCmd) {
        S.phase = 'node';
        S.ff = !!(S.want || S.enterKey);
        trace('arrive:' + this._index);
        if (S.genMode) {
          // 生成模式：到站就拍照，不播这个节点自己的对话
          S.genMode = false;
          var shot = snap();
          var fin = S.genCb;
          S.genCb = null;
          setTimeout(function () {
            if (fin) fin(null, shot);
          }, 0);
          return false;
        }
        if (!S.ff) notify('ready');
        return origExec.call(this);
      }

      S.prefixSteps++;
      if (Date.now() - S.prefixStart > 8000 || S.prefixSteps > 30000) {
        trace('prefixTimeout@' + this._index);
        fallbackJump('timeout');
        return false;
      }

      var cmd = this._list[this._index];
      if (cmd) {
        if (cmd.code === 101) {
          var i = this._index + 1;
          while (i < this._list.length && this._list[i].code === 401) i++;
          this._index = i;
          return true;
        }
        if (cmd.code === 102) {
          this._branch[this._indent] = S.pickChoice || 0;
          this._index++;
          return true;
        }
      }
      return origExec.call(this);
    };

    // 解释器链：S.active 是顶层，117 调进来的公共事件是它的 _childInterpreter。
    // 移动路线的等待经常发生在公共事件里（题面那页只有一句 `调用公共事件`），
    // 只护顶层就等于没护——被挡住时子解释器会一直等下去。
    var inChain = function (it) {
      var p = S.active, g = 0;
      while (p && g++ < 16) {
        if (p === it) return true;
        p = p._childInterpreter;
      }
      return false;
    };

    var origWait = Game_Interpreter.prototype.updateWait;
    Game_Interpreter.prototype.updateWait = function () {
      if (this !== S.active && !inChain(this)) return origWait.call(this);
      if (this._waitMode === 'transfer') {
        if (!mapSceneReady($gameMap.mapId())) return true;
        return origWait.call(this);
      }

      // 移动路线：让它真走，但必须有预算。
      // advanceMoveRouteIndex 只在移动成功时推进，路线被墙挡住就永远走不完，
      // 预览时会卡死在那一句上（表现就是「点下一句没反应」），所以各阶段都要收。
      if (this._waitMode === 'route') {
        var ch = this._character;
        var step = ch && ch._moveRoute ? ch._moveRouteIndex : -1;
        if (step !== S.routeStep) {
          S.routeStep = step;
          S.routeStuck = 0;
        } else {
          S.routeStuck = (S.routeStuck || 0) + 1;
        }
        S.routeFrames = (S.routeFrames || 0) + 1;
        var fast = S.phase === 'prefix' || S.phase === 'run' || S.ff;
        if (S.routeFrames <= (fast ? 150 : 600) && S.routeStuck <= (fast ? 40 : 120)) {
          return origWait.call(this);
        }
        trace('routeCut@' + S.routeFrames);
        try {
          if (ch && ch._moveRoute) ch._moveRouteIndex = ch._moveRoute.list.length;
          if (ch) ch._moveRouteForcing = false;
        } catch (e) {}
        S.routeFrames = 0;
        S.routeStuck = 0;
        S.routeStep = null;
        this._waitMode = '';
        return false;
      }
      S.routeFrames = 0;
      S.routeStuck = 0;
      S.routeStep = null;

      if (this !== S.active) return origWait.call(this);

      // 只在「前缀 / 生成 / 快进」时接管等待：正常阅读时一律交给引擎，
      // 不然对话框会立刻被跳过，玩家根本来不及看。
      if (S.phase !== 'prefix' && S.phase !== 'run' && !S.ff) return origWait.call(this);

      // 快进/生成时等待不算时间：230 的等几秒、等 60 帧的淡入淡出都直接跳过，
      // 否则跳一段 80 句的剧情要等十几秒
      this._waitCount = 0;
      if (this._waitMode === 'message') {
        try {
          $gameMessage.clear();
        } catch (e) {}
      }
      this._waitMode = '';
      return false;
    };

    // 前缀里让移动路线一帧走完一格
    if (window.Game_Character) {
      var origDpf = Game_Character.prototype.distancePerFrame;
      Game_Character.prototype.distancePerFrame = function () {
        if (S.phase === 'prefix' || S.phase === 'run' || S.ff) return 1;
        return origDpf.call(this);
      };
    }

  }

  // ---------------------------------------------------------------- 场景

  function gotoScene(cls) {
    // 切场景前先把还在等输入的窗口关掉：消息窗/选项窗残留着一个已经随旧场景
    // 销毁的 sprite，下一帧刷新就会抛 "reading 'bitmap'"。
    try {
      if ($gameMessage) $gameMessage.clear();
    } catch (e) {}
    try {
      var sc0 = SceneManager._scene;
      if (sc0 && sc0._messageWindow) sc0._messageWindow.close();
    } catch (e) {}
    SceneManager._nextScene = new cls();
    var wasStopped = SceneManager._stopped;
    SceneManager._stopped = false;
    // MZ 没有 SceneManager.requestUpdate（那是 MV 的），它的 changeScene() 每帧
    // 看 _nextScene/_scene 自己换场景，把 nextScene 摆好就够了。
    // 以前这里直接调 requestUpdate()，MZ 上抛 TypeError，把整个进图回调链打断
    // （表现：Scene_Map 都建出来了，但没有 ready、没有解释器、画面黑）。
    try {
      if (typeof SceneManager.requestUpdate === 'function') {
        if (wasStopped) SceneManager.requestUpdate();
      } else if (typeof SceneManager.changeScene === 'function') {
        // 直接推一把：changeScene 的门槛是「当前场景不忙」，而 MZ 的 isBusy() 只看
        // _fadeDuration。淡入淡出没跑完就会一直卡着（实测第二次跨图必超时），
        // 这里把剩余淡入清零再强制换一次。
        try {
          var sc1 = SceneManager._scene;
          if (sc1 && sc1._fadeDuration > 0) sc1._fadeDuration = 0;
        } catch (e) {}
        SceneManager.changeScene();
      }
    } catch (e) {
      trace('goto:' + (e && e.message));
    }
  }

  // 切场景的黑场：新场景 startFadeIn(fadeSpeed()) 会让画面从黑淡入（~0.4s）。
  // 直接把 fadeSpeed 设成 0（瞬时），不能把 startFadeIn 整个干掉——那样场景的
  // busy/fade 状态推进不了，消息再也出不来。
  function killSceneFade() {
    try {
      if (window.Scene_Base && Scene_Base.prototype.fadeSpeed) {
        Scene_Base.prototype.fadeSpeed = function () { return 0; };
      }
    } catch (e) {}
  }

  var previewLockedEvent = null;

  function unlockPreviewEvent() {
    if (!previewLockedEvent) return;
    previewLockedEvent.unlock();
    previewLockedEvent = null;
  }

  function lockPreviewEvent(node, prelockDirection) {
    var src = (node && node.source) || {};
    if (S.genMode || [0, 1, 2].indexOf(src.trigger) < 0 || $gameMap.mapId() !== src.map) return;
    var event = $gameMap.event(src.event);
    if (!event || event._erased) return;
    // 原事件由 Game_Event.start 锁定，预览直接启动解释器，需要补上这一步。
    var facing = event.direction();
    event.lock();
    previewLockedEvent = event;
    if (prelockDirection !== undefined) {
      event.setDirection(facing);
      event._prelockDirection = prelockDirection;
    }
  }

  function stopReplay() {
    unlockPreviewEvent();
    try {
      var it = $gameMap._interpreter;
      if (it && it._list) it._index = it._list.length;
    } catch (e) {}
    try {
      $gameMessage.clear();
    } catch (e) {}
  }

  // 事件格站不住人（作者常把触发事件丢在墙里/房顶）时，找最近的可走格
  function walkable(x, y) {
    var m = $gameMap;
    if (x < 0 || y < 0 || x >= m.width() || y >= m.height()) return false;
    try {
      return m.checkPassage(x, y, 0x0f);
    } catch (e) {
      return false;
    }
  }

  function semiWalkable(x, y) {
    var m = $gameMap;
    if (x < 0 || y < 0 || x >= m.width() || y >= m.height()) return false;
    try {
      return m.isPassable(x, y, 2) || m.isPassable(x, y, 4) ||
             m.isPassable(x, y, 6) || m.isPassable(x, y, 8);
    } catch (e) {
      return false;
    }
  }

  function nearestWhere(x, y, test) {
    var m = $gameMap;
    var best = null;
    var bestD = Infinity;
    for (var yy = 0; yy < m.height(); yy++) {
      for (var xx = 0; xx < m.width(); xx++) {
        if (!test(xx, yy)) continue;
        var d = Math.max(Math.abs(xx - x), Math.abs(yy - y));
        if (d < bestD) {
          bestD = d;
          best = [xx, yy];
        }
      }
    }
    return best;
  }

  function pickSpot(x, y) {
    if (walkable(x, y)) return [x, y];
    for (var r = 1; r <= 8; r++) {
      for (var dy = -r; dy <= r; dy++) {
        for (var dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          if (walkable(x + dx, y + dy)) return [x + dx, y + dy];
        }
      }
    }
    return nearestWhere(x, y, walkable) || nearestWhere(x, y, semiWalkable) ||
      [Math.floor($gameMap.width() / 2), Math.floor($gameMap.height() / 2)];
  }

  // ---------------------------------------------------------------- 落点
  // 一个节点开始播放时把玩家摆在哪。**生成快照时和回放时用的是同一套**：
  // 快照里存的玩家位置只是生成那一刻的产物，落点规则改了以后旧快照会留着老位置
  // （站在隐形踩点格背后一格、或者站进卡车集装箱里），所以回放时再摆一次。
  // 对新鲜快照这一步是幂等的。
  //
  // 候选顺序（乱站会穿模，所以不能无脑站事件格）：
  //   1. touch        隐形踩点格：站事件格（可通行、没被同角色优先级的事件占着）
  //   2. touch-front  有立绘的 NPC：站它朝向的前方一格
  //   3. 前后左右其余三向
  //   4. 都不行才退回事件格
  var _FRONT = { 2: [0, 1], 8: [0, -1], 4: [-1, 0], 6: [1, 0] };
  var _BACK = { 2: 8, 8: 2, 4: 6, 6: 4 };

  // 屋顶之类的「上层图块」不能站：tileset flags 的第 0x10 位（star）表示
  // 画在角色上面，站上去人会被屋顶/集装箱盖住。
  function tileAbove(x, y) {
    try {
      var ts = $dataTilesets[$gameMap.tilesetId()];
      if (!ts) return false;
      for (var l = 1; l <= 3; l++) {
        var id = $gameMap.tileId(x, y, l);
        if (id > 0 && (ts.flags[id] & 0x10)) return true;
      }
    } catch (err) {}
    return false;
  }

  function freeAt(x, y) {
    try {
      if (!$gameMap.isPassable(x, y, 2)) return false;
      if (tileAbove(x, y)) return false;
      var evs = $gameMap.events();
      for (var i = 0; i < evs.length; i++) {
        var ev = evs[i];
        if (!ev || ev._erased) continue;
        if (ev.x !== x || ev.y !== y) continue;
        // 和引擎 canPass 一致：只有「同角色优先级」的事件才挡路（且不吞隐形踩点格）
        if (ev.isNormalPriority && ev.isNormalPriority()) return false;
      }
      return true;
    } catch (err) {
      return false;
    }
  }

  // 两点之间能不能「直接穿过」：必须相邻，且从候选格朝事件方向可通行。
  function stepTo(cx, cy, tx, ty) {
    var dx = tx - cx, dy = ty - cy;
    if (Math.abs(dx) + Math.abs(dy) !== 1) return false;
    var d = dx === 1 ? 6 : dx === -1 ? 4 : dy === 1 ? 2 : 8;
    try {
      return !!$gameMap.isPassable(cx, cy, d);
    } catch (err) {
      return false;
    }
  }

  function pickFree(ex, ey, dir, wantFront) {
    var f = _FRONT[dir] || [0, 1];
    var cand = [];
    if (wantFront) {
      cand.push([ex + f[0], ey + f[1]]);
    } else {
      cand.push([ex, ey]);
    }
    cand.push([ex - f[0], ey - f[1]]);
    cand.push([ex + f[1], ey + f[0]]);
    cand.push([ex - f[1], ey - f[0]]);
    if (!wantFront) cand.push([ex + f[0], ey + f[1]]);
    for (var i = 0; i < cand.length; i++) {
      var x = cand[i][0], y = cand[i][1];
      if (x === ex && y === ey) {
        if (freeAt(x, y)) return [x, y];     // 隐形踩点格：站上去
        continue;
      }
      if (!freeAt(x, y)) continue;
      if (stepTo(x, y, ex, ey)) return [x, y];
    }
    return null;
  }

  // 按 node.source 的 land/anchor/face 摆玩家。没落点信息的节点原样不动。
  function placeByLanding(node) {
    var src = (node && node.source) || {};
    var land = src.land;
    if (land !== 'touch' && land !== 'touch-front' && land !== 'front') {
      if (land === 'transfer' && src.dir) {
        try { $gamePlayer.setDirection(src.dir); } catch (e) {}
      }
      return false;
    }
    try {
      var e = $gameMap._events[src.event];
      var ex = e ? e.x : (src.anchor ? src.anchor[0] : 0);
      var ey = e ? e.y : (src.anchor ? src.anchor[1] : 0);
      var dir = (e && e._direction) || 2;
      var wantFront = land === 'touch-front' || land === 'front';
      var spot = pickFree(ex, ey, dir, wantFront);
      if (!spot) spot = [ex, ey];
      $gamePlayer.locate(spot[0], spot[1]);
      $gamePlayer.center(spot[0], spot[1]);
      // 朝向：构图给的 face 优先（隐形踩点格 → 面朝这一页在操作的人）；
      // 否则站事件格用事件朝向，站在旁边就面朝事件（面对面对话）
      var face;
      if (src.face) face = src.face;
      else if (spot[0] === ex && spot[1] === ey) face = dir;
      else face = _BACK[dir] || 2;
      $gamePlayer.setDirection(face);
      trace('place@' + spot[0] + ',' + spot[1] + ':' + land + ':' + face);
      return true;
    } catch (err) {
      return false;
    }
  }

  // ---------------------------------------------------------------- 进地图

  // 进图的等待预算：MZ 建 Scene_Map 要等所有 tileset/parallax 图像到位，
  // 软件渲染下 15 秒不够（MV 里 15 秒一直够用）。放宽到 30 秒。
  var ENTER_TIMEOUT = 30000;

  function mapSceneReady(mapId) {
    var scene = SceneManager._scene;
    return scene instanceof Scene_Map && scene._mapLoaded && scene._spriteset &&
      !SceneManager._nextScene && !$gamePlayer.isTransferring() &&
      $gameMap.mapId() === mapId && DataManager.isMapLoaded() &&
      (typeof SceneManager.isCurrentSceneStarted === 'function'
        ? SceneManager.isCurrentSceneStarted()
        : scene.isStarted());
  }

  function enterMap(mapId, eventId, sx, sy, needs, cb, tok, fail, spot, direction) {
    // 连点节点时，上一次进地图的回调不能覆盖这一次
    var stale = function () { return tok !== undefined && tok !== S.tok; };
    var broke = function (why) {
      if (stale()) return;
      trace('fail:' + why + ':' + mapId);
      if (fail) fail(why);
    };
    trace('enter:' + mapId);

    // 注意：这里不能 DataManager.setupNewGame()。
    // 试过：它会重建 $gameMap，随后的传送在部分地图上不再执行（mapId 停在 0）。
    // 「跳回前面 NPC 消失」要靠快照恢复解决，不是靠每次重开一局。
    // loadDataFile 补丁会在新地图到货前保留旧的 $dataMap，
    // 所以「$dataMap 非空」不等于「新地图到了」——必须等对象本身换掉。
    //
    // **MZ 不能预先 loadMapData**：MZ 的 `Scene_Map.create()` 自己会按
    // `$gamePlayer.newMapId()` 再 load 一次，两次 load 互相顶掉，
    // `DataManager._mapLoaded` 永远不置位 → 场景永远 isReady=false →
    // enter-scene-timeout（实测第二次跨图必挂）。所以 MZ 直接 reserveTransfer +
    // 换场景，位置只从「精确坐标 / 节点锚点」取，不读 $dataMap.events。
    var isMZ = typeof SceneManager.requestUpdate !== 'function';
    var prev = window.$dataMap;
    var exact = sx !== null && sx !== undefined;

    var enterScene = function () {
        if (stale()) return;
        trace('data:' + mapId);
        try {
          var ev = (window.$dataMap && $dataMap.events) ? $dataMap.events[eventId] : null;
          // 没有精确坐标时优先用节点给的「大致位置」（事件格 / 事件正前方），
          // 拿不到才退回事件自己的坐标；下面 pickSpot 会把不可站的格子挪到最近能站处。
          var useSpot = !exact && spot && spot.length === 2;
          var px = exact ? sx : (useSpot ? spot[0] : (ev ? ev.x : Math.floor(($dataMap ? $dataMap.width : 0) / 2) || 1));
          var py = exact ? sy : (useSpot ? spot[1] : (ev ? ev.y : Math.floor(($dataMap ? $dataMap.height : 0) / 2) || 1));

          S.suppress = true;
          $gameScreen.clearPictures();
          $gameMessage.clear();
          // 上一次传送可能还挂着 _newMapId，不清掉会晚一步把我们送回旧地图
          try {
            if ($gamePlayer.clearTransferInfo) $gamePlayer.clearTransferInfo();
          } catch (e) {}
          if (mapId === 0) $gamePlayer.requestMapReload();
          $gamePlayer.reserveTransfer(mapId, px, py, direction === undefined ? 2 : direction, 0);
          DataManager._mapLoaded = false;
          var prevScene = SceneManager._scene;
          gotoScene(Scene_Map);

          waitFor(
            function () {
              // 必须是换过来的新场景，旧 Scene_Map 的 _mapLoaded 还是 true
              return stale() || (SceneManager._scene !== prevScene && mapSceneReady(mapId));
            },
            function () {
              if (stale()) return;
              trace('scene:' + $gameMap.mapId());
              try {
                (needs || []).forEach(function (id) {
                  try {
                    $gameSwitches.setValue(Number(id), true);
                  } catch (e) {}
                });
                if (needs && needs.length) $gameMap.requestRefresh();

                if (!exact) {
                  var spot = pickSpot($gamePlayer.x, $gamePlayer.y);
                  if (spot[0] !== $gamePlayer.x || spot[1] !== $gamePlayer.y) {
                    $gamePlayer.locate(spot[0], spot[1]);
                    trace('spot:' + spot[0] + ',' + spot[1]);
                  }
                }
                $gamePlayer.setTransparent(mapId === 0 && !!$dataSystem.optTransparent);
                $gamePlayer.center($gamePlayer.x, $gamePlayer.y);
                if ($gamePlayer.clearTransferInfo) $gamePlayer.clearTransferInfo();
              } catch (e) {}
              S.suppress = false;
              setTimeout(function () {
                whenPreviewRuns(function () {
                  if (!stale()) cb();
                });
              }, 60);
            },
            ENTER_TIMEOUT,
            function () {
              S.suppress = false;
              broke('scene-timeout');
            }
          );
        } catch (e) {
          S.error = 'map: ' + e.message;
          notify('error');
          broke('map:' + e.message);
        }
    };

    if (isMZ || exact) {
      enterScene();
      return;
    }
    DataManager.loadMapData(mapId);
    waitFor(
      function () {
        return stale() || (DataManager.isMapLoaded() && $dataMap !== prev);
      },
      enterScene,
      ENTER_TIMEOUT,
      function () {
        broke('data-timeout');
      }
    );
  }

  // ---------------------------------------------------------------- 回放

  function pageListFor(node) {
    if (node.source && node.source.segment) return node.source.segment;
    var src = node.source || {};
    if (src.commonId) {
      var ce = window.$dataCommonEvents && $dataCommonEvents[src.commonId];
      return ce ? ce.list : null;
    }
    if (!window.$dataMap || !$dataMap.events) return null;
    var ev = $dataMap.events[src.event];
    if (!ev || !ev.pages) return null;
    var pg = ev.pages[src.page || 0];
    return pg ? pg.list : null;
  }

  // ---- 句子 ↔ 指令 ---------------------------------------------------------
  // 面板上的 lines 是静态表：条件分支/选项的所有支路都在里面。引擎真跑的时候
  // 只走其中一条，所以「第 87 句」并不等于「第 87 次对话框」。跳转必须换算成
  // 指令下标（graph 给每句记了 cmd = 101 在那张指令表里的位置）。

  // 当前活动解释器栈里的深度：0 = 事件页本身，1 = 它 117 调进来的公共事件
  function depthOf(it) {
    var d = 0;
    var p = S.active;
    while (p && p !== it && d < 20) {
      p = p._childInterpreter;
      d++;
    }
    return p === it ? d : -1;
  }

  // 一个节点 = 一条指令表。
  // 有的页整页只有一条「调用公共事件（117）」：那就直接把公共事件的指令表当成
  // 本节点的指令表来跑。等价（生成的 state 就是这么来的），但句子带的 cmd
  // 下标只有在公共事件自己的表里才对得上，跳转才能定位。
  function unitListFor(node) {
    if (S.unit && S.unit.id === node.id && S.unit.list) return S.unit.list;
    var page = pageListFor(node);
    if (!page) return null;
    // 独立预览保留拆分剧情时写入的 115（退出事件），不插入跳往其他节点的选项窗口。
    if (node.source.choice && !S.independent) {
      var choice = { code: 102, indent: 0, parameters: node.source.choice.params, stageChoice: true };
      var at = node.source.choice.at;
      if (at == null) page = page.slice(0, -1).concat(choice, page[page.length - 1]);
      else {
        page = page.slice();
        choice.indent = page[at].indent;
        page[at] = choice;
      }
    }
    var ceList = null;
    if (!node.source.commonId && !node.source.segment && page[0] && page[0].code === 117) {
      var only = true;
      for (var i = 0; i < page.length; i++) {
        var c = page[i];
        if (!c || c.code === 0 || c.code === 117) continue;
        only = false;
        break;
      }
      if (only) {
        try {
          var ce = $dataCommonEvents[page[0].parameters[0]];
          if (ce && ce.list && ce.list.length) ceList = ce.list;
        } catch (e) {}
      }
    }
    S.unit = { id: node.id, list: ceList || page, ce: !!ceList };
    return S.unit.list;
  }

  function ensurePos(node) {
    if (!node) return null;
    if (S.pos && S.posNode === node.id) return S.pos;
    var ce = !!(S.unit && S.unit.ce);
    S.pos = (node.lines || []).map(function (l) {
      var c = l && l.cmd !== undefined && l.cmd !== null ? (l.cmd | 0) : -1;
      // 公共事件整页直跑时，运行时的深度是 0（不再嵌套一层子解释器）
      var d = ce ? 0 : ((l && l.dp) | 0);
      return { c: c, d: d, key: (l.calls || []).concat(c).join('.') };
    });
    S.posNode = node.id;
    return S.pos;
  }

  function posOf(i) {
    var P = S.pos;
    if (!P || i < 0 || i >= P.length || P[i].c < 0) return null;
    return P[i];
  }

  // 从第 from 句往后找第一句落在 (d, cmd) 上的；找不到再从头找。
  // 「往后找」是为了同一张指令表被调用两次（循环、多次 117）时按顺序落位。
  function lineOfPos(d, cmd, from, key) {
    var P = S.pos || [];
    var n = P.length;
    if (key) {
      var exact = P.findIndex(function (pos) { return pos.key === key; });
      if (exact >= 0) return exact;
    }
    var k;
    for (k = Math.max(0, from | 0); k < n; k++) {
      if (P[k].c === cmd && P[k].d === d) return k;
    }
    for (k = 0; k < n; k++) {
      if (P[k].c === cmd && P[k].d === d) return k;
    }
    return -1;
  }

  // 到站判定（在 101 执行「之前」调用，这样才能在这一句显示前把 ff 关掉）
  function arrived(d, cmd, key) {
    if (S.step) {
      if (!S.cur) return true;
      return d !== S.cur.d || cmd > S.cur.i || (S.cur.key && key !== S.cur.key);
    }
    if (!S.want) return false;
    if (S.previewRules && S.want.key) return key === S.want.key;
    if (S.want.d >= 0 && d !== S.want.d) return false;
    return cmd >= S.want.c;
  }

  // 一条对话真的被执行了：更新「现在停在哪一句」
  function afterLine(d, cmd, key) {
    var previous = S.line;
    S.cur = { d: d, i: cmd, key: key };
    // 跳句时是照着「第几句」找过来的：到站的那一条就落在这句上。
    // 公共事件（117）里的对话，cmd 是它自己表里的下标，20 个分支可能都是 0，
    // 靠 (d,cmd) 反查会落到第一个同坐标的句子上（高亮跳到第 2 句、而画面显示的是第 21 句）。
    if (S.forceLine !== null && S.forceLine !== undefined) {
      S.line = S.forceLine;
      S.forceLine = null;
    } else {
      var k = lineOfPos(d, cmd, S.line, key);
      if (k >= 0) S.line = k;
    }
    S.staticLine = null;
    S.msgCount = S.line + 1;
    if (S.previous && previous < S.line) S.previous[S.line] = previous;
    S.seen[S.line] = 1;
    notify('line');
    if (S.waiting) {
      S.waiting = false;
      notify('ready');
    }
  }

  // 消息窗的子窗口（选项 / 数字 / 物品 / 金钱）也得收。
  // 只要有一个 `active`，`isAnySubWindowActive()` 就真，
  // Window_Message.update 的循环会在 updateInput 那一步直接 return，
  // 永远走不到 canStart()——下一个对话框就再也不开（跳转后「一句都不显示」）。
  function closeSubWindows(mw) {
    ['_choiceWindow', '_choiceListWindow', '_numberWindow', '_itemWindow', '_goldWindow'].forEach(function (k) {
      var w = mw[k];
      if (!w) return;
      try { w.active = false; } catch (e) {}
      try { w.deactivate(); } catch (e) {}
      try { w.close(); } catch (e) {}
      try { w._index = -1; } catch (e) {}
    });
  }

  // 把「正在显示的那一条」清干净。
  // 窗口里还挂着旧内容时新的一条塞不进去（_textState 还指着旧的），
  // 表现就是「点了跳转，下一条一直不出现」。
  // force=false 时，只有在真的显示着东西才动手，免得把排队中、还没轮到显示的
  // 下一条文本一起清掉（那会一句都不显示，还跳过一句）。
  function hardClearMessage(force) {
    try {
      var mw = SceneManager._scene && SceneManager._scene._messageWindow;
      var showing = mw && (mw.isOpen() || mw.isOpening() || mw._textState || mw.pause);
      var busy = false;
      try { busy = mw && mw.isAnySubWindowActive(); } catch (e) {}
      if (mw && (force || showing || busy)) {
        mw.pause = false;
        try { mw.close(); } catch (e) {}
        closeSubWindows(mw);
        // 立刻收干净：别等 8 帧关闭动画，那期间新文本进不来
        mw._opening = false;
        mw._closing = false;
        mw._openness = 0;
        mw._textState = null;
        if (force) mw._waitCount = 0;
      }
      if (force || showing || busy) $gameMessage.clear();
    } catch (e) {}
  }

  // 到站时把消息窗解卡：上一条是被我们硬收掉的，MV 的 terminateMessage
  // 不会清 pause、也不会清 _textState。留着它们，窗口就会拿「上一条的残影」
  // 跑一遍 onEndOfText → pause=true，然后永远不肯开始下一条
  // （updateInput 里 `if (this.pause) { if (isTriggered()) ... return true; }`）。
  // 面板里的引擎收不到真按键，所以必须自己收拾干净。
  function unstickMessage() {
    try {
      var mw = SceneManager._scene && SceneManager._scene._messageWindow;
      if (!mw) return;
      mw.pause = false;
      mw._textState = null;
      closeSubWindows(mw);
      // 还在开/关动画里的话直接落定，别让「不是在开就是在关」继续挡着
      if (mw._closing || mw._opening) {
        mw._openness = mw._opening ? 255 : 0;
        mw._closing = false;
        mw._opening = false;
      }
    } catch (e) {}
  }

  // 「整页跑完」那一刻的世界也留一份，`l` 用 lines.length（界面最后一句下面
  // 那个占位块的下标）。点占位块就摆回这里：NPC 的最终位置、最后几条指令开的
  // 开关、换过的曲子都在里面，不用再从头快进一遍。
  function pushEndCheckpoint() {
    try {
      var l = S.lines.length;
      for (var k = 0; k < S.cache.length; k++) {
        if (S.cache[k].l === l) { S.cache.splice(k, 1); break; }
      }
      S.cache.push({
        l: l,
        i: -1,                       // -1 = 「已经跑完了」的哨兵，不对应任何指令
        d: S.cur ? S.cur.d : 0,
        cur: S.cur ? { d: S.cur.d, i: S.cur.i } : null,
        b: {},
        n: 0,
        st: snap(),
      });
      if (S.cache.length > 300) S.cache.shift();
    } catch (e) {}
  }

  // 同一节点里换到第 i 句。返回 false = 没法原地换，让调用方从节点入口重放。
  //
  // 优先级：读缓存 > 跑。
  //   1. 这一句有检查点 → 直接摆回去（往前跳也一样，不再从头跑一遍）
  //   2. 没有这一句的 → 从「当前位置之后、离它最近」的那份检查点起跑
  //   3. 再不行才从当前位置快进（要求解释器还活着）
  //   4. 都没有 → 从目标前面最近的检查点起跑（或整页重放，由调用方兜底）
  function seek(i, running) {
    var tgt = posOf(i);
    if (!tgt) return false;
    var aim = function () {
      S.want = tgt;
      S.wantLine = i;      // 到站判定只认 (d,cmd)；高亮要落回「第 i 句」
      S.step = false;
      S.ff = true;
    };

    // 1) 精确命中（前后都算）
    if (restoreCheckpoint(i)) return true;

    // 另一个选项内部的检查点已经越过了选择指令，不能从那里进入目标分支。
    if (S.node.source.commonId) {
      var path = (S.lines[i].blocks || []).filter(function (b) { return b.label.indexOf('选项：') === 0; });
      if (path.length && !path.every(function (b) {
        return (S.lines[S.line] && S.lines[S.line].blocks || []).some(function (a) { return a.id === b.id; });
      })) return false;
    }

    // 2) 前面读过、这一段有缓存：从最靠后的那份起跑，已读过的部分不重播
    var cp = latestBefore(i, S.line);
    if (cp && restoreCheckpoint(cp.l)) {
      aim();
      return true;
    }

    // 3) 目标就在当前位置之后：不重建世界，从这儿快进过去
    if (running && S.cur && S.cur.d === tgt.d && tgt.c >= S.cur.i && (!tgt.d || S.cur.key === tgt.key)) {
      if (tgt.c === S.cur.i) {
        notify('line'); // 已经在这一句上，重画一下高亮就行
        return true;
      }
      aim();
      return true;
    }

    // 4) 往回跳且没有这一段缓存：从目标前面最近的一份开始跑
    cp = nearestBefore(i);
    if (cp && restoreCheckpoint(cp.l)) {
      aim();
      return true;
    }
    return false;
  }

  // 从事件页第 0 条真跑一遍（整页就是一个节点）。
  // 205 移动路线、211 透明、222 淡出、213 气泡、231 图片、开关变量都是真执行出来的。
  function replayEvent(lineIdx) {
    var node = S.node;
    var target0 = Math.max(0, Math.min(S.lines.length - 1, lineIdx || 0));

    unitListFor(node);
    ensurePos(node);

    // 有入口快照：先摆回世界再跑。不能先取指令表——冷启动时 $dataMap 还是 null。
    if (node.state) {
      var same =
        S.snapNode === node.id && S.phase === 'node' &&
        $gameMap._interpreter && $gameMap._interpreter.isRunning();
      if (same && seek(target0)) return;
      S.cache = [];
      S.dead = {};
      S.seen = {};
      S.staticLine = null;
      return playFromSnapshot(node, target0);
    }

    var list = unitListFor(node);
    if (!list) {
      S.error = 'no-page';
      // 生成模式下必须回调，否则页面只能干等 12 秒超时
      if (S.genMode) {
        S.genMode = false;
        var nf = S.genCb;
        S.genCb = null;
        setTimeout(function () { if (nf) nf('no-page', null, 'no-page'); }, 0);
      }
      notify('error');
      return;
    }
    var startCmd = (node.source || {}).startCmd;
    if (startCmd === undefined || startCmd === null || startCmd < 0) startCmd = 0;

    stopReplay();
    $gameScreen.clearPictures();

    S.active = null;
    S.msgCount = 0;
    S.line = 0;
    S.cur = null;
    S.step = false;
    S.waiting = true;
    S.done = false;
    S.mode = 'event';
    S.startCmd = startCmd;
    S.prefixSteps = 0;
    S.prefixStart = Date.now();
    S.pickChoice = S.pickChoice || 0;
    // 没有节点快照时只能从页首开跑，但「停在第几句」还是要按指令下标来
    S.want = target0 > 0 ? posOf(target0) : null;
    S.wantLine = target0 > 0 ? target0 : null;
    S.dead = {};
    S.seen = {};
    S.staticLine = null;
    S.forceLine = null;
    S.ff = !!(S.want || S.enterKey);

    var it = new Game_Interpreter();
    it.setup(list, (node.source || {}).event || 0);
    lockPreviewEvent(node);
    S.active = it;
    $gameMap._interpreter = it;
    if (S.playlist) watchEnd();

    if (startCmd > 0) {
      S.phase = 'prefix';
      S.ff = true;
      trace('prefix:' + startCmd);
    } else {
      // startCmd 为 0：这个节点就是事件页第一条，没有前缀可跑。
      // 生成模式下必须在这里拍照——到站钩子只在前缀分支里，走不到就永远不会回调。
      S.phase = 'node';
      // 没有快照的节点（MZ 还没生成状态）也要能跳句：target > 0 时保持快进
      S.ff = !!(S.want || S.enterKey);
      if (S.genMode) {
        S.genMode = false;
        var gf = S.genCb;
        S.genCb = null;
        var gs = snap();
        setTimeout(function () {
          if (gf) gf(null, gs, 'node0');
        }, 0);
        return;
      }
      setTimeout(function () { if (S.node === node && !S.waiting && !S.done) notify('ready'); }, 400);
    }
  }

  // 有快照：恢复世界，然后把解释器停到第 target 句
  function playFromSnapshot(node, target) {
    // 还没生成过状态的游戏（MZ 现在就是）：没有快照可摆，退回「从页首跑到目标句」。
    // 以前这里直接 applySnapshot(node.state)，state 是 undefined 就在 `s.sw` 上炸。
    if (!node.state) return replayEvent(target || 0);
    target = Math.max(0, Math.min((S.lines || []).length - 1, target || 0));
    unitListFor(node);
    ensurePos(node);
    S.phase = 'node';
    S.snapNode = node.id;
    S.step = false;
    S.cur = null;
    S.msgCount = 0;
    S.line = 0;
    S.waiting = true;
    S.done = false;
    S.mode = 'event';
    S.error = null;
    S.cache = [];       // 换节点，检查点作废
    S.dead = {};        // 「引擎走不到」的记录也是按节点的
    S.seen = {};
    S.staticLine = null;
    S.forceLine = null;
    // 目标句有指令下标才快进；没有（老数据）就老实从第一句开始
    S.want = target > 0 ? posOf(target) : null;
    S.wantLine = target > 0 ? target : null;
    S.ff = !!(S.want || S.enterKey);

    var apply = function () {
      applySnapshot(node.state, function (prepErr) {
        if (S.node !== node || S.snapNode !== node.id) return;
        if (prepErr) {
          S.error = String(prepErr);
          notify('error');
          return;
        }
        var list = unitListFor(node);
        if (!list) {
          S.error = 'no-page';
          notify('error');
          return;
        }
        // 落点再算一遍：快照里的玩家位置是生成时按当时规则摆的，规则改了旧快照
        // 会留着老位置（隐形踩点格站到背后一格、或者站进卡车集装箱里）。
        // 对新鲜快照这一步是幂等的。
        if (!node.source.choiceParent) placeByLanding(node);
        stopReplay();
        hardClearMessage(true);
        var it = new Game_Interpreter();
        try {
          it.setup(list, (node.source || {}).event || 0);
        } catch (e) {
          if (node.source.commonId) {
            captureErr('warn', 'common setup: ' + e);
            fallbackCommon('setup');
            return;
          }
          S.error = 'interp: ' + e.message;
          notify('error');
          return;
        }
        lockPreviewEvent(node);
        S.active = it;
        $gameMap._interpreter = it;
        watchEnd();
        // 场景下一帧才会跑解释器；这里直接把它推到第一句，
        // 省掉「地图出来了但对话还空着」的那几百毫秒。
        if (!S.ff) {
          try {
            for (var k = 0; k < 60; k++) {
              var txt = window.$gameMessage && $gameMessage._texts;
              if ((txt && txt.length) || $gameMessage.isChoice() || $gamePlayer.isTransferring()) break;
              if (!it.isRunning()) break;
              it.update();
            }
            trace('pump@' + k + ':' + it._index + ':' + ((txt && txt.length) || 0));
          } catch (e) {
            trace('pumpErr@' + k + ':' + (e && e.message));
          }
        }
        if (!S.ff) {
          setTimeout(function () {
            if (S.node === node && !S.ff && S.waiting) {
              S.waiting = false;
              notify('ready');
            }
          }, 30);
        }
      });
    };

    // 引擎刚冷启动时地图还是 0，这时候摆快照会和启动流程自己的进图打架
    // （我们 setup(3)，它随后把 mapId 拉回起始地图）。等它先落定。
    var settled = function () {
      try {
        return window.$gameMap && SceneManager._scene &&
          ($gameMap.mapId() > 0 || (node.state.m === 0 && mapSceneReady(0)));
      } catch (e) {
        return false;
      }
    };
    if (settled()) apply();
    else waitFor(settled, apply, 8000, apply);
  }

  // 一个事件页里调公共事件（117）时，MV 会在父解释器里挂一个子解释器。
  // 父的 _list 往往只有两条（117 + 0），所以父先「跑完」而子还在跑——
  // 只看父的话会在第一句就判定节点结束。
  function chainRunning(it) {
    var guard = 0;
    while (it && guard++ < 20) {
      if (it.isRunning && it.isRunning()) return true;
      it = it._childInterpreter;
    }
    return false;
  }

  // ---------------------------------------------------------------- 页内检查点
  // 只活在内存里：节点内每读到一句之前存一份世界，往回翻直接摆回去。
  // 不落盘、不用重新生成，关掉程序就没了——本来就是「这一遍读过的」才算。
  //
  // 记的是「第几句 + 指令下标 + 解释器深度」，不是「第几次 startMessage」：
  // 快进时一条 101 可能被下一条挤掉（文本被 $gameMessage.clear 清走），
  // 按消息次数记就会错位，越跳越乱。

  function pushCheckpoint(it, d, cmd, key) {
    try {
      var l = lineOfPos(d, cmd, S.line, key);
      if (l < 0) return;                     // 这句不在静态表里，不录
      var last = S.cache.length ? S.cache[S.cache.length - 1] : null;
      if (last && last.l === l && last.i === cmd && last.d === d) return;  // 重跑同一句，别重复存
      // 同一句已经录过：用新的替换（状态以最新这次为准）。
      // 注意不能「把这份之后的都丢掉」——那样往回跳一次，后面的缓存就没了，
      // 再往前跳又得从头跑一遍（用户要的是「来回跳都读缓存」）。
      for (var k = 0; k < S.cache.length; k++) {
        if (S.cache[k].l === l) { S.cache.splice(k, 1); break; }
      }
      S.cache.push({
        l: l,                                // 第几句（面板上的下标）
        i: cmd,                              // 指令下标
        d: d,                                // 解释器深度（0 = 事件页本身）
        b: JSON.parse(JSON.stringify(it._branch || {})),
        n: it._indent || 0,
        prelockDirection: previewLockedEvent && previewLockedEvent._locked
          ? previewLockedEvent._prelockDirection : undefined,
        st: snap(),
      });
      if (S.cache.length > 300) S.cache.shift();
    } catch (e) { captureErr('warn', 'checkpoint ' + key + ': ' + e); }
  }

  function nearestBefore(line) {
    var best = null;
    for (var i = 0; i < S.cache.length; i++) {
      if (S.cache[i].l < line && (!best || S.cache[i].l > best.l)) best = S.cache[i];
    }
    return best;
  }

  // 「from 之后、line 之前」里最靠后的一份检查点：往前跳时从这里起跑，
  // 已经播过的部分就不用再快进一遍（这就是「跳到后面也读缓存」）。
  function latestBefore(line, from) {
    var best = null;
    var lo = from === undefined ? 0 : from;
    for (var i = 0; i < S.cache.length; i++) {
      var l = S.cache[i].l;
      if (l < lo || l >= line) continue;
      if (!best || l > best.l) best = S.cache[i];
    }
    return best;
  }

  function restoreCheckpoint(line) {
    var k = -1;
    for (var i = S.cache.length - 1; i >= 0; i--) {
      if (S.cache[i].l === line) { k = i; break; }
    }
    if (k < 0) return false;
    var cp = S.cache[k];
    // 公共事件里的一句没法直接定位（下标是子解释器的），走整页重放
    if (cp.d > 0) return false;
    // 注意：这里不能截断缓存。截了的话「跳回去一次 → 再往前跳」就没缓存可读了，
    // 只能从头再跑一遍——正是用户反馈的那个问题。重跑同一句时 pushCheckpoint
    // 会用新的一份替换旧的，所以表里不会堆重复项。

    S.snapNode = S.node.id;
    S.phase = 'node';
    S.ff = false;
    S.step = false;
    S.want = null;
    S.wantLine = null;
    S.forceLine = null;
    S.staticLine = null;
    S.waiting = true;
    S.msgCount = cp.l + 1;
    S.line = cp.l;
    // 「跑完了」的哨兵（i = -1）没有对应指令，cur 用拍快照时记下的最后一条
    var isEnd = cp.i < 0;
    S.cur = isEnd ? (cp.cur ? { d: cp.cur.d, i: cp.cur.i } : null) : { d: cp.d, i: cp.i };
    S.done = false;
    S.error = null;

    applySnapshot(cp.st, function (err) {
      if (err) {
        S.error = String(err);
        notify('error');
        return;
      }
      var list = unitListFor(S.node);
      if (!list) {
        S.error = 'no-page';
        notify('error');
        return;
      }
      stopReplay();
      hardClearMessage(true);
      var it = new Game_Interpreter();
      try {
        it.setup(list, (S.node.source || {}).event || 0);
      } catch (e) {
        if (S.node.source.commonId) {
          captureErr('warn', 'common restore: ' + e);
          fallbackCommon('restore');
          return;
        }
        S.error = 'interp: ' + e.message;
        notify('error');
        return;
      }
      it._index = isEnd ? list.length : cp.i;
      it._branch = JSON.parse(JSON.stringify(cp.b || {}));
      it._indent = cp.n || 0;
      if (!isEnd) lockPreviewEvent(S.node, cp.prelockDirection);
      S.active = it;
      $gameMap._interpreter = it;
      if (isEnd) {
        // 已经跑到页尾：不用再盯着解释器（否则会再报一次 end、把在飞的跳转当成 miss），
        // 直接把「结束」状态通知出去，界面停在占位块上
        S.ff = false;
        S.step = false;
        S.waiting = false;
        S.done = true;
        notify('end', S.lines.length);
        return;
      }
      watchEnd();
    });
    return true;
  }

  function chainRunning(it) {
    var guard = 0;
    while (it && guard++ < 20) {
      if (it.isRunning && it.isRunning()) return true;
      it = it._childInterpreter;
    }
    return false;
  }

  // 整页跑完 = 解释器栈停下，这时候才算这个节点播完了
  function watchEnd() {
    if (S.endTimer) clearInterval(S.endTimer);
    S.endTimer = setInterval(function () {
      var it = S.active;
      if (S.paused || !it || (S.phase !== 'node' && !(S.playlist && S.phase === 'legacy'))) return;
      if (!chainRunning(it)) {
        unlockPreviewEvent();
        clearInterval(S.endTimer);
        S.endTimer = null;
        S.ff = false;
        S.step = false;
        S.waiting = false;
        S.done = true;
        // 目标句没到站就跑完了 = 这句在没走到的分支里，或者被循环跳过了。
        // 报 miss 而不是 end：外面要能说清「为什么没停在那儿」。
        var missed = !!S.want;
        S.enterKey = null;
        var wantLine = missed ? lineOfPos(S.want.d, S.want.c, S.line) : -1;
        if (missed && S.wantLine !== null && S.wantLine !== undefined) wantLine = S.wantLine;
        S.want = null;
        S.wantLine = null;
        if (missed) {
          S.missCount = (S.missCount || 0) + 1;
          // 这句在引擎里根本走不到（分支条件在当前状态下不成立、或者公共事件里的
          // 句子定位不到）。回退到「目标前面最近的检查点」只会把用户弹回第 1 句
          // 再停在那儿（实测 m3e36p0：20 句週次分支，点哪句都弹回第 1 句）。
          // 所以直接按剧本静态摆出这一句：内容是真的，只是不走引擎的那条分支。
          if (wantLine >= 0) {
            S.dead[wantLine] = 1;
            trace('missStatic@' + wantLine);
            notify('miss');
            applyState(wantLine);
            return;
          }
          notify('miss');
          return;
        }
        // 空地图缺少调用方设置的开关时，可能连一句对白都进不去。
        // 仅对无手动覆盖、也尚未做选择的入口按首句条件重试一次。
        if (S.node.source.commonId && !S.hadChoice && !S.cur && !S.retried &&
            S.lines.length && !Object.keys(S.previewRules || {}).length) {
          var rules = {};
          (S.lines[0].blocks || []).forEach(function (b) { Object.assign(rules, b.tests); });
          if (Object.keys(rules).length) {
            S.retried = true;
            Object.assign(S.previewRules, rules);
            trace('retryFirstLine');
            notify('retryFirstLine');
            playFromSnapshot(S.node, 0);
            return;
          }
        }
        // 整页跑完：留一份「结束」缓存（对应界面最后一句下面的占位块），
        // 之后点占位块/来回跳都直接读它，不再从头快进
        pushEndCheckpoint();
        // 这遍里一句都没出现过的句子 = 引擎在当前状态下走不到的（别的分支/别的选项）。
        // 记下来，后面点「下一句」「跳句」直接静态摆，不用每次都从头快进再 miss 一次。
        var ran = S.seen || {};
        if (!S.node.source.commonId) {
          for (var li = 0; li < S.lines.length; li++) if (!ran[li]) S.dead[li] = 1;
        }
        // 页跑完了，但静态表里后面还有句子（都在别的分支里）：直接接着往下摆一句，
        // 别先弹「本节点结束」再让用户点第二次——那样看起来就是「节点走不到头」。
        if (!S.playlist && !S.previewRules && S.line < S.lines.length - 1 && S.endedAt !== S.line) {
          S.endedAt = S.line;
          S.done = false;
          trace('endadv@' + S.line);
          jump(S.line + 1);
          return;
        }
        S.endedAt = null;
        notify('end', S.lines.length);
      }
    }, S.playlist ? 40 : 400);
  }

  // 旧图缓存曾将透明度写入混合模式。无效值会使 PIXI 停止渲染。
  function pictureBlend(p) {
    return [0, 1, 2, 3].indexOf(p.blend) >= 0 ? p.blend : 0;
  }

  // 前缀跑不下去时退回老办法：直接跳到 startCmd，首帧图片手工摆
  function fallbackJump(reason) {
    var node = S.node;
    var list = pageListFor(node);
    if (!list) return;
    var startCmd = (node.source || {}).startCmd || 0;

    S.phase = 'legacy';
    S.ff = (S.target || 0) > 0;
    trace('fallback:' + (reason || ''));

    $gameScreen.clearPictures();
    var first = (node.lines && node.lines[0]) || {};
    (first.p || []).forEach(function (p) {
      try {
        $gameScreen.showPicture(
          p.slot, p.name, p.origin || 0, p.x || 0, p.y || 0,
          p.sx === undefined ? 100 : p.sx,
          p.sy === undefined ? 100 : p.sy,
          p.opacity === undefined ? 255 : p.opacity,
          pictureBlend(p)
        );
      } catch (e) {}
    });

    var it = new Game_Interpreter();
    it.setup(list, (node.source || {}).event || 0);
    it._index = startCmd;
    var guard = 0;
    while (
      it._index < list.length &&
      [101, 401].indexOf(list[it._index].code) < 0 &&
      list[it._index].code !== 0 &&
      guard++ < 3000
    ) {
      it._index++;
    }
    lockPreviewEvent(node);
    S.active = it;
    $gameMap._interpreter = it;
    S.cur = null;
    S.waiting = true;

    setTimeout(function () {
      if (!S.ff && S.waiting) {
        S.waiting = false;
        notify('ready');
      }
    }, 400);
  }

  function fallbackCommon(reason) {
    var node = S.node;
    if (!node || !node.source.commonId || S.mode !== 'event') return;
    var target = S.wantLine != null ? S.wantLine : S.line;
    clearInterval(S.endTimer);
    S.active = null;
    S.waiting = false;
    S.mode = 'state';
    S.fallback = reason;
    S.previewRules = null;
    S.enterKey = null;
    if (node.source.staticSteps) S.route = staticRoute(node.source.staticSteps);
    trace('fallbackCommon:' + reason);
    $gameScreen.clear();
    applyState(target);
    notify('ready', S.line);
  }

  // 倒序连接每个分支的出口与公共后续。空分支、嵌套选项也共用这个出口。
  function staticRoute(steps) {
    var forward = [], back = [];
    function link(list, exit, before) {
      var previous = list.map(function (item) {
        var prior = before;
        if (typeof item === 'number') {
          back[item] = prior;
          before = item;
        }
        return prior;
      });
      var dest = exit;
      for (var i = list.length - 1; i >= 0; i--) {
        var item = list[i];
        if (typeof item === 'number') {
          forward[item] = dest;
          dest = item;
        } else {
          var prompt = { params: item.params, targets: {}, exit: dest };
          for (var key in item.branches) {
            prompt.targets[key] = link(item.branches[key], dest, previous[i]);
          }
          dest = prompt;
        }
      }
      return dest;
    }
    return { first: link(steps, null, -1), forward: forward, back: back };
  }

  function staticStep(step) {
    var route = S.route;
    if (step == null) {
      S.done = true;
      if (S.playing) play(false);
      notify('end', S.lines.length);
    } else if (typeof step === 'number') {
      route.back[step] = S.line;
      applyState(step);
    } else {
      if (S.playing && !S.playlist) play(false);
      stopReplay();
      hardClearMessage(true);
      route.prompt = step;
      // 选项插件会向后扫描 404，并将可见选项映射回原编号。
      var it = new Game_Interpreter();
      it.setup([{ code: 102, indent: 0, parameters: step.params },
                { code: 404, indent: 0, parameters: [] },
                { code: 0, indent: 0, parameters: [] }], 0);
      it._indent = 0;
      it.setupChoices(step.params);
      var original = $gameMessage._choiceCallback;
      if (!$gameMessage.isChoice()) {
        route.prompt = null;
        return staticStep(step.exit);
      }
      $gameMessage.setChoiceCallback(function (index) {
        if (original) original.call($gameMessage, index);
        if (it._branch[0] != null) index = it._branch[0];
        // 原生窗口在回调返回后才清消息，等它关完再排下一句。
        setTimeout(function () {
          if (S.route !== route || route.prompt !== step || S.loading) return;
          route.prompt = null;
          staticStep(index in step.targets ? step.targets[index] : step.exit);
        }, 0);
      });
    }
  }

  function applyState(lineIdx) {
    if (S.route) S.route.prompt = null;
    var i = Math.max(0, Math.min(S.lines.length - 1, lineIdx));
    // 上一条消息还开着的话，command101 会一直 isBusy() 卡在下标 0
    stopReplay();
    // 清空消息队列后，窗口仍可能停在上一句的按键等待中。
    hardClearMessage(true);
    S.phase = 'node';
    S.line = i;
    S.staticLine = i;      // 这一句是静态摆的（引擎在当前状态下走不到）
    S.cur = null;          // 静态摆出来的句不对应任何引擎指令
    S.endedAt = null;
    S.want = null;
    S.wantLine = null;
    S.forceLine = null;
    S.ff = false;
    S.step = false;
    S.done = false;
    var ln = S.lines[i];

    S.suppress = true;
    $gameScreen.clearPictures();
    var cmds = [];
    (ln.p || []).forEach(function (p) {
      cmds.push({
        code: 231, indent: 0,
        parameters: [
          p.slot, p.name, p.origin || 0, 0, p.x || 0, p.y || 0,
          p.sx === undefined ? 100 : p.sx,
          p.sy === undefined ? 100 : p.sy,
          p.opacity === undefined ? 255 : p.opacity,
          pictureBlend(p),
        ],
      });
    });
    cmds.push({ code: 101, indent: 0, parameters: [ln.face || '', ln.faceIndex || 0, 0, 2] });
    (ln.t || []).forEach(function (t) {
      cmds.push({ code: 401, indent: 0, parameters: [t] });
    });
    cmds.push({ code: 0, indent: 0, parameters: [] });

    try {
      var it = new Game_Interpreter();
      it.setup(cmds, (S.node.source || {}).event || 0);
      lockPreviewEvent(S.node);
      $gameMap._interpreter = it;
    } catch (e) {
      S.error = 'interp: ' + e.message;
    }
    setTimeout(function () {
      S.suppress = false;
    }, 120);
    notify('line');
  }

  function replay(lineIdx) {
    if (S.mode === 'event') replayEvent(lineIdx);
    else applyState(lineIdx);
  }

  // ---------------------------------------------------------------- 控制

  function next() {
    if (S.paused || (window.$gameMessage && $gameMessage.isChoice())) return;
    if (S.mode === 'event') {
      // 上一句是「引擎走不到、静态摆出来」的：接着静态往下摆，
      // 别因为合成解释器已经跑完就直接收尾（用户会觉得「又走到头了」）。
      if (S.staticLine !== null && S.staticLine !== undefined) {
        if (S.line >= S.lines.length - 1) {
          S.staticLine = null;
          S.done = true;
          pushEndCheckpoint();
          notify('end', S.lines.length);
          return;
        }
        // 下一句如果引擎真能跑到，就走真回放；跑不到（S.dead）jump 会直接静态摆
        jump(S.line + 1);
        return;
      }
      var it = $gameMap && $gameMap._interpreter;
      // 这一页已经跑完（解释器收摊了）
      if (!it || !it.isRunning()) {
        // 但静态表里后面还有句子（都在别的条件分支里，这一遍没走到）：
        // 「下一句」就按剧本把它们一句句静态摆出来，别直接收尾——
        // 不然节点里明明还有 20 句，用户只能看到第 1 句（m3e36p0 就是这样）。
        if (!S.playlist && !S.previewRules && S.line < S.lines.length - 1) {
          S.done = false;
          jump(S.line + 1);
          return;
        }
        S.done = true;
        // 也留一份结束缓存：跑完之后还能随时点占位块摆回来
        pushEndCheckpoint();
        notify('end', S.lines.length);
        return;
      }
      // 让引擎按「玩家按了确定」的流程往下走：ff=true 会让 isTriggered() 返回 true，
      // 窗口的 pause / _textState 都由引擎自己收尾。别手动 terminateMessage——
      // 那样会把 pause 留在 true，窗口之后就再也不开下一个对话框了。
      // step 模式：跑到下一条 101 就把 ff 关掉（到站判定在 executeCommand 里），
      // 这样中途被挤掉的句子不会让「下一句」多跳一格。
      hardClearMessage(false);
      S.want = null;
      S.step = true;
      S.ff = true;
      return;
    }
    if (S.route) {
      if (!S.done && !S.route.prompt) staticStep(S.route.forward[S.line]);
      return;
    }
    if (S.line >= S.lines.length - 1) {
      notify('end');
      return;
    }
    applyState(S.line + 1);
  }

  function prev() {
    if (S.paused) return;
    if (S.route) {
      var prior = S.route.prompt || S.done ? S.line : S.route.back[S.line];
      if (prior === -1 && typeof S.route.first !== 'number') {
        S.line = -1;
        S.done = false;
        staticStep(S.route.first);
      } else if (prior >= 0) jump(prior);
      return;
    }
    if (S.line <= 0) return;
    if (S.mode === 'event' && S.previous && S.previous[S.line] != null) {
      jump(S.previous[S.line]);
      return;
    }
    var target = S.line - 1;
    if (S.previewRules) {
      while (target >= 0 && !S.seen[target]) target--;
    }
    if (target >= 0) jump(target);
  }

  function jump(i) {
    if (S.paused) return;
    // lines.length = 最后一句下面那个「本节点结束」占位块
    var top = Math.max(0, S.lines.length);
    i = Math.max(0, Math.min(top, i | 0));
    if (!S.node) return;
    if (S.loading) {
      S.pendingJump = i;
      return;
    }
    if (S.mode !== 'event') {
      // 退化模式（逐句摆状态）没有指令下标，走老路
      replay(Math.min(i, Math.max(0, S.lines.length - 1)));
      return;
    }
    unitListFor(S.node);
    ensurePos(S.node);

    // 「本节点结束」占位块：整页跑完时的缓存就在这个下标上，直接摆回去
    if (i >= S.lines.length) {
      hardClearMessage(true);
      if (restoreCheckpoint(S.lines.length)) return;
      // 还没跑到过页尾：先去最后一句，剩下的交给「下一句」
      i = Math.max(0, S.lines.length - 1);
    }

    // 点的就是当前这一句：只要重画高亮，别把已经显示着的对话清掉
    var tgt = posOf(i);
    if (tgt && S.cur && !S.done && $gameMessage.hasText() &&
        S.staticLine === null && S.cur.d === tgt.d && S.cur.i === tgt.c && (!tgt.d || S.cur.key === tgt.key)) {
      notify('line', i);
      return;
    }

    // 已经证明引擎走不到（条件分支没选它 / 公共事件里的句子定位不到）：直接静态摆，
    // 不再跑一遍「快进 → 页尾 → miss → 回退到第 1 句」那条路。
    if (S.dead[i]) {
      applyState(i);
      return;
    }

    // 跳之前先把当前这条对话清干净：窗口里挂着旧内容时新的一条塞不进去
    hardClearMessage(true);

    // 还在摆快照/重放（异步进图）时别再来一次重放：两次恢复的回调会互相覆盖，
    // 最后停在哪由先完成的那个说了算。改成把「目标」往前提，让在跑的这次停在目标句。
    if (S.waiting) {
      if (tgt) {
        S.want = tgt;
        S.wantLine = i;
        S.step = false;
        S.ff = true;
        S.line = i;
      }
      return;
    }

    var it = $gameMap && $gameMap._interpreter;
    var running = !!(it && it.isRunning && it.isRunning());
    // 节点跑完之后解释器收了，但缓存还在——别再把缓存清掉重放一遍
    var sameNode = S.snapNode === S.node.id && (S.phase === 'node' || S.phase === 'legacy');
    if (sameNode && seek(i, running)) return;

    // 真没办法（刚进节点 / 一句都没录）：从节点入口重放再快进过去
    S.cache = [];
    playFromSnapshot(S.node, i);
  }

  function play(on) {
    S.playing = !!on;
    if (S.timer) {
      clearInterval(S.timer);
      S.timer = null;
    }
    if (S.playing) {
      S.nextAt = previewNow() + 2200;
      S.timer = setInterval(function () {
        if (S.paused || previewNow() < S.nextAt) return;
        if (S.playlist && (S.loading || S.waiting || S.step || S.ff || (S.route && S.route.prompt))) return;
        S.nextAt = previewNow() + 2200;
        if (!S.node || (!S.playlist && !S.route && S.line >= S.lines.length - 1)) {
          play(false);
          return;
        }
        next();
      }, 100);
    }
    notify('play');
  }

  // ---------------------------------------------------------------- 对外

  // 仅预读紧邻的下一项，不复用已经被解释器修改过的节点对象。
  var prefetched = null;
  function readNode(id) {
    return fetch('/api/node/' + encodeURIComponent(id)).then(function (r) {
      if (!r.ok) throw new Error('读取节点失败 ' + id + ' (' + r.status + ')');
      return r.json();
    });
  }

  function loadNode(id, preview) {
    var upcoming = preview && preview.playlist && preview.nextId;
    var ready = preview && preview.playlist && prefetched && prefetched.id === id ? prefetched.job : null;
    prefetched = upcoming ? { id: upcoming, job: readNode(upcoming).catch(function () { return null; }) } : null;
    if (!ready) return readNode(id);
    return ready.then(function (node) {
      // 生成引擎可能刚刚补齐子节点的入口状态。
      return node && (node.state || !node.source.choiceParent) ? node : readNode(id);
    });
  }

  // 串行化：切地图切到一半又点了别的节点，直接排队，别让两次切换交叉
  function endGo() {
    S.holdFrame = false;
    clearInterval(S.watchdog);
    S.watchdog = null;
    S.busy = false;
    // 进图卡住/超时也要放开：否则之后的跳转全被当成「还在进图」排队，点什么都没反应
    S.loading = false;
    var p = S.pending;
    if (p) {
      S.pending = null;
      window.stageGo(p.id, p.auto, p.preview);
    }
  }

  window.stageGo = function (nodeId, autoplay, preview) {
    if (S.busy) {
      S.pending = { id: nodeId, auto: autoplay, preview: preview };
      return;
    }
    S.busy = true;
    S.autoOnReady = !!autoplay;
    // 连播换地图时保留画布最后一帧，等新场景开始执行再恢复绘制。
    S.holdFrame = !!(S.playlist && preview && preview.playlist && S.node);
    if (S.playing) play(false);
    clearInterval(S.endTimer);
    S.endTimer = null;
    clearInterval(S.watchdog);
    var deadline = previewNow() + 45000;
    S.watchdog = setInterval(function () {
      if (S.paused || previewNow() < deadline) return;
      trace('watchdog');
      if (preview && preview.playlist) {
        ++S.tok;
        S.requestId = preview.requestId;
        S.error = '加载节点超时';
        notify('error');
      }
      endGo();
    }, 250);

    S.tok = (S.tok || 0) + 1;
    var tok = S.tok;
    loadNode(nodeId, preview)
      .then(function (node) {
        if (!S.paused) return node;
        return new Promise(function (resolve) {
          whenPreviewRuns(function () { resolve(node); });
        });
      })
      .then(function (node) {
        if (tok !== S.tok) return;
        S.requestId = preview && preview.requestId;
        S.playlist = !!(preview && preview.playlist);
        S.independent = !!(S.playlist || (preview && preview.independent));
        if (S.independent) S.liveChoice = null;
        S.node = node;
        S.lines = node.lines || [];
        S.route = null;
        S.fallback = null;
        S.hadChoice = false;
        S.retried = false;
        S.previous = node.source.commonId ? {} : null;
        S.error = null;
        S.done = false;
        S.seq = (S.seq || 0) + 1;
        // 换节点：句子↔指令的映射、检查点、快进目标全部作废
        S.pos = null;
        S.posNode = null;
        S.unit = null;
        S.cur = null;
        S.waiting = false;
        S.want = null;
        S.step = false;
        S.ff = false;
        S.cache = [];
        S.loading = true;
        S.previewRules = preview && preview.rules;
        S.enterKey = preview && preview.enterKey;
        S.pendingJump = preview ? preview.line : null;
        S.endedAt = null;
        S.phase = 'idle';
        // 上一个节点的解释器必须先停掉：它可能还挂着 201/230，
        // 进图期间继续跑会抢场景、把 201 吞掉，enterMap 就一直等不到场景（15 s 超时）
        try {
          stopReplay();
        } catch (e) {}
        hardClearMessage(true);
        S.active = null;
        var src = node.source || {};

        if (S.liveChoice && S.liveChoice.parent === src.choiceParent && S.liveChoice.target === node.id) {
          node.state = S.liveChoice.state;
        } else S.liveChoice = null;
        if (src.choiceParent && !node.state && !(S.independent && src.segment)) {
          S.error = '选项前的场景尚未生成，请先生成父节点';
          notify('error');
          endGo();
          return;
        }
        S.mode = src.startCmd === undefined || src.startCmd === null ? 'state' : 'event';

        (src.needs || []).forEach(function (id) {
          try {
            $gameSwitches.setValue(Number(id), true);
          } catch (e) {}
        });

        var start = function () {
          if (tok !== S.tok) return;
          S.loading = false;
          S.holdFrame = false;
          // 后台还没生成分支入口时，用初始世界和本节点自己的指令段，避免继承列表上一项。
          if (S.independent && src.map && src.choiceParent && !node.state && src.segment) {
            $gameScreen.clear();
            node.state = Object.assign(snap(), S.initialWorld);
            node.state.sw = node.state.sw.slice();
            (src.needs || []).forEach(function (id) { node.state.sw[Number(id)] = true; });
          }
          // 进图期间点过的句子：直接从这里开始，别再播第一句再跳
          var line0 = S.pendingJump;
          S.pendingJump = null;
          if (S.independent && S.mode === 'state' && !S.lines.length) {
            S.done = true;
            notify('end', 0);
          } else if (S.route && line0 == null) {
            S.line = -1;
            staticStep(S.route.first);
          } else replay(line0 == null ? 0 : line0);
          if (S.autoOnReady && !S.pending && !S.error && !S.done) play(true);
          endGo();
        };
        // 不管有没有快照，都先规规矩矩把地图进对——冷启动时地图还是 0，
        // 直接摆快照会和启动流程自己那次进图打架，最后停在起始地图上。
        if (S.playlist && src.map && node.state && node.state.m === src.map && mapSceneReady(src.map)) {
          start();
        } else if (src.choiceParent && node.state) {
          if (src.commonId) S.previewRules = S.previewRules || {};
          if (mapSceneReady(node.state.m)) start();
          else enterMap(node.state.m, 0, node.state.p[0], node.state.p[1], [], start, tok, function (why) {
            S.error = 'enter-' + why;
            notify('error');
            endGo();
          });
        } else if (src.map) {
          enterMap(src.map, src.event, src.px, src.py, src.needs, start, tok, function (why) {
            S.loading = false;
            S.error = 'enter-' + why;
            notify('error');
            endGo();
          }, src.anchor, src.replayParent ? src.dir : undefined);
        } else if (src.commonId) {
          // 引擎的空地图保留原生消息窗、图片和淡入淡出，同时没有地图事件。
          enterMap(0, 0, 0, 0, [], function () {
            $gameScreen.clear();
            node.state = snap();
            // 独立事件没有调用者。避免上一节点的变量、开关和道具串进来。
            if (S.initialWorld) Object.assign(node.state, S.initialWorld);
            // 地图依赖只是提示。先在临时地图上跑原事件，保留条件、变量和选择。
            S.mode = 'event';
            S.previewRules = S.previewRules || {};
            start();
          }, tok, function (why) {
            S.loading = false;
            S.error = 'enter-' + why;
            notify('error');
            endGo();
          });
        } else {
          S.loading = false;
          S.error = 'no-map';
          notify('error');
          endGo();
        }
      })
      .catch(function (e) {
        if (tok !== S.tok) return;
        S.requestId = preview && preview.requestId;
        S.loading = false;
        S.error = String(e);
        notify('error');
        endGo();
      });
  };

  // ---------------------------------------------------------------- 快照
  // 整局跑的时候在每个节点起点记一份；回放时直接 restore，不重放指令。
  // 实测一份 ~2KB（108 个事件的地图 + 开关变量自开关 + 图片 + 队伍）。
  function snap() {
    var p = $gamePlayer, gs = $gameScreen;
    return {
      v: 1,
      m: $gameMap.mapId(),
      sw: $gameSwitches._data.slice(),
      va: $gameVariables._data.slice(),
      ss: JSON.parse(JSON.stringify($gameSelfSwitches._data || {})),
      p: [p._x, p._y, p._direction, p._transparent ? 1 : 0],
      camera: [$gameMap._displayX, $gameMap._displayY, $gameMap._parallaxX, $gameMap._parallaxY,
               $gameMap._scrollRest, $gameMap._scrollDirection, $gameMap._scrollSpeed],
      ev: $gameMap.events().map(function (e) {
        return [e.eventId(), e._pageIndex, e._x, e._y, e._direction, e._pattern, e._erased ? 1 : 0];
      }),
      sc: {
        pics: JSON.parse(JSON.stringify(gs._pictures || {})),
        br: gs._brightness,
        tn: gs._tone ? [gs._tone[0], gs._tone[1], gs._tone[2], gs._tone[3]] : [0, 0, 0, 0],
        fo: gs._fadeOutDuration, fi: gs._fadeInDuration,
        sh: [gs._shake, gs._shakePower, gs._shakeSpeed, gs._shakeDuration],
        wt: [gs._weatherType, gs._weatherPower]
      },
      pt: [
        $gameParty._actors.slice(), $gameParty._gold,
        JSON.parse(JSON.stringify($gameParty._items || {})),
        JSON.parse(JSON.stringify($gameParty._weapons || {})),
        JSON.parse(JSON.stringify($gameParty._armors || {}))
      ],
      tm: $gameTimer._frames,
      // 音乐也算世界状态：MV 换场景时会用地图默认 BGM 盖掉事件切的曲子，
      // 不记下来就会出现「这一节点换了曲子，下一节点又变回去」
      au: (function () {
        var a = window.AudioManager || {};
        var b = a._currentBgm, s2 = a._currentBgs;
        return {
          bgm: b && b.name ? { name: b.name, volume: b.volume, pitch: b.pitch, pan: b.pan } : null,
          bgs: s2 && s2.name ? { name: s2.name, volume: s2.volume, pitch: s2.pitch, pan: s2.pan } : null,
        };
      })()
    };
  }

  function snapshotSettling() {
    var screen = $gameScreen;
    if ($gameMap._needsRefresh || $gamePlayer.isTransferring() ||
        screen._fadeInDuration || screen._fadeOutDuration || screen._toneDuration ||
        screen._flashDuration || screen._shakeDuration || screen._weatherDuration) return true;
    if (screen._pictures.some(function (picture) {
      return picture && (picture._duration || picture._toneDuration);
    })) return true;
    return [$gamePlayer].concat($gameMap.events()).some(function (character) {
      return character.isMoving() || character.isJumping() || character.isMoveRouteForcing();
    });
  }

  function applySnapshot(s, cb) {
    unlockPreviewEvent();
    $gameSwitches._data = s.sw.slice();
    $gameVariables._data = s.va.slice();
    $gameSelfSwitches._data = JSON.parse(JSON.stringify(s.ss || {}));
    $gameParty._actors = s.pt[0].slice();
    $gameParty._gold = s.pt[1];
    $gameParty._items = JSON.parse(JSON.stringify(s.pt[2] || {}));
    $gameParty._weapons = JSON.parse(JSON.stringify(s.pt[3] || {}));
    $gameParty._armors = JSON.parse(JSON.stringify(s.pt[4] || {}));
    $gameTimer._frames = s.tm || 0;

    var paint = function () {
      trace('paint:start');
      var _tp = Date.now();
      var byId = {};
      $gameMap.events().forEach(function (e) { byId[e.eventId()] = e; });
      (s.ev || []).forEach(function (r) {
        var e = byId[r[0]];
        if (!e) return;
        // 事件页必须「强制重套」，不能只把 _pageIndex 赋回去再 refresh()。
        // refresh() 只在页号变化时才 setupPage()：事件被 214 擦除、或被页条件开关
        // 关掉的时候 clearPageSettings() 已经把图清成空（NPC 消失），页号恰好等于
        // 快照里的页号时 refresh 认为「没变化」，图就永远补不回来——表现就是
        // 「结尾 NPC 走了/消失了，跳回前面他也不出现」。所以按快照页号比一次，
        // 连图片是否还在都一起比，不一致就 setupPage 重来。
        var want = r[6] ? -1 : r[1];
        var same = (e._pageIndex === want);
        if (same && want >= 0) {
          try {
            var img = e.page().image;
            var mark = img.tileId > 0 ? ('#' + img.tileId) : (img.characterName || '');
            var cur = e._tileId > 0 ? ('#' + e._tileId) : (e._characterName || '');
            same = (mark === cur);
          } catch (err) {}
        }
        e._erased = !!r[6];
        if (!same) {
          e._pageIndex = want;
          try { e.setupPage(); } catch (err) {}
        }
        // 必须用 setPosition：它会把 _realX/_realY 一起摆到目标格。
        // 只写 _x/_y 的话，_realX 还停在旧位置，下一帧 updateMove 会按
        // distancePerFrame 一格格把它拉过去——看起来就是「NPC 平滑滑到新位置」。
        try {
          e.setPosition(r[2], r[3]);
        } catch (err) {
          e._x = r[2]; e._y = r[3]; e._realX = r[2]; e._realY = r[3];
        }
        // 朝向/图案放在页面设置之后：setupPage() 会按页面的 image 重新定这两个。
        e._direction = r[4];
        e._pattern = r[5];
        // 移动路线 / 跳跃 / 等待都不能跨快照延续：留着的话读缓存之后
        // NPC 会接着把剩下的路线走完（sprite 又滑一段）
        e._moveRouteForcing = false;
        e._moveRoute = null;
        e._originalMoveRoute = null;
        e._moveRouteIndex = 0;
        e._waitCount = 0;
        e._jumpCount = 0;
      });
      // 直接恢复队伍成员绕过 addActor/removeActor，跟随者需要重新绑定贴图。
      $gamePlayer.refresh();
      $gamePlayer.locate(s.p[0], s.p[1]);
      $gamePlayer._moveRouteForcing = false;
      $gamePlayer._moveRoute = null;
      $gamePlayer._originalMoveRoute = null;
      $gamePlayer._moveRouteIndex = 0;
      $gamePlayer._waitCount = 0;
      $gamePlayer._jumpCount = 0;
      $gamePlayer.setDirection(s.p[2]);
      $gamePlayer.setTransparent(!!s.p[3]);
      $gamePlayer.center(s.p[0], s.p[1]);
      $gameMap._scrollRest = 0;
      if (s.camera) {
        $gameMap._displayX = s.camera[0];
        $gameMap._displayY = s.camera[1];
        $gameMap._parallaxX = s.camera[2];
        $gameMap._parallaxY = s.camera[3];
        $gameMap._scrollRest = s.camera[4];
        $gameMap._scrollDirection = s.camera[5];
        $gameMap._scrollSpeed = s.camera[6];
      }

      var gs = $gameScreen;
      gs.clearPictures();
      Object.keys(s.sc.pics || {}).forEach(function (k) {
        try {
          var raw = s.sc.pics[k];
          if (!raw) return;
          // 快照里是纯 JSON，直接塞回去会变成「没有 update 方法」的对象，
          // 下一帧 updatePictures 就抛 picture.update is not a function。
          // 必须还原成真的 Game_Picture 实例，再把字段搬进去。
          var pic = window.Game_Picture ? new Game_Picture() : raw;
          if (pic !== raw) {
            Object.keys(raw).forEach(function (f) {
              pic[f] = raw[f];
            });
          }
          gs._pictures[k] = pic;
        } catch (e) {}
      });
      gs._brightness = s.sc.br;
      if (s.sc.tn) gs._tone = s.sc.tn.slice();
      gs._fadeOutDuration = s.sc.fo || 0;
      gs._fadeInDuration = s.sc.fi || 0;
      gs._shake = s.sc.sh[0]; gs._shakePower = s.sc.sh[1];
      gs._shakeSpeed = s.sc.sh[2]; gs._shakeDuration = s.sc.sh[3];
      gs._weatherType = s.sc.wt[0]; gs._weatherPower = s.sc.wt[1];

      $gameMessage.clear();
      $gameMap.requestRefresh();

      // 音乐最后压：换场景时 Game_Map.autoplay() 已经用地图默认曲播过一遍
      try {
        if (s.au) {
          if (s.au.bgm && s.au.bgm.name) AudioManager.playBgm(s.au.bgm);
          else if (s.au.bgm === null) AudioManager.stopBgm();
          if (s.au.bgs && s.au.bgs.name) AudioManager.playBgs(s.au.bgs);
          else if (s.au.bgs === null) AudioManager.stopBgs();
        }
      } catch (e) {}

      // 摆完快照要等第一条对话出来再报 ready：这里的 ready 会让外面把
      // 「加载中」遮罩收掉，抢在对话前面报就会看到「空地图 + 没有对话框」
      if (!S.ff && !S.waiting) notify('ready');
      if (cb) cb();
      trace('paint:end@' + (Date.now() - _tp) + 'ms');
    };

    if (mapSceneReady(s.m)) {
      paint();
      return;
    }

    // 让引擎完成传送和图层初始化，再恢复快照。提前 setup 会使旧场景误判为就绪。
    trace('snapTo:' + s.m + '@cur' + ($gameMap ? $gameMap.mapId() : -1));
    stopReplay();
    S.active = null;
    enterMap(s.m, 0, s.p[0], s.p[1], [], paint, S.tok, function (why) {
      if (cb) cb('snapshot-' + why);
    });
  }

  // 生成一个节点的状态：从父快照出发 → 传送到位 → 跑前缀 → 到站拍照
  var BASE = null;

  window.stageGenerate = function (nodeId, cb) {
    fetch('/api/gen/' + encodeURIComponent(nodeId))
      .then(function (r) { return r.json(); })
      .then(function (j) {
        // need 优先：页面靠它识别「缺父节点 / 缺基准状态」
        if (!j || !j.ok) return cb((j && (j.need || j.error)) || 'gen-fail');
        var node = j.node;
        S.node = node;
        S.lines = node.lines || [];
        S.tok = (S.tok || 0) + 1;
        var tok = S.tok;
        S.mode = (node.source && node.source.startCmd != null) ? 'event' : 'state';
        S.pickChoice = 0;

        var finish = function (err, st) {
          S.genMode = false;
          S.genCb = null;
          if (tok === S.tok) cb(err, st, S.trace.slice(-8).join('|'));
        };

        // 生成时先跑父边上的无台词前置页。这些是地图上的踩点格 →
        // 公共事件，里面全是开关和移动路线：不跑的话 NPC 不会走到这一页该在的位置。
        // 按前置页所在地图执行；独立解释器发出的传送会由引擎正常处理。
        var runPre = function (fn) {
          var units = j.pre || [];
          var i = 0;
          var next = function () {
            if (tok !== S.tok) return;
            if (i >= units.length) return fn();
            var u = units[i++];
            if (u[0] && u[0] !== $gameMap.mapId()) {
              enterMap(u[0], u[1], null, null, [], function () {
                run(u);
              }, tok, function (why) {
                finish('pre-enter-' + why, null);
              });
              return;
            }
            run(u);
          };
          var run = function (u) {
            if (tok !== S.tok) return;
            var list = null;
            try {
              var ev = $dataMap.events[u[1]];
              var pg = ev && ev.pages && ev.pages[u[2]];
              list = pg && pg.list;
            } catch (e) {}
            if (!list) return next();
            var it = new Game_Interpreter();
            try {
              it.setup(list, u[1]);
            } catch (e) {
              return next();
            }
            var t0 = Date.now();
            var step = function () {
              if (tok !== S.tok) return;
              if (!mapSceneReady($gameMap.mapId())) {
                var waitingSince = Date.now();
                waitFor(function () {
                  return tok !== S.tok || mapSceneReady($gameMap.mapId());
                }, function () {
                  t0 += Date.now() - waitingSince;
                  step();
                }, ENTER_TIMEOUT, function () {
                  finish('pre-scene-timeout', null);
                });
                return;
              }
              S.genPre = it;
              try { it.update(); } catch (e) {} finally { S.genPre = null; }
              if (!mapSceneReady($gameMap.mapId())) return setTimeout(step, 16);
              if (it.isRunning() && Date.now() - t0 < 4000) return setTimeout(step, 16);
              trace('gen:pre@' + u[0] + 'e' + u[1] + 'p' + u[2]);
              next();
            };
            step();
          };
          next();
        };

        // 每个事件页或选项段都拍「入口」，有后续依赖的节点还要跑完拍「出口」。
        // 子节点拿父节点的出口当起点，所以每一页在全游戏里只真跑一次，
        // 相对的移动路线不会被上一层再叠一遍。
        //
        // 关键：父节点出口已经在**同一张图**上时，绝不能再 enterMap。
        // 进图 = 重新传送 + $gameMap.setup 按地图数据重建事件，会把父状态里
        // 玩家的位置、NPC 走过之后的站位、事件的当前页全部冲回作者摆的原样，
        // 于是每个节点的入口都变成「这张图刚进来的样子」（55 个 map3 节点全站在
        // (15,5) 就是这么来的）。同图就直接从父出口接着跑。
        // 踩点页跑完之后，事件本身可能已经被移动路线挪走了（CE6 就把 ev35 从
        // (6,21) 挪到了别处）。所以要**跑完 pre 再摆玩家**。
        //
        var begin = function (prepErr) {
          if (tok !== S.tok) return cb('stale');
          if (prepErr) return finish(String(prepErr), null);
          var src = node.source || {};
          if (!src.map && !src.commonId) return cb('no-map');
          S.genMode = true;
          S.genCb = null;          // 整页跑法自己收尾，不走到站钩子
          stopReplay();
          S.active = null;
          // 同一事件的后续段保留选择前的地图、角色位置、开关和图片。
          if (src.choiceParent) return beginUnitRun();
          if (src.commonId) {
            return enterMap(0, 0, 0, 0, [], function () {
              $gameScreen.clear();
              beginUnitRun();
            }, tok, function (why) { finish('enter-' + why, null); });
          }
          var arrive = function (syntheticTransfer) {
            if (tok !== S.tok) return;
            (src.needs || []).forEach(function (id) {
              $gameSwitches.setValue(Number(id), true);
            });
            $gameMap.refreshIfNeeded();
            var interactive = src.trigger === 0 || src.trigger === 1 || src.trigger === 2;
            // 补上跳图到手动触发事件时省略的入场淡入。
            var screen = $gameScreen;
            if (syntheticTransfer && interactive && screen._brightness === 0 &&
                !screen._fadeInDuration && !screen._fadeOutDuration) {
              screen.startFadeIn(1);
              screen.updateFadeIn();
            }
            placeByLanding(node);
            settleGenerationVisuals();
            beginUnitRun();
          };
          runPre(function () {
            if ($gameMap.mapId() === src.map) {
              trace('gen:inherit@' + src.map);
              arrive(false);
              return;
            }
            trace('gen:enter@' + src.map + '<-' + $gameMap.mapId());
            enterMap(src.map, src.event, src.px, src.py, [], function () {
              arrive(true);
            }, tok, function (why) {
              finish('enter-' + why, null);
            }, src.anchor, src.replayParent ? src.dir : undefined);
          });
        };

        var started = 0;
        var lastIdx = -1;
        var stall = 0;
        var unitDone = false;

        var beginUnitRun = function () {
          var list = pageListFor(node);
          if (!list) {
            finish('no-page', null);
            return;
          }
          S.in = node.source.choiceParent ? j.parentState : snap();
          if (j.needsExit === false) {
            S.ff = false;
            S.phase = 'idle';
            trace('unit:entry-only');
            finish(null, { in: S.in });
            return;
          }
          stopReplay();
          if (!node.source.choiceParent) $gameScreen.clearPictures();
          S.active = null;
          S.msgCount = 0;
          S.target = 0;
          S.line = 0;
          S.done = false;
          S.error = null;
          S.mode = 'event';
          S.ff = true;
          S.phase = 'run';
          S.genChoices = new Set();
          S.pickChoice = S.pickChoice || 0;
          S.routeFrames = 0;
          S.routeStuck = 0;

          var it = new Game_Interpreter();
          try {
            it.setup(list, (node.source || {}).event || 0);
          } catch (e) {
            finish('interp: ' + e.message, null);
            return;
          }
          S.active = it;
          $gameMap._interpreter = it;
          started = Date.now();
          lastIdx = -1;
          stall = 0;
          trace('unitStart:' + list.length);
          setTimeout(waitUnit, 60);
        };

        var finishUnit = function (why) {
          if (unitDone) return;
          unitDone = true;
          S.ff = false;
          S.phase = 'idle';
          S.genMode = false;
          trace('unit:' + (why || 'end') + ':' + ($gameMap ? $gameMap.mapId() : -1));
          if (why !== 'end') {
            if (S.active) S.active.clear();
            S.active = null;
            stopReplay();
            return finish(why, null);
          }
          settleGenerationVisuals();
          var screen = $gameScreen;
          var fadeFrames = Math.max(screen._fadeInDuration, screen._fadeOutDuration);
          // 页已执行完且画面收起时，走完普通淡入淡出的剩余帧即可取快照。
          if (why === 'end' && !renderEnabled && !$gamePlayer.isTransferring() && fadeFrames <= 24) {
            for (var frame = 0; frame < fadeFrames; frame++) {
              screen.updateFadeOut();
              screen.updateFadeIn();
            }
          }
          var deadline = Date.now() + 260;
          var fadeDeadline = deadline + 400;
          var saveWhenSettled = function () {
            if (tok !== S.tok) return;
            var now = Date.now();
            // 常见淡入淡出需要 24 帧，旧的 260ms 可能会拍到半黑画面。
            var fading = screen._fadeInDuration || screen._fadeOutDuration;
            if ((now < deadline || (fading && now < fadeDeadline)) && snapshotSettling()) {
              setTimeout(saveWhenSettled, 16);
              return;
            }
            finish(null, { in: S.in, out: snap() });
          };
          saveWhenSettled();
        };

        var waitUnit = function () {
          if (tok !== S.tok) return;
          if (unitDone) return;
          var it = S.active;
          if (!mapSceneReady($gameMap.mapId())) {
            if (Date.now() - started > 90000) return finishUnit('transfer-timeout');
            return setTimeout(waitUnit, 50);
          }
          if (it && !chainRunning(it)) return finishUnit('end');
          var idx = '';
          for (var child = it; child; child = child._childInterpreter) {
            idx += '/' + child._index + ':' + child._waitCount;
          }
          if (idx === lastIdx) {
            stall++;
          } else {
            lastIdx = idx;
            stall = 0;
          }
          // 主解释器等待公共事件时下标不变，子解释器仍可能在执行或倒计时。
          if (stall > 120 && Date.now() - started > 2500) return finishUnit('stall@' + idx);
          if (Date.now() - started > 90000) return finishUnit('timeout');
          setTimeout(waitUnit, 50);
        };

        if (node.source.choiceParent && j.parentState && !j.needsExit) {
          return finish(null, { in: j.parentState });
        }
        if (j.parentState) {
          applySnapshot(j.parentState, function (prepErr) {
            begin(prepErr);
          });
        } else {
          // 深度 0：生成开始时引擎本来就是新游戏，直接进地图，不做任何重置
          begin();
        }
      })
      .catch(function (e) { cb(String(e), null, S.trace.slice(-8).join('|')); });
  };

  window.stageTrace = function () { return S.trace.slice(-10).join('|'); };

  // 基准状态：新游戏 + 站在起始地图上。所有深度 0 的节点都从它出发。
  // 只能在还没跑过任何节点时抓（那时引擎本来就是新游戏）。
  window.stageMakeBase = function (cb) {
    var tok = (S.tok = (S.tok || 0) + 1);
    var ds = window.$dataSystem || {};
    var mapId = ds.startMapId || 2;
    enterMap(mapId, 0, ds.startX || 0, ds.startY || 0, [], function () {
      if (tok !== S.tok) return cb('stale');
      setTimeout(function () {
        S.touched = true;
        cb(null, snap());
      }, 400);
    }, tok, function (why) {
      cb('enter-' + why);
    });
  };

  window.stageSnap = snap;
  window.stageRestore = applySnapshot;

  var pauseStarted = 0;
  var pausedTime = 0;
  var pausedAudio = null;
  var pausedMedia = new Set();

  function previewNow() {
    return (S.paused ? pauseStarted : Date.now()) - pausedTime;
  }

  function whenPreviewRuns(callback) {
    if (S.paused) waitFor(function () { return true; }, callback);
    else callback();
  }

  function pauseMedia(media) {
    if (media.paused || media.ended) return;
    pausedMedia.add(media);
    media.pause();
  }

  function onMediaPlay(event) {
    if (S.paused && event.target instanceof HTMLMediaElement) pauseMedia(event.target);
  }

  document.addEventListener('play', onMediaPlay, true);
  window.stagePause = function (paused) {
    if (S.paused === paused) return;
    S.paused = paused;
    if (paused) {
      pauseStarted = Date.now();
      pausedAudio = window.WebAudio && WebAudio._context;
      if (pausedAudio && pausedAudio.state !== 'closed') pausedAudio.suspend().catch(function () {});
      document.querySelectorAll('audio, video').forEach(pauseMedia);
      var htmlAudio = window.Html5Audio && Html5Audio._audioElement;
      if (htmlAudio) {
        htmlAudio.addEventListener('play', onMediaPlay);
        pauseMedia(htmlAudio);
      }
    } else {
      pausedTime += Date.now() - pauseStarted;
      if (window.Input) Input.clear();
      if (window.TouchInput) TouchInput.clear();
      if (pausedAudio && pausedAudio.state !== 'closed') pausedAudio.resume().catch(function () {});
      pausedAudio = null;
      pausedMedia.forEach(function (media) {
        var playback = media.play();
        if (playback) playback.catch(function () {});
      });
      pausedMedia.clear();
    }
  };

  function patchPreviewClock() {
    var updateMain = SceneManager.updateMain;
    SceneManager.updateMain = function () {
      if (!S.paused) return updateMain.apply(this, arguments);
      // MV 自己排下一帧，仍需更新计时基准，避免恢复后补跑暂停期间的帧。
      if (typeof this.requestUpdate === 'function') {
        if (this._getTimeInMsWithoutMobileSafari) this._currentTime = this._getTimeInMsWithoutMobileSafari();
        this.requestUpdate();
      }
    };
  }

  // 只控制绘制，地图、事件、动画计时与场景切换沿用引擎更新循环。
  var renderEnabled = true;
  window.stageRender = function (enabled) { renderEnabled = enabled !== false; };
  function patchRender() {
    if (typeof Graphics._canRender === 'function') {
      var canRender = Graphics._canRender;
      Graphics._canRender = function () {
        return !S.paused && !S.holdFrame && renderEnabled && canRender.apply(this, arguments);
      };
    } else if (typeof Graphics.render === 'function') {
      var render = Graphics.render;
      Graphics.render = function () {
        if (renderEnabled && !S.holdFrame) return render.apply(this, arguments);
        this._skipCount = 0;
        this._rendered = false;
        this.frameCount++;
      };
    }
  }

  // 后台生成时画面收起来，声音也得一起收，不然用户会被一整局 BGM/SE 砸着
  var SOUND_ON = true;
  window.stageSound = function (on) {
    SOUND_ON = on !== false;
    try {
      var W = window.WebAudio;
      if (W && typeof W.setMasterVolume === 'function') W.setMasterVolume(SOUND_ON ? 1 : 0);
      else if (W) {
        W._masterVolume = SOUND_ON ? 1 : 0;
        if (W._masterGainNode) W._masterGainNode.gain.value = SOUND_ON ? 1 : 0;
      }
    } catch (e) {}
    try {
      var H = window.Html5Audio;
      if (H && typeof H.setMasterVolume === 'function') H.setMasterVolume(SOUND_ON ? 1 : 0);
    } catch (e) {}
    try {
      // 有的插件自己播 <audio>，一并压掉
      var list = document.getElementsByTagName('audio');
      for (var i = 0; i < list.length; i++) {
        try { list[i].muted = !SOUND_ON; } catch (e) {}
      }
    } catch (e) {}
  };
  window.stageSoundState = function () { return SOUND_ON; };

  window.stageNext = next;
  window.stagePrev = prev;
  window.stageJump = jump;
  window.stagePlay = function (on) {
    // 操作针对最近一次选中的节点。旧场景还没退出时不要启动它的计时器。
    if (S.pending) S.pending.auto = !!on;
    else if (S.busy) S.autoOnReady = !!on;
    else play(on);
  };
  window.stageEndPlaylist = function () {
    prefetched = null;
    S.playlist = false;
    S.autoOnReady = false;
    if (S.playing) play(false);
    if (S.pending && S.pending.preview && S.pending.preview.playlist) S.pending = null;
  };
  window.stageState = function () {
    return { node: S.node && S.node.id, line: S.line, total: S.lines.length, mode: S.mode };
  };

  // ---------------------------------------------------------------- 启动

  patchBoot();
  if (window.SceneManager && SceneManager.updateMain) patchPreviewClock();
  if (window.Graphics) patchRender();

  window.addEventListener('load', function () {
    // 全局对象齐了才能往下走：
    //   MV   —— `$gameParty` 之类只有 setupNewGame() 才建，所以得我们调一次；
    //   MZ   —— Scene_Boot 会自己 setupNewGame，我们早跑一步会撞在半成品状态上
    //           （`Cannot read properties of null (reading 'length')`）。
    var booted = function () {
      var mz = typeof SceneManager.requestUpdate !== 'function';
      if (mz) {
        // MZ 必须等 **Scene_Boot 自己跑完**：它负责 setupNewGame() + loadSystemImages()
        // + Graphics.resize(screenWidth, screenHeight)。我们抢先 setupNewGame() 会让
        // Scene_Boot 后面的 resize 永远不执行 → `Graphics._width/_height` 是 0 →
        // canvas 的 CSS 尺寸 0px → 真 GPU 下就是「一片黑、没有画面」
        // （headless 因为慢反而躲过了这个竞态，所以之前没发现）。
        if (!(window.$gameParty && window.$gameSwitches && window.$gameMap)) return false;
        if (!(window.Graphics && Graphics._width > 0 && Graphics._height > 0)) {
          try {
            var adv = ($dataSystem && $dataSystem.advanced) || {};
            if (adv.screenWidth && adv.screenHeight) {
              Graphics.resize(adv.screenWidth, adv.screenHeight);
              trace('resize:' + Graphics._width + 'x' + Graphics._height);
            }
          } catch (e) {}
          return !!(window.Graphics && Graphics._width > 0);
        }
        try {
          if (typeof ColorManager.loadWindowskin === 'function' && !ColorManager._windowskin) {
            ColorManager.loadWindowskin();
            trace('windowskin');
          }
        } catch (e) {}
        return true;
      }
      if (window.$gameParty && window.$gameSwitches && window.$gameMap) {
        // MZ 的窗口颜色是拿 Window 位图的像素算的（ColorManager.textColor →
        // `_windowskin.getPixel`）。正常是 Scene_Boot.loadSystemImages() 里加载，
        // 但我们抢跑一次 setupNewGame 就可能绕过它，之后建任何窗口都会炸在
        // createContents → normalColor（实测：跨图时 Scene_Map 永远 isReady=false）。
        try {
          if (
            window.ColorManager &&
            typeof ColorManager.loadWindowskin === 'function' &&
            !ColorManager._windowskin
          ) {
            ColorManager.loadWindowskin();
            trace('windowskin');
          }
        } catch (e) {}
        return true;
      }
      try {
        if (window.DataManager && DataManager.isDatabaseLoaded()) DataManager.setupNewGame();
      } catch (e) {
        S.error = 'setup: ' + (e && e.message);
      }
      return !!(window.$gameParty && window.$gameSwitches && window.$gameMap);
    };
    waitFor(
      booted,
      function () {
        // MZ 在 Scene_Boot.resizeScreen 中应用游戏的窗口倍率。预览由外层
        // iframe 统一缩放，内部画布要保持原始分辨率，否则会被裁切。
        if (window.Graphics && typeof Graphics.defaultScale === 'number' && Graphics.defaultScale !== 1) {
          Graphics.defaultScale = 1;
        }
        try {
          if (window.$gameScreen) $gameScreen.clear();
        } catch (e) {}
        S.ready = true;
        window.stageReady = true;
        // 上一轮如果撞在半成品状态上报过 setup 错，这里已经补上对象了，别再挂着
        if (S.error && /^setup:/.test(String(S.error))) S.error = null;
        trace('newGame');
        try {
          var initial = snap();
          S.initialWorld = { sw: initial.sw, va: initial.va, ss: initial.ss, pt: initial.pt, tm: initial.tm };
        } catch (err) { trace('initialWorld:' + err); }
        notify('booted');
        var q = /[?&]node=([^&]+)/.exec(location.search);
        if (q) {
          var auto = /[?&]play=1/.test(location.search);
          window.stageGo(decodeURIComponent(q[1]), auto);
        }
      },
      30000
    );
  });
})();
