'use strict';

// 把整个桌面壳打成 dist/剧情节点图-win32-x64/
// 先跑 python ../pack_server.py 生成 resources/server/stage-server.exe

const path = require('node:path');
const fs = require('node:fs');
const { packager } = require('@electron/packager');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'dist');

(async () => {
  const serverExe = path.join(ROOT, 'resources', 'server', 'stage-server.exe');
  if (!fs.existsSync(serverExe)) {
    console.error('缺少 resources/server/stage-server.exe');
    console.error('先执行：python ..\\pack_server.py');
    process.exit(1);
  }

  const made = await packager({
    dir: ROOT,
    out: OUT,
    name: '剧情节点图',
    platform: 'win32',
    arch: 'x64',
    overwrite: true,
    asar: true,
    prune: true,
    // 断网时用本地缓存的 electron 压缩包：STAGE_ELECTRON_ZIP_DIR=<放 electron-vXX-win32-x64.zip 的目录>
    ...(process.env.STAGE_ELECTRON_ZIP_DIR
      ? { electronZipDir: process.env.STAGE_ELECTRON_ZIP_DIR }
      : {}),
    appVersion: require('./package.json').version,
    extraResource: [path.join(ROOT, 'resources', 'server')],
    ignore: [/^\/dist($|\/)/, /^\/\.npm-cache($|\/)/, /^\/resources($|\/)/, /^\/pack\.js$/],
    win32metadata: {
      CompanyName: 'rpgcg',
      FileDescription: 'RPG Maker MV 剧情节点图',
      ProductName: '剧情节点图',
      InternalName: 'rpg-stage',
      OriginalFilename: '剧情节点图.exe',
    },
  });

  console.log('打包完成：');
  for (const p of made) console.log('  ' + p);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
