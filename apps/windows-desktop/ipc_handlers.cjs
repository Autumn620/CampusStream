const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function registerDesktopIpcHandlers({
  app,
  BrowserWindow,
  ipcMain,
  clipboard,
  dialog,
  shell,
  paths,
  isSmokeTest,
  configStore,
  autostartFirewall,
  trayOverlay,
  loadCore,
  getTrustedDeviceStore,
  getFileTransferManager,
  getHostDaemon,
  getHostStateSnapshot,
  getFullHostStatePayload,
  setActiveClientsSnapshot,
  updateActiveClientsSnapshot,
  getLauncherWindow,
  createLauncherWindow,
  startHostDaemonInternal,
  stopHostDaemonInternal,
  emitHostConfig,
  emitHostState,
  emitClientState,
  pushHostLog,
}) {
  let viewerWindow = null;
  let activeWinClient = null;
  let activeClientMeta = null;

  async function disconnectClientInternal() {
    const win = viewerWindow;
    viewerWindow = null;
    if (win && !win.isDestroyed()) {
      try { win.close(); } catch { /* ignore */ }
    }
    const client = activeWinClient;
    activeWinClient = null;
    activeClientMeta = null;
    if (client) await client.stop().catch(() => {});
    emitClientState({ connected: false, meta: null });
    return { ok: true };
  }

  async function connectClientInternal(cfg = {}, { showWindow = true } = {}) {
    await disconnectClientInternal();
    const { winClientMod } = await loadCore();
    const appCfg = configStore.getHostConfig();
    const allowLoopback =
      Boolean(cfg.allowLoopback) ||
      /^(127\.|localhost$)/i.test(String(cfg.host || '')) ||
      String(cfg.uri || '').includes('127.');
    const winClient = winClientMod.createWinClient({
      repoRoot: paths.coreRoot, headless: true, keepAlive: true, allowLoopback,
      allowCampusVpn: Boolean(appCfg.allowCampusVpn),
      nic: cfg.nic || 'auto', transport: cfg.transport || 'auto',
      uri: cfg.uri || undefined, host: cfg.host || undefined,
      port: cfg.port ? Number(cfg.port) : undefined, udpPort: cfg.udpPort ? Number(cfg.udpPort) : undefined,
      pin: cfg.pin || undefined, pairCode: cfg.pairCode || undefined,
      deviceId: cfg.deviceId || appCfg.clientDeviceId, deviceToken: cfg.deviceToken || undefined,
      certSha256: cfg.certSha256 || undefined,
    });
    try {
      const status = await winClient.start();
      const localUrl = winClient.getLocalUrl();
      if (!localUrl) throw new Error('本地直连桥接未能获取监听地址');
      activeWinClient = winClient;
      const ep = status.selectedEndpoint || {};
      const h = status.host || {};
      activeClientMeta = {
        hostId: h.hostId || cfg.hostId || '',
        host: h.ip || ep.ip || cfg.host || '',
        port: h.httpsPort || ep.httpsPort || Number(cfg.port || 48443),
        udpPort: h.udpPort || ep.udpPort || Number(cfg.udpPort || 48444),
        transport: status.activeTransport || 'wss',
        localNic: status.selectedLocalNic || null,
        hostName: h.hostName || cfg.saveName || h.ip || ep.ip || 'Campus Host',
        certSha256: h.certSha256 || cfg.certSha256 || '',
        mac: h.mac || cfg.mac || '',
      };
      if (cfg.save !== false && activeClientMeta.host) {
        configStore.upsertDevice({
          id: cfg.savedRecordId, hostId: activeClientMeta.hostId, name: cfg.saveName || activeClientMeta.hostName,
          host: activeClientMeta.host, port: activeClientMeta.port, udpPort: activeClientMeta.udpPort,
          pin: cfg.pin || '', deviceId: status.authResult?.deviceId || cfg.deviceId || appCfg.clientDeviceId,
          deviceToken: status.authResult?.deviceToken || cfg.deviceToken || '', mac: activeClientMeta.mac,
          certSha256: activeClientMeta.certSha256, transport: cfg.transport || 'auto', nic: cfg.nic || 'auto',
        });
      }
      const vWin = new BrowserWindow({
        width: 1360, height: 840, minWidth: 800, minHeight: 540, show: showWindow,
        backgroundColor: '#0b1120', autoHideMenuBar: true,
        title: `CampusStream 远程控制 — ${activeClientMeta.hostName} (${activeClientMeta.host})`,
        webPreferences: { contextIsolation: true, nodeIntegration: false },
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
        if (viewerWindow === vWin) viewerWindow = null;
        if (activeWinClient === winClient) {
          activeWinClient = null;
          activeClientMeta = null;
          winClient.stop().catch(() => {});
          emitClientState({ connected: false, meta: null });
        }
      });
      const viewerUrl = `${localUrl}?shortcutPrefix=${encodeURIComponent(appCfg.shortcutPrefix || 'ctrl_alt_shift')}`;
      await vWin.loadURL(viewerUrl);
      emitClientState({ connected: true, meta: activeClientMeta });
      return { ok: true, localUrl, meta: activeClientMeta };
    } catch (err) {
      if ((err?.code === 'DEVICE_REVOKED' || err?.code === 'ERR_DEVICE_REVOKED') && (cfg.hostId || cfg.savedRecordId)) {
        configStore.clearDeviceToken(cfg.hostId || cfg.savedRecordId);
      }
      await winClient.stop().catch(() => {});
      activeWinClient = null;
      activeClientMeta = null;
      throw err;
    }
  }
  async function setPermanentPinInternal(newPin) {
    if (isSmokeTest) throw new Error('Cannot modify persistent PIN during smoke test');
    await loadCore();
    const cleanPin = configStore.assertCustomPinValid(newPin);
    const snap = getHostStateSnapshot();
    const wasActive = Boolean(getHostDaemon() || snap.running || snap.starting);
    configStore.updateHostConfig({ permanentPin: cleanPin });
    emitHostConfig();
    pushHostLog('info', `已更新固定连接码 PIN。`);
    if (wasActive) {
      await startHostDaemonInternal({ ...autostartFirewall.getHostConfigSnapshot().hostOptions }, { saveOptions: false });
    }
    return { ok: true, permanentPin: cleanPin, restarted: wasActive };
  }

  async function regeneratePermanentPinInternal() {
    await loadCore();
    const current = autostartFirewall.getHostConfigSnapshot().permanentPin;
    let nextPin = configStore.generateRandomPin();
    for (let i = 0; i < 16 && nextPin === current; i += 1) {
      nextPin = configStore.generateRandomPin();
    }
    return setPermanentPinInternal(nextPin);
  }

  async function disconnectAllHostClientsInternal() {
    if (isSmokeTest) return { ok: false, error: 'Disabled in smoke test' };
    const daemon = getHostDaemon();
    const snap = getHostStateSnapshot();
    if (!daemon || !snap.running) {
      setActiveClientsSnapshot({ activeClients: 0, clients: [] });
      trayOverlay.destroyControlIndicatorWindow();
      return { ok: true, disconnectedCount: 0 };
    }
    const res = (typeof daemon.disconnectAllClients === 'function'
      ? await daemon.disconnectAllClients('KICKED_BY_HOST')
      : null) || { ok: true, disconnectedCount: 0 };
    setActiveClientsSnapshot({ activeClients: 0, clients: [] });
    snap.status = daemon.getStatus();
    trayOverlay.syncControlIndicatorWindow();
    pushHostLog('warn', '主机端已一键断开所有远程控制连接。');
    emitHostState();
    return { ok: true, ...res };
  }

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

  ipcMain.handle('app:getElevationStatus', () => autostartFirewall.getElevationStatus());
  ipcMain.handle('app:restartAsAdmin', () => autostartFirewall.restartAsAdminInternal());
  ipcMain.handle('app:setAutostart', (_ev, opts) => autostartFirewall.setAutostartInternal(opts));
  ipcMain.handle('app:checkFirewall', () => autostartFirewall.checkFirewallInternal());
  ipcMain.handle('app:fixFirewall', () => autostartFirewall.fixFirewallInternal());

  ipcMain.handle('net:listNics', async (_ev, opts = {}) => {
    const { network } = await loadCore();
    const cfg = configStore.getHostConfig();
    return network.classifyNics({
      allowLoopback: Boolean(opts.allowLoopback),
      allowCgnat: Boolean(opts.allowCgnat),
      allowWan: Boolean(opts.allowWan),
      allowCampusVpn: opts.allowCampusVpn !== undefined ? Boolean(opts.allowCampusVpn) : Boolean(cfg.allowCampusVpn),
    });
  });

  ipcMain.handle('net:runConnectivityCheck', async (_ev, opts = {}) => {
    const { network } = await loadCore();
    const cfg = configStore.getHostConfig();
    if (typeof network.runConnectivityCheck !== 'function') {
      throw new Error('当前网络诊断模块尚未就绪');
    }
    return network.runConnectivityCheck({
      targetIp: opts.targetIp || undefined,
      httpsPort: opts.httpsPort ? Number(opts.httpsPort) : 48443,
      udpPort: opts.udpPort ? Number(opts.udpPort) : 48444,
      localNic: opts.localNic || cfg.hostOptions?.nic || 'auto',
      allowLoopback: Boolean(opts.allowLoopback),
      allowCampusVpn: opts.allowCampusVpn !== undefined ? Boolean(opts.allowCampusVpn) : Boolean(cfg.allowCampusVpn),
    });
  });

  ipcMain.handle('net:discoverMdns', async () => {
    const { network } = await loadCore();
    const cfg = configStore.getHostConfig();
    const nicSnap = network.classifyNics({
      allowLoopback: false,
      allowCampusVpn: Boolean(cfg.allowCampusVpn),
    });
    const mdns = network.createMdnsService({
      nics: nicSnap.valid,
      allowLoopback: false,
      allowCampusVpn: Boolean(cfg.allowCampusVpn),
    });
    await mdns.start();
    const found = [];
    const seen = new Set();
    mdns.on('discovered', (svc) => {
      const key = `${svc.hostId || ''}:${svc.ip || ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        found.push(svc);
      }
    });
    mdns.query();
    await new Promise((r) => setTimeout(r, 1200));
    await mdns.stop().catch(() => {});
    return { ok: true, hosts: found };
  });

  ipcMain.handle('net:sendWol', async (_ev, opts = {}) => {
    const { network } = await loadCore();
    if (typeof network.sendWolMagicPacket !== 'function') {
      throw new Error('WoL 唤醒模块尚未就绪');
    }
    const cfg = configStore.getHostConfig();
    const nicSnap = network.classifyNics({
      allowLoopback: false,
      allowCampusVpn: Boolean(cfg.allowCampusVpn),
    });
    return network.sendWolMagicPacket({
      mac: opts.mac,
      nic: opts.nic || nicSnap.valid[0] || undefined,
      broadcastIp: opts.broadcastIp || undefined,
      port: opts.port ? Number(opts.port) : 9,
    });
  });

  ipcMain.handle('client:parseUri', async (_ev, rawUri) => {
    const { network } = await loadCore();
    return network.parseBundleInput(String(rawUri || '').trim(), {
      allowLoopback: true, allowCgnat: true, allowWan: true,
    });
  });

  ipcMain.handle('host:getState', () => {
    const daemon = getHostDaemon();
    const snap = getHostStateSnapshot();
    if (daemon && snap.running) {
      snap.status = daemon.getStatus();
      if (typeof daemon.getClients === 'function') {
        const latest = daemon.getClients();
        if (latest && typeof latest.activeClients === 'number') updateActiveClientsSnapshot(latest);
      }
      if (typeof daemon.getPairCodeInfo === 'function') {
        snap.pairCodeInfo = daemon.getPairCodeInfo();
      }
    }
    return getFullHostStatePayload();
  });

  ipcMain.handle('host:getConfig', () => autostartFirewall.getHostConfigSnapshot());

  const handleSaveHostConfig = async (_ev, partial) => {
    await loadCore();
    const prevAllowVpn = Boolean(configStore.getHostConfig().allowCampusVpn);
    const prevFixedPin = Boolean(configStore.getHostConfig().allowUnattendedFixedPin);
    configStore.updateHostConfig(partial || {}, {
      onAutoStartEnabled: () => { autostartFirewall.setHostRetryCanceled(false); },
      onAutoStartDisabled: () => { autostartFirewall.clearHostRetryTimer({ resetAttempt: true, cancel: true }); },
    });
    const daemon = getHostDaemon();
    if (daemon && getHostStateSnapshot().running) {
      const nextCfg = configStore.getHostConfig();
      if (partial?.allowUnattendedFixedPin !== undefined && prevFixedPin !== Boolean(nextCfg.allowUnattendedFixedPin)) {
        if (typeof daemon.setAllowUnattendedFixedPin === 'function') {
          daemon.setAllowUnattendedFixedPin(Boolean(nextCfg.allowUnattendedFixedPin));
        } else {
          daemon.getAuthManager?.()?.setAllowUnattendedFixedPin?.(Boolean(nextCfg.allowUnattendedFixedPin));
        }
      }
      if (partial?.allowCampusVpn !== undefined && prevAllowVpn !== Boolean(nextCfg.allowCampusVpn)) {
        pushHostLog('info', '已更改校园 VPN 网卡白名单设置，重启共享后生效。');
      }
    }
    emitHostConfig();
    return autostartFirewall.getHostConfigSnapshot();
  };
  ipcMain.handle('host:updateConfig', handleSaveHostConfig);
  ipcMain.handle('host:saveConfig', handleSaveHostConfig);

  ipcMain.handle('host:setPin', (_ev, payload) => setPermanentPinInternal(payload && typeof payload === 'object' ? payload.pin : payload));
  ipcMain.handle('host:regeneratePin', () => regeneratePermanentPinInternal());
  ipcMain.handle('host:rotateCa', () => autostartFirewall.rotateHostCaInternal());
  ipcMain.handle('host:disconnectAll', () => disconnectAllHostClientsInternal());
  ipcMain.handle('indicator:getState', () => trayOverlay.formatIndicatorPayload());

  ipcMain.handle('host:getPairCodeInfo', () => {
    const daemon = getHostDaemon();
    if (!daemon || !getHostStateSnapshot().running) return { pairCode: null, expiresAtMs: null, remainingMs: 0 };
    return typeof daemon.getPairCodeInfo === 'function'
      ? daemon.getPairCodeInfo()
      : { pairCode: getHostStateSnapshot().info?.pairCode || null, expiresAtMs: getHostStateSnapshot().info?.expiresAt || null, remainingMs: 0 };
  });

  ipcMain.handle('host:rotatePairCode', async () => {
    const daemon = getHostDaemon();
    const snap = getHostStateSnapshot();
    if (!daemon || !snap.running) throw new Error('请先开启本机远程共享服务');
    const { QRCode } = await loadCore();
    const pairInfo = typeof daemon.rotatePairCode === 'function' ? daemon.rotatePairCode() : null;
    const pInfo = typeof daemon.getPairingInfo === 'function' ? daemon.getPairingInfo() : null;
    const connInfo = typeof daemon.getConnectionInfo === 'function' ? daemon.getConnectionInfo() : null;
    const preferredUri = pInfo?.uriV2 || pInfo?.uri || connInfo?.uriV2 || connInfo?.uri || pairInfo?.uriV2 || pairInfo?.uri || snap.info?.uri || '';
    if (connInfo) {
      snap.info = { ...connInfo, ...(preferredUri ? { uri: preferredUri } : {}) };
    } else if (snap.info && preferredUri) {
      snap.info = { ...snap.info, uri: preferredUri };
    }
    if (preferredUri) {
      snap.qrDataUrl = await QRCode.toDataURL(preferredUri, {
        width: 300, margin: 2, color: { dark: '#0f172a', light: '#ffffff' },
      });
    }
    snap.pairCodeInfo = (typeof daemon.getPairCodeInfo === 'function' ? daemon.getPairCodeInfo() : null) || pairInfo || pInfo?.pairCodeInfo || null;
    pushHostLog('info', `已刷新 5 分钟一次性配对码: ${snap.pairCodeInfo?.pairCode || snap.info?.pairCode || ''}`);
    emitHostState();
    return { ok: true, pairCodeInfo: snap.pairCodeInfo, info: snap.info, qrDataUrl: snap.qrDataUrl };
  });

  ipcMain.handle('host:listTrustedDevices', async () => {
    const store = await getTrustedDeviceStore();
    return store ? store.listDevices({ includeRevoked: false }) : [];
  });

  ipcMain.handle('host:revokeTrustedDevice', async (_ev, deviceId) => {
    const cleanId = String(deviceId || '');
    const daemon = getHostDaemon();
    const store = await getTrustedDeviceStore();
    if (!store && !daemon?.trustedDevices) return { ok: false, error: 'TrustedDeviceStore unavailable' };
    let res;
    if (daemon && getHostStateSnapshot().running && daemon.trustedDevices?.revoke) {
      res = await daemon.trustedDevices.revoke(cleanId);
    } else {
      res = store.revokeDevice(cleanId);
      if (daemon && getHostStateSnapshot().running) {
        if (typeof daemon.disconnectClientByDeviceId === 'function') {
          await daemon.disconnectClientByDeviceId(cleanId, 'DEVICE_REVOKED');
        } else {
          daemon.getAuthManager?.()?.revokeDeviceSessions?.(cleanId);
        }
      }
    }
    configStore.appendAuditEvent({
      ts: new Date().toISOString(), event: 'device_revoked', remoteIp: '127.0.0.1',
      clientType: 'host-ui', deviceId: cleanId, reason: 'DEVICE_REVOKED',
    });
    pushHostLog('warn', `已撤销设备信任授权 (${cleanId})。`);
    emitHostState();
    return { ok: true, ...res, devices: store ? store.listDevices({ includeRevoked: false }) : [] };
  });

  ipcMain.handle('host:getAuditLog', (_ev, limit = 100) => configStore.readRecentAuditEvents(limit));
  ipcMain.handle('host:getPairApprovalState', () => trayOverlay.getPendingPairApproval());
  ipcMain.handle('host:pairApprovalRespond', (_ev, payload) => trayOverlay.respondPairApproval(payload));

  ipcMain.handle('host:getReceiveDir', () => configStore.defaultReceiveDirPath());
  ipcMain.handle('host:openReceiveDir', async () => {
    const dir = configStore.defaultReceiveDirPath();
    fs.mkdirSync(dir, { recursive: true });
    const errStr = await shell.openPath(dir);
    return { ok: !errStr, path: dir, error: errStr || null };
  });

  ipcMain.handle('host:listSharedFiles', async () => {
    const fm = await getFileTransferManager();
    return fm ? fm.listSharedFiles() : [];
  });

  ipcMain.handle('host:addSharedFile', async (_ev, rawPath) => {
    const fm = await getFileTransferManager();
    if (!fm) throw new Error('FileTransferManager unavailable');
    let filePath = rawPath ? String(rawPath) : '';
    if (!filePath) {
      const pick = await dialog.showOpenDialog(getLauncherWindow?.(), {
        title: '选择要局域网共享的文件',
        properties: ['openFile'],
      });
      if (pick.canceled || !pick.filePaths?.[0]) return { ok: false, canceled: true };
      filePath = pick.filePaths[0];
    }
    const item = fm.shareFile(filePath);
    const info = getHostStateSnapshot().info;
    const ep = info?.endpoints?.[0];
    const downloadUrl = ep ? `https://${ep.ip}:${ep.httpsPort}/api/files/shared/${item.id}` : `/api/files/shared/${item.id}`;
    return { ok: true, file: { ...item, downloadUrl }, sharedFiles: fm.listSharedFiles() };
  });

  ipcMain.handle('host:removeSharedFile', async (_ev, id) => {
    const fm = await getFileTransferManager();
    if (!fm) return { ok: false };
    fm.unshareFile(String(id || ''));
    return { ok: true, sharedFiles: fm.listSharedFiles() };
  });

  ipcMain.handle('host:setDisplayRefreshRate', async (_ev, { displayId, hz } = {}) => {
    if (isSmokeTest) throw new Error('Display refresh rate switching is disabled in smoke test');
    const daemon = getHostDaemon();
    if (!daemon || !getHostStateSnapshot().running) throw new Error('请先开启本机共享服务后再切换显示器刷新率');
    if (typeof daemon.setDisplayRefreshRate !== 'function') throw new Error('当前后台串流引擎不支持切换刷新率');
    const targetHz = Number(hz);
    if (!Number.isInteger(targetHz) || targetHz < 30 || targetHz > 480) throw new Error(`无效的目标刷新率: ${hz}`);
    const res = await daemon.setDisplayRefreshRate(displayId || undefined, targetHz);
    const snap = getHostStateSnapshot();
    snap.status = daemon.getStatus();
    pushHostLog('info', `已将显示器 ${displayId || '主显示器'} 刷新率切换为 ${targetHz}Hz。`);
    emitHostState();
    return { ok: true, res, status: snap.status };
  });

  ipcMain.handle('host:start', async (_ev, opts) => {
    if (!isSmokeTest) {
      autostartFirewall.setHostRetryCanceled(false);
      autostartFirewall.clearHostRetryTimer({ resetAttempt: true, cancel: false });
    }
    return startHostDaemonInternal(opts, { saveOptions: !isSmokeTest, manualStart: !isSmokeTest });
  });
  ipcMain.handle('host:stop', async () => stopHostDaemonInternal());

  ipcMain.handle('devices:list', () => configStore.readDevices());
  ipcMain.handle('devices:save', (_ev, device) => {
    configStore.upsertDevice(device || {});
    return configStore.readDevices();
  });
  ipcMain.handle('devices:delete', (_ev, id) => {
    const filtered = configStore.readDevices().filter((d) => d.id !== id);
    return configStore.writeDevices(filtered);
  });

  ipcMain.handle('client:getState', () => ({
    connected: Boolean(activeWinClient),
    meta: activeClientMeta,
  }));
  ipcMain.handle('client:connect', async (_ev, opts) => connectClientInternal(opts, { showWindow: true }));
  ipcMain.handle('client:disconnect', async () => disconnectClientInternal());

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
      configStore.loadHostConfig();
      const { network } = await loadCore();
      const nicReport = network.classifyNics({ allowLoopback: false });
      if ((nicReport.valid || []).some((n) => n.ipv4.startsWith('198.18.') || n.ipv4.startsWith('198.19.'))) {
        throw new Error('Meta TUN 198.18.0.0/15 leaked into valid NICs!');
      }
      report.steps.nicIsolation = {
        ok: true,
        ipUnicastIfConstant: network.IP_UNICAST_IF,
        validCount: nicReport.valid.length,
        rejectedCount: nicReport.rejected.length,
      };
      const launcher = createLauncherWindow({ show: true });
      const launcherErrors = [];
      launcher.webContents.on('console-message', (d) => { if (d?.level === 'error') launcherErrors.push(d.message || 'console error'); });
      launcher.webContents.on('render-process-gone', (_e, d) => launcherErrors.push(`renderer-gone:${d?.reason}`));
      await new Promise((r) => launcher.webContents.once('did-finish-load', r));
      await new Promise((r) => setTimeout(r, 400));
      const uiCheck = await launcher.webContents.executeJavaScript(`({
        versionText: document.getElementById('app-version')?.textContent || '',
        hasApi: typeof window.campusDesktop === 'object',
        hasFixFwApi: typeof window.campusDesktop?.fixFirewall === 'function',
        hasRotateCaApi: typeof window.campusDesktop?.rotateCa === 'function',
        hasDisconnectAllApi: typeof window.campusDesktop?.disconnectAllClients === 'function',
        tabs: document.querySelectorAll('[data-tab]').length
      })`);
      if (!uiCheck.hasApi || !uiCheck.hasFixFwApi || !uiCheck.hasRotateCaApi || !uiCheck.hasDisconnectAllApi || uiCheck.tabs < 2 || uiCheck.versionText !== `v${app.getVersion()}` || launcherErrors.length > 0) {
        throw new Error(`Launcher UI check failed: ${JSON.stringify({ uiCheck, launcherErrors })}`);
      }
      launcher.setSize(800, 600);
      await new Promise((r) => setTimeout(r, 150));
      const responsiveCheck = await launcher.webContents.executeJavaScript(`({
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        wizardHidden: document.getElementById('onboarding-wizard')?.classList.contains('hidden') === true
      })`);
      if (!responsiveCheck.wizardHidden) throw new Error('Onboarding wizard must be skipped in --smoke-test');
      if (responsiveCheck.scrollWidth > responsiveCheck.clientWidth) {
        throw new Error(`Horizontal overflow detected at 800x600: ${JSON.stringify(responsiveCheck)}`);
      }
      launcher.setSize(1120, 760);
      report.steps.launcherUi = { ok: true, ...uiCheck, responsive800x600: responsiveCheck };
      const hostState = await startHostDaemonInternal({
        nic: 'auto', httpsPort: 0, udpPort: 0, presetId: 'balanced', source: 'testpattern',
        encoderMode: 'auto', audioSource: 'synthetic', allowLoopback: true, enableMdns: false, certDir: smokeCertDir,
      });
      if (!hostState.running || !hostState.info?.uri || !hostState.qrDataUrl?.startsWith('data:image/png;base64,')) {
        throw new Error('Host daemon failed to produce pairing URI and QR code');
      }
      report.hostAgentLaunchMode = hostState.status?.hostAgentLaunchMode ?? hostState.info?.hostAgentLaunchMode ?? null;
      report.steps.hostStart = {
        ok: true,
        httpsPort: hostState.info.httpsPort,
        udpPort: hostState.info.udpPort,
        qrBytes: hostState.qrDataUrl.length,
        hostAgentLaunchMode: report.hostAgentLaunchMode,
      };
      const connRes = await connectClientInternal({ uri: hostState.info.uri, allowLoopback: true, transport: 'udp', save: false }, { showWindow: false });
      const vWin = viewerWindow;
      const deadline = Date.now() + 18_000;
      let viewerState = null;
      while (Date.now() < deadline) {
        viewerState = await vWin.webContents.executeJavaScript('window.__campusWinApp ? window.__campusWinApp.getState() : null');
        if (viewerState?.authenticated && (viewerState?.metrics?.framesRendered || 0) >= 8) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!viewerState?.authenticated || (viewerState?.metrics?.framesRendered || 0) < 8) {
        throw new Error(`Viewer did not render enough frames: ${JSON.stringify(viewerState)}`);
      }
      const presetRes = await vWin.webContents.executeJavaScript('(async () => { const a = window.__campusWinApp; await a.streamClient.setPreset("smooth"); return a.streamClient.activePreset?.id || null; })()');
      report.steps.viewerStream = {
        ok: true,
        localUrl: connRes.localUrl,
        transport: viewerState.metrics?.transport,
        decoderMode: viewerState.metrics?.decoderMode,
        framesRendered: viewerState.metrics?.framesRendered,
        width: viewerState.metrics?.width,
        height: viewerState.metrics?.height,
        e2eMs: viewerState.metrics?.e2eMs,
        afterPreset: presetRes,
      };
      await disconnectClientInternal();
      await stopHostDaemonInternal();
      if (trayOverlay.getControlIndicatorWindow() !== null) throw new Error('controlIndicatorWindow must never be created during --smoke-test');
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

  return {
    connectClientInternal,
    disconnectClientInternal,
    getClientState: () => ({ connected: Boolean(activeWinClient), meta: activeClientMeta }),
    getViewerWindow: () => viewerWindow,
    runSmokeTest,
  };
}

module.exports = { registerDesktopIpcHandlers };
