'use strict';

const { app, BrowserWindow, Menu, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');

const os = require('node:os');

const APP_TITLE = '剧情节点图';
const LOGFILE = path.join(os.tmpdir(), 'stage-electron.log');
let serverProc = null;
let serverLog = [];
let win = null;

function log(...parts) {
  const line = new Date().toISOString().slice(11, 19) + '  ' + parts.join(' ');
  try {
    fs.appendFileSync(LOGFILE, line + '\n');
  } catch (e) {
    /* ignore */
  }
}

// 第一行就写日志：如果这个文件都没出现，说明 Electron 根本没跑起来
log('module loaded, exe=' + process.execPath + ' argv=' + process.argv.join(' '));

// ---------------------------------------------------------------- 服务端

function pickPort() {
  const fixed = Number(process.env.STAGE_PORT || 0);
  if (fixed > 0) return Promise.resolve(fixed);
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function serverTarget() {
  if (app.isPackaged) {
    const exe = path.join(process.resourcesPath, 'server', 'stage-server.exe');
    if (fs.existsSync(exe)) return { cmd: exe, args: [], cwd: path.dirname(exe) };
  }
  // 开发模式：直接跑源码（仓库根/src/stage）
  const proj = path.join(__dirname, '..', 'src', 'stage');
  return { cmd: 'python', args: ['-m', 'stage', 'serve'], cwd: proj };
}

function startServer(port) {
  return new Promise((resolve, reject) => {
    const t = serverTarget();
    const args = t.args.concat(['--port', String(port), '--no-open']);
    serverLog = [];

    let settled = false;
    const done = (err, url) => {
      if (settled) return;
      settled = true;
      err ? reject(err) : resolve(url);
    };

    try {
      serverProc = spawn(t.cmd, args, {
        cwd: t.cwd,
        windowsHide: true,
        env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return done(e);
    }

    const onData = (buf) => {
      const text = buf.toString('utf8');
      serverLog.push(text);
      if (serverLog.length > 200) serverLog.shift();
      const m = /STAGE_URL=(\S+)/.exec(text);
      if (m) done(null, m[1]);
    };
    serverProc.stdout.on('data', onData);
    serverProc.stderr.on('data', onData);

    serverProc.on('error', (e) => done(new Error('启动失败：' + e.message)));
    serverProc.on('exit', (code) => {
      if (!settled) {
        done(new Error('服务端退出（code ' + code + '）\n\n' + serverLog.join('').slice(-1500)));
      }
    });

    // 兜底：15 秒还没吐 URL 就直接探端口
    setTimeout(() => {
      if (settled) return;
      const url = `http://127.0.0.1:${port}/`;
      fetch(url + 'api/ping')
        .then((r) => (r.ok ? done(null, url) : null))
        .catch(() => {});
    }, 15000);

    setTimeout(() => {
      if (!settled) done(new Error('服务端 40 秒没有响应\n\n' + serverLog.join('').slice(-1500)));
    }, 40000);
  });
}

function stopServer() {
  const p = serverProc;
  serverProc = null;
  if (!p || p.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      p.kill('SIGTERM');
    }
  } catch (e) {
    /* ignore */
  }
}

// ---------------------------------------------------------------- 窗口

function createWindow(url) {
  win = new BrowserWindow({
    width: 1520,
    height: 940,
    minWidth: 1080,
    minHeight: 660,
    title: APP_TITLE,
    backgroundColor: '#0f1115',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());
  win.loadURL(url);

  // 不要把拖进来的文件当成导航目标
  win.webContents.on('will-navigate', (e, target) => {
    if (!target.startsWith(url.replace(/\/$/, ''))) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/i.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });

  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) {
      win.webContents.toggleDevTools();
      e.preventDefault();
    }
    if (input.type === 'keyDown' && input.key === 'F5') {
      win.webContents.reload();
      e.preventDefault();
    }
  });

  win.on('closed', () => {
    win = null;
  });
}

// ---------------------------------------------------------------- 生命周期

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  log('boot', app.getVersion(), 'packaged=' + app.isPackaged);

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.rpgcg.stage');
    Menu.setApplicationMenu(null);

    let url;
    try {
      const port = await pickPort();
      log('port', port);
      url = await startServer(port);
      log('server ready', url);
    } catch (err) {
      log('server failed', String(err.message || err));
      dialog.showErrorBox('启动失败', String(err.message || err));
      app.quit();
      return;
    }
    createWindow(url);
  });

  process.on('uncaughtException', (e) => log('uncaught', e && e.stack ? e.stack : String(e)));
  process.on('unhandledRejection', (e) => log('rejection', e && e.stack ? e.stack : String(e)));

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', stopServer);
  app.on('will-quit', stopServer);
  process.on('exit', stopServer);
}
