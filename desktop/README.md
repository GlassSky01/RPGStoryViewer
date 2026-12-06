# 桌面版

## 开发启动

桌面开发需要 Windows、Python、Node.js 和 npm。从项目根目录运行以下命令。

```powershell
cd desktop
npm ci
npm start
```

## 导入游戏

- 点击首页箭头选择游戏文件夹。
- 粘贴游戏目录或 `Game.exe` 的路径，再点「打开」或按回车。
- 将游戏文件夹或 `Game.exe` 拖进窗口。

点击左侧节点，在右侧回放。「关闭剧情图」返回首页，磁盘上的缓存可供下次打开时使用。缓存位置与 [Web 服务](../src/stage/README.md#本地数据) 相同。

## 打包

从项目根目录运行以下命令。修改服务端、网页或回放驱动后，先重新打包服务端。

```powershell
python -m pip install PyInstaller
python pack_server.py
cd desktop
npm ci
npm run pack
```

服务端生成到 `desktop\resources\server\`。桌面版生成到 `desktop\dist\剧情节点图-win32-x64\`，可直接运行其中的 `剧情节点图.exe`。分发时复制整个产物目录。

## 启动排障

查看 `%TEMP%\stage-electron.log`。日志停在 `boot` 时，可在产物目录中单独运行 `resources\server\stage-server.exe` 查看服务端报错。若环境变量中设置了 `ELECTRON_RUN_AS_NODE=1`，请在启动前取消该变量。
