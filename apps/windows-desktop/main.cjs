const {
  app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage,
  powerMonitor, powerSaveBlocker, screen, shell, Tray,
} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { resolveCorePaths } = require('./core_paths.cjs');
const { createConfigStore } = require('./config_store.cjs');
const { createAutostartAndFirewall } = require('./autostart_and_firewall.cjs');
const { createTrayAndOverlay } = require('./tray_and_overlay.cjs');
const { registerDesktopIpcHandlers } = require('./ipc_handlers.cjs');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const isSmokeTest = process.argv.includes('--smoke-test') || process.env.CAMPUS_DESKTOP_SMOKE === '1';
const isMinimizedLaunch = !isSmokeTest && process.argv.includes('--minimized');

function waitForPidExitSync(pid, timeoutMs = 6000) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  const deadline = Date.now() + timeoutMs;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch (err) { if (err?.code === 'ESRCH') return; }
    Atomics.wait(sleepBuf, 0, 0, 100);
  }
}

if (!isSmokeTest) {
  const waitFlag = process.argv.find((a) => a.startsWith('--relaunch-wait-pid='));
  const idx = process.argv.indexOf('--relaunch-wait-pid');
  const waitPid = Number(waitFlag ? waitFlag.split('=')[1] : (idx >= 0 ? process.argv[idx + 1] : 0));
  if (Number.isInteger(waitPid) && waitPid > 0) waitForPidExitSync(waitPid, 6000);
  if (!app.requestSingleInstanceLock()) app.quit();
}

const paths = resolveCorePaths();
let coreCache = null;
let trustedDeviceStore = null;
let fileTransferManager = null;

async function loadCore() {
  if (coreCache) return coreCache;
  const imp = (rel) => import(pathToFileURL(path.join(paths.coreRoot, rel)).href);
  const [network, daemonMod, authMod, trustedMod, fileTransferMod, winClientMod, qrcodeMod] = await Promise.all([
    imp('network/index.js'), imp('transport/host_daemon.js'), imp('transport/auth.js'),
    imp('transport/trusted_devices.js').catch(() => null), imp('transport/file_transfer.js').catch(() => null),
    imp('client-win/win_client.js'), imp('node_modules/qrcode/lib/index.js'),
  ]);
  coreCache = { network, daemonMod, authMod, trustedMod, fileTransferMod, winClientMod, QRCode: qrcodeMod.default || qrcodeMod };
  return coreCache;
}

const configStore = createConfigStore({ app, isSmokeTest, getCoreCache: () => coreCache });

async function getTrustedDeviceStore() {
  if (isSmokeTest) return null;
  if (trustedDeviceStore) return trustedDeviceStore;
  const { trustedMod } = await loadCore();
  if (trustedMod?.TrustedDeviceStore) trustedDeviceStore = new trustedMod.TrustedDeviceStore({ filePath: configStore.trustedDevicesFilePath() });
  return trustedDeviceStore;
}

async function getFileTransferManager() {
  if (fileTransferManager) return fileTransferManager;
  const { fileTransferMod } = await loadCore();
  if (fileTransferMod?.FileTransferManager) fileTransferManager = new fileTransferMod.FileTransferManager({ receiveDir: configStore.defaultReceiveDirPath() });
  return fileTransferManager;
}

let launcherWindow = null;
let hostDaemon = null;
let clientCtrl = null;
let hostStateSnapshot = { running: false, starting: false, info: null, status: null, qrDataUrl: '', pairCodeInfo: null, error: null };
let activeClientsSnapshot = { activeClients: 0, clients: [] };
let pendingAutoStartPrompt = false;
let lastFirewallDiag = null;
let isQuitting = false;
let forceQuit = false;
let powerSaveBlockerId = null;
let hostOpSeq = 0;
const hostLogs = [];

const pushHostLog = (level, message) => {
  const entry = { ts: new Date().toLocaleTimeString('zh-CN', { hour12: false }), level, message: String(message) };
  hostLogs.push(entry);
  if (hostLogs.length > 160) hostLogs.shift();
  if (launcherWindow && !launcherWindow.isDestroyed()) launcherWindow.webContents.send('host:log', entry);
};

const getFullHostStatePayload = () => ({
  ...hostStateSnapshot,
  activeClients: Number(activeClientsSnapshot.activeClients ?? hostStateSnapshot.status?.transport?.activeClients ?? 0),
  clients: Array.isArray(activeClientsSnapshot.clients) ? activeClientsSnapshot.clients : [],
  shouldPromptAutoStart: pendingAutoStartPrompt,
  caStatus: autostartFirewall.getHostCaStatus(),
  firewall: lastFirewallDiag || hostStateSnapshot.status?.network?.firewall || null,
  logs: [...hostLogs],
});

const emitHostState = () => {
  if (launcherWindow && !launcherWindow.isDestroyed()) launcherWindow.webContents.send('host:stateChanged', getFullHostStatePayload());
  trayOverlay.refreshTrayMenu();
};

const emitHostConfig = () => {
  if (launcherWindow && !launcherWindow.isDestroyed()) launcherWindow.webContents.send('host:configChanged', autostartFirewall.getHostConfigSnapshot());
  trayOverlay.refreshTrayMenu();
};

const emitClientState = (extra = {}) => {
  const st = clientCtrl?.getClientState() || { connected: false, meta: null };
  if (launcherWindow && !launcherWindow.isDestroyed()) launcherWindow.webContents.send('client:stateChanged', { ...st, ...extra });
};

function updateActiveClientsSnapshot(payload) {
  const clients = Array.isArray(payload?.clients) ? payload.clients : [];
  const activeClients = Number(payload?.activeClients !== undefined ? payload.activeClients : clients.length);
  activeClientsSnapshot = { activeClients: Number.isFinite(activeClients) ? activeClients : 0, clients };
  trayOverlay.syncControlIndicatorWindow();
}

const trayOverlay = createTrayAndOverlay({
  app, BrowserWindow, Menu, Tray, nativeImage, screen, clipboard, appDir: __dirname, isSmokeTest,
  getIsQuitting: () => isQuitting, getHostConfigSnapshot: () => autostartFirewall.getHostConfigSnapshot(),
  getHostStateSnapshot: () => hostStateSnapshot, getActiveClientsSnapshot: () => activeClientsSnapshot,
  getAdminElevated: () => autostartFirewall.getCachedAdminElevated(), showLauncherWindow: () => showLauncherWindow(),
  onToggleHost: () => {
    if (hostStateSnapshot.running || hostStateSnapshot.starting) stopHostDaemonInternal().catch((e) => pushHostLog('error', `停止失败: ${e?.message || e}`));
    else {
      autostartFirewall.setHostRetryCanceled(false);
      autostartFirewall.clearHostRetryTimer({ resetAttempt: true, cancel: false });
      startHostDaemonInternal({ ...autostartFirewall.getHostConfigSnapshot().hostOptions }, { saveOptions: false, manualStart: true }).catch((e) => pushHostLog('error', `启动失败: ${e?.message || e}`));
    }
  },
  onRestartAdmin: () => autostartFirewall.restartAsAdminInternal().catch((e) => pushHostLog('warn', `管理员重启未完成: ${e?.message || e}`)),
  onToggleAutostart: () => {
    const cfg = autostartFirewall.getHostConfigSnapshot();
    const next = !cfg.launchAtLogin;
    autostartFirewall.setAutostartInternal({ enabled: next, elevated: next && autostartFirewall.getCachedAdminElevated() === true && cfg.elevatedAutostart }).catch(() => showLauncherWindow());
  },
  onForceQuit: () => { forceQuit = true; app.quit(); },
  pushHostLog,
});

const autostartFirewall = createAutostartAndFirewall({
  app, paths, appDir: __dirname, isSmokeTest, configStore, loadCore, getCoreCache: () => coreCache,
  getHostStateSnapshot: () => hostStateSnapshot, getHostDaemon: () => hostDaemon,
  getLastFirewallDiag: () => lastFirewallDiag, setLastFirewallDiag: (d) => { lastFirewallDiag = d; },
  startHostDaemonInternal: (...a) => startHostDaemonInternal(...a), stopHostDaemonInternal: (...a) => stopHostDaemonInternal(...a),
  disconnectClientInternal: () => clientCtrl?.disconnectClientInternal(),
  getLauncherWindow: () => launcherWindow, destroyTray: () => trayOverlay.destroyTray(),
  emitHostConfig, emitHostState, pushHostLog, setForceQuit: (v) => { forceQuit = Boolean(v); },
});

async function stopHostDaemonInternal({ preserveRetryState = false } = {}) {
  if (!preserveRetryState) { hostOpSeq += 1; autostartFirewall.clearHostRetryTimer({ resetAttempt: true, cancel: true }); }
  if (powerSaveBlockerId !== null) { try { if (powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlocker.stop(powerSaveBlockerId); } catch {} powerSaveBlockerId = null; }
  pendingAutoStartPrompt = false;
  activeClientsSnapshot = { activeClients: 0, clients: [] };
  trayOverlay.destroyControlIndicatorWindow();
  const daemon = hostDaemon;
  hostDaemon = null;
  if (daemon) { try { await daemon.stop(); pushHostLog('info', '已停止本机远程共享服务。'); } catch (err) { pushHostLog('warn', `停止共享提示: ${err.message}`); } }
  hostStateSnapshot = { running: false, starting: false, info: null, status: null, qrDataUrl: '', pairCodeInfo: null, error: null };
  emitHostState();
  return { ok: true };
}

async function startHostDaemonInternal(opts = {}, { saveOptions = false, manualStart = false } = {}) {
  const myOpSeq = ++hostOpSeq;
  await stopHostDaemonInternal({ preserveRetryState: true });
  const { daemonMod, QRCode } = await loadCore();
  const [tdStore, fm] = await Promise.all([getTrustedDeviceStore(), getFileTransferManager()]);
  if (!isSmokeTest && saveOptions) configStore.updateHostConfig({ hostOptions: opts });
  const cfg = autostartFirewall.getHostConfigSnapshot();
  const eff = isSmokeTest ? opts : { ...cfg.hostOptions, ...opts };
  hostStateSnapshot = { running: false, starting: true, info: null, status: null, qrDataUrl: '', pairCodeInfo: null, error: null };
  emitHostState();

  const certDir = isSmokeTest ? (eff.certDir || fs.mkdtempSync(path.join(os.tmpdir(), 'campus-smoke-certs-'))) : configStore.hostCertsDirPath();
  fs.mkdirSync(certDir, { recursive: true });
  let daemonRef = null;
  let lastClientsJson = '';
  const handleClientsChanged = (payload) => {
    if (isQuitting || myOpSeq !== hostOpSeq || (daemonRef && hostDaemon && daemonRef !== hostDaemon)) return;
    const clients = Array.isArray(payload?.clients) ? payload.clients : [];
    const activeClients = Number(payload?.activeClients !== undefined ? payload.activeClients : clients.length);
    const nextJson = JSON.stringify({ activeClients, clients });
    if (nextJson === lastClientsJson) return;
    lastClientsJson = nextJson;
    if (hostDaemon && hostStateSnapshot.running) hostStateSnapshot.status = hostDaemon.getStatus();
    updateActiveClientsSnapshot({ activeClients, clients });
    emitHostState();
  };

  const daemon = daemonMod.createHostDaemon({
    repoRoot: paths.hostRepoRoot, defaultStaticRoot: paths.coreRoot, hostId: cfg.hostId, bundleVersion: 2,
    nic: eff.nic || 'auto', presetId: eff.presetId === 'native' ? 'ultra' : (eff.presetId || 'balanced'),
    width: Number.isFinite(Number(eff.width)) ? Number(eff.width) : undefined, height: Number.isFinite(Number(eff.height)) ? Number(eff.height) : undefined,
    fps: Number.isFinite(Number(eff.fps)) ? Number(eff.fps) : undefined,
    bitrateKbps: Number.isFinite(Number(eff.bitrateKbps)) ? Number(eff.bitrateKbps) : (Number.isFinite(Number(eff.bitrateMbps)) ? Number(eff.bitrateMbps) * 1000 : undefined),
    codec: eff.codec || undefined, rc: eff.rc || undefined, gopSeconds: Number.isFinite(Number(eff.gopSeconds)) ? Number(eff.gopSeconds) : undefined,
    fecPercent: Number.isFinite(Number(eff.fecPercent)) ? Number(eff.fecPercent) : undefined,
    httpsPort: eff.httpsPort !== undefined ? Number(eff.httpsPort) : 48443, udpPort: eff.udpPort !== undefined ? Number(eff.udpPort) : 48444,
    pin: isSmokeTest ? (eff.pin || undefined) : cfg.permanentPin,
    allowUnattendedFixedPin: isSmokeTest ? true : Boolean(cfg.allowUnattendedFixedPin), allowCampusVpn: Boolean(cfg.allowCampusVpn),
    trustedDeviceStore: tdStore, fileTransferManager: fm, fileTransfer: fm,
    requestPairApproval: isSmokeTest ? undefined : (req) => trayOverlay.requestPairApproval(req),
    source: eff.source || 'ddagrab', encoderMode: eff.encoderMode || 'auto', audioSource: eff.audioSource || 'wasapi',
    allowLoopback: Boolean(eff.allowLoopback), certDir, enableMdns: eff.enableMdns !== false,
    onAuditEvent: (ev) => configStore.appendAuditEvent(ev), onClientsChanged: handleClientsChanged,
    onAgentError: (err) => pushHostLog('error', `被控采集进程提示: ${err?.message || err}`),
  });
  daemonRef = daemon;
  daemon.on?.('clients_changed', handleClientsChanged);
  daemon.on?.('pairing_changed', async (ev) => {
    if (isQuitting || myOpSeq !== hostOpSeq || daemonRef !== hostDaemon) return;
    const pInfo = daemon.getPairingInfo?.() || {};
    const pairUri = pInfo.uriV2 || pInfo.uri || ev?.uriV2 || ev?.uri || hostStateSnapshot.info?.uri || '';
    if (hostStateSnapshot.info && pairUri) hostStateSnapshot.info.uri = pairUri;
    hostStateSnapshot.pairCodeInfo = daemon.getPairCodeInfo?.() || ev?.pairCodeInfo || hostStateSnapshot.pairCodeInfo;
    if (pairUri) hostStateSnapshot.qrDataUrl = await QRCode.toDataURL(pairUri, { width: 300, margin: 2, color: { dark: '#0f172a', light: '#ffffff' } }).catch(() => hostStateSnapshot.qrDataUrl);
    emitHostState();
  });

  try {
    pushHostLog('info', `正在启动共享服务 (${eff.nic || 'auto'} · ${eff.presetId || 'balanced'})...`);
    if (!isSmokeTest) try { if (powerSaveBlockerId === null || !powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension'); } catch {}
    const info = await daemon.start();
    if (isQuitting || myOpSeq !== hostOpSeq) { await daemon.stop().catch(() => {}); return getFullHostStatePayload(); }
    const preferredUri = info.uriV2 || info.uri || '';
    if (preferredUri) info.uri = preferredUri;
    const status = daemon.getStatus();
    hostDaemon = daemon;
    lastFirewallDiag = status?.network?.firewall || lastFirewallDiag;
    const qrDataUrl = preferredUri ? await QRCode.toDataURL(preferredUri, { width: 300, margin: 2, color: { dark: '#0f172a', light: '#ffffff' } }) : '';
    if (!isSmokeTest) { autostartFirewall.setHostRetryCanceled(false); autostartFirewall.clearHostRetryTimer({ resetAttempt: true, cancel: false }); if (manualStart && !cfg.autoStartHost && !cfg.autoStartPrompted) pendingAutoStartPrompt = true; }
    const pairCodeInfo = daemon.getPairCodeInfo?.() || { pairCode: info.pairCode || null, expiresAtMs: info.pairCodeExpiresAtMs || info.expiresAt || null };
    hostStateSnapshot = { running: true, starting: false, info, status, qrDataUrl, pairCodeInfo, error: null };
    if (daemon.getClients) updateActiveClientsSnapshot(daemon.getClients());
    pushHostLog('info', `共享已就绪！监听: ${(info.endpoints || []).map((e) => `${e.ip}:${e.httpsPort}`).join(', ')}`);
    emitHostConfig(); emitHostState();
    return getFullHostStatePayload();
  } catch (err) {
    await daemon.stop().catch(() => {});
    if (myOpSeq === hostOpSeq) {
      hostDaemon = null; activeClientsSnapshot = { activeClients: 0, clients: [] }; trayOverlay.destroyControlIndicatorWindow();
      hostStateSnapshot = { running: false, starting: false, info: null, status: null, qrDataUrl: '', pairCodeInfo: null, error: err?.message || String(err) };
      pushHostLog('error', `启动共享失败: ${err?.message || err}`);
      emitHostState();
    }
    throw err;
  }
}

function createLauncherWindow({ show = true } = {}) {
  const win = new BrowserWindow({
    width: 1120, height: 760, minWidth: 780, minHeight: 560, show, backgroundColor: '#090d16', autoHideMenuBar: true,
    title: 'CampusStream 校园极速远控',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('close', (event) => {
    const cfg = autostartFirewall.getHostConfigSnapshot();
    if (!forceQuit && !isSmokeTest && cfg.minimizeToTray && (hostStateSnapshot.running || hostStateSnapshot.starting || autostartFirewall.hasHostRetryTimer())) {
      event.preventDefault(); win.hide(); trayOverlay.showTrayMinimizeBalloon(cfg);
    }
  });
  win.on('closed', () => { if (launcherWindow === win) launcherWindow = null; trayOverlay.destroyControlIndicatorWindow(); });
  launcherWindow = win;
  return win;
}

function showLauncherWindow() {
  if (!launcherWindow || launcherWindow.isDestroyed()) return createLauncherWindow({ show: true });
  if (launcherWindow.isMinimized()) launcherWindow.restore();
  if (!launcherWindow.isVisible()) launcherWindow.show();
  launcherWindow.focus();
  return launcherWindow;
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  clientCtrl = registerDesktopIpcHandlers({
    app, BrowserWindow, ipcMain, clipboard, dialog, shell, paths, isSmokeTest, configStore, autostartFirewall, trayOverlay,
    loadCore, getTrustedDeviceStore, getFileTransferManager,
    getHostDaemon: () => hostDaemon, getHostStateSnapshot: () => hostStateSnapshot,
    getFullHostStatePayload, setActiveClientsSnapshot: (v) => { activeClientsSnapshot = v; }, updateActiveClientsSnapshot,
    getLauncherWindow: () => launcherWindow, createLauncherWindow, startHostDaemonInternal, stopHostDaemonInternal,
    emitHostConfig, emitHostState, emitClientState, pushHostLog,
  });
  if (isSmokeTest) { await clientCtrl.runSmokeTest(); return; }
  await loadCore().catch(() => null);
  const cfg = configStore.loadHostConfig();
  await autostartFirewall.detectAdminElevation().catch(() => false);
  trayOverlay.ensureTrayCreated();
  if (!isMinimizedLaunch) createLauncherWindow({ show: true });
  if (cfg.autoStartHost) { autostartFirewall.setHostRetryCanceled(false); autostartFirewall.attemptAutoStartHost('launch', () => isQuitting); }
  const wake = (n) => { if (!isSmokeTest && !isQuitting && autostartFirewall.getHostConfigSnapshot().autoStartHost && !hostStateSnapshot.running && !hostStateSnapshot.starting) { autostartFirewall.setHostRetryCanceled(false); autostartFirewall.clearHostRetryTimer({ resetAttempt: true, cancel: false }); autostartFirewall.attemptAutoStartHost(n, () => isQuitting); } };
  powerMonitor.on('suspend', () => { try { hostDaemon?.notifyHostSleep?.(); } catch {} });
  powerMonitor.on('resume', () => wake('resume'));
  powerMonitor.on('unlock-screen', () => wake('unlock-screen'));
  app.on('second-instance', () => showLauncherWindow());
});

app.on('window-all-closed', () => {
  if (!isSmokeTest && (forceQuit || (!hostStateSnapshot.running && !hostStateSnapshot.starting && !autostartFirewall.hasHostRetryTimer() && !(trayOverlay && isMinimizedLaunch)))) app.quit();
});

app.on('before-quit', (event) => {
  if (isQuitting || isSmokeTest) return;
  forceQuit = true; isQuitting = true;
  autostartFirewall.clearHostRetryTimer({ resetAttempt: true, cancel: true });
  event.preventDefault();
  trayOverlay.destroyPairApprovalWindow(); trayOverlay.destroyControlIndicatorWindow(); trayOverlay.destroyTray();
  if (powerSaveBlockerId !== null) { try { if (powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlocker.stop(powerSaveBlockerId); } catch {} powerSaveBlockerId = null; }
  Promise.race([Promise.all([clientCtrl?.disconnectClientInternal().catch(() => {}), stopHostDaemonInternal().catch(() => {})]), new Promise((r) => setTimeout(r, 4500))]).finally(() => app.exit(0));
});
