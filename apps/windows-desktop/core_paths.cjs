const fs = require('node:fs');
const path = require('node:path');

function getElectronApp() {
  try {
    const electronMod = require('electron');
    if (electronMod && typeof electronMod === 'object' && electronMod.app) {
      return electronMod.app;
    }
  } catch {
    // Running outside Electron (e.g. Node unit tests)
  }
  return null;
}

function hasFfmpegBinaries(dir) {
  if (!dir) return false;
  return (
    fs.existsSync(path.join(dir, 'vendor', 'ffmpeg', 'bin', 'ffmpeg.exe')) &&
    fs.existsSync(path.join(dir, 'vendor', 'ffmpeg', 'bin', 'ffprobe.exe'))
  );
}

function hasFrozenHostAgent(dir) {
  if (!dir) return false;
  return fs.existsSync(path.join(dir, 'host-agent-bin', 'campus-host-agent.exe'));
}

function hasHostRuntime(dir) {
  if (!dir) return false;
  return (
    (hasFrozenHostAgent(dir) || fs.existsSync(path.join(dir, 'host-agent', 'agent.py'))) &&
    fs.existsSync(path.join(dir, 'vendor', 'ffmpeg', 'bin', 'ffmpeg.exe'))
  );
}

function hasVenvPython(dir) {
  if (!dir) return false;
  return fs.existsSync(path.join(dir, '.venv', 'Scripts', 'python.exe'));
}

function resolveCorePaths(options = {}) {
  const electronApp = getElectronApp();
  const resourcesPath =
    options.resourcesPath !== undefined ? options.resourcesPath : process.resourcesPath;
  const appIsPackaged =
    options.isPackaged !== undefined
      ? Boolean(options.isPackaged)
      : Boolean(electronApp && electronApp.isPackaged);
  const packagedCore = resourcesPath ? path.join(resourcesPath, 'core') : null;
  const isPackaged = Boolean(
    packagedCore && (appIsPackaged || fs.existsSync(path.join(packagedCore, 'package.json')))
  );

  if (isPackaged) {
    const missing = [];
    const agentExe = path.join(packagedCore, 'host-agent-bin', 'campus-host-agent.exe');
    const ffmpegExe = path.join(packagedCore, 'vendor', 'ffmpeg', 'bin', 'ffmpeg.exe');
    const ffprobeExe = path.join(packagedCore, 'vendor', 'ffmpeg', 'bin', 'ffprobe.exe');
    if (!fs.existsSync(agentExe)) {
      missing.push(agentExe);
    }
    if (!fs.existsSync(ffmpegExe)) {
      missing.push(ffmpegExe);
    }
    if (!fs.existsSync(ffprobeExe)) {
      missing.push(ffprobeExe);
    }
    if (missing.length > 0) {
      throw new Error(
        `CampusStream 安装包完整性校验失败，缺少核心运行组件：\n${missing.join('\n')}\n请重新运行安装程序或完整解压便携压缩包后再启动。`
      );
    }

    return {
      isPackaged: true,
      coreRoot: packagedCore,
      hostRepoRoot: packagedCore,
      hasFrozenHostAgent: true,
      hasVenv: false,
    };
  }

  const devRoot = path.resolve(__dirname, '..', '..');
  const execPath = options.execPath || process.execPath;
  const exeAncestorRoot = path.resolve(path.dirname(execPath), '..', '..', '..');
  const candidates = [devRoot, exeAncestorRoot];

  let hostRepoRoot = devRoot;
  for (const cand of candidates) {
    if (hasHostRuntime(cand) && (hasFrozenHostAgent(cand) || hasVenvPython(cand))) {
      hostRepoRoot = cand;
      break;
    }
  }
  if (!hasHostRuntime(hostRepoRoot)) {
    for (const cand of candidates) {
      if (hasHostRuntime(cand)) {
        hostRepoRoot = cand;
        break;
      }
    }
  }

  return {
    isPackaged: false,
    coreRoot: devRoot,
    hostRepoRoot,
    hasFrozenHostAgent: hasFrozenHostAgent(hostRepoRoot),
    hasVenv: hasVenvPython(hostRepoRoot),
  };
}

module.exports = { resolveCorePaths };
