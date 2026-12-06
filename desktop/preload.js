// 只做一件事：把拖进来的 File 换回磁盘上的真实路径。
// 浏览器沙箱里拿不到路径，这是 Electron 相对网页的唯一硬优势。
const { contextBridge, webUtils } = require('electron');

contextBridge.exposeInMainWorld('stageApp', {
  getPathForFile(file) {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch (e) {
      return '';
    }
  },
  platform: process.platform,
});
