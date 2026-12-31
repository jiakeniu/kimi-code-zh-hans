'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const KIMI_EXTENSION_ID = 'moonshot-ai.kimi-code';
const KIMI_DIR_PREFIX = 'moonshot-ai.kimi-code-';

/**
 * 定位 Kimi Code 扩展及其 dist/webview.js。
 */
class Locator {
  getExtension() {
    return vscode.extensions.getExtension(KIMI_EXTENSION_ID);
  }

  getExtensionPath() {
    const ext = this.getExtension();
    if (ext) return ext.extensionPath;

    // 备用：直接扫扩展目录（VS Code API 找不到时）
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const dirs = [
      path.join(home, '.vscode', 'extensions'),
      path.join(home, '.vscode-insiders', 'extensions'),
      path.join(home, '.vscode-server', 'extensions'),
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        const obFile = path.join(dir, '.obsolete');
        const obsolete = fs.existsSync(obFile) ? JSON.parse(fs.readFileSync(obFile, 'utf8')) : {};
        const matches = fs
          .readdirSync(dir)
          .filter((name) => name.toLowerCase().startsWith(KIMI_DIR_PREFIX) && !obsolete[name])
          .sort();
        const latest = matches[matches.length - 1];
        if (latest) {
          const full = path.join(dir, latest);
          if (fs.statSync(full).isDirectory()) return full;
        }
      } catch (e) {
        // 忽略目录读取错误，继续尝试下一个目录
      }
    }
    return null;
  }

  getVersion() {
    const ext = this.getExtension();
    if (ext && ext.packageJSON) return ext.packageJSON.version || null;

    const extPath = this.getExtensionPath();
    if (!extPath) return null;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(extPath, 'package.json'), 'utf8'));
      return pkg.version || null;
    } catch (e) {
      return null;
    }
  }

  getWebviewFile() {
    const extPath = this.getExtensionPath();
    if (!extPath) return null;
    const file = path.join(extPath, 'dist', 'webview.js');
    return fs.existsSync(file) ? file : null;
  }

  getExtensionJsFile() {
    const extPath = this.getExtensionPath();
    if (!extPath) return null;
    const file = path.join(extPath, 'dist', 'extension.js');
    return fs.existsSync(file) ? file : null;
  }

  getPackageJsonFile() {
    const extPath = this.getExtensionPath();
    if (!extPath) return null;
    const file = path.join(extPath, 'package.json');
    return fs.existsSync(file) ? file : null;
  }
}

module.exports = Locator;
