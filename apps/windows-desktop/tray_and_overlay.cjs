const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const EMBEDDED_TRAY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAtUlEQVR42mNgQAMWe38IW+z9EWix90calTHITGEGfMBi74+JFnt//KcxnojL8n0wRfwyFjTBSI7Yh9XntLIYh0MmIsf5/wFwwH9wmoAmDrpZjuaIQAZoCh0oB6ThdAC1U//QdQDf0pcU4VEHUM0BH37+x8C4xGFydHEANjm6hsCAO4BuUTCaCwbMASO3LiChUfGfAv2jDiDeAZTG+aB2wIA3Sge2WT7gHZNB0TUbFJ3TgeqeAwD5EUpF+3l+aAAAAABJRU5ErkJggg==';

function createTrayAndOverlay({
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  screen,
  clipboard,
  appDir,
  isSmokeTest,
  getIsQuitting,
  getHostConfigSnapshot,
  getHostStateSnapshot,
  getActiveClientsSnapshot,
  getAdminElevated,
  showLauncherWindow,
  onToggleHost,
  onRestartAdmin,
  onToggleAutostart,
  onForceQuit,
  pushHostLog,
}) {
  let tray = null;
  let controlIndicatorWindow = null;
  let pairApprovalWindow = null;
  let pendingApproval = null;
  const approvalQueue = [];

  function resolveTrayIcon() {
    const candidates = [
      path.join(appDir, 'icon.ico'),
      path.join(appDir, 'icon.png'),
      path.join(appDir, 'assets', 'icon.ico'),
      path.join(appDir, 'assets', 'icon.png'),
      path.join(appDir, 'renderer', 'icon.png'),
    ];
    for (const cand of candidates) {
      try {
        if (fs.existsSync(cand)) {
          const img = nativeImage.createFromPath(cand);
          if (img && !img.isEmpty()) return img;
        }
      } catch { /* fallback */ }
    }
    return nativeImage.createFromDataURL(EMBEDDED_TRAY_PNG_DATA_URL);
  }

  function refreshTrayMenu() {
    if (!tray || tray.isDestroyed() || isSmokeTest) return;
    const cfg = getHostConfigSnapshot();
    const state = getHostStateSnapshot();
    const runningOrStarting = Boolean(state.running || state.starting);
    const pairCode = state.pairCodeInfo?.pairCode || state.info?.pairCode || null;
    const displayCode = pairCode || (cfg.allowUnattendedFixedPin ? cfg.permanentPin : '未生成');
    const codeLabel = pairCode ? `复制 5 分钟配对码 (${pairCode})` : `复制连接码 (${displayCode})`;
    const isAdmin = getAdminElevated() === true;

    const menu = Menu.buildFromTemplate([
      { label: '打开主界面', click: () => showLauncherWindow() },
      {
        label: codeLabel,
        enabled: Boolean(pairCode || cfg.allowUnattendedFixedPin),
        click: () => {
          const val = pairCode || (cfg.allowUnattendedFixedPin ? cfg.permanentPin : '');
          if (!val) return;
          clipboard.writeText(String(val));
          try {
            tray?.displayBalloon({
              title: pairCode ? '已复制 5 分钟配对码' : '已复制无人值守 PIN',
              content: `连接码 ${val} 已复制到剪贴板`,
            });
          } catch { /* ignore */ }
        },
      },
      {
        label: '开启/停止本机共享',
        type: 'checkbox',
        checked: runningOrStarting,
        click: () => onToggleHost(),
      },
      { type: 'separator' },
      {
        label: isAdmin ? '管理员模式 (已开启)' : '以管理员权限重启',
        enabled: !isAdmin,
        click: () => onRestartAdmin(),
      },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: Boolean(cfg.launchAtLogin),
        click: () => onToggleAutostart(),
      },
      { type: 'separator' },
      {
        label: '彻底退出 CampusStream',
        click: () => onForceQuit(),
      },
    ]);

    tray.setContextMenu(menu);
    const statusLabel = state.running
      ? (pairCode ? `共享运行中 · 配对码 ${pairCode}` : '共享运行中')
      : state.starting
        ? '正在启动共享...'
        : '共享未开启';
    tray.setToolTip(`CampusStream (${statusLabel})`);
  }

  function ensureTrayCreated() {
    if (isSmokeTest || tray) return tray;
    tray = new Tray(resolveTrayIcon());
    tray.on('double-click', () => showLauncherWindow());
    refreshTrayMenu();
    return tray;
  }

  function destroyTray() {
    if (tray && !tray.isDestroyed()) {
      try { tray.destroy(); } catch { /* ignore */ }
    }
    tray = null;
  }

  function showTrayMinimizeBalloon(cfg) {
    if (!tray || tray.isDestroyed()) return;
    try {
      tray.displayBalloon({
        title: 'CampusStream 已转入系统托盘后台常驻',
        content: cfg.allowUnattendedFixedPin
          ? '本机共享仍在运行，已信任设备及固定 PIN 设备可随时重连。双击托盘图标恢复窗口。'
          : '本机共享仍在运行，已信任设备可随时免码重连。双击托盘图标恢复窗口。',
      });
    } catch { /* ignore */ }
  }

  function formatIndicatorPayload(snap = getActiveClientsSnapshot()) {
    const count = Number(snap?.activeClients || 0);
    const clients = Array.isArray(snap?.clients) ? snap.clients : [];
    const first = clients[0];
    return { activeClients: count, clients, label: first?.clientName || first?.remoteIp || '远程设备' };
  }

  function getIndicatorPosition() {
    const primary = screen.getPrimaryDisplay();
    const area = primary?.workArea || primary?.bounds || { x: 0, y: 0, width: 1920, height: 1080 };
    return { x: Math.round(area.x + (area.width - 340) / 2), y: Math.round(area.y + 6) };
  }

  function ensureControlIndicatorWindow() {
    if (isSmokeTest || getIsQuitting()) return null;
    if (controlIndicatorWindow && !controlIndicatorWindow.isDestroyed()) return controlIndicatorWindow;
    const { x, y } = getIndicatorPosition();
    const win = new BrowserWindow({
      width: 340, height: 42, x, y,
      frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
      alwaysOnTop: true, skipTaskbar: true, focusable: false, resizable: false,
      minimizable: false, maximizable: false, movable: false, show: false,
      webPreferences: {
        preload: path.join(appDir, 'preload.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* ignore */ }
    win.loadFile(path.join(appDir, 'renderer', 'control_indicator.html'));

    win.webContents.once('did-finish-load', () => {
      if (win.isDestroyed()) return;
      win.webContents.send('indicator:update', formatIndicatorPayload());
      const st = getHostStateSnapshot();
      const clients = getActiveClientsSnapshot();
      if (!isSmokeTest && !getIsQuitting() && st.running && clients.activeClients > 0) {
        const pos = getIndicatorPosition();
        win.setPosition(pos.x, pos.y);
        win.setAlwaysOnTop(true, 'screen-saver');
        win.showInactive();
      }
    });
    win.on('closed', () => { if (controlIndicatorWindow === win) controlIndicatorWindow = null; });
    controlIndicatorWindow = win;
    return win;
  }

  function destroyControlIndicatorWindow() {
    if (controlIndicatorWindow && !controlIndicatorWindow.isDestroyed()) {
      try { controlIndicatorWindow.hide(); controlIndicatorWindow.destroy(); } catch { /* ignore */ }
    }
    controlIndicatorWindow = null;
  }

  function syncControlIndicatorWindow() {
    if (isSmokeTest) return;
    const st = getHostStateSnapshot();
    const clients = getActiveClientsSnapshot();
    const shouldShow = Boolean(!getIsQuitting() && st.running && clients.activeClients > 0);
    if (!shouldShow) {
      if (controlIndicatorWindow && !controlIndicatorWindow.isDestroyed()) {
        try { controlIndicatorWindow.hide(); } catch { /* ignore */ }
      }
      return;
    }
    const win = ensureControlIndicatorWindow();
    if (!win || win.isDestroyed()) return;
    if (!win.webContents.isLoading()) {
      win.webContents.send('indicator:update', formatIndicatorPayload());
      const pos = getIndicatorPosition();
      win.setPosition(pos.x, pos.y);
      win.setAlwaysOnTop(true, 'screen-saver');
      if (!win.isVisible()) win.showInactive();
    }
  }

  function destroyPairApprovalWindow() {
    if (pairApprovalWindow && !pairApprovalWindow.isDestroyed()) {
      try { pairApprovalWindow.close(); } catch { /* ignore */ }
    }
    pairApprovalWindow = null;
  }

  function finalizePendingApproval({ approved, remember = false, reason = '' }) {
    if (!pendingApproval) return;
    const current = pendingApproval;
    pendingApproval = null;
    if (current.timer) clearTimeout(current.timer);
    destroyPairApprovalWindow();
    current.resolve({
      approved: Boolean(approved),
      remember: Boolean(approved && remember),
      reason: approved ? '' : (reason || 'ERR_PAIR_REJECTED'),
    });
    if (approvalQueue.length > 0) {
      const nextItem = approvalQueue.shift();
      startApprovalPopup(nextItem);
    }
  }

  function startApprovalPopup(entry) {
    pendingApproval = entry;
    const { payload, timeoutMs } = entry;
    entry.timer = setTimeout(() => {
      pushHostLog?.('warn', `配对请求已超时自动拒绝: ${payload.deviceName || payload.remoteIp}`);
      finalizePendingApproval({ approved: false, remember: false, reason: 'ERR_PAIR_TIMEOUT' });
    }, timeoutMs);

    if (isSmokeTest || getIsQuitting()) {
      finalizePendingApproval({ approved: false, remember: false, reason: 'ERR_PAIR_REJECTED' });
      return;
    }

    const primary = screen.getPrimaryDisplay();
    const area = primary?.workArea || primary?.bounds || { x: 0, y: 0, width: 1280, height: 720 };
    const w = 440;
    const h = 300;
    const x = Math.round(area.x + area.width - w - 24);
    const y = Math.round(area.y + area.height - h - 24);

    const win = new BrowserWindow({
      width: w, height: h, x, y,
      frame: false, alwaysOnTop: true, skipTaskbar: false,
      resizable: false, minimizable: false, maximizable: false,
      backgroundColor: '#0f172a',
      title: 'CampusStream 新设备配对审批',
      webPreferences: {
        preload: path.join(appDir, 'preload.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.loadFile(path.join(appDir, 'renderer', 'pair_approval.html'));
    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) win.webContents.send('pair:pending', payload);
    });
    win.on('closed', () => {
      if (pairApprovalWindow === win) pairApprovalWindow = null;
      if (pendingApproval && pendingApproval.payload.requestId === payload.requestId) {
        finalizePendingApproval({ approved: false, remember: false, reason: 'ERR_PAIR_REJECTED' });
      }
    });
    pairApprovalWindow = win;
    try {
      tray?.displayBalloon({
        title: '新设备请求远程控制本机',
        content: `${payload.deviceName} (${payload.remoteIp}) 请求配对，请在 30 秒内确认`,
      });
    } catch { /* ignore */ }
  }

  function requestPairApproval(req = {}) {
    const timeoutMs = Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : 30_000;
    const payload = {
      requestId: crypto.randomUUID(),
      deviceId: String(req.deviceId || ''),
      deviceName: String(req.deviceName || req.clientName || '未命名设备'),
      clientType: String(req.clientType || req.platform || 'unknown'),
      remoteIp: String(req.remoteIp || ''),
      expiresAtMs: Date.now() + timeoutMs,
      timeoutSeconds: Math.round(timeoutMs / 1000),
    };
    pushHostLog?.('info', `收到新设备配对请求: ${payload.deviceName} (${payload.remoteIp})，等待用户审批...`);
    return new Promise((resolve) => {
      const entry = { payload, timeoutMs, timer: null, resolve };
      if (pendingApproval) approvalQueue.push(entry);
      else startApprovalPopup(entry);
    });
  }

  function respondPairApproval({ requestId, approved, remember = true } = {}) {
    if (!pendingApproval) return { ok: false, error: '当前没有待审批的配对请求' };
    if (requestId && pendingApproval.payload.requestId !== requestId) {
      return { ok: false, error: '该配对请求已过期或已完成' };
    }
    const devLabel = pendingApproval.payload.deviceName || pendingApproval.payload.remoteIp;
    pushHostLog?.(approved ? 'info' : 'warn', `${approved ? '已允许' : '已拒绝'}设备 ${devLabel} 的配对请求`);
    finalizePendingApproval({
      approved: Boolean(approved),
      remember: Boolean(remember),
      reason: approved ? '' : 'ERR_PAIR_REJECTED',
    });
    return { ok: true };
  }

  return {
    refreshTrayMenu,
    ensureTrayCreated,
    destroyTray,
    showTrayMinimizeBalloon,
    formatIndicatorPayload,
    ensureControlIndicatorWindow,
    destroyControlIndicatorWindow,
    syncControlIndicatorWindow,
    getControlIndicatorWindow: () => controlIndicatorWindow,
    requestPairApproval,
    respondPairApproval,
    getPendingPairApproval: () => (pendingApproval ? { ...pendingApproval.payload } : null),
    destroyPairApprovalWindow,
  };
}

module.exports = { createTrayAndOverlay };
