const {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  nativeImage,
  powerSaveBlocker,
  Tray,
} = require('electron');
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { resolveCorePaths } = require('./core_paths.cjs');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const isSmokeTest =
  process.argv.includes('--smoke-test') || process.env.CAMPUS_DESKTOP_SMOKE === '1';
const isMinimizedLaunch = !isSmokeTest && process.argv.includes('--minimized');

function parseWaitPid(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--relaunch-wait-pid' && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      return Number.isInteger(n) && n > 0 ? n : null;
    }
    if (arg.startsWith('--relaunch-wait-pid=')) {
      const n = Number(arg.slice('--relaunch-wait-pid='.length));
      return Number.isInteger(n) && n > 0 ? n : null;
    }
  }
  return null;
}

function waitForPidExitSync(pid, timeoutMs = 6000) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  const deadline = Date.now() + timeoutMs;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') return;
    }
    Atomics.wait(sleepBuf, 0, 0, 100);
  }
}

if (!isSmokeTest) {
  const waitPid = parseWaitPid(process.argv);
  if (waitPid) {
    waitForPidExitSync(waitPid, 6000);
  }
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }
}

const EMBEDDED_TRAY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAtUlEQVR42mNgQAMWe38IW+z9EWix90calTHITGEGfMBi74+JFnt//KcxnojL8n0wRfwyFjTBSI7Yh9XntLIYh0MmIsf5/wFwwH9wmoAmDrpZjuaIQAZoCh0oB6ThdAC1U//QdQDf0pcU4VEHUM0BH37+x8C4xGFydHEANjm6hsCAO4BuUTCaCwbMASO3LiChUfGfAv2jDiDeAZTG+aB2wIA3Sge2WT7gHZNB0TUbFJ3TgeqeAwD5EUpF+3l+aAAAAABJRU5ErkJggg==';

const AUTOSTART_TASK_NAME = 'CampusStreamAutoStart';

const DEFAULT_HOST_OPTIONS = Object.freeze({
  nic: 'auto',
  presetId: 'ultra',
  fps: 60,
  bitrateMbps: 25,
  codec: 'h264',
  rc: 'vbr',
  gopSeconds: 3,
  fecPercent: 15,
  audioSource: 'wasapi',
  allowLoopback: false,
});

const paths = resolveCorePaths();
let coreCache = null;

async function loadCore() {
  if (coreCache) return coreCache;
  const importCore = (rel) => import(pathToFileURL(path.join(paths.coreRoot, rel)).href);
  const [network, daemonMod, winClientMod, qrcodeMod] = await Promise.all([
    importCore('network/index.js'),
    importCore('transport/host_daemon.js'),
    importCore('client-win/win_client.js'),
    importCore('node_modules/qrcode/lib/index.js'),
  ]);
  const QRCode = qrcodeMod.default || qrcodeMod;
  coreCache = { network, daemonMod, winClientMod, QRCode };
  return coreCache;
}

let launcherWindow = null;
let viewerWindow = null;
let hostDaemon = null;
let hostQrDataUrl = '';
let hostStateSnapshot = {
  running: false,
  starting: false,
  info: null,
  status: null,
  qrDataUrl: '',
  error: null,
};
let activeWinClient = null;
let activeClientMeta = null;
let isQuitting = false;
let forceQuit = false;
let tray = null;
let trayMinimizeNotified = false;
let powerSaveBlockerId = null;
let cachedAdminElevated = null;
let hostConfig = null;
const hostLogs = [];

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { windowsHide: true, timeout: 6000, ...opts },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err || null,
        });
      }
    );
  });
}

function generateRandomPin() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function isValidPin(pin) {
  return typeof pin === 'string' && /^\d{6}$/.test(pin);
}

function normalizeHostOptions(raw = {}) {
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const resolvedMbps = Number.isFinite(Number(p.bitrateMbps))
    ? Number(p.bitrateMbps)
    : Number.isFinite(Number(p.bitrateKbps))
      ? Math.round(Number(p.bitrateKbps) / 1000)
      : DEFAULT_HOST_OPTIONS.bitrateMbps;
  const presetId = p.presetId === 'native'
    ? 'native'
    : (['smooth', 'balanced', 'ultra', 'max', 'native'].includes(p.presetId)
        ? p.presetId
        : DEFAULT_HOST_OPTIONS.presetId);
  return {
    nic: String(p.nic || DEFAULT_HOST_OPTIONS.nic),
    presetId,
    fps: [30, 60, 90, 120].includes(Number(p.fps)) ? Number(p.fps) : DEFAULT_HOST_OPTIONS.fps,
    bitrateMbps: Math.max(4, Math.min(150, Math.round(resolvedMbps || DEFAULT_HOST_OPTIONS.bitrateMbps))),
    codec: ['h264', 'hevc'].includes(p.codec) ? p.codec : DEFAULT_HOST_OPTIONS.codec,
    rc: ['vbr', 'cbr'].includes(p.rc) ? p.rc : DEFAULT_HOST_OPTIONS.rc,
    gopSeconds: [1, 3, 5].includes(Number(p.gopSeconds)) ? Number(p.gopSeconds) : DEFAULT_HOST_OPTIONS.gopSeconds,
    fecPercent: [0, 15, 25].includes(Number(p.fecPercent)) ? Number(p.fecPercent) : DEFAULT_HOST_OPTIONS.fecPercent,
    audioSource: ['wasapi', 'off'].includes(p.audioSource) ? p.audioSource : DEFAULT_HOST_OPTIONS.audioSource,
    allowLoopback: Boolean(p.allowLoopback),
  };
}

function hostConfigFilePath() {
  return path.join(app.getPath('userData'), 'host-config.json');
}

function createIsolatedSmokeConfig() {
  return {
    permanentPin: '000000',
    autoStartHost: false,
    minimizeToTray: false,
    launchAtLogin: false,
    elevatedAutostart: false,
    hostOptions: { ...DEFAULT_HOST_OPTIONS },
  };
}

function loadHostConfig() {
  if (isSmokeTest) {
    hostConfig = createIsolatedSmokeConfig();
    return hostConfig;
  }

  const file = hostConfigFilePath();
  let parsed = null;
  let needsWrite = false;
  try {
    if (fs.existsSync(file)) {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } else {
      needsWrite = true;
    }
  } catch {
    parsed = null;
    needsWrite = true;
  }

  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  let pin = typeof obj.permanentPin === 'string' ? obj.permanentPin.trim() : '';
  if (!isValidPin(pin)) {
    pin = generateRandomPin();
    needsWrite = true;
  }

  hostConfig = {
    permanentPin: pin,
    autoStartHost: obj.autoStartHost !== undefined ? Boolean(obj.autoStartHost) : true,
    minimizeToTray: obj.minimizeToTray !== undefined ? Boolean(obj.minimizeToTray) : true,
    launchAtLogin: Boolean(obj.launchAtLogin),
    elevatedAutostart: Boolean(obj.elevatedAutostart),
    hostOptions: normalizeHostOptions(obj.hostOptions),
  };

  if (needsWrite) {
    writeHostConfigToDisk(hostConfig);
  }
  return hostConfig;
}

function writeHostConfigToDisk(cfg) {
  if (isSmokeTest) return;
  const file = hostConfigFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
}

function getHostConfigSnapshot() {
  if (!hostConfig) loadHostConfig();
  return {
    ...hostConfig,
    hostOptions: { ...hostConfig.hostOptions },
  };
}

function emitHostConfig() {
  const snap = getHostConfigSnapshot();
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('host:configChanged', snap);
  }
  refreshTrayMenu();
}

function updateHostConfig(partial = {}) {
  if (!hostConfig) loadHostConfig();
  if (partial.permanentPin !== undefined) {
    const cleanPin = String(partial.permanentPin).trim();
    if (!isValidPin(cleanPin)) {
      throw new Error('固定连接码 PIN 必须为 6 位纯数字');
    }
    hostConfig.permanentPin = cleanPin;
  }
  if (partial.autoStartHost !== undefined) {
    hostConfig.autoStartHost = Boolean(partial.autoStartHost);
  }
  if (partial.minimizeToTray !== undefined) {
    hostConfig.minimizeToTray = Boolean(partial.minimizeToTray);
  }
  if (partial.launchAtLogin !== undefined) {
    hostConfig.launchAtLogin = Boolean(partial.launchAtLogin);
  }
  if (partial.elevatedAutostart !== undefined) {
    hostConfig.elevatedAutostart = Boolean(partial.elevatedAutostart);
  }
  if (partial.hostOptions && typeof partial.hostOptions === 'object') {
    hostConfig.hostOptions = normalizeHostOptions({
      ...hostConfig.hostOptions,
      ...partial.hostOptions,
    });
  }
  writeHostConfigToDisk(hostConfig);
  emitHostConfig();
  return getHostConfigSnapshot();
}

function pushHostLog(level, message) {
  const entry = {
    ts: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    level,
    message: String(message),
  };
  hostLogs.push(entry);
  if (hostLogs.length > 160) hostLogs.shift();
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('host:log', entry);
  }
}

function emitHostState() {
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('host:stateChanged', {
      ...hostStateSnapshot,
      logs: [...hostLogs],
    });
  }
  refreshTrayMenu();
}

function emitClientState(extra = {}) {
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('client:stateChanged', {
      connected: Boolean(activeWinClient),
      meta: activeClientMeta,
      ...extra,
    });
  }
}

function startPowerSaveBlockerForHost() {
  if (isSmokeTest) return;
  try {
    if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      return;
    }
    powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
  } catch {
    powerSaveBlockerId = null;
  }
}

function stopPowerSaveBlockerForHost() {
  if (powerSaveBlockerId === null) return;
  try {
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
    }
  } catch {
    // ignore
  }
  powerSaveBlockerId = null;
}

async function detectAdminElevation() {
  if (cachedAdminElevated !== null) return cachedAdminElevated;
  if (isSmokeTest || process.platform !== 'win32') {
    cachedAdminElevated = false;
    return cachedAdminElevated;
  }
  const whoamiRes = await execFileAsync('whoami.exe', ['/groups'], { timeout: 4000 });
  if (whoamiRes.ok && whoamiRes.stdout) {
    cachedAdminElevated = /S-1-16-(12288|16384)\b/.test(whoamiRes.stdout);
    return cachedAdminElevated;
  }
  const psRes = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    ],
    { timeout: 5000 }
  );
  cachedAdminElevated = psRes.ok && /^true$/i.test(psRes.stdout.trim());
  return cachedAdminElevated;
}

async function queryElevatedTaskInstalled() {
  if (isSmokeTest || process.platform !== 'win32') return false;
  const res = await execFileAsync('schtasks.exe', ['/Query', '/TN', AUTOSTART_TASK_NAME], {
    timeout: 4000,
  });
  return res.ok;
}

function getAutostartLoginArgs() {
  if (app.isPackaged || paths.isPackaged) {
    return ['--minimized'];
  }
  return [path.resolve(__dirname), '--minimized'];
}

function getElevatedTaskTargetCommand() {
  const exe = `"${process.execPath}"`;
  if (app.isPackaged || paths.isPackaged) {
    return `${exe} --minimized`;
  }
  return `${exe} "${path.resolve(__dirname)}" --minimized`;
}

async function getElevationStatus() {
  const cfg = getHostConfigSnapshot();
  if (isSmokeTest) {
    return {
      isAdminElevated: false,
      elevatedTaskInstalled: false,
      launchAtLogin: false,
      hostConfig: cfg,
    };
  }
  const [isAdminElevated, elevatedTaskInstalled] = await Promise.all([
    detectAdminElevation(),
    queryElevatedTaskInstalled(),
  ]);
  let openAtLogin = false;
  try {
    const loginInfo = app.getLoginItemSettings({
      path: process.execPath,
      args: getAutostartLoginArgs(),
    });
    openAtLogin = Boolean(loginInfo?.openAtLogin);
  } catch {
    openAtLogin = false;
  }

  let changed = false;
  if (elevatedTaskInstalled) {
    if (!cfg.launchAtLogin || !cfg.elevatedAutostart) {
      hostConfig.launchAtLogin = true;
      hostConfig.elevatedAutostart = true;
      changed = true;
    }
  } else if (openAtLogin && !cfg.launchAtLogin) {
    hostConfig.launchAtLogin = true;
    hostConfig.elevatedAutostart = false;
    changed = true;
  }
  if (changed) {
    writeHostConfigToDisk(hostConfig);
    emitHostConfig();
  }

  const effectiveLaunch = Boolean(elevatedTaskInstalled || openAtLogin || hostConfig.launchAtLogin);
  return {
    isAdminElevated,
    elevatedTaskInstalled,
    launchAtLogin: effectiveLaunch,
    hostConfig: getHostConfigSnapshot(),
  };
}

async function setAutostartInternal({ enabled, elevated } = {}) {
  if (isSmokeTest) {
    return { ok: false, error: 'Autostart is disabled in smoke test' };
  }
  const wantEnabled = Boolean(enabled);
  const wantElevated = Boolean(elevated);
  const isAdmin = await detectAdminElevation();
  const taskInstalled = await queryElevatedTaskInstalled();

  if (!wantEnabled) {
    try {
      app.setLoginItemSettings({
        openAtLogin: false,
        path: process.execPath,
        args: getAutostartLoginArgs(),
      });
    } catch {
      // ignore
    }
    if (taskInstalled) {
      if (!isAdmin) {
        throw new Error('当前为普通权限，无法删除高权限自启任务；请先以管理员权限重启后再关闭');
      }
      const delRes = await execFileAsync('schtasks.exe', ['/Delete', '/TN', AUTOSTART_TASK_NAME, '/F'], {
        timeout: 5000,
      });
      if (!delRes.ok) {
        throw new Error(delRes.stderr.trim() || '移除计划任务失败');
      }
    }
    updateHostConfig({ launchAtLogin: false, elevatedAutostart: false });
    pushHostLog('info', '已关闭开机自动启动。');
    return { ok: true, ...(await getElevationStatus()) };
  }

  if (wantElevated) {
    if (!isAdmin) {
      throw new Error('设置高权限免 UAC 开机自启需要当前处于管理员模式，请先点击「以管理员权限重启」');
    }
    try {
      app.setLoginItemSettings({
        openAtLogin: false,
        path: process.execPath,
        args: getAutostartLoginArgs(),
      });
    } catch {
      // ignore
    }
    const targetCmd = getElevatedTaskTargetCommand();
    const createRes = await execFileAsync(
      'schtasks.exe',
      [
        '/Create',
        '/TN',
        AUTOSTART_TASK_NAME,
        '/SC',
        'ONLOGON',
        '/RL',
        'HIGHEST',
        '/TR',
        targetCmd,
        '/F',
      ],
      { timeout: 6000 }
    );
    if (!createRes.ok) {
      throw new Error(createRes.stderr.trim() || createRes.stdout.trim() || '创建管理员自启任务失败');
    }
    updateHostConfig({ launchAtLogin: true, elevatedAutostart: true });
    pushHostLog('info', '已开启高权限免 UAC 开机自启（Task Scheduler /RL HIGHEST）。');
    return { ok: true, ...(await getElevationStatus()) };
  }

  // Standard login item autostart
  if (taskInstalled) {
    if (isAdmin) {
      await execFileAsync('schtasks.exe', ['/Delete', '/TN', AUTOSTART_TASK_NAME, '/F'], {
        timeout: 5000,
      });
    }
  }
  app.setLoginItemSettings({
    openAtLogin: true,
    path: process.execPath,
    args: getAutostartLoginArgs(),
  });
  updateHostConfig({ launchAtLogin: true, elevatedAutostart: false });
  pushHostLog('info', '已开启普通权限开机自启（后台静默启动至系统托盘）。');
  return { ok: true, ...(await getElevationStatus()) };
}

async function restartAsAdminInternal() {
  if (isSmokeTest) {
    return { ok: false, error: 'Elevation restart disabled in smoke test' };
  }
  const alreadyElevated = await detectAdminElevation();
  if (alreadyElevated) {
    return { ok: true, alreadyElevated: true };
  }

  const launchArgs = [];
  if (!(app.isPackaged || paths.isPackaged)) {
    launchArgs.push(path.resolve(__dirname));
  }
  const currentlyHidden =
    !launcherWindow || launcherWindow.isDestroyed() || !launcherWindow.isVisible();
  if (currentlyHidden) {
    launchArgs.push('--minimized');
  }
  launchArgs.push('--relaunch-wait-pid', String(process.pid));

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '$rawArgs = ConvertFrom-Json -InputObject $env:CS_ELEVATE_ARGS',
    "$quotedArgs = @($rawArgs | ForEach-Object { '\"' + (([string]$_) -replace '\"', '\\\"') + '\"' })",
    'Start-Process -FilePath $env:CS_ELEVATE_EXE -ArgumentList $quotedArgs -WorkingDirectory $env:CS_ELEVATE_CWD -Verb RunAs',
  ].join('; ');

  const psRes = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    {
      timeout: 30000,
      env: {
        ...process.env,
        CS_ELEVATE_EXE: process.execPath,
        CS_ELEVATE_ARGS: JSON.stringify(launchArgs),
        CS_ELEVATE_CWD: process.cwd(),
      },
    }
  );

  if (!psRes.ok) {
    return {
      ok: false,
      canceled: true,
      error: psRes.stderr.trim() || '未完成 UAC 管理员授权，已保持当前普通权限实例运行',
    };
  }

  // Elevation launch succeeded -> gracefully tear down this instance and exit so the elevated instance binds cleanly.
  forceQuit = true;
  await Promise.race([
    Promise.all([
      disconnectClientInternal().catch(() => {}),
      stopHostDaemonInternal().catch(() => {}),
    ]),
    new Promise((resolve) => setTimeout(resolve, 3500)),
  ]);
  try {
    app.releaseSingleInstanceLock();
  } catch {
    // ignore
  }
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
    tray = null;
  }
  app.exit(0);
  return { ok: true, relaunching: true };
}

function resolveTrayIcon() {
  const candidates = [
    path.join(__dirname, 'icon.ico'),
    path.join(__dirname, 'icon.png'),
    path.join(__dirname, 'assets', 'icon.ico'),
    path.join(__dirname, 'assets', 'icon.png'),
    path.join(__dirname, 'renderer', 'icon.png'),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) {
        const img = nativeImage.createFromPath(cand);
        if (img && !img.isEmpty()) return img;
      }
    } catch {
      // ignore and fall back
    }
  }
  return nativeImage.createFromDataURL(EMBEDDED_TRAY_PNG_DATA_URL);
}

function showLauncherWindow() {
  if (!launcherWindow || launcherWindow.isDestroyed()) {
    createLauncherWindow({ show: true });
    return launcherWindow;
  }
  if (launcherWindow.isMinimized()) launcherWindow.restore();
  if (!launcherWindow.isVisible()) launcherWindow.show();
  launcherWindow.focus();
  return launcherWindow;
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed() || isSmokeTest) return;
  const cfg = getHostConfigSnapshot();
  const runningOrStarting = Boolean(hostStateSnapshot.running || hostStateSnapshot.starting);
  const pin = hostStateSnapshot.info?.pin || cfg.permanentPin || '------';
  const isAdmin = cachedAdminElevated === true;

  const menu = Menu.buildFromTemplate([
    {
      label: '打开主界面',
      click: () => {
        showLauncherWindow();
      },
    },
    {
      label: `复制固定 PIN (${pin})`,
      click: () => {
        clipboard.writeText(String(pin));
        try {
          tray?.displayBalloon({
            title: '已复制固定 PIN',
            content: `固定连接码 ${pin} 已复制到剪贴板`,
          });
        } catch {
          // ignore
        }
      },
    },
    {
      label: '开启/停止本机共享',
      type: 'checkbox',
      checked: runningOrStarting,
      click: () => {
        if (hostStateSnapshot.running || hostStateSnapshot.starting) {
          stopHostDaemonInternal().catch((err) => {
            pushHostLog('error', `托盘停止共享失败: ${err?.message || err}`);
          });
        } else {
          startHostDaemonInternal(
            { ...getHostConfigSnapshot().hostOptions },
            { saveOptions: false }
          ).catch((err) => {
            pushHostLog('error', `托盘开启共享失败: ${err?.message || err}`);
          });
        }
      },
    },
    { type: 'separator' },
    {
      label: isAdmin ? '🛡️ 以管理员权限重启 (已开启)' : '以管理员权限重启',
      enabled: !isAdmin,
      click: () => {
        restartAsAdminInternal().catch((err) => {
          pushHostLog('warn', `管理员重启未完成: ${err?.message || err}`);
        });
      },
    },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: Boolean(cfg.launchAtLogin),
      click: () => {
        const nextEnabled = !cfg.launchAtLogin;
        setAutostartInternal({
          enabled: nextEnabled,
          elevated: nextEnabled && isAdmin && Boolean(cfg.elevatedAutostart),
        }).catch((err) => {
          pushHostLog('warn', `切换开机自启失败: ${err?.message || err}`);
          showLauncherWindow();
        });
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出 CampusStream',
      click: () => {
        forceQuit = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
  const statusLabel = hostStateSnapshot.running
    ? `共享运行中 · PIN ${pin}`
    : hostStateSnapshot.starting
      ? '正在启动共享...'
      : '共享未开启';
  tray.setToolTip(`CampusStream (${statusLabel})`);
}

function ensureTrayCreated() {
  if (isSmokeTest || tray) return tray;
  const icon = resolveTrayIcon();
  tray = new Tray(icon);
  tray.on('double-click', () => {
    showLauncherWindow();
  });
  refreshTrayMenu();
  return tray;
}

function devicesFilePath() {
  return path.join(app.getPath('userData'), 'devices.json');
}

function readDevices() {
  try {
    const file = devicesFilePath();
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeDevices(list) {
  const file = devicesFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
  return list;
}

function upsertDevice(device) {
  const list = readDevices();
  const host = String(device.host || '').trim();
  const port = Number(device.port || 48443);
  const key = `${host}:${port}`;
  const existingIdx = list.findIndex((d) => `${d.host}:${d.port}` === key || (device.id && d.id === device.id));
  const record = {
    id: device.id || (existingIdx >= 0 ? list[existingIdx].id : crypto.randomUUID()),
    name: String(device.name || (existingIdx >= 0 ? list[existingIdx].name : '') || host || 'Campus Host'),
    host,
    port,
    udpPort: Number(device.udpPort || 48444),
    pin: String(device.pin || ''),
    certSha256: String(device.certSha256 || (existingIdx >= 0 ? list[existingIdx].certSha256 : '') || ''),
    transport: String(device.transport || 'auto'),
    nic: String(device.nic || 'auto'),
    lastConnectedAt: new Date().toISOString(),
  };
  if (existingIdx >= 0) {
    list.splice(existingIdx, 1);
  }
  list.unshift(record);
  writeDevices(list.slice(0, 30));
  return record;
}

async function stopHostDaemonInternal() {
  stopPowerSaveBlockerForHost();
  if (!hostDaemon) {
    hostStateSnapshot = {
      running: false,
      starting: false,
      info: null,
      status: null,
      qrDataUrl: '',
      error: null,
    };
    emitHostState();
    return { ok: true };
  }
  const daemon = hostDaemon;
  hostDaemon = null;
  hostQrDataUrl = '';
  try {
    await daemon.stop();
    pushHostLog('info', '已停止本机远程共享服务。');
  } catch (err) {
    pushHostLog('warn', `停止共享时出现提示: ${err.message}`);
  }
  hostStateSnapshot = {
    running: false,
    starting: false,
    info: null,
    status: null,
    qrDataUrl: '',
    error: null,
  };
  emitHostState();
  return { ok: true };
}

async function startHostDaemonInternal(opts = {}, { saveOptions = false } = {}) {
  await stopHostDaemonInternal();
  const { daemonMod, QRCode } = await loadCore();

  if (!isSmokeTest && saveOptions) {
    updateHostConfig({ hostOptions: opts });
  }
  const cfg = getHostConfigSnapshot();
  const effectiveOpts = isSmokeTest ? opts : { ...cfg.hostOptions, ...opts };

  hostStateSnapshot = {
    running: false,
    starting: true,
    info: null,
    status: null,
    qrDataUrl: '',
    error: null,
  };
  emitHostState();

  const certDir = isSmokeTest
    ? (effectiveOpts.certDir || fs.mkdtempSync(path.join(os.tmpdir(), 'campus-smoke-certs-')))
    : path.join(app.getPath('userData'), 'host-certs');
  fs.mkdirSync(certDir, { recursive: true });

  const resolvedPresetId = effectiveOpts.presetId === 'native' ? 'ultra' : (effectiveOpts.presetId || 'balanced');
  const resolvedBitrateKbps = Number.isFinite(Number(effectiveOpts.bitrateKbps))
    ? Number(effectiveOpts.bitrateKbps)
    : (Number.isFinite(Number(effectiveOpts.bitrateMbps)) ? Number(effectiveOpts.bitrateMbps) * 1000 : undefined);
  const resolvedFps = Number.isFinite(Number(effectiveOpts.fps)) ? Number(effectiveOpts.fps) : undefined;
  const resolvedWidth = Number.isFinite(Number(effectiveOpts.width)) ? Number(effectiveOpts.width) : undefined;
  const resolvedHeight = Number.isFinite(Number(effectiveOpts.height)) ? Number(effectiveOpts.height) : undefined;
  const resolvedGop = Number.isFinite(Number(effectiveOpts.gopSeconds)) ? Number(effectiveOpts.gopSeconds) : undefined;
  const resolvedFec = Number.isFinite(Number(effectiveOpts.fecPercent)) ? Number(effectiveOpts.fecPercent) : undefined;
  const resolvedPin = isSmokeTest ? (effectiveOpts.pin || undefined) : cfg.permanentPin;

  const daemon = daemonMod.createHostDaemon({
    repoRoot: paths.hostRepoRoot,
    defaultStaticRoot: paths.coreRoot,
    nic: effectiveOpts.nic || 'auto',
    presetId: resolvedPresetId,
    width: resolvedWidth,
    height: resolvedHeight,
    fps: resolvedFps,
    bitrateKbps: resolvedBitrateKbps,
    codec: effectiveOpts.codec || undefined,
    rc: effectiveOpts.rc || undefined,
    gopSeconds: resolvedGop,
    nvencPreset: effectiveOpts.nvencPreset || undefined,
    fecPercent: resolvedFec,
    httpsPort: effectiveOpts.httpsPort !== undefined ? Number(effectiveOpts.httpsPort) : 48443,
    udpPort: effectiveOpts.udpPort !== undefined ? Number(effectiveOpts.udpPort) : 48444,
    pin: resolvedPin,
    source: effectiveOpts.source || 'ddagrab',
    encoderMode: effectiveOpts.encoderMode || 'auto',
    audioSource: effectiveOpts.audioSource || 'wasapi',
    allowLoopback: Boolean(effectiveOpts.allowLoopback),
    certDir,
    enableMdns: effectiveOpts.enableMdns !== false,
    onAgentError: (err) => {
      pushHostLog('error', `被控采集进程提示: ${err?.message || String(err)}`);
    },
  });

  try {
    const streamDesc = [
      `网卡=${effectiveOpts.nic || 'auto'}`,
      `画质=${effectiveOpts.presetId || 'balanced'}`,
      resolvedFps ? `${resolvedFps}fps` : null,
      resolvedBitrateKbps ? `${Math.round(resolvedBitrateKbps / 1000)}Mbps` : null,
      effectiveOpts.codec ? String(effectiveOpts.codec).toUpperCase() : null,
      effectiveOpts.rc ? String(effectiveOpts.rc).toUpperCase() : null,
      resolvedGop ? `GOP=${resolvedGop}s` : null,
      resolvedFec !== undefined ? `FEC=${resolvedFec}%` : null,
    ].filter(Boolean).join(', ');
    pushHostLog('info', `正在启动共享服务 (${streamDesc})...`);
    startPowerSaveBlockerForHost();
    const info = await daemon.start();
    const status = daemon.getStatus();
    hostDaemon = daemon;
    hostQrDataUrl = info.uri
      ? await QRCode.toDataURL(info.uri, {
          width: 300,
          margin: 2,
          color: { dark: '#0f172a', light: '#ffffff' },
        })
      : '';

    hostStateSnapshot = {
      running: true,
      starting: false,
      info,
      status,
      qrDataUrl: hostQrDataUrl,
      error: null,
    };
    const epSummary = (info.endpoints || []).map((e) => `${e.ip}:${e.httpsPort}`).join(', ');
    pushHostLog('info', `共享已就绪！监听地址: ${epSummary} | 连接码 PIN: ${info.pin}`);
    emitHostState();
    return { ...hostStateSnapshot, logs: [...hostLogs] };
  } catch (err) {
    stopPowerSaveBlockerForHost();
    await daemon.stop().catch(() => {});
    hostDaemon = null;
    hostQrDataUrl = '';
    hostStateSnapshot = {
      running: false,
      starting: false,
      info: null,
      status: null,
      qrDataUrl: '',
      error: err?.message || String(err),
    };
    pushHostLog('error', `启动共享失败: ${err?.message || String(err)}`);
    emitHostState();
    throw err;
  }
}

async function setPermanentPinInternal(newPin) {
  if (isSmokeTest) {
    throw new Error('Cannot modify persistent PIN during smoke test');
  }
  const cleanPin = String(newPin ?? '').trim();
  if (!isValidPin(cleanPin)) {
    throw new Error('固定连接码 PIN 必须为 6 位纯数字');
  }
  const wasActive = Boolean(hostDaemon || hostStateSnapshot.running || hostStateSnapshot.starting);
  updateHostConfig({ permanentPin: cleanPin });
  pushHostLog('info', `已更新固定连接码 PIN 为: ${cleanPin}`);
  if (wasActive) {
    await startHostDaemonInternal({ ...getHostConfigSnapshot().hostOptions }, { saveOptions: false });
  }
  return {
    ok: true,
    permanentPin: cleanPin,
    restarted: wasActive,
    hostState: { ...hostStateSnapshot, logs: [...hostLogs] },
  };
}

async function regeneratePermanentPinInternal() {
  const current = getHostConfigSnapshot().permanentPin;
  let nextPin = generateRandomPin();
  if (nextPin === current) {
    nextPin = generateRandomPin();
  }
  return setPermanentPinInternal(nextPin);
}

async function disconnectClientInternal() {
  const win = viewerWindow;
  viewerWindow = null;
  if (win && !win.isDestroyed()) {
    try {
      win.close();
    } catch {
      // ignore
    }
  }
  const client = activeWinClient;
  activeWinClient = null;
  activeClientMeta = null;
  if (client) {
    await client.stop().catch(() => {});
  }
  emitClientState({ connected: false, meta: null });
  return { ok: true };
}

function isTargetLoopback(cfg, network) {
  if (cfg.allowLoopback) return true;
  if (cfg.host && (cfg.host === '127.0.0.1' || cfg.host === 'localhost' || cfg.host.startsWith('127.'))) {
    return true;
  }
  if (cfg.uri) {
    try {
      const parsed = network.parseBundleInput(cfg.uri, { allowLoopback: true, allowCgnat: true, allowWan: true });
      if ((parsed.endpoints || []).some((e) => String(e.ip || '').startsWith('127.'))) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

async function connectClientInternal(cfg = {}, { showWindow = true } = {}) {
  await disconnectClientInternal();
  const { network, winClientMod } = await loadCore();

  const allowLoopback = isTargetLoopback(cfg, network);
  const winClient = winClientMod.createWinClient({
    repoRoot: paths.coreRoot,
    headless: true,
    keepAlive: true,
    allowLoopback,
    nic: cfg.nic || 'auto',
    transport: cfg.transport || 'auto',
    uri: cfg.uri || undefined,
    host: cfg.host || undefined,
    port: cfg.port ? Number(cfg.port) : undefined,
    udpPort: cfg.udpPort ? Number(cfg.udpPort) : undefined,
    pin: cfg.pin || undefined,
    certSha256: cfg.certSha256 || undefined,
  });

  try {
    const status = await winClient.start();
    const localUrl = winClient.getLocalUrl();
    if (!localUrl) {
      throw new Error('本地直连桥接未能获取监听地址');
    }

    activeWinClient = winClient;
    const ep = status.selectedEndpoint || {};
    const hostInfo = status.host || {};
    activeClientMeta = {
      host: hostInfo.ip || ep.ip || cfg.host || '',
      port: hostInfo.httpsPort || ep.httpsPort || Number(cfg.port || 48443),
      udpPort: hostInfo.udpPort || ep.udpPort || Number(cfg.udpPort || 48444),
      transport: status.activeTransport || 'wss',
      localNic: status.selectedLocalNic || null,
      hostName: hostInfo.hostName || cfg.saveName || hostInfo.ip || ep.ip || 'Campus Host',
      certSha256: hostInfo.certSha256 || cfg.certSha256 || '',
    };

    if (cfg.save !== false && activeClientMeta.host) {
      upsertDevice({
        id: cfg.deviceId,
        name: cfg.saveName || activeClientMeta.hostName,
        host: activeClientMeta.host,
        port: activeClientMeta.port,
        udpPort: activeClientMeta.udpPort,
        pin: cfg.pin || '',
        certSha256: activeClientMeta.certSha256,
        transport: cfg.transport || 'auto',
        nic: cfg.nic || 'auto',
      });
    }

    const vWin = new BrowserWindow({
      width: 1360,
      height: 840,
      minWidth: 800,
      minHeight: 540,
      show: showWindow,
      backgroundColor: '#0b1120',
      autoHideMenuBar: true,
      title: `CampusStream 远程控制 — ${activeClientMeta.hostName} (${activeClientMeta.host})`,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    vWin.setMenuBarVisibility(false);

    vWin.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'F11' && !input.control && !input.alt && !input.shift) {
        event.preventDefault();
        vWin.setFullScreen(!vWin.isFullScreen());
      }
    });

    viewerWindow = vWin;
    vWin.once('closed', () => {
      if (viewerWindow === vWin) {
        viewerWindow = null;
      }
      const c = activeWinClient;
      if (c === winClient) {
        activeWinClient = null;
        activeClientMeta = null;
        c.stop().catch(() => {});
        emitClientState({ connected: false, meta: null });
      }
    });

    await vWin.loadURL(localUrl);
    emitClientState({ connected: true, meta: activeClientMeta });
    return {
      ok: true,
      localUrl,
      meta: activeClientMeta,
    };
  } catch (err) {
    await winClient.stop().catch(() => {});
    activeWinClient = null;
    activeClientMeta = null;
    throw err;
  }
}

function registerIpcHandlers() {
  ipcMain.handle('app:info', () => ({
    hostname: os.hostname(),
    isPackaged: paths.isPackaged,
    coreRoot: paths.coreRoot,
    hostRepoRoot: paths.hostRepoRoot,
    hasVenv: paths.hasVenv,
    version: app.getVersion(),
  }));

  ipcMain.handle('app:copyText', (_ev, text) => {
    clipboard.writeText(String(text ?? ''));
    return { ok: true };
  });

  ipcMain.handle('app:getElevationStatus', () => getElevationStatus());
  ipcMain.handle('app:restartAsAdmin', () => restartAsAdminInternal());
  ipcMain.handle('app:setAutostart', (_ev, opts) => setAutostartInternal(opts));

  ipcMain.handle('net:listNics', async (_ev, opts = {}) => {
    const { network } = await loadCore();
    return network.classifyNics({
      allowLoopback: Boolean(opts.allowLoopback),
      allowCgnat: Boolean(opts.allowCgnat),
      allowWan: Boolean(opts.allowWan),
    });
  });

  ipcMain.handle('client:parseUri', async (_ev, rawUri) => {
    const { network } = await loadCore();
    return network.parseBundleInput(String(rawUri || '').trim(), {
      allowLoopback: true,
      allowCgnat: true,
      allowWan: true,
    });
  });

  ipcMain.handle('host:getState', () => {
    if (hostDaemon && hostStateSnapshot.running) {
      hostStateSnapshot.status = hostDaemon.getStatus();
    }
    return { ...hostStateSnapshot, logs: [...hostLogs] };
  });

  ipcMain.handle('host:getConfig', () => getHostConfigSnapshot());
  ipcMain.handle('host:updateConfig', (_ev, partial) => updateHostConfig(partial || {}));
  ipcMain.handle('host:setPin', (_ev, payload) => {
    const pinVal = payload && typeof payload === 'object' ? payload.pin : payload;
    return setPermanentPinInternal(pinVal);
  });
  ipcMain.handle('host:regeneratePin', () => regeneratePermanentPinInternal());

  ipcMain.handle('host:setDisplayRefreshRate', async (_ev, { displayId, hz } = {}) => {
    if (isSmokeTest) {
      throw new Error('Display refresh rate switching is disabled in smoke test');
    }
    if (!hostDaemon || !hostStateSnapshot.running) {
      throw new Error('请先开启本机共享服务后再切换显示器刷新率');
    }
    if (typeof hostDaemon.setDisplayRefreshRate !== 'function') {
      throw new Error('当前后台串流引擎不支持切换刷新率');
    }
    const targetHz = Number(hz);
    if (!Number.isInteger(targetHz) || targetHz < 30 || targetHz > 480) {
      throw new Error(`无效的目标刷新率: ${hz}`);
    }
    const res = await hostDaemon.setDisplayRefreshRate(displayId || undefined, targetHz);
    hostStateSnapshot.status = hostDaemon.getStatus();
    pushHostLog('info', `已将显示器 ${displayId || '主显示器'} 刷新率切换为 ${targetHz}Hz。`);
    emitHostState();
    return { ok: true, res, status: hostStateSnapshot.status };
  });

  ipcMain.handle('host:start', async (_ev, opts) =>
    startHostDaemonInternal(opts, { saveOptions: !isSmokeTest })
  );
  ipcMain.handle('host:stop', async () => stopHostDaemonInternal());

  ipcMain.handle('devices:list', () => readDevices());
  ipcMain.handle('devices:save', (_ev, device) => {
    upsertDevice(device || {});
    return readDevices();
  });
  ipcMain.handle('devices:delete', (_ev, id) => {
    const filtered = readDevices().filter((d) => d.id !== id);
    return writeDevices(filtered);
  });

  ipcMain.handle('client:getState', () => ({
    connected: Boolean(activeWinClient),
    meta: activeClientMeta,
  }));

  ipcMain.handle('client:connect', async (_ev, opts) => connectClientInternal(opts, { showWindow: true }));
  ipcMain.handle('client:disconnect', async () => disconnectClientInternal());
}

function createLauncherWindow({ show = true } = {}) {
  const win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 920,
    minHeight: 620,
    show,
    backgroundColor: '#090d16',
    autoHideMenuBar: true,
    title: 'CampusStream 校园极速远控',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.on('close', (event) => {
    const cfg = getHostConfigSnapshot();
    if (
      !forceQuit &&
      !isSmokeTest &&
      cfg.minimizeToTray &&
      (hostStateSnapshot.running || hostStateSnapshot.starting)
    ) {
      event.preventDefault();
      win.hide();
      if (!trayMinimizeNotified && tray && !tray.isDestroyed()) {
        trayMinimizeNotified = true;
        try {
          tray.displayBalloon({
            title: 'CampusStream 已转入系统托盘后台常驻',
            content: `本机共享仍在运行（固定 PIN: ${cfg.permanentPin}），手机可随时重连。双击托盘图标恢复窗口。`,
          });
        } catch {
          // ignore
        }
      }
    }
  });

  win.on('closed', () => {
    if (launcherWindow === win) launcherWindow = null;
  });
  launcherWindow = win;
  return win;
}

async function runSmokeTest() {
  const smokeCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-smoke-certs-'));
  const report = {
    startedAt: new Date().toISOString(),
    version: app.getVersion(),
    isPackaged: paths.isPackaged,
    coreRoot: paths.coreRoot,
    hostRepoRoot: paths.hostRepoRoot,
    steps: {},
  };

  try {
    loadHostConfig();
    const { network } = await loadCore();
    const nicReport = network.classifyNics({ allowLoopback: false });
    const rejectedIps = (nicReport.rejected || []).map((r) => r.ipv4);
    const leakedTun = (nicReport.valid || []).some((n) => n.ipv4.startsWith('198.18.') || n.ipv4.startsWith('198.19.'));
    if (leakedTun) {
      throw new Error('Meta TUN 198.18.0.0/15 leaked into valid NICs!');
    }
    report.steps.nicIsolation = {
      ok: true,
      ipUnicastIfConstant: network.IP_UNICAST_IF,
      validCount: nicReport.valid.length,
      validIps: nicReport.valid.map((n) => `${n.name}:${n.ipv4}`),
      rejectedCount: nicReport.rejected.length,
      rejectedSample: rejectedIps.slice(0, 6),
    };

    const launcher = createLauncherWindow({ show: true });
    await new Promise((resolve) => {
      launcher.webContents.once('did-finish-load', resolve);
    });
    const uiCheck = await launcher.webContents.executeJavaScript(
      `({ title: document.title, hasApi: typeof window.campusDesktop === 'object', tabs: document.querySelectorAll('[data-tab]').length })`
    );
    if (!uiCheck.hasApi || uiCheck.tabs < 2) {
      throw new Error(`Launcher UI check failed: ${JSON.stringify(uiCheck)}`);
    }
    report.steps.launcherUi = { ok: true, ...uiCheck };

    const hostState = await startHostDaemonInternal({
      nic: 'auto',
      httpsPort: 0,
      udpPort: 0,
      presetId: 'balanced',
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'synthetic',
      allowLoopback: true,
      enableMdns: false,
      certDir: smokeCertDir,
    });
    if (!hostState.running || !hostState.info?.uri || !hostState.qrDataUrl?.startsWith('data:image/png;base64,')) {
      throw new Error('Host daemon failed to produce pairing URI and QR code');
    }
    report.steps.hostStart = {
      ok: true,
      pin: hostState.info.pin,
      httpsPort: hostState.info.httpsPort,
      udpPort: hostState.info.udpPort,
      qrBytes: hostState.qrDataUrl.length,
    };

    const connRes = await connectClientInternal(
      {
        uri: hostState.info.uri,
        allowLoopback: true,
        transport: 'udp',
        save: false,
      },
      { showWindow: false }
    );
    if (!viewerWindow || viewerWindow.isDestroyed()) {
      throw new Error('Viewer window was not created');
    }

    const deadline = Date.now() + 18_000;
    let viewerState = null;
    while (Date.now() < deadline) {
      viewerState = await viewerWindow.webContents.executeJavaScript(
        `window.__campusWinApp ? window.__campusWinApp.getState() : null`
      );
      if (viewerState?.authenticated && (viewerState?.metrics?.framesRendered || 0) >= 8) {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!viewerState?.authenticated || (viewerState?.metrics?.framesRendered || 0) < 8) {
      throw new Error(`Viewer did not render enough frames in time: ${JSON.stringify(viewerState)}`);
    }

    const presetAndInputRes = await viewerWindow.webContents.executeJavaScript(`(async () => {
      const app = window.__campusWinApp;
      await app.streamClient.setPreset('smooth');
      const afterPreset = app.streamClient.activePreset?.id || null;
      app.streamClient.sendMouse({ mode: 'abs', xNorm: 0.5, yNorm: 0.5, buttons: 0 });
      app.streamClient.sendKey({ scancode: 0x1e, vk: 0x41, extended: false, down: true });
      app.streamClient.sendKey({ scancode: 0x1e, vk: 0x41, extended: false, down: false });
      return { afterPreset, state: app.getState() };
    })()`);

    report.steps.viewerStream = {
      ok: true,
      localUrl: connRes.localUrl,
      transport: viewerState.metrics?.transport,
      decoderMode: viewerState.metrics?.decoderMode,
      framesRendered: viewerState.metrics?.framesRendered,
      width: viewerState.metrics?.width,
      height: viewerState.metrics?.height,
      e2eMs: viewerState.metrics?.e2eMs,
      afterPreset: presetAndInputRes.afterPreset,
    };

    await disconnectClientInternal();
    await stopHostDaemonInternal();
    if (launcher && !launcher.isDestroyed()) launcher.close();
    fs.rmSync(smokeCertDir, { recursive: true, force: true });

    report.ok = true;
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    app.exit(0);
  } catch (err) {
    report.ok = false;
    report.error = err?.message || String(err);
    await disconnectClientInternal().catch(() => {});
    await stopHostDaemonInternal().catch(() => {});
    fs.rmSync(smokeCertDir, { recursive: true, force: true });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    app.exit(1);
  }
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  registerIpcHandlers();

  if (isSmokeTest) {
    await runSmokeTest();
    return;
  }

  loadHostConfig();
  await detectAdminElevation().catch(() => false);
  ensureTrayCreated();

  if (!isMinimizedLaunch) {
    createLauncherWindow({ show: true });
  }

  if (hostConfig.autoStartHost) {
    startHostDaemonInternal({ ...hostConfig.hostOptions }, { saveOptions: false }).catch((err) => {
      pushHostLog('error', `自动开启本机共享失败: ${err?.message || String(err)}`);
    });
  }

  app.on('second-instance', () => {
    showLauncherWindow();
  });
});

app.on('window-all-closed', () => {
  if (isSmokeTest) return;
  if (
    !forceQuit &&
    (hostStateSnapshot.running || hostStateSnapshot.starting || (tray && isMinimizedLaunch))
  ) {
    return;
  }
  app.quit();
});

app.on('before-quit', (event) => {
  if (isQuitting || isSmokeTest) return;
  forceQuit = true;
  isQuitting = true;
  event.preventDefault();
  if (tray && !tray.isDestroyed()) {
    try {
      tray.destroy();
    } catch {
      // ignore
    }
    tray = null;
  }
  stopPowerSaveBlockerForHost();
  Promise.race([
    Promise.all([
      disconnectClientInternal().catch(() => {}),
      stopHostDaemonInternal().catch(() => {}),
    ]),
    new Promise((resolve) => setTimeout(resolve, 4500)),
  ]).finally(() => {
    app.exit(0);
  });
});
