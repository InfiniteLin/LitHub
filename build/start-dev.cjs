'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function copyRuntime(source, destination) {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(to);
      copyRuntime(from, to);
    } else {
      fs.copyFileSync(from, to);
    }
  }
}

function runtimeFiles(source, relative = '') {
  const files = [];
  for (const entry of fs.readdirSync(path.join(source, relative), { withFileTypes: true })) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...runtimeFiles(source, name));
    else files.push({ name, size: fs.statSync(path.join(source, name)).size });
  }
  return files;
}

function readyRuntime(directory, files) {
  try {
    const marker = fs.readFileSync(path.join(directory, '.lithub-ready.json'), 'utf8');
    return marker === JSON.stringify(files) && files.every(file => {
      const stat = fs.statSync(path.join(directory, file.name));
      return stat.isFile() && stat.size === file.size;
    });
  } catch {
    return false;
  }
}

function windowsRuntime(executable, version = require('electron/package.json').version,
                        cache = path.join(os.tmpdir(), 'lithub-dev-electron')) {
  const source = path.dirname(executable);
  const files = runtimeFiles(source);
  const prefix = `${version}-${process.arch}-`;
  fs.mkdirSync(cache, { recursive: true });
  for (const entry of fs.readdirSync(cache, { withFileTypes: true })) {
    const directory = path.join(cache, entry.name);
    if (entry.isDirectory() && entry.name.startsWith(prefix) && readyRuntime(directory, files)) {
      return path.join(directory, 'electron.exe');
    }
  }

  // Electron can exit before loading main.js when launched from the workspace.
  // Concurrent starts each prepare a private directory without renaming over a cache.
  const runtime = fs.mkdtempSync(path.join(cache, prefix));
  try {
    copyRuntime(source, runtime);
    fs.writeFileSync(path.join(runtime, '.lithub-ready.json'), JSON.stringify(files));
    if (!readyRuntime(runtime, files)) throw new Error('Electron 缓存文件不完整，请重新运行 npm run dev');
  } catch (error) {
    if (path.dirname(path.resolve(runtime)) === path.resolve(cache)) {
      try { fs.rmSync(runtime, { recursive: true, force: true }); } catch {}
    }
    throw error;
  }
  return path.join(runtime, 'electron.exe');
}

function startDev() {
  let executable = require('electron');
  if (process.platform === 'win32' && !process.env.ELECTRON_OVERRIDE_DIST_PATH) {
    executable = windowsRuntime(executable);
  }

  const child = spawn(executable, ['.', ...process.argv.slice(2)], { stdio: 'inherit' });
  child.on('error', error => {
    console.error('无法启动 Electron：', error.message);
  });
  child.on('close', (code, signal) => {
    if (code !== 0) console.error(`Electron 启动进程退出（${signal ?? code}）。`);
    process.exitCode = code ?? 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGUSR2']) {
    process.on(signal, () => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    });
  }
}

if (require.main === module) startDev();
module.exports = { windowsRuntime };
