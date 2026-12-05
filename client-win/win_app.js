import { StreamClient } from '/shared/stream_client.js';
import { createHudController, createReconnectController, formatTransportLabel } from './hud_stats.js';
import { createInputCaptureController } from './input_capture.js';
import { buildPresetRpcPayload, createToolbarUiController, resolveDirectConnectTarget } from './toolbar_ui.js';

const SETTINGS_STORAGE_KEY = 'campusstream.win.settings.v1';
const TRUSTED_TOKENS_KEY = 'campusstream.win.trustedTokens.v1';
const DEFAULT_SETTINGS = Object.freeze({
  presetId: 'balanced', fps: 60, bitrateMbps: 12, codec: 'h264', rc: 'vbr',
  gopSeconds: 3, fecPercent: 15, transport: 'auto', hudMode: 'detailed',
  topbarPinned: false, shortcutPrefix: 'ctrl_alt_shift', userCustomized: false,
});

function loadStoredSettings() {
  let urlPrefix = null;
  try {
    const q = new URLSearchParams(window.location?.search || '').get('shortcutPrefix');
    if (q === 'alt_shift' || q === 'ctrl_alt_shift') urlPrefix = q;
  } catch { /* ignore */ }
  try {
    const p = JSON.parse(window.localStorage?.getItem(SETTINGS_STORAGE_KEY) || 'null');
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      return { ...DEFAULT_SETTINGS, ...(urlPrefix ? { shortcutPrefix: urlPrefix } : {}) };
    }
    return {
      presetId: ['smooth', 'balanced', 'ultra', 'max', 'native'].includes(p.presetId) ? p.presetId : DEFAULT_SETTINGS.presetId,
      fps: [30, 60, 90, 120].includes(Number(p.fps)) ? Number(p.fps) : DEFAULT_SETTINGS.fps,
      bitrateMbps: Number.isFinite(Number(p.bitrateMbps)) ? Math.max(4, Math.min(150, Math.round(Number(p.bitrateMbps)))) : DEFAULT_SETTINGS.bitrateMbps,
      codec: ['h264', 'hevc'].includes(String(p.codec)) ? String(p.codec) : DEFAULT_SETTINGS.codec,
      rc: ['vbr', 'cbr'].includes(String(p.rc)) ? String(p.rc) : DEFAULT_SETTINGS.rc,
      gopSeconds: [1, 3, 5].includes(Number(p.gopSeconds)) ? Number(p.gopSeconds) : DEFAULT_SETTINGS.gopSeconds,
      fecPercent: [0, 15, 25].includes(Number(p.fecPercent)) ? Number(p.fecPercent) : DEFAULT_SETTINGS.fecPercent,
      transport: ['auto', 'udp', 'wss'].includes(String(p.transport)) ? String(p.transport) : DEFAULT_SETTINGS.transport,
      hudMode: ['mini', 'detailed', 'hidden'].includes(String(p.hudMode)) ? String(p.hudMode) : DEFAULT_SETTINGS.hudMode,
      topbarPinned: Boolean(p.topbarPinned),
      shortcutPrefix: urlPrefix || (p.shortcutPrefix === 'alt_shift' ? 'alt_shift' : 'ctrl_alt_shift'),
      userCustomized: Boolean(p.userCustomized),
    };
  } catch { return { ...DEFAULT_SETTINGS, ...(urlPrefix ? { shortcutPrefix: urlPrefix } : {}) }; }
}
const saveStoredSettings = (s) => { try { window.localStorage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(s)); } catch { /* ignore */ } };
const loadTrustedTokenMap = () => { try { const p = JSON.parse(window.localStorage?.getItem(TRUSTED_TOKENS_KEY) || '{}'); return p && typeof p === 'object' ? p : {}; } catch { return {}; } };
const saveTrustedToken = (k, e) => { if (!k || !e?.deviceToken) return; try { const m = loadTrustedTokenMap(); m[k] = e; window.localStorage?.setItem(TRUSTED_TOKENS_KEY, JSON.stringify(m)); } catch { /* ignore */ } };
const clearTrustedToken = (k) => { if (!k) return; try { const m = loadTrustedTokenMap(); delete m[k]; window.localStorage?.setItem(TRUSTED_TOKENS_KEY, JSON.stringify(m)); } catch { /* ignore */ } };

const $ = (sel) => document.querySelector(sel);
const canvas = document.getElementById('remote-canvas');
const hudRoot = document.getElementById('hud-root');
const toastEl = $('[data-testid="win-toast"]');
const connectDialog = $('[data-testid="connect-dialog"]');
const connectForm = $('[data-testid="connect-form"]');
const modalErrEl = $('[data-testid="modal-error"]');
const btnReconnect = $('[data-testid="reconnect-btn"]');
const nicSelect = $('[data-testid="nic-select"]');
const drawerClipboardText = $('[data-testid="drawer-clipboard-text"]');
const drawerClipboardMsg = $('[data-testid="drawer-clipboard-msg"]');

let settings = loadStoredSettings();
let bridgeStatus = null;
let lastConnectOptions = null;
let lastHostKey = null;
let manualDisconnect = false;
let hasConnectedOnce = false;
let isBridgeMode = false;
let directConnectInFlight = false;
let directConnectCanceled = false;
let toastTimer = null;

function showToast(msg, durationMs = 2600) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, durationMs);
}

let inputCtrl = null;
let toolbarCtrl = null;
let reconnectCtrl = null;

const hudCtrl = createHudController({
  hudRoot,
  initialMode: settings.hudMode,
  callbacks: {
    onPresetChange: async (id) => { try { await streamClient.setPreset(id); } catch (e) { hudCtrl.hud.showStatus(`Preset switch failed: ${e.message}`, 'err'); } },
    onDisplayChange: async (id) => { try { await streamClient.selectDisplay(id); } catch (e) { hudCtrl.hud.showStatus(`Display switch failed: ${e.message}`, 'err'); } },
    onRequestIdr: () => streamClient.requestIdr(false),
    onClipboardGet: async () => {
      try {
        const res = await streamClient.getClipboard();
        const text = res.text || '';
        hudCtrl.hud.setClipboardText(text, `Pulled ${res.byteLength ?? 0} B`);
        if (drawerClipboardText) drawerClipboardText.value = text;
        if (drawerClipboardMsg) drawerClipboardMsg.textContent = `Pulled ${res.byteLength ?? 0} B`;
      } catch (err) {
        hudCtrl.hud.setClipboardStatus(`Pull failed: ${err.message}`, true);
        if (drawerClipboardMsg) drawerClipboardMsg.textContent = `拉取失败: ${err.message}`;
      }
    },
    onClipboardSet: async (text) => {
      try {
        const res = await streamClient.setClipboard(text);
        hudCtrl.hud.setClipboardStatus(`Pushed ${res.byteLength ?? 0} B`);
        if (drawerClipboardMsg) drawerClipboardMsg.textContent = `Pushed ${res.byteLength ?? 0} B`;
      } catch (err) {
        hudCtrl.hud.setClipboardStatus(`Push failed: ${err.message}`, true);
        if (drawerClipboardMsg) drawerClipboardMsg.textContent = `发送失败: ${err.message}`;
      }
    },
    onToggleCapture: () => inputCtrl?.setHotkeyCapture(!inputCtrl.isCaptureEnabled()),
    onUnlockAudio: () => toggleAudioPlayback(),
    onModeChange: (nextMode) => { settings.hudMode = nextMode; saveStoredSettings(settings); toolbarCtrl?.syncSettingsControlsFromModel(); },
  },
});
const hud = hudCtrl.hud;

function syncTransportBadge(mode, ifIndex) {
  hudCtrl.updateTransportBadge({ authenticated: streamClient.authenticated, activeTransport: streamClient.activeTransport, mode, ifIndex, bridgeStatus });
  if (!streamClient.authenticated) { toolbarCtrl?.clearTopbarTimer(); toolbarCtrl?.setTopbarCollapsed(false); }
  toolbarCtrl?.updateDrawerAudioAndDisplayState();
}

async function toggleAudioPlayback() {
  const wasRunning = streamClient.audioPlayer.ctx?.state === 'running';
  await streamClient.audioPlayer.unlock();
  streamClient.audioPlayer.setMuted(wasRunning ? !streamClient.audioPlayer.muted : false);
  hud.setAudioState(streamClient.audioPlayer.getStats());
  toolbarCtrl?.updateDrawerAudioAndDisplayState();
}

async function uploadFileToHost(file) {
  if (!file) return;
  if (!streamClient.authenticated) { showToast('请先连接远程电脑后再发送文件'); return; }
  toolbarCtrl?.setFileUploadStatus(`正在发送 ${file.name}...`);
  showToast(`正在发送 ${file.name}...`);
  try {
    const headers = { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) };
    if (isBridgeMode && bridgeStatus?.bridgeToken) headers['X-Campus-Bridge-Token'] = bridgeStatus.bridgeToken;
    else if (streamClient.sessionToken) headers.Authorization = `Bearer ${streamClient.sessionToken}`;
    const res = await fetch('/api/files/upload', { method: 'POST', headers, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || `上传失败 (${res.status})`);
    const okMsg = `已发送 ${data.savedName || file.name} 至电脑下载目录`;
    toolbarCtrl?.setFileUploadStatus(okMsg);
    showToast(okMsg, 3200);
  } catch (err) {
    toolbarCtrl?.setFileUploadStatus(`发送失败: ${err.message}`);
    showToast(`发送失败: ${err.message}`, 3600);
  }
}

const streamClient = new StreamClient({
  canvas,
  workerUrl: '/shared/video_worker.js',
  workletUrl: '/shared/pcm_worklet.js',
  telemetryUrl: '/api/telemetry',
  onAuthOk: async (authOk) => {
    hasConnectedOnce = true;
    manualDisconnect = false;
    reconnectCtrl.resetOnConnect();
    hudCtrl.hideHostBanner();
    hud.showStatus('');
    if (btnReconnect) btnReconnect.hidden = true;
    if (authOk.hostId) lastHostKey = authOk.hostId;
    if (!isBridgeMode && authOk.deviceToken && authOk.deviceId && authOk.hostId) {
      saveTrustedToken(authOk.hostId, { deviceId: authOk.deviceId, deviceToken: authOk.deviceToken });
    }
    hud.setPresets(authOk.presets || [], authOk.activePreset?.id || 'balanced');
    hud.setDisplays(authOk.displays || [], authOk.activeDisplay || null);
    hud.setAudioState(streamClient.audioPlayer.getStats());
    syncTransportBadge(authOk.mediaTransport || streamClient.activeTransport || 'wss', authOk.localIfIndex);
    if (settings.userCustomized) applyStreamSettingsLive({ quiet: true }).catch(() => {});
    else if (authOk.activePreset) toolbarCtrl?.syncModelFromPresetPayload(authOk.activePreset);
    hud.updateStats({ ...streamClient.getHudSnapshot(), transportLabel: formatTransportLabel(authOk.mediaTransport || streamClient.activeTransport || 'wss', authOk.localIfIndex ?? bridgeStatus?.selectedLocalNic?.ifIndex) });
    toolbarCtrl?.updateDrawerAudioAndDisplayState();
    toolbarCtrl?.scheduleTopbarAutoHide(5000);
  },
  onPresetChanged: (msg) => {
    if (msg.preset) {
      hud.setPresets(streamClient.presets, msg.preset.id);
      if (!settings.userCustomized) toolbarCtrl?.syncModelFromPresetPayload(msg.preset);
    }
    toolbarCtrl?.updateDrawerAudioAndDisplayState();
  },
  onDisplayChanged: (msg) => {
    if (msg.displayId || Array.isArray(msg.displays)) hud.setDisplays(streamClient.displays, streamClient.activeDisplay);
    toolbarCtrl?.updateDrawerAudioAndDisplayState();
  },
  onClipboardData: (msg) => {
    const text = msg.text || '';
    hud.setClipboardText(text, `Clipboard (${msg.byteLength ?? 0} B)`);
    if (drawerClipboardText) drawerClipboardText.value = text;
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = `Clipboard (${msg.byteLength ?? 0} B)`;
  },
  onStatus: (msg) => {
    const code = msg.statusType || 'STATUS';
    const reason = msg.reason || msg.detail?.reason || '';
    if (code === 'PAIRING_PENDING') {
      hudCtrl.showHostBanner({ kind: 'PAIRING_PENDING', icon: '🔐', tone: 'info', text: '等待被控电脑端点击允许（30 秒内有效）...' });
      return;
    }
    if (code === 'SESSION_TERMINATED' || code === 'DISCONNECT_REASON') {
      reconnectCtrl.handleReasonedDisconnect(reason || code, msg.detail?.message);
      return;
    }
    if (isBridgeMode && code === 'HOST_DISCONNECTED') {
      if (reason && reconnectCtrl.handleReasonedDisconnect(reason, msg.detail?.message)) {
        inputCtrl?.releaseAllHeldKeys();
        streamClient.disconnect();
        if (bridgeStatus) bridgeStatus = { ...bridgeStatus, connected: false, activeTransport: null };
        syncTransportBadge(null, null);
        return;
      }
      reconnectCtrl.handleBridgeDrop('主机连接已断开，正在自动重连...');
      return;
    }
    const statusMap = {
      SECURE_DESKTOP_ACTIVE: { kind: 'SECURE_DESKTOP_ACTIVE', icon: '🛡️', tone: 'warn', text: 'Windows 正在显示 UAC 安全桌面/锁屏，处理完成后自动恢复，保持不断联', hud: 'Windows 安全桌面 (UAC) 活动中，保持不断联...' },
      DISPLAY_WAKING: { kind: 'DISPLAY_WAKING', icon: '☀️', tone: 'info', text: '被控端显示器正在唤醒（息屏或静止画面），请稍候或轻移鼠标...', hud: '被控端显示器正在唤醒（息屏或静止画面），请稍候...', dismissible: true },
      UIPI_ELEVATION_REQUIRED: { kind: 'UIPI_ELEVATION_REQUIRED', icon: '⚠️', tone: 'warn', text: '当前目标窗口为管理员权限，请在被控电脑端开启「管理员模式」', hud: '目标窗口为管理员权限（UIPI 受限）', dismissible: true, autoHideMs: 8000 },
    };
    if (code === 'SECURE_DESKTOP_CLEARED') {
      hudCtrl.hideHostBanner(['SECURE_DESKTOP_ACTIVE', 'CAPTURE_ERROR', 'DISPLAY_WAKING']);
      hud.showStatus('');
      streamClient.requestIdr(true);
      return;
    }
    if (statusMap[code]) {
      const m = statusMap[code];
      hudCtrl.showHostBanner(m);
      hud.showStatus(m.hud, 'warn');
      return;
    }
    if (['CAPTURE_ERROR', 'STREAM_START_ERROR', 'SECURE_DESKTOP_RECOVERING'].includes(code)) {
      hudCtrl.showHostBanner({ kind: 'CAPTURE_ERROR', icon: '🔄', tone: 'warn', text: '画面采集正在自动恢复...' });
      hud.showStatus('画面采集正在自动恢复...', 'warn');
      return;
    }
    hud.showStatus(`${code}: ${msg.detail ? JSON.stringify(msg.detail) : ''}`);
    if (isBridgeMode && code === 'HOST_WS_ERROR') {
      refreshClientStatus().then((st) => {
        if (!st?.connected && streamClient.authenticated) reconnectCtrl.handleBridgeDrop(`连接中断 (${msg.detail?.message || 'WS error'})`);
      }).catch(() => {});
    }
  },
  onFrameRendered: () => {
    if (['SECURE_DESKTOP_ACTIVE', 'CAPTURE_ERROR', 'DISPLAY_WAKING'].includes(hudCtrl.getActiveBannerKind())) {
      hudCtrl.hideHostBanner(['SECURE_DESKTOP_ACTIVE', 'CAPTURE_ERROR', 'DISPLAY_WAKING']);
      hud.showStatus('');
    }
  },
  onHudUpdate: (snap) => {
    hud.updateStats({ ...snap, transportLabel: formatTransportLabel(snap.transport, bridgeStatus?.selectedLocalNic?.ifIndex) });
    hud.setAudioState(snap.audio);
    if (toolbarCtrl?.isDrawerOpen()) toolbarCtrl.updateDrawerAudioAndDisplayState();
  },
  onError: (err) => {
    if (err?.code === 'DEVICE_REVOKED' || err?.code === 'ERR_DEVICE_REVOKED') { reconnectCtrl.handleReasonedDisconnect(err.code, err.message); return; }
    hud.showStatus(err.message || String(err), 'err');
  },
  onClose: (ev) => {
    inputCtrl?.releaseAllHeldKeys();
    syncTransportBadge(null, null);
    if (ev?.reason && reconnectCtrl.handleReasonedDisconnect(ev.reason, ev.reason)) return;
    if (!manualDisconnect && hasConnectedOnce && !reconnectCtrl.isCanceled() && !reconnectCtrl.getLastReason()) {
      hud.showStatus('连接已断开 — 正在准备自动重连...', 'warn');
      if (btnReconnect && (lastConnectOptions || isBridgeMode)) btnReconnect.hidden = false;
      reconnectCtrl.schedule();
    }
  },
});

toolbarCtrl = createToolbarUiController({
  streamClient, settings, saveSettings: saveStoredSettings,
  getInputController: () => inputCtrl,
  getBridgeMode: () => isBridgeMode,
  getConnectDialogOpen: () => Boolean(connectDialog?.open),
  onApplyStreamSettings: () => applyStreamSettingsLive(),
  onApplyTransportSwitch: (val) => applyTransportSwitchLive(val),
  onSetHudMode: (mode) => hud.setMode(mode),
  onDisconnect: () => performDisconnect().catch(() => {}),
  onToggleAudio: () => toggleAudioPlayback().catch(() => {}),
  onUploadFile: (file) => uploadFileToHost(file),
  showToast,
});

inputCtrl = createInputCaptureController({
  canvas, stageEl: $('[data-testid="win-stage"]'), dropOverlayEl: $('[data-testid="win-drop-overlay"]'),
  btnPointerLock: $('[data-testid="btn-pointer-lock"]'), streamClient, hud,
  getDrawerOpen: () => toolbarCtrl.isDrawerOpen(),
  getDialogOpen: () => Boolean(connectDialog?.open),
  getShortcutPrefix: () => settings.shortcutPrefix || 'ctrl_alt_shift',
  onCloseDrawer: () => toolbarCtrl.setDrawerOpen(false),
  onToggleToolbar: () => toolbarCtrl.toggleToolbarFromShortcut(),
  onToggleFullscreen: () => toolbarCtrl.toggleFullscreen(),
  onStateSync: () => toolbarCtrl.updateDrawerAudioAndDisplayState(),
  onFileDrop: (file) => uploadFileToHost(file),
  showToast,
});
hud.setCaptureActive(inputCtrl.isCaptureEnabled());

reconnectCtrl = createReconnectController({
  hudCtrl, streamClient, btnReconnect,
  getState: () => ({ manualDisconnect, hasConnectedOnce, isBridgeMode, lastConnectOptions }),
  onClearToken: () => { if (lastHostKey) clearTrustedToken(lastHostKey); if (lastConnectOptions) delete lastConnectOptions.deviceToken; },
  onBridgeReconnected: (st) => { bridgeStatus = hudCtrl.populateNics(st); },
  onBridgeDisconnected: () => {
    inputCtrl?.releaseAllHeldKeys();
    streamClient.disconnect();
    if (bridgeStatus) bridgeStatus = { ...bridgeStatus, connected: false, activeTransport: null };
    syncTransportBadge(null, null);
  },
  attachLocalWs,
});

async function refreshClientStatus() {
  const status = await (await fetch('/api/client-status')).json();
  bridgeStatus = hudCtrl.populateNics(status);
  syncTransportBadge(status.activeTransport, status.selectedLocalNic?.ifIndex);
  return status;
}

async function attachLocalWs() {
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const opts = {
    wsUrl: `${wsProto}//${window.location.host}/ws`,
    pin: bridgeStatus?.bridgeToken || 'bridge-local',
    clientType: 'win', clientName: 'CampusStream-Win-UI',
    mediaTransport: bridgeStatus?.activeTransport || 'udp',
    fecPercent: Number(settings.fecPercent),
    transportLabel: formatTransportLabel(bridgeStatus?.activeTransport || 'wss', bridgeStatus?.selectedLocalNic?.ifIndex),
  };
  lastConnectOptions = opts;
  manualDisconnect = false;
  reconnectCtrl.resetOnConnect();
  await streamClient.connect(opts);
}

async function applyStreamSettingsLive({ quiet = false } = {}) {
  saveStoredSettings(settings);
  if (!streamClient.authenticated) { if (!quiet) showToast('已保存串流参数，将在下次连接时生效'); return; }
  try {
    await streamClient.setPreset(buildPresetRpcPayload(settings, streamClient));
    if (!quiet) showToast(`已应用 ${settings.presetId} · ${settings.fps}fps · ${settings.bitrateMbps}Mbps · ${settings.codec.toUpperCase()}`);
  } catch (err) {
    hud.showStatus(`Apply settings failed: ${err.message}`, 'err');
    if (!quiet) showToast(`参数应用失败: ${err.message}`);
  }
}

async function applyTransportSwitchLive(nextTransport) {
  settings.transport = nextTransport;
  settings.userCustomized = true;
  saveStoredSettings(settings);
  if (!streamClient.authenticated) { showToast(`传输偏好已保存: ${nextTransport.toUpperCase()}`); return; }
  try {
    if (isBridgeMode) {
      const res = await fetch('/api/reconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transport: nextTransport, fecPercent: Number(settings.fecPercent) }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Transport switch failed (${res.status})`);
      bridgeStatus = hudCtrl.populateNics(data);
      await attachLocalWs();
      showToast(`已切换传输通道: ${(data.activeTransport || nextTransport).toUpperCase()}`);
    } else if (lastConnectOptions) {
      lastConnectOptions = { ...lastConnectOptions, mediaTransport: nextTransport === 'auto' ? 'udp' : nextTransport, fecPercent: Number(settings.fecPercent) };
      await streamClient.connect(lastConnectOptions);
      showToast(`已切换传输通道: ${nextTransport.toUpperCase()}`);
    }
  } catch (err) { showToast(`切换通道失败: ${err.message}`); }
}

async function performDisconnect() {
  manualDisconnect = true;
  hasConnectedOnce = false;
  reconnectCtrl.cancel({ showManual: false });
  hudCtrl.hideHostBanner();
  if (btnReconnect) btnReconnect.hidden = true;
  if (toolbarCtrl.isDrawerOpen()) toolbarCtrl.setDrawerOpen(false);
  if (isBridgeMode) {
    await fetch('/api/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    streamClient.disconnect();
    await refreshClientStatus();
  } else {
    streamClient.disconnect();
    syncTransportBadge(null, null);
  }
}

function cancelPendingDirectConnect() {
  if (!isBridgeMode && directConnectInFlight) {
    directConnectInFlight = false;
    directConnectCanceled = true;
    streamClient.disconnect();
    inputCtrl.releaseAllHeldKeys();
    syncTransportBadge(null, null);
    if (!manualDisconnect && hasConnectedOnce && lastConnectOptions && btnReconnect) {
      hud.showStatus('Disconnected — click Reconnect to resume', 'warn');
      btnReconnect.hidden = false;
    }
    modalErrEl.hidden = true;
  }
}

$('[data-testid="btn-pointer-lock"]')?.addEventListener('click', () => inputCtrl.togglePointerLock());
$('[data-testid="btn-hud-toggle"]')?.addEventListener('click', () => {
  settings.hudMode = hudCtrl.cycleHudMode();
  saveStoredSettings(settings);
  toolbarCtrl.syncSettingsControlsFromModel();
  showToast(`HUD 模式: ${{ detailed: '详细遥测', mini: '极简单行', hidden: '已隐藏' }[settings.hudMode] || settings.hudMode}`);
});
$('[data-testid="btn-connect-modal"]')?.addEventListener('click', () => { inputCtrl.releaseAllHeldKeys(); modalErrEl.hidden = true; connectDialog.showModal(); });
$('[data-testid="btn-modal-cancel"]')?.addEventListener('click', () => { cancelPendingDirectConnect(); connectDialog.close(); });
connectDialog?.addEventListener('cancel', () => cancelPendingDirectConnect());
$('[data-testid="btn-disconnect"]')?.addEventListener('click', () => performDisconnect().catch(() => {}));
$('[data-testid="win-banner-retry"]')?.addEventListener('click', () => { manualDisconnect = false; reconnectCtrl.execute({ manual: true }).catch(() => {}); });
$('[data-testid="win-banner-cancel"]')?.addEventListener('click', () => reconnectCtrl.cancel());
$('[data-testid="win-banner-dismiss"]')?.addEventListener('click', () => hudCtrl.hideHostBanner());
btnReconnect?.addEventListener('click', () => { btnReconnect.hidden = true; manualDisconnect = false; reconnectCtrl.execute({ manual: true }).catch(() => {}); });

$('[data-testid="btn-reset-stream-settings"]')?.addEventListener('click', () => {
  settings = { ...DEFAULT_SETTINGS, topbarPinned: settings.topbarPinned, shortcutPrefix: settings.shortcutPrefix, userCustomized: true };
  toolbarCtrl.syncSettingsControlsFromModel();
  hud.setMode(settings.hudMode);
  applyStreamSettingsLive();
});

nicSelect?.addEventListener('change', async () => {
  if (!isBridgeMode) return;
  try {
    const res = await fetch('/api/select-nic', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nic: nicSelect.value }) });
    const st = await res.json();
    if (!res.ok) throw new Error(st.error || `NIC switch failed (${res.status})`);
    bridgeStatus = hudCtrl.populateNics(st);
    if (st.connected) await attachLocalWs();
  } catch (err) {
    if (isBridgeMode) {
      try {
        const st = await refreshClientStatus();
        if (!st?.connected && streamClient.authenticated) reconnectCtrl.handleBridgeDrop(`NIC switch failed: ${err.message}`);
      } catch { /* ignore */ }
    }
    hud.showStatus(`NIC switch failed: ${err.message}`, 'err');
  }
});

$('[data-testid="btn-mdns-scan"]')?.addEventListener('click', async () => {
  if (!isBridgeMode) { modalErrEl.hidden = false; modalErrEl.textContent = 'mDNS scan requires the Windows local bridge; enter URI or host IP directly.'; return; }
  modalErrEl.hidden = false;
  modalErrEl.textContent = 'Scanning LAN via mDNS...';
  try {
    const data = await (await fetch('/api/discover/mdns', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    if (data.hosts?.length > 0) {
      connectForm.elements.host.value = data.hosts[0].ip || '';
      connectForm.elements.port.value = String(data.hosts[0].httpsPort || 48443);
      modalErrEl.textContent = `Discovered ${data.hosts[0].hostName || data.hosts[0].ip} (${data.hosts[0].ip})`;
    } else modalErrEl.textContent = 'No hosts found via mDNS; enter URI or IP directly.';
  } catch (err) { modalErrEl.textContent = err.message; }
});

connectForm?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  modalErrEl.hidden = true;
  reconnectCtrl.resetOnConnect();
  const fd = new FormData(connectForm);
  const rawPort = String(fd.get('port') ?? '').trim();
  const payload = {
    uri: String(fd.get('uri') || '').trim() || undefined,
    host: String(fd.get('host') || '').trim() || undefined,
    port: rawPort ? Number(rawPort) : 48443,
    pin: String(fd.get('pin') || '').trim() || undefined,
    transport: String(fd.get('transport') || settings.transport || 'auto'),
    nic: nicSelect.value,
    fecPercent: Number(settings.fecPercent),
  };
  try {
    if (isBridgeMode) {
      const res = await fetch('/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Connect failed');
      bridgeStatus = hudCtrl.populateNics(data);
      await attachLocalWs();
      connectDialog.close();
      return;
    }
    let resolved;
    try {
      resolved = resolveDirectConnectTarget(payload, rawPort, loadTrustedTokenMap());
    } catch (urlErr) {
      if (streamClient.authenticated) streamClient.disconnect();
      throw urlErr;
    }
    const { wsUrl, pin, hostKey, savedTok } = resolved;
    lastHostKey = hostKey;
    const connectOpts = {
      wsUrl, pin,
      ...(savedTok?.deviceToken ? { deviceId: savedTok.deviceId, deviceToken: savedTok.deviceToken } : {}),
      clientType: 'win', clientName: 'CampusStream-Win-UI', mediaTransport: 'wss',
      transportLabel: 'WSS Pinned', fecPercent: Number(settings.fecPercent),
    };
    const prevManual = manualDisconnect;
    manualDisconnect = false;
    directConnectInFlight = true;
    directConnectCanceled = false;
    try {
      const cp = streamClient.connect(connectOpts);
      syncTransportBadge(null, null);
      await cp;
      lastConnectOptions = connectOpts;
      directConnectInFlight = false;
      connectDialog.close();
    } catch (connectErr) {
      directConnectInFlight = false;
      manualDisconnect = prevManual;
      throw connectErr;
    }
  } catch (err) {
    if (isBridgeMode) {
      try {
        const st = await refreshClientStatus();
        if (!st?.connected && streamClient.authenticated) reconnectCtrl.handleBridgeDrop(`Disconnected: ${err.message}`);
      } catch { /* ignore */ }
    } else if (!streamClient.authenticated) {
      inputCtrl.releaseAllHeldKeys();
      syncTransportBadge(null, null);
      if (!manualDisconnect && hasConnectedOnce && lastConnectOptions && btnReconnect) {
        hud.showStatus('Disconnected — click Reconnect to resume', 'warn');
        btnReconnect.hidden = false;
      }
    }
    if (directConnectCanceled) { directConnectCanceled = false; modalErrEl.hidden = true; }
    else { modalErrEl.textContent = err.message; modalErrEl.hidden = false; }
  }
});

window.__campusWinApp = {
  streamClient, hud,
  getState: () => ({
    connected: streamClient.connected,
    authenticated: streamClient.authenticated,
    bridgeMode: isBridgeMode,
    hotkeyCaptureEnabled: inputCtrl.isCaptureEnabled(),
    pointerLocked: inputCtrl.isPointerLocked(),
    drawerOpen: toolbarCtrl.isDrawerOpen(),
    topbarCollapsed: toolbarCtrl.isTopbarCollapsed(),
    topbarPinned: settings.topbarPinned,
    shortcutPrefix: settings.shortcutPrefix || 'ctrl_alt_shift',
    hostBannerKind: hudCtrl.getActiveBannerKind(),
    autoReconnectAttempt: reconnectCtrl.getAttempt(),
    lastDisconnectReason: reconnectCtrl.getLastReason(),
    settings: { ...settings },
    customHotkeys: toolbarCtrl.getCustomHotkeys(),
    pressedCodes: inputCtrl.getPressedCodes(),
    metrics: streamClient.getHudSnapshot(),
    bridgeStatus,
  }),
};

(async () => {
  let statusPayload = null;
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (res.ok && (res.headers.get('content-type') || '').toLowerCase().includes('application/json')) statusPayload = await res.json();
  } catch { /* direct mode */ }
  if (statusPayload && (statusPayload.bridgeMode === true || (typeof statusPayload.ok === 'boolean' && 'localPort' in statusPayload))) {
    isBridgeMode = true;
    bridgeStatus = hudCtrl.populateNics(statusPayload);
    syncTransportBadge(statusPayload.activeTransport, statusPayload.selectedLocalNic?.ifIndex);
    if (statusPayload.connected) {
      try { await attachLocalWs(); } catch (err) {
        await refreshClientStatus().catch(() => {});
        hud.showStatus(`Bridge attach failed: ${err.message}`, 'warn');
        if (btnReconnect) btnReconnect.hidden = false;
      }
    } else connectDialog.showModal();
    return;
  }
  isBridgeMode = false;
  const nics = statusPayload?.network?.validNics || [];
  if (nics.length > 0) hudCtrl.populateNics({ localNics: nics, rejectedNics: [] });
  syncTransportBadge(null, null);
  connectDialog.showModal();
})();
