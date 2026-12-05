import { StatsHud } from '/shared/hud.js';
import { mapCodeToWin32 } from '/shared/ime_bridge.js';
import { parsePairingInputBrowser } from '/shared/protocol_browser.js';
import { StreamClient } from '/shared/stream_client.js';

const SETTINGS_STORAGE_KEY = 'campusstream.win.settings.v1';
const CUSTOM_HOTKEYS_STORAGE_KEY = 'campusstream.win.customHotkeys.v1';

const KEY_CODE_LABELS = Object.freeze({
  ControlLeft: 'Ctrl',
  ControlRight: 'Ctrl',
  AltLeft: 'Alt',
  AltRight: 'Alt',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  MetaLeft: 'Win',
  MetaRight: 'Win',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Delete: 'Del',
  Insert: 'Ins',
  PrintScreen: 'PrtSc',
  ContextMenu: 'Menu',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Comma: ',',
  Period: '.',
  Slash: '/',
});

function formatKeyCodeLabel(code) {
  if (KEY_CODE_LABELS[code]) return KEY_CODE_LABELS[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  return code;
}

function formatComboLabel(codes) {
  return codes.map(formatKeyCodeLabel).join('+');
}

const DEFAULT_CUSTOM_HOTKEYS = Object.freeze([
  { id: 'builtin-esc', label: 'Esc', codes: ['Escape'], builtIn: true, testId: 'hotkey-esc' },
  { id: 'builtin-win', label: 'Win', codes: ['MetaLeft'], builtIn: true, testId: 'hotkey-win' },
  { id: 'builtin-alt-tab', label: 'Alt+Tab', codes: ['AltLeft', 'Tab'], builtIn: true, testId: 'hotkey-alt-tab' },
  { id: 'builtin-win-d', label: 'Win+D', codes: ['MetaLeft', 'KeyD'], builtIn: true, testId: 'hotkey-win-d' },
  { id: 'builtin-taskmgr', label: 'Ctrl+Shift+Esc', codes: ['ControlLeft', 'ShiftLeft', 'Escape'], builtIn: true, testId: 'hotkey-taskmgr' },
  { id: 'builtin-cad', label: 'Ctrl+Alt+Del', codes: ['ControlLeft', 'AltLeft', 'Delete'], builtIn: true, testId: 'hotkey-cad' },
  { id: 'builtin-win-shift-s', label: 'Win+Shift+S', codes: ['MetaLeft', 'ShiftLeft', 'KeyS'], builtIn: true, testId: 'hotkey-win-shift-s' },
  { id: 'builtin-ctrl-alt-f', label: 'Ctrl+Alt+F', codes: ['ControlLeft', 'AltLeft', 'KeyF'], builtIn: true, testId: 'hotkey-ctrl-alt-f' },
  { id: 'builtin-ctrl-shift-p', label: 'Ctrl+Shift+P', codes: ['ControlLeft', 'ShiftLeft', 'KeyP'], builtIn: true, testId: 'hotkey-ctrl-shift-p' },
  { id: 'builtin-ctrl-slash', label: 'Ctrl+/', codes: ['ControlLeft', 'Slash'], builtIn: true, testId: 'hotkey-ctrl-slash' },
]);

function cloneDefaultHotkeys() {
  return DEFAULT_CUSTOM_HOTKEYS.map((item) => ({
    id: item.id,
    label: item.label,
    codes: [...item.codes],
    builtIn: true,
    testId: item.testId,
  }));
}

function sanitizeHotkeyItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const codes = Array.isArray(raw.codes)
    ? [...new Set(raw.codes.map((c) => String(c || '').trim()))].filter((c) => Boolean(mapCodeToWin32(c)))
    : [];
  if (codes.length === 0) return null;
  const label = String(raw.label || '').trim() || formatComboLabel(codes);
  const id = String(raw.id || '').trim() || `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    id,
    label: label.slice(0, 32),
    codes,
    builtIn: Boolean(raw.builtIn),
    testId: raw.testId ? String(raw.testId) : undefined,
  };
}

function loadCustomHotkeys() {
  try {
    const raw = window.localStorage?.getItem(CUSTOM_HOTKEYS_STORAGE_KEY);
    if (!raw) return cloneDefaultHotkeys();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return cloneDefaultHotkeys();
    const clean = parsed.map(sanitizeHotkeyItem).filter(Boolean);
    return clean.length > 0 ? clean : cloneDefaultHotkeys();
  } catch {
    return cloneDefaultHotkeys();
  }
}

function saveCustomHotkeys(list) {
  try {
    window.localStorage?.setItem(CUSTOM_HOTKEYS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage errors in restricted contexts
  }
}

const DEFAULT_SETTINGS = Object.freeze({
  presetId: 'balanced',
  fps: 60,
  bitrateMbps: 25,
  codec: 'h264',
  rc: 'vbr',
  gopSeconds: 3,
  fecPercent: 15,
  transport: 'auto',
  hudMode: 'detailed',
  topbarPinned: false,
  userCustomized: false,
});

const PRESET_BASELINE = Object.freeze({
  smooth: { fps: 30, bitrateMbps: 4, rc: 'vbr' },
  balanced: { fps: 60, bitrateMbps: 12, rc: 'vbr' },
  ultra: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
  max: { fps: 60, bitrateMbps: 120, rc: 'cbr' },
  native: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
});

function loadStoredSettings() {
  try {
    const raw = window.localStorage?.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_SETTINGS };
    }
    const presetId = ['smooth', 'balanced', 'ultra', 'max', 'native'].includes(parsed.presetId)
      ? parsed.presetId
      : DEFAULT_SETTINGS.presetId;
    const fps = [30, 60, 90, 120].includes(Number(parsed.fps))
      ? Number(parsed.fps)
      : DEFAULT_SETTINGS.fps;
    const bitrateMbps = Number.isFinite(Number(parsed.bitrateMbps))
      ? Math.max(4, Math.min(150, Math.round(Number(parsed.bitrateMbps))))
      : DEFAULT_SETTINGS.bitrateMbps;
    const codec = ['h264', 'hevc'].includes(String(parsed.codec))
      ? String(parsed.codec)
      : DEFAULT_SETTINGS.codec;
    const rc = ['vbr', 'cbr'].includes(String(parsed.rc))
      ? String(parsed.rc)
      : DEFAULT_SETTINGS.rc;
    const gopSeconds = [1, 3, 5].includes(Number(parsed.gopSeconds))
      ? Number(parsed.gopSeconds)
      : DEFAULT_SETTINGS.gopSeconds;
    const fecPercent = [0, 15, 25].includes(Number(parsed.fecPercent))
      ? Number(parsed.fecPercent)
      : DEFAULT_SETTINGS.fecPercent;
    const transport = ['auto', 'udp', 'wss'].includes(String(parsed.transport))
      ? String(parsed.transport)
      : DEFAULT_SETTINGS.transport;
    const hudMode = ['mini', 'detailed', 'hidden'].includes(String(parsed.hudMode))
      ? String(parsed.hudMode)
      : DEFAULT_SETTINGS.hudMode;
    return {
      presetId,
      fps,
      bitrateMbps,
      codec,
      rc,
      gopSeconds,
      fecPercent,
      transport,
      hudMode,
      topbarPinned: Boolean(parsed.topbarPinned),
      userCustomized: Boolean(parsed.userCustomized),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveStoredSettings(settings) {
  try {
    window.localStorage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage errors in restricted contexts
  }
}

const canvas = document.getElementById('remote-canvas');
const hudRoot = document.getElementById('hud-root');
const topbarEl = document.querySelector('[data-testid="win-topbar"]');
const topbarHotzone = document.querySelector('[data-testid="win-topbar-hotzone"]');
const pullTabBtn = document.querySelector('[data-testid="win-pull-tab"]');
const pullTabDot = document.querySelector('[data-testid="pull-tab-dot"]');
const pullTabLabel = document.querySelector('[data-testid="pull-tab-label"]');
const btnTopbarPin = document.querySelector('[data-testid="btn-topbar-pin"]');

const connDot = document.querySelector('[data-testid="conn-dot"]');
const transportPill = document.querySelector('[data-testid="transport-pill"]');
const nicSelect = document.querySelector('[data-testid="nic-select"]');
const rejectedPill = document.querySelector('[data-testid="rejected-nics-pill"]');
const btnPointerLock = document.querySelector('[data-testid="btn-pointer-lock"]');
const btnFullscreen = document.querySelector('[data-testid="btn-fullscreen"]');
const btnHudToggle = document.querySelector('[data-testid="btn-hud-toggle"]');
const btnDrawerToggle = document.querySelector('[data-testid="btn-drawer-toggle"]');
const btnConnectModal = document.querySelector('[data-testid="btn-connect-modal"]');
const btnReconnect = document.querySelector('[data-testid="reconnect-btn"]');
const btnDisconnect = document.querySelector('[data-testid="btn-disconnect"]');
const toastEl = document.querySelector('[data-testid="win-toast"]');
const hostBannerEl = document.querySelector('[data-testid="win-host-banner"]');
const hostBannerIconEl = document.querySelector('[data-testid="win-host-banner-icon"]');
const hostBannerTextEl = document.querySelector('[data-testid="win-host-banner-text"]');
const hostBannerActionsEl = document.querySelector('[data-testid="win-host-banner-actions"]');
const btnBannerRetry = document.querySelector('[data-testid="win-banner-retry"]');
const btnBannerCancel = document.querySelector('[data-testid="win-banner-cancel"]');
const btnBannerDismiss = document.querySelector('[data-testid="win-banner-dismiss"]');

const connectDialog = document.querySelector('[data-testid="connect-dialog"]');
const connectForm = document.querySelector('[data-testid="connect-form"]');
const modalErrEl = document.querySelector('[data-testid="modal-error"]');
const btnModalCancel = document.querySelector('[data-testid="btn-modal-cancel"]');
const btnMdnsScan = document.querySelector('[data-testid="btn-mdns-scan"]');

// Slide-Over Right Drawer elements
const drawerEl = document.querySelector('[data-testid="control-drawer"]');
const drawerBackdrop = document.querySelector('[data-testid="drawer-backdrop"]');
const btnDrawerClose = document.querySelector('[data-testid="btn-drawer-close"]');
const drawerSessionSummary = document.querySelector('[data-testid="drawer-session-summary"]');
const drawerBtnPointerLock = document.querySelector('[data-testid="drawer-btn-pointer-lock"]');
const drawerBtnFullscreen = document.querySelector('[data-testid="drawer-btn-fullscreen"]');
const drawerBtnCapture = document.querySelector('[data-testid="drawer-btn-capture"]');
const drawerBtnIdr = document.querySelector('[data-testid="drawer-btn-idr"]');
const drawerBtnAudio = document.querySelector('[data-testid="drawer-btn-audio"]');
const drawerBtnDisconnect = document.querySelector('[data-testid="drawer-btn-disconnect"]');
const drawerDisplaySelect = document.querySelector('[data-testid="drawer-display-select"]');
const drawerClipboardText = document.querySelector('[data-testid="drawer-clipboard-text"]');
const drawerBtnClipPull = document.querySelector('[data-testid="drawer-btn-clip-pull"]');
const drawerBtnClipPush = document.querySelector('[data-testid="drawer-btn-clip-push"]');
const drawerClipboardMsg = document.querySelector('[data-testid="drawer-clipboard-msg"]');

const winHotkeyGrid = document.querySelector('[data-testid="win-hotkey-grid"]');
const btnHotkeyAddToggle = document.querySelector('[data-testid="btn-hotkey-add-toggle"]');
const btnHotkeyReset = document.querySelector('[data-testid="btn-hotkey-reset"]');
const hotkeyCreatorEl = document.querySelector('[data-testid="hotkey-creator"]');
const hotkeyComboPreview = document.querySelector('[data-testid="hotkey-combo-preview"]');
const hotkeyTemplatesEl = document.querySelector('[data-testid="hotkey-templates"]');
const hotkeyNameInput = document.querySelector('[data-testid="hotkey-name-input"]');
const hotkeyModCtrl = document.querySelector('[data-testid="hotkey-mod-ctrl"]');
const hotkeyModAlt = document.querySelector('[data-testid="hotkey-mod-alt"]');
const hotkeyModShift = document.querySelector('[data-testid="hotkey-mod-shift"]');
const hotkeyModWin = document.querySelector('[data-testid="hotkey-mod-win"]');
const hotkeyTargetKeySel = document.querySelector('[data-testid="hotkey-target-key"]');
const hotkeyCreatorErr = document.querySelector('[data-testid="hotkey-creator-error"]');
const btnHotkeyCancel = document.querySelector('[data-testid="btn-hotkey-cancel"]');
const btnHotkeySave = document.querySelector('[data-testid="btn-hotkey-save"]');

const settingPresetSel = document.querySelector('[data-testid="setting-preset"]');
const settingFpsSel = document.querySelector('[data-testid="setting-fps"]');
const settingBitrateInput = document.querySelector('[data-testid="setting-bitrate"]');
const settingBitrateVal = document.querySelector('[data-testid="setting-bitrate-val"]');
const settingCodecSel = document.querySelector('[data-testid="setting-codec"]');
const settingRcSel = document.querySelector('[data-testid="setting-rc"]');
const settingGopSel = document.querySelector('[data-testid="setting-gop"]');
const settingFecSel = document.querySelector('[data-testid="setting-fec"]');
const settingTransportSel = document.querySelector('[data-testid="setting-transport"]');
const settingHudModeSel = document.querySelector('[data-testid="setting-hud-mode"]');
const btnApplyStreamSettings = document.querySelector('[data-testid="btn-apply-stream-settings"]');
const btnResetStreamSettings = document.querySelector('[data-testid="btn-reset-stream-settings"]');

let settings = loadStoredSettings();
let customHotkeys = loadCustomHotkeys();
let hotkeyCaptureEnabled = true;
let pointerLocked = false;
let currentButtonsMask = 0;
let bridgeStatus = null;
let lastConnectOptions = null;
let manualDisconnect = false;
let hasConnectedOnce = false;
let isBridgeMode = false;
let directConnectInFlight = false;
let directConnectCanceled = false;
let drawerOpen = false;
let drawerCloseTimer = null;
let topbarCollapsed = false;
let topbarHovered = false;
let topbarTimer = null;
let lastHoverExpandMs = 0;
let bitrateApplyTimer = null;
const pressedCodes = new Set();
let toastTimer = null;

const RECONNECT_DELAYS_MS = [1200, 1500, 2000, 3000, 4000, 5000];
const MAX_AUTO_RECONNECT_ATTEMPTS = 12;
let activeHostBannerKind = null;
let hostBannerDismissTimer = null;
let autoReconnectTimer = null;
let autoReconnectAttempt = 0;
let autoReconnectInFlight = false;
let autoReconnectCanceled = false;

function showToast(msg, durationMs = 2600) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, durationMs);
}

function showHostBanner({
  kind,
  text,
  icon = '🛡️',
  tone = 'warn',
  showReconnectActions = false,
  showCancelAction = true,
  dismissible = false,
  autoHideMs = 0,
}) {
  if (!hostBannerEl) return;
  if (hostBannerDismissTimer) {
    clearTimeout(hostBannerDismissTimer);
    hostBannerDismissTimer = null;
  }
  activeHostBannerKind = kind || 'STATUS';
  hostBannerEl.dataset.tone = tone;
  hostBannerEl.dataset.kind = activeHostBannerKind;
  if (hostBannerIconEl) hostBannerIconEl.textContent = icon;
  if (hostBannerTextEl) hostBannerTextEl.textContent = text;
  if (hostBannerActionsEl) hostBannerActionsEl.hidden = !showReconnectActions;
  if (btnBannerCancel) btnBannerCancel.hidden = !showReconnectActions || !showCancelAction;
  if (btnBannerDismiss) btnBannerDismiss.hidden = !dismissible;
  hostBannerEl.hidden = false;
  if (autoHideMs > 0) {
    hostBannerDismissTimer = setTimeout(() => {
      hostBannerDismissTimer = null;
      hideHostBanner([activeHostBannerKind]);
    }, autoHideMs);
  }
}

function hideHostBanner(expectedKinds = null) {
  if (!hostBannerEl) return;
  if (expectedKinds && !expectedKinds.includes(activeHostBannerKind)) {
    return;
  }
  if (hostBannerDismissTimer) {
    clearTimeout(hostBannerDismissTimer);
    hostBannerDismissTimer = null;
  }
  activeHostBannerKind = null;
  hostBannerEl.hidden = true;
  delete hostBannerEl.dataset.kind;
}

function clearAutoReconnect() {
  if (autoReconnectTimer) {
    clearTimeout(autoReconnectTimer);
    autoReconnectTimer = null;
  }
  autoReconnectAttempt = 0;
  autoReconnectInFlight = false;
}

function cancelAutoReconnect() {
  autoReconnectCanceled = true;
  clearAutoReconnect();
  hideHostBanner(['RECONNECT']);
  if (btnReconnect && (lastConnectOptions || isBridgeMode)) {
    btnReconnect.hidden = false;
  }
  hud.showStatus('已取消自动重连 — 点击 Reconnect 可手动重连', 'warn');
}

function setTopbarCollapsed(collapsed) {
  topbarCollapsed = Boolean(collapsed);
  if (topbarEl) {
    topbarEl.dataset.collapsed = String(topbarCollapsed);
  }
}

function scheduleTopbarAutoHide(delayMs = 2200) {
  if (topbarTimer) {
    clearTimeout(topbarTimer);
    topbarTimer = null;
  }
  if (
    settings.topbarPinned ||
    !streamClient.authenticated ||
    topbarHovered ||
    drawerOpen ||
    connectDialog.open
  ) {
    return;
  }
  topbarTimer = setTimeout(() => {
    topbarTimer = null;
    if (
      !settings.topbarPinned &&
      streamClient.authenticated &&
      !topbarHovered &&
      !drawerOpen &&
      !connectDialog.open
    ) {
      setTopbarCollapsed(true);
    }
  }, delayMs);
}

function expandTopbar(autoHideDelayMs = 2600) {
  setTopbarCollapsed(false);
  scheduleTopbarAutoHide(autoHideDelayMs);
}

function setTopbarPinned(pinned, persist = true) {
  settings.topbarPinned = Boolean(pinned);
  if (topbarEl) topbarEl.dataset.pinned = String(settings.topbarPinned);
  if (btnTopbarPin) {
    btnTopbarPin.setAttribute('aria-pressed', String(settings.topbarPinned));
    btnTopbarPin.textContent = settings.topbarPinned ? 'Pinned' : 'Pin';
  }
  if (persist) saveStoredSettings(settings);
  if (settings.topbarPinned) {
    if (topbarTimer) {
      clearTimeout(topbarTimer);
      topbarTimer = null;
    }
    setTopbarCollapsed(false);
  } else if (streamClient.authenticated) {
    scheduleTopbarAutoHide(1800);
  }
}

function syncSettingsControlsFromModel() {
  if (settingPresetSel) settingPresetSel.value = settings.presetId;
  if (settingFpsSel) settingFpsSel.value = String(settings.fps);
  if (settingBitrateInput) settingBitrateInput.value = String(settings.bitrateMbps);
  if (settingBitrateVal) settingBitrateVal.textContent = `${settings.bitrateMbps} Mbps`;
  if (settingCodecSel) settingCodecSel.value = settings.codec;
  if (settingRcSel) settingRcSel.value = settings.rc;
  if (settingGopSel) settingGopSel.value = String(settings.gopSeconds);
  if (settingFecSel) settingFecSel.value = String(settings.fecPercent);
  if (settingTransportSel) settingTransportSel.value = settings.transport;
  if (settingHudModeSel) settingHudModeSel.value = settings.hudMode;
  if (connectForm?.elements?.transport && !isBridgeMode) {
    connectForm.elements.transport.value = settings.transport;
  }
}

function syncModelFromPresetPayload(preset) {
  if (!preset || typeof preset !== 'object') return;
  if (['smooth', 'balanced', 'ultra', 'max', 'native'].includes(preset.id)) {
    settings.presetId = preset.id;
  }
  if ([30, 60, 90, 120].includes(Number(preset.fps))) {
    settings.fps = Number(preset.fps);
  }
  if (Number.isFinite(Number(preset.bitrateKbps))) {
    settings.bitrateMbps = Math.max(4, Math.min(150, Math.round(Number(preset.bitrateKbps) / 1000)));
  }
  if (preset.codec) {
    const c = String(preset.codec).toLowerCase();
    settings.codec = c.includes('hevc') || c.includes('265') ? 'hevc' : 'h264';
  }
  if (['vbr', 'cbr'].includes(String(preset.rc || '').toLowerCase())) {
    settings.rc = String(preset.rc).toLowerCase();
  }
  if ([1, 3, 5].includes(Number(preset.gopSeconds))) {
    settings.gopSeconds = Number(preset.gopSeconds);
  }
  if ([0, 15, 25].includes(Number(preset.fecPercent))) {
    settings.fecPercent = Number(preset.fecPercent);
  }
  syncSettingsControlsFromModel();
}

function updateDrawerAudioAndDisplayState() {
  const audioStats = streamClient.audioPlayer.getStats();
  if (drawerBtnAudio && audioStats) {
    const label = audioStats.muted
      ? '声音: 已静音'
      : audioStats.state === 'running'
        ? '声音: 开启中'
        : '启用声音';
    drawerBtnAudio.textContent = label;
    drawerBtnAudio.classList.toggle('cs-btn-active', !audioStats.muted && audioStats.state === 'running');
  }
  if (drawerBtnCapture) {
    drawerBtnCapture.textContent = hotkeyCaptureEnabled ? '热键接管: ON' : '热键接管: OFF';
    drawerBtnCapture.classList.toggle('cs-btn-active', hotkeyCaptureEnabled);
  }
  if (drawerBtnPointerLock) {
    drawerBtnPointerLock.textContent = pointerLocked ? '取消鼠标锁定 (F9)' : '鼠标锁定 (F9)';
    drawerBtnPointerLock.classList.toggle('cs-btn-active', pointerLocked);
  }
  const fs = Boolean(document.fullscreenElement);
  if (btnFullscreen) {
    btnFullscreen.classList.toggle('cs-btn-active', fs);
    btnFullscreen.textContent = fs ? 'Exit Full' : 'Fullscreen';
  }
  if (drawerBtnFullscreen) {
    drawerBtnFullscreen.classList.toggle('cs-btn-active', fs);
    drawerBtnFullscreen.textContent = fs ? '退出全屏 (F11)' : '全屏切换 (F11)';
  }
  if (drawerBtnDisconnect) {
    drawerBtnDisconnect.disabled = !streamClient.authenticated;
  }
  if (drawerDisplaySelect) {
    drawerDisplaySelect.innerHTML = '';
    for (const d of streamClient.displays || []) {
      const opt = document.createElement('option');
      opt.value = d.id;
      const w = d.rect?.width || 0;
      const h = d.rect?.height || 0;
      opt.textContent = `${d.name || d.id} (${w}x${h}@${d.hz || 60}Hz)`;
      if (d.id === streamClient.activeDisplay) opt.selected = true;
      drawerDisplaySelect.appendChild(opt);
    }
  }
  if (drawerSessionSummary) {
    if (streamClient.authenticated) {
      const m = streamClient.metrics;
      const t = (streamClient.activeTransport || 'wss').toUpperCase();
      const res = m.width && m.height ? `${m.width}x${m.height}` : '--';
      drawerSessionSummary.textContent = `${t} · ${res} · ${Number(m.fps || 0).toFixed(0)}fps · FEC +${m.fecRecoveredFrames || 0}`;
    } else {
      drawerSessionSummary.textContent = '未连接到远程主机';
    }
  }
}

function setDrawerOpen(open) {
  const next = Boolean(open);
  drawerOpen = next;
  if (drawerCloseTimer) {
    clearTimeout(drawerCloseTimer);
    drawerCloseTimer = null;
  }
  if (next) {
    releaseAllHeldKeys();
    if (document.pointerLockElement === canvas) {
      try {
        document.exitPointerLock();
      } catch {
        // ignore
      }
    }
    if (topbarTimer) {
      clearTimeout(topbarTimer);
      topbarTimer = null;
    }
    updateDrawerAudioAndDisplayState();
    if (drawerBackdrop) drawerBackdrop.hidden = false;
    if (drawerEl) {
      drawerEl.hidden = false;
      drawerEl.setAttribute('aria-hidden', 'false');
      drawerEl.classList.add('is-open');
    }
  } else {
    if (drawerBackdrop) drawerBackdrop.hidden = true;
    if (drawerEl) {
      drawerEl.classList.remove('is-open');
      drawerEl.setAttribute('aria-hidden', 'true');
      drawerCloseTimer = setTimeout(() => {
        if (!drawerOpen && drawerEl) {
          drawerEl.hidden = true;
        }
      }, 220);
    }
    if (streamClient.authenticated && !settings.topbarPinned) {
      scheduleTopbarAutoHide(1800);
    }
  }
}

const hud = new StatsHud(hudRoot, {
  mode: settings.hudMode,
  onPresetChange: async (presetId) => {
    try {
      await streamClient.setPreset(presetId);
    } catch (err) {
      hud.showStatus(`Preset switch failed: ${err.message}`, 'err');
    }
  },
  onDisplayChange: async (displayId) => {
    try {
      await streamClient.selectDisplay(displayId);
    } catch (err) {
      hud.showStatus(`Display switch failed: ${err.message}`, 'err');
    }
  },
  onRequestIdr: () => {
    streamClient.requestIdr(false);
  },
  onClipboardGet: async () => {
    try {
      const res = await streamClient.getClipboard();
      const text = res.text || '';
      const msg = `Pulled ${res.byteLength ?? 0} B`;
      hud.setClipboardText(text, msg);
      if (drawerClipboardText) drawerClipboardText.value = text;
      if (drawerClipboardMsg) drawerClipboardMsg.textContent = msg;
    } catch (err) {
      hud.setClipboardStatus(`Pull failed: ${err.message}`, true);
      if (drawerClipboardMsg) drawerClipboardMsg.textContent = `拉取失败: ${err.message}`;
    }
  },
  onClipboardSet: async (text) => {
    try {
      const res = await streamClient.setClipboard(text);
      const msg = `Pushed ${res.byteLength ?? 0} B`;
      hud.setClipboardStatus(msg);
      if (drawerClipboardMsg) drawerClipboardMsg.textContent = msg;
    } catch (err) {
      hud.setClipboardStatus(`Push failed: ${err.message}`, true);
      if (drawerClipboardMsg) drawerClipboardMsg.textContent = `发送失败: ${err.message}`;
    }
  },
  onToggleCapture: () => {
    setHotkeyCapture(!hotkeyCaptureEnabled);
  },
  onUnlockAudio: async () => {
    await toggleAudioPlayback();
  },
  onModeChange: (nextMode) => {
    settings.hudMode = nextMode;
    saveStoredSettings(settings);
    if (settingHudModeSel) settingHudModeSel.value = nextMode;
  },
});
hud.setCaptureActive(hotkeyCaptureEnabled);

async function toggleAudioPlayback() {
  const wasRunning = streamClient.audioPlayer.ctx?.state === 'running';
  await streamClient.audioPlayer.unlock();
  if (!wasRunning) {
    streamClient.audioPlayer.setMuted(false);
  } else {
    streamClient.audioPlayer.setMuted(!streamClient.audioPlayer.muted);
  }
  hud.setAudioState(streamClient.audioPlayer.getStats());
  updateDrawerAudioAndDisplayState();
}

const streamClient = new StreamClient({
  canvas,
  workerUrl: '/shared/video_worker.js',
  workletUrl: '/shared/pcm_worklet.js',
  telemetryUrl: '/api/telemetry',
  onAuthOk: async (authOk) => {
    hasConnectedOnce = true;
    manualDisconnect = false;
    autoReconnectCanceled = false;
    clearAutoReconnect();
    hideHostBanner();
    hud.showStatus('');
    if (btnReconnect) btnReconnect.hidden = true;
    hud.setPresets(authOk.presets || [], authOk.activePreset?.id || 'balanced');
    hud.setDisplays(authOk.displays || [], authOk.activeDisplay || null);
    hud.setAudioState(streamClient.audioPlayer.getStats());
    updateTransportBadge(authOk.mediaTransport || streamClient.activeTransport || 'wss', authOk.localIfIndex);

    if (settings.userCustomized) {
      // Apply user's persisted stream quality & FEC settings automatically on connect
      applyStreamSettingsLive({ quiet: true }).catch(() => {});
    } else if (authOk.activePreset) {
      syncModelFromPresetPayload(authOk.activePreset);
    }

    hud.updateStats({
      ...streamClient.getHudSnapshot(),
      transportLabel: formatTransportLabel(
        authOk.mediaTransport || streamClient.activeTransport || 'wss',
        authOk.localIfIndex ?? bridgeStatus?.selectedLocalNic?.ifIndex
      ),
    });
    updateDrawerAudioAndDisplayState();
    scheduleTopbarAutoHide(5000);
  },
  onPresetChanged: (msg) => {
    if (msg.preset) {
      hud.setPresets(streamClient.presets, msg.preset.id);
      if (!settings.userCustomized) {
        syncModelFromPresetPayload(msg.preset);
      }
    }
    updateDrawerAudioAndDisplayState();
  },
  onDisplayChanged: (msg) => {
    if (msg.displayId || Array.isArray(msg.displays)) {
      hud.setDisplays(streamClient.displays, streamClient.activeDisplay);
    }
    updateDrawerAudioAndDisplayState();
  },
  onClipboardData: (msg) => {
    const text = msg.text || '';
    const label = `Clipboard (${msg.byteLength ?? 0} B)`;
    hud.setClipboardText(text, label);
    if (drawerClipboardText) drawerClipboardText.value = text;
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = label;
  },
  onStatus: (msg) => {
    const code = msg.statusType || 'STATUS';
    const detail = msg.detail ? JSON.stringify(msg.detail) : '';
    if (isBridgeMode && code === 'HOST_DISCONNECTED') {
      handleBridgeHostDisconnected('主机连接已断开，正在自动重连...');
      return;
    }
    if (code === 'SECURE_DESKTOP_ACTIVE') {
      showHostBanner({
        kind: 'SECURE_DESKTOP_ACTIVE',
        icon: '🛡️',
        tone: 'warn',
        text: 'Windows 正在显示 UAC 安全桌面/锁屏，处理完成后自动恢复，保持不断联',
      });
      hud.showStatus('Windows 安全桌面 (UAC) 活动中，保持不断联...', 'warn');
      return;
    }
    if (code === 'SECURE_DESKTOP_CLEARED') {
      hideHostBanner(['SECURE_DESKTOP_ACTIVE', 'CAPTURE_ERROR', 'DISPLAY_WAKING']);
      hud.showStatus('');
      streamClient.requestIdr(true);
      return;
    }
    if (code === 'DISPLAY_WAKING') {
      showHostBanner({
        kind: 'DISPLAY_WAKING',
        icon: '☀️',
        tone: 'info',
        text: '被控端显示器正在唤醒（息屏或静止画面），请稍候或轻移鼠标...',
        dismissible: true,
      });
      hud.showStatus('被控端显示器正在唤醒（息屏或静止画面），请稍候...', 'warn');
      return;
    }
    if (code === 'UIPI_ELEVATION_REQUIRED') {
      showHostBanner({
        kind: 'UIPI_ELEVATION_REQUIRED',
        icon: '⚠️',
        tone: 'warn',
        text: '当前目标窗口为管理员权限，请在被控电脑端开启「管理员模式」',
        dismissible: true,
        autoHideMs: 8000,
      });
      hud.showStatus('目标窗口为管理员权限（UIPI 受限）', 'warn');
      return;
    }
    if (code === 'CAPTURE_ERROR' || code === 'STREAM_START_ERROR' || code === 'SECURE_DESKTOP_RECOVERING') {
      showHostBanner({
        kind: 'CAPTURE_ERROR',
        icon: '🔄',
        tone: 'warn',
        text: '画面采集正在自动恢复...',
      });
      hud.showStatus('画面采集正在自动恢复...', 'warn');
      return;
    }
    hud.showStatus(`${code}: ${detail}`);
    if (isBridgeMode && code === 'HOST_WS_ERROR') {
      refreshClientStatus()
        .then((st) => {
          if (!st?.connected && streamClient.authenticated) {
            handleBridgeHostDisconnected(`连接中断 (${msg.detail?.message || 'WS error'})`);
          }
        })
        .catch(() => {});
    }
  },
  onFrameRendered: () => {
    if (
      activeHostBannerKind === 'SECURE_DESKTOP_ACTIVE' ||
      activeHostBannerKind === 'CAPTURE_ERROR' ||
      activeHostBannerKind === 'DISPLAY_WAKING'
    ) {
      hideHostBanner(['SECURE_DESKTOP_ACTIVE', 'CAPTURE_ERROR', 'DISPLAY_WAKING']);
      hud.showStatus('');
    }
  },
  onHudUpdate: (snap) => {
    hud.updateStats({
      ...snap,
      transportLabel: formatTransportLabel(snap.transport, bridgeStatus?.selectedLocalNic?.ifIndex),
    });
    hud.setAudioState(snap.audio);
    if (drawerOpen) updateDrawerAudioAndDisplayState();
  },
  onError: (err) => {
    hud.showStatus(err.message || String(err), 'err');
  },
  onClose: () => {
    releaseAllHeldKeys();
    updateTransportBadge(null, null);
    if (!manualDisconnect && hasConnectedOnce && !autoReconnectCanceled) {
      hud.showStatus('连接已断开 — 正在准备自动重连...', 'warn');
      if (btnReconnect && (lastConnectOptions || isBridgeMode)) {
        btnReconnect.hidden = false;
      }
      if (!autoReconnectInFlight) {
        scheduleAutoReconnect();
      }
    }
  },
});

function formatTransportLabel(mode, ifIndex) {
  if (!mode) return 'Disconnected';
  const m = String(mode).toUpperCase();
  return ifIndex ? `${m} Pinned (IF #${ifIndex})` : `${m} Pinned`;
}

function scheduleAutoReconnect(reason = '') {
  if (
    manualDisconnect ||
    !hasConnectedOnce ||
    autoReconnectCanceled ||
    autoReconnectInFlight ||
    autoReconnectTimer
  ) {
    return;
  }
  if (!isBridgeMode && !lastConnectOptions) return;

  if (autoReconnectAttempt >= MAX_AUTO_RECONNECT_ATTEMPTS) {
    showHostBanner({
      kind: 'RECONNECT',
      icon: '⚠️',
      tone: 'err',
      text: '多次自动重连未成功，请确认主机已就绪后点击手动重连',
      showReconnectActions: true,
      showCancelAction: false,
    });
    if (btnReconnect) btnReconnect.hidden = false;
    return;
  }

  autoReconnectAttempt += 1;
  const delayMs = RECONNECT_DELAYS_MS[Math.min(autoReconnectAttempt - 1, RECONNECT_DELAYS_MS.length - 1)];
  const reasonSuffix = reason ? ` (${reason})` : '';
  showHostBanner({
    kind: 'RECONNECT',
    icon: '🔄',
    tone: 'warn',
    text: `连接已断开${reasonSuffix}，正在自动重连 (${autoReconnectAttempt}/${MAX_AUTO_RECONNECT_ATTEMPTS})...`,
    showReconnectActions: true,
    showCancelAction: true,
  });
  if (btnReconnect) btnReconnect.hidden = false;

  autoReconnectTimer = setTimeout(() => {
    autoReconnectTimer = null;
    executeAutoReconnectAttempt().catch(() => {});
  }, delayMs);
}

async function executeAutoReconnectAttempt({ manual = false } = {}) {
  if (manual) {
    if (autoReconnectTimer) {
      clearTimeout(autoReconnectTimer);
      autoReconnectTimer = null;
    }
    autoReconnectCanceled = false;
    if (autoReconnectAttempt >= MAX_AUTO_RECONNECT_ATTEMPTS) {
      autoReconnectAttempt = 0;
    }
  }
  if (autoReconnectInFlight || manualDisconnect) return;
  if (!isBridgeMode && !lastConnectOptions) return;

  autoReconnectInFlight = true;
  showHostBanner({
    kind: 'RECONNECT',
    icon: '🔄',
    tone: 'info',
    text: `正在重连远程主机${autoReconnectAttempt > 0 ? ` (${autoReconnectAttempt}/${MAX_AUTO_RECONNECT_ATTEMPTS})` : ''}...`,
    showReconnectActions: true,
    showCancelAction: true,
  });

  try {
    if (isBridgeMode) {
      const stRes = await fetch('/api/client-status', { cache: 'no-store' });
      const st = stRes.ok ? await stRes.json().catch(() => null) : null;
      if (!st?.connected) {
        const recRes = await fetch('/api/reconnect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const recData = await recRes.json().catch(() => ({}));
        if (!recRes.ok) {
          const err = new Error(recData.error || `Reconnect failed (HTTP ${recRes.status})`);
          err.code = recData.code;
          throw err;
        }
        populateNics(recData);
      } else {
        populateNics(st);
      }
      await attachLocalWs();
    } else if (lastConnectOptions) {
      await streamClient.connect(lastConnectOptions);
    }
    autoReconnectInFlight = false;
  } catch (err) {
    autoReconnectInFlight = false;
    if (err?.code === 'ERR_INVALID_PIN') {
      autoReconnectCanceled = true;
      showHostBanner({
        kind: 'RECONNECT',
        icon: '🔐',
        tone: 'err',
        text: '主机连接码 PIN 已变更，请点击 Reconnect 或 Connect 重新输入 PIN',
        showReconnectActions: true,
        showCancelAction: false,
      });
      if (btnReconnect) btnReconnect.hidden = false;
      return;
    }
    if (!manualDisconnect && !autoReconnectCanceled) {
      scheduleAutoReconnect(err?.message || '');
    }
  }
}

function handleBridgeHostDisconnected(statusMessage) {
  releaseAllHeldKeys();
  streamClient.disconnect();
  if (bridgeStatus) {
    bridgeStatus = { ...bridgeStatus, connected: false, activeTransport: null };
  }
  updateTransportBadge(null, null);
  hud.showStatus(statusMessage || 'Disconnected — reconnecting...', 'warn');
  if (!manualDisconnect && btnReconnect) {
    btnReconnect.hidden = false;
  }
  if (!manualDisconnect && hasConnectedOnce && !autoReconnectCanceled && !autoReconnectInFlight) {
    scheduleAutoReconnect();
  }
}

function updateTransportBadge(mode, ifIndex) {
  const connected = Boolean(streamClient.authenticated);
  const m = mode ? String(mode).toLowerCase() : (connected ? String(streamClient.activeTransport || 'wss').toLowerCase() : '');
  connDot.dataset.connected = String(connected);
  connDot.dataset.status = connected ? 'connected' : 'disconnected';
  transportPill.dataset.mode = m;
  const label = connected
    ? formatTransportLabel(m, ifIndex ?? bridgeStatus?.selectedLocalNic?.ifIndex)
    : 'Disconnected';
  transportPill.textContent = connected ? `Connected — ${label}` : 'Disconnected';
  btnDisconnect.hidden = !connected;

  if (pullTabDot) pullTabDot.dataset.connected = String(connected);
  if (pullTabLabel) {
    if (connected) {
      const mUpper = (m || 'WSS').toUpperCase();
      pullTabLabel.textContent = `${mUpper} · 控制 ▾`;
    } else {
      pullTabLabel.textContent = 'CampusStream ▾';
    }
  }
  if (!connected) {
    if (topbarTimer) {
      clearTimeout(topbarTimer);
      topbarTimer = null;
    }
    setTopbarCollapsed(false);
  }
  updateDrawerAudioAndDisplayState();
}

function populateNics(status) {
  bridgeStatus = status;
  const nics = status.localNics || [];
  const selectedIf = status.selectedLocalNic?.ifIndex ?? null;
  nicSelect.innerHTML = '';

  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = 'Auto (Recommended)';
  nicSelect.appendChild(autoOpt);

  for (const n of nics) {
    const opt = document.createElement('option');
    opt.value = String(n.ifIndex);
    opt.textContent = `${n.name} — ${n.linkSpeedMbps || 0} Mbps (${n.ipv4})`;
    if (selectedIf && n.ifIndex === selectedIf) {
      opt.selected = true;
    }
    nicSelect.appendChild(opt);
  }

  const rejCount = (status.rejectedNics || []).length;
  rejectedPill.textContent = `${rejCount} excluded`;
  const rejNames = (status.rejectedNics || []).map((r) => `${r.name} (${r.reason})`).join(', ');
  rejectedPill.title = rejNames || 'No virtual/TUN adapters excluded';
}

async function refreshClientStatus() {
  const res = await fetch('/api/client-status');
  const status = await res.json();
  populateNics(status);
  updateTransportBadge(status.activeTransport, status.selectedLocalNic?.ifIndex);
  return status;
}

async function attachLocalWs() {
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}/ws`;
  const opts = {
    wsUrl,
    pin: bridgeStatus?.bridgeToken || 'bridge-local',
    clientType: 'win',
    clientName: 'CampusStream-Win-UI',
    mediaTransport: bridgeStatus?.activeTransport || 'udp',
    fecPercent: Number(settings.fecPercent),
    transportLabel: formatTransportLabel(
      bridgeStatus?.activeTransport || 'wss',
      bridgeStatus?.selectedLocalNic?.ifIndex
    ),
  };
  lastConnectOptions = opts;
  manualDisconnect = false;
  autoReconnectCanceled = false;
  await streamClient.connect(opts);
}

function buildPresetRpcPayload(s) {
  let targetPresetId = s.presetId;
  let explicitWidth;
  let explicitHeight;
  if (targetPresetId === 'native') {
    const hasNative = (streamClient.presets || []).some((p) => p.id === 'native');
    if (!hasNative) {
      targetPresetId = 'ultra';
      const activeDisp = (streamClient.displays || []).find((d) => d.id === streamClient.activeDisplay);
      if (activeDisp?.rect?.width && activeDisp?.rect?.height) {
        explicitWidth = activeDisp.rect.width;
        explicitHeight = activeDisp.rect.height;
      }
    }
  }
  const payload = {
    presetId: targetPresetId,
    fps: Number(s.fps),
    bitrateKbps: Number(s.bitrateMbps) * 1000,
    codec: s.codec,
    rc: s.rc,
    gopSeconds: Number(s.gopSeconds),
    fecPercent: Number(s.fecPercent),
  };
  if (explicitWidth && explicitHeight) {
    payload.width = explicitWidth;
    payload.height = explicitHeight;
  }
  return payload;
}

async function applyStreamSettingsLive({ quiet = false } = {}) {
  saveStoredSettings(settings);
  if (!streamClient.authenticated) {
    if (!quiet) showToast('已保存串流参数，将在下次连接时生效');
    return;
  }
  const rpcPayload = buildPresetRpcPayload(settings);
  try {
    await streamClient.setPreset(rpcPayload);
    if (!quiet) {
      showToast(`已应用 ${settings.presetId} · ${settings.fps}fps · ${settings.bitrateMbps}Mbps · ${settings.codec.toUpperCase()} (${settings.rc.toUpperCase()}, FEC ${settings.fecPercent}%)`);
    }
  } catch (err) {
    hud.showStatus(`Apply settings failed: ${err.message}`, 'err');
    if (!quiet) showToast(`参数应用失败: ${err.message}`);
  }
}

async function applyTransportSwitchLive(nextTransport) {
  settings.transport = nextTransport;
  settings.userCustomized = true;
  saveStoredSettings(settings);
  if (!streamClient.authenticated) {
    showToast(`传输偏好已保存: ${nextTransport.toUpperCase()}`);
    return;
  }
  try {
    if (isBridgeMode) {
      const recRes = await fetch('/api/reconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transport: nextTransport,
          fecPercent: Number(settings.fecPercent),
        }),
      });
      const recData = await recRes.json().catch(() => ({}));
      if (!recRes.ok) {
        throw new Error(recData.error || `Transport switch failed (HTTP ${recRes.status})`);
      }
      populateNics(recData);
      await attachLocalWs();
      showToast(`已切换传输通道: ${(recData.activeTransport || nextTransport).toUpperCase()}`);
    } else if (lastConnectOptions) {
      const nextOpts = {
        ...lastConnectOptions,
        mediaTransport: nextTransport === 'auto' ? 'udp' : nextTransport,
        fecPercent: Number(settings.fecPercent),
      };
      lastConnectOptions = nextOpts;
      await streamClient.connect(nextOpts);
      showToast(`已切换传输通道: ${nextTransport.toUpperCase()}`);
    }
  } catch (err) {
    showToast(`切换通道失败: ${err.message}`);
  }
}

async function sendHotkeyCombo(codes, label) {
  if (!streamClient.authenticated) {
    showToast('未连接主机，无法发送热键');
    return;
  }
  const mapped = codes.map((c) => mapCodeToWin32(c)).filter(Boolean);
  if (mapped.length === 0) return;
  try {
    for (const k of mapped) {
      streamClient.sendKey({ ...k, down: true });
    }
    await new Promise((r) => setTimeout(r, 15));
  } finally {
    if (streamClient.authenticated) {
      for (let i = mapped.length - 1; i >= 0; i -= 1) {
        streamClient.sendKey({ ...mapped[i], down: false });
      }
    }
  }
  showToast(`已发送 ${label}`);
}

const HOTKEY_MOD_CHECKS = [hotkeyModCtrl, hotkeyModAlt, hotkeyModShift, hotkeyModWin];

function getCreatorSelectedCodes() {
  const mods = HOTKEY_MOD_CHECKS
    .filter((cb) => cb && cb.checked)
    .map((cb) => cb.value);
  const target = String(hotkeyTargetKeySel?.value || '').trim();
  const codes = target ? [...mods, target] : [...mods];
  return [...new Set(codes)].filter((c) => Boolean(mapCodeToWin32(c)));
}

function updateHotkeyComboPreview() {
  if (!hotkeyComboPreview) return;
  const codes = getCreatorSelectedCodes();
  hotkeyComboPreview.textContent = codes.length > 0 ? formatComboLabel(codes) : '未选择按键';
}

function renderHotkeyGrid() {
  if (!winHotkeyGrid) return;
  winHotkeyGrid.innerHTML = '';
  for (const item of customHotkeys) {
    const wrap = document.createElement('div');
    wrap.className = 'win-hotkey-item';
    wrap.dataset.hotkeyId = item.id;
    wrap.dataset.builtIn = String(Boolean(item.builtIn));

    const comboStr = formatComboLabel(item.codes);
    const triggerBtn = document.createElement('button');
    triggerBtn.type = 'button';
    triggerBtn.className = 'cs-btn win-hotkey-trigger';
    triggerBtn.dataset.testid = item.testId || `hotkey-custom-${item.id}`;
    triggerBtn.title = `${item.label} (${comboStr})`;

    if (item.label !== comboStr) {
      const nameSpan = document.createElement('span');
      nameSpan.className = 'win-hotkey-name';
      nameSpan.textContent = item.label;
      const comboSpan = document.createElement('span');
      comboSpan.className = 'win-hotkey-combo';
      comboSpan.textContent = comboStr;
      triggerBtn.appendChild(nameSpan);
      triggerBtn.appendChild(comboSpan);
    } else {
      const nameSpan = document.createElement('span');
      nameSpan.className = 'win-hotkey-name';
      nameSpan.textContent = item.label;
      triggerBtn.appendChild(nameSpan);
    }

    triggerBtn.addEventListener('click', () => {
      sendHotkeyCombo(item.codes, item.label).catch(() => {});
    });
    wrap.appendChild(triggerBtn);

    if (!item.builtIn) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'cs-btn win-hotkey-del';
      delBtn.dataset.testid = `hotkey-delete-${item.id}`;
      delBtn.setAttribute('aria-label', `删除自定义快捷键 ${item.label}`);
      delBtn.title = '删除自定义快捷键';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        customHotkeys = customHotkeys.filter((h) => h.id !== item.id);
        saveCustomHotkeys(customHotkeys);
        renderHotkeyGrid();
        showToast(`已删除快捷键: ${item.label}`);
      });
      wrap.appendChild(delBtn);
    }

    winHotkeyGrid.appendChild(wrap);
  }
}

function releaseAllHeldKeys(reason = '') {
  if (pressedCodes.size > 0) {
    for (const code of Array.from(pressedCodes)) {
      const mapped = mapCodeToWin32(code);
      if (mapped && streamClient.authenticated) {
        streamClient.sendKey({ ...mapped, down: false });
      }
    }
    pressedCodes.clear();
  }
  if (currentButtonsMask !== 0 && streamClient.authenticated) {
    currentButtonsMask = 0;
    streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
  }
  if (reason) {
    showToast(reason);
  }
}

async function setHotkeyCapture(enabled) {
  hotkeyCaptureEnabled = Boolean(enabled);
  hud.setCaptureActive(hotkeyCaptureEnabled);
  updateDrawerAudioAndDisplayState();
  if (!hotkeyCaptureEnabled) {
    releaseAllHeldKeys('Input Released (Ctrl+Alt+Shift+Q) — Click Hotkey button to resume');
    if (document.pointerLockElement === canvas) {
      try {
        document.exitPointerLock();
      } catch {
        // ignore
      }
    }
    try {
      navigator.keyboard?.unlock?.();
    } catch {
      // ignore
    }
  } else {
    canvas.focus({ preventScroll: true });
    try {
      await navigator.keyboard?.lock?.([
        'AltLeft',
        'AltRight',
        'Tab',
        'Escape',
        'MetaLeft',
        'MetaRight',
        'ControlLeft',
        'ControlRight',
      ]);
    } catch {
      // Keyboard Lock may reject outside fullscreen; standard window key capture still works
    }
  }
}

async function togglePointerLock() {
  if (document.pointerLockElement === canvas) {
    document.exitPointerLock();
    return;
  }
  try {
    await canvas.requestPointerLock({ unadjustedMovement: true });
  } catch {
    try {
      await canvas.requestPointerLock();
    } catch {
      showToast('Pointer Lock unavailable in current context');
    }
  }
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    showToast('Fullscreen toggle unavailable (try F11)');
  }
}

function cycleHudMode() {
  const order = ['detailed', 'mini', 'hidden'];
  const idx = order.indexOf(hud.getMode());
  const next = order[(idx + 1) % order.length];
  hud.setMode(next);
  settings.hudMode = next;
  saveStoredSettings(settings);
  if (settingHudModeSel) settingHudModeSel.value = next;
  const labelMap = { detailed: '详细遥测', mini: '极简单行', hidden: '已隐藏' };
  showToast(`HUD 模式: ${labelMap[next] || next}`);
}

function computeNormCoords(ev) {
  const rect = canvas.getBoundingClientRect();
  const cw = Math.max(1, rect.width);
  const ch = Math.max(1, rect.height);
  const vw = streamClient.metrics.width || canvas.width || cw;
  const vh = streamClient.metrics.height || canvas.height || ch;

  const scale = Math.min(cw / vw, ch / vh);
  const drawW = vw * scale;
  const drawH = vh * scale;
  const offX = (cw - drawW) / 2;
  const offY = (ch - drawH) / 2;

  const xNorm = Math.min(1, Math.max(0, (ev.clientX - rect.left - offX) / Math.max(1, drawW)));
  const yNorm = Math.min(1, Math.max(0, (ev.clientY - rect.top - offY) / Math.max(1, drawH)));
  return { xNorm, yNorm };
}

function updateButtonsMaskFromEvent(ev) {
  if (typeof ev.buttons === 'number') {
    currentButtonsMask = ev.buttons & 0x1f;
  }
  return currentButtonsMask;
}

canvas.addEventListener('pointerdown', (ev) => {
  canvas.focus({ preventScroll: true });
  if (drawerOpen) setDrawerOpen(false);
  if (!streamClient.authenticated) return;
  updateButtonsMaskFromEvent(ev);
  if (pointerLocked) {
    streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: currentButtonsMask });
  } else {
    const { xNorm, yNorm } = computeNormCoords(ev);
    streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
  }
});

canvas.addEventListener('pointerup', (ev) => {
  if (!streamClient.authenticated) return;
  updateButtonsMaskFromEvent(ev);
  if (pointerLocked) {
    streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: currentButtonsMask });
  } else {
    const { xNorm, yNorm } = computeNormCoords(ev);
    streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
  }
});

canvas.addEventListener('pointermove', (ev) => {
  if (!streamClient.authenticated) return;
  updateButtonsMaskFromEvent(ev);
  if (pointerLocked) {
    const dx = Math.round(ev.movementX || 0);
    const dy = Math.round(ev.movementY || 0);
    if (dx !== 0 || dy !== 0) {
      streamClient.sendMouse({ mode: 'rel', dx, dy, buttons: currentButtonsMask });
    }
  } else {
    const { xNorm, yNorm } = computeNormCoords(ev);
    streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
  }
});

canvas.addEventListener(
  'wheel',
  (ev) => {
    if (!streamClient.authenticated) return;
    ev.preventDefault();
    const wheelY = ev.deltaY ? Math.round(-Math.sign(ev.deltaY) * 120) : 0;
    const wheelX = ev.deltaX ? Math.round(Math.sign(ev.deltaX) * 120) : 0;
    streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, wheelY, wheelX, buttons: currentButtonsMask });
  },
  { passive: false }
);

canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());

document.addEventListener('pointerlockchange', () => {
  pointerLocked = document.pointerLockElement === canvas;
  btnPointerLock.classList.toggle('cs-btn-active', pointerLocked);
  btnPointerLock.textContent = pointerLocked ? 'Pointer Locked' : 'Pointer Lock';
  updateDrawerAudioAndDisplayState();
});

document.addEventListener('fullscreenchange', () => {
  updateDrawerAudioAndDisplayState();
});

window.addEventListener('keydown', (ev) => {
  if (connectDialog.open) return;

  if (drawerOpen && ev.code === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    setDrawerOpen(false);
    return;
  }

  // Escape hatch: Ctrl + Alt + Shift + Q releases capture, pointer lock, and all held keys
  if (ev.ctrlKey && ev.altKey && ev.shiftKey && ev.code === 'KeyQ') {
    ev.preventDefault();
    ev.stopPropagation();
    setHotkeyCapture(false);
    return;
  }

  if (ev.code === 'F9' && !ev.ctrlKey && !ev.altKey) {
    ev.preventDefault();
    togglePointerLock();
    return;
  }

  if (drawerOpen) return;
  if (!hotkeyCaptureEnabled || !streamClient.authenticated) return;
  if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
    return;
  }

  const mapped = mapCodeToWin32(ev.code);
  if (!mapped) return;
  ev.preventDefault();
  pressedCodes.add(ev.code);
  streamClient.sendKey({ ...mapped, down: true });
});

window.addEventListener('keyup', (ev) => {
  if (connectDialog.open) return;
  if (!pressedCodes.has(ev.code) && !hotkeyCaptureEnabled) return;
  const mapped = mapCodeToWin32(ev.code);
  pressedCodes.delete(ev.code);
  if (mapped && streamClient.authenticated) {
    ev.preventDefault();
    streamClient.sendKey({ ...mapped, down: false });
  }
});

window.addEventListener('blur', () => releaseAllHeldKeys());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) releaseAllHeldKeys();
});

// Topbar auto-hide hover & click handlers
function handleTopbarHoverEnter(autoHideMs = 4000) {
  topbarHovered = true;
  if (topbarTimer) {
    clearTimeout(topbarTimer);
    topbarTimer = null;
  }
  if (topbarCollapsed) {
    lastHoverExpandMs = Date.now();
    expandTopbar(autoHideMs);
  }
}

topbarHotzone?.addEventListener('mouseenter', () => {
  handleTopbarHoverEnter(4000);
});
topbarEl?.addEventListener('mouseenter', () => {
  handleTopbarHoverEnter(4000);
});
topbarEl?.addEventListener('mouseleave', () => {
  topbarHovered = false;
  scheduleTopbarAutoHide(1600);
});
topbarEl?.addEventListener('focusin', () => {
  if (topbarTimer) {
    clearTimeout(topbarTimer);
    topbarTimer = null;
  }
  setTopbarCollapsed(false);
});
pullTabBtn?.addEventListener('click', () => {
  if (topbarCollapsed) {
    expandTopbar(4000);
  } else if (Date.now() - lastHoverExpandMs < 400) {
    // Hover just expanded the pill during this click gesture; keep it open
    setTopbarCollapsed(false);
  } else if (!settings.topbarPinned && streamClient.authenticated) {
    setTopbarCollapsed(true);
  }
});
btnTopbarPin?.addEventListener('click', () => setTopbarPinned(!settings.topbarPinned));

btnPointerLock.addEventListener('click', () => togglePointerLock());
btnFullscreen?.addEventListener('click', () => toggleFullscreen());
btnHudToggle.addEventListener('click', () => cycleHudMode());
btnDrawerToggle?.addEventListener('click', () => setDrawerOpen(!drawerOpen));
btnDrawerClose?.addEventListener('click', () => setDrawerOpen(false));
drawerBackdrop?.addEventListener('click', () => setDrawerOpen(false));

btnConnectModal.addEventListener('click', () => {
  releaseAllHeldKeys();
  modalErrEl.hidden = true;
  connectDialog.showModal();
});

function cancelPendingDirectConnect() {
  if (!isBridgeMode && directConnectInFlight) {
    directConnectInFlight = false;
    directConnectCanceled = true;
    streamClient.disconnect();
    releaseAllHeldKeys();
    updateTransportBadge(null, null);
    if (!manualDisconnect && hasConnectedOnce && lastConnectOptions && btnReconnect) {
      hud.showStatus('Disconnected — click Reconnect to resume', 'warn');
      btnReconnect.hidden = false;
    }
    modalErrEl.hidden = true;
  }
}

btnModalCancel.addEventListener('click', () => {
  cancelPendingDirectConnect();
  connectDialog.close();
});
connectDialog.addEventListener('cancel', () => {
  cancelPendingDirectConnect();
});

async function performDisconnect() {
  manualDisconnect = true;
  hasConnectedOnce = false;
  autoReconnectCanceled = true;
  clearAutoReconnect();
  hideHostBanner();
  if (btnReconnect) btnReconnect.hidden = true;
  if (drawerOpen) setDrawerOpen(false);
  if (isBridgeMode) {
    await fetch('/api/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    streamClient.disconnect();
    await refreshClientStatus();
  } else {
    streamClient.disconnect();
    updateTransportBadge(null, null);
  }
}

btnDisconnect.addEventListener('click', () => {
  performDisconnect().catch(() => {});
});
drawerBtnDisconnect?.addEventListener('click', () => {
  performDisconnect().catch(() => {});
});

// Drawer Quick Actions & Hotkeys
drawerBtnPointerLock?.addEventListener('click', () => {
  setDrawerOpen(false);
  togglePointerLock();
});
drawerBtnFullscreen?.addEventListener('click', () => toggleFullscreen());
drawerBtnCapture?.addEventListener('click', () => setHotkeyCapture(!hotkeyCaptureEnabled));
drawerBtnIdr?.addEventListener('click', () => {
  streamClient.requestIdr(false);
  showToast('已请求强制关键帧 (IDR)');
});
drawerBtnAudio?.addEventListener('click', () => {
  toggleAudioPlayback().catch(() => {});
});
drawerDisplaySelect?.addEventListener('change', async () => {
  try {
    await streamClient.selectDisplay(drawerDisplaySelect.value);
    showToast('已切换被控显示器');
  } catch (err) {
    showToast(`切换显示器失败: ${err.message}`);
  }
});

btnHotkeyAddToggle?.addEventListener('click', () => {
  if (!hotkeyCreatorEl) return;
  const nextHidden = !hotkeyCreatorEl.hidden;
  hotkeyCreatorEl.hidden = nextHidden;
  if (!nextHidden) {
    if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
    updateHotkeyComboPreview();
  }
});

btnHotkeyCancel?.addEventListener('click', () => {
  if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
  if (hotkeyCreatorEl) hotkeyCreatorEl.hidden = true;
});

btnHotkeyReset?.addEventListener('click', () => {
  customHotkeys = cloneDefaultHotkeys();
  saveCustomHotkeys(customHotkeys);
  renderHotkeyGrid();
  showToast('已恢复默认组合快捷键');
});

for (const cb of HOTKEY_MOD_CHECKS) {
  cb?.addEventListener('change', () => {
    if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
    updateHotkeyComboPreview();
  });
}

hotkeyTargetKeySel?.addEventListener('change', () => {
  if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
  updateHotkeyComboPreview();
});

hotkeyTemplatesEl?.addEventListener('click', (ev) => {
  const btn = ev.target?.closest?.('button[data-template-key]');
  if (!btn) return;
  const mods = new Set(String(btn.dataset.templateMods || '').split(',').filter(Boolean));
  for (const cb of HOTKEY_MOD_CHECKS) {
    if (cb) cb.checked = mods.has(cb.value);
  }
  if (hotkeyTargetKeySel) hotkeyTargetKeySel.value = btn.dataset.templateKey || '';
  if (hotkeyNameInput) hotkeyNameInput.value = btn.dataset.templateName || '';
  if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
  updateHotkeyComboPreview();
});

btnHotkeySave?.addEventListener('click', () => {
  const codes = getCreatorSelectedCodes();
  if (codes.length === 0) {
    if (hotkeyCreatorErr) {
      hotkeyCreatorErr.textContent = '请至少选择一个修饰键或目标按键';
      hotkeyCreatorErr.hidden = false;
    }
    return;
  }
  const comboStr = formatComboLabel(codes);
  const label = String(hotkeyNameInput?.value || '').trim() || comboStr;
  const newItem = {
    id: `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    label: label.slice(0, 32),
    codes,
    builtIn: false,
  };
  customHotkeys.push(newItem);
  saveCustomHotkeys(customHotkeys);
  renderHotkeyGrid();
  if (hotkeyNameInput) hotkeyNameInput.value = '';
  if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
  if (hotkeyCreatorEl) hotkeyCreatorEl.hidden = true;
  showToast(`已添加快捷键: ${newItem.label}`);
});

drawerBtnClipPull?.addEventListener('click', async () => {
  try {
    const res = await streamClient.getClipboard();
    const text = res.text || '';
    if (drawerClipboardText) drawerClipboardText.value = text;
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = `已拉取 ${res.byteLength ?? 0} B`;
    hud.setClipboardText(text, `Pulled ${res.byteLength ?? 0} B`);
  } catch (err) {
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = `拉取失败: ${err.message}`;
  }
});

drawerBtnClipPush?.addEventListener('click', async () => {
  const text = drawerClipboardText?.value || '';
  if (!text.trim()) {
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = '请输入要发送的文本';
    return;
  }
  try {
    const res = await streamClient.setClipboard(text);
    const msg = `已发送 ${res.byteLength ?? 0} B`;
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = msg;
    hud.setClipboardText(text, `Pushed ${res.byteLength ?? 0} B`);
  } catch (err) {
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = `发送失败: ${err.message}`;
  }
});

// Stream & Decoder Settings bindings (live-applied + persisted)
settingPresetSel?.addEventListener('change', () => {
  settings.presetId = settingPresetSel.value;
  const baseline = PRESET_BASELINE[settings.presetId];
  if (baseline) {
    settings.fps = baseline.fps;
    settings.bitrateMbps = baseline.bitrateMbps;
    settings.rc = baseline.rc;
  }
  settings.userCustomized = true;
  syncSettingsControlsFromModel();
  applyStreamSettingsLive();
});

settingFpsSel?.addEventListener('change', () => {
  settings.fps = Number(settingFpsSel.value);
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingBitrateInput?.addEventListener('input', () => {
  const val = Math.max(4, Math.min(150, Number(settingBitrateInput.value || 25)));
  settings.bitrateMbps = val;
  if (settingBitrateVal) settingBitrateVal.textContent = `${val} Mbps`;
  settings.userCustomized = true;
  if (bitrateApplyTimer) clearTimeout(bitrateApplyTimer);
  bitrateApplyTimer = setTimeout(() => {
    bitrateApplyTimer = null;
    applyStreamSettingsLive();
  }, 240);
});

settingBitrateInput?.addEventListener('change', () => {
  if (bitrateApplyTimer) {
    clearTimeout(bitrateApplyTimer);
    bitrateApplyTimer = null;
  }
  settings.bitrateMbps = Math.max(4, Math.min(150, Number(settingBitrateInput.value || 25)));
  if (settingBitrateVal) settingBitrateVal.textContent = `${settings.bitrateMbps} Mbps`;
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingCodecSel?.addEventListener('change', () => {
  settings.codec = settingCodecSel.value;
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingRcSel?.addEventListener('change', () => {
  settings.rc = settingRcSel.value;
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingGopSel?.addEventListener('change', () => {
  settings.gopSeconds = Number(settingGopSel.value);
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingFecSel?.addEventListener('change', () => {
  settings.fecPercent = Number(settingFecSel.value);
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingTransportSel?.addEventListener('change', () => {
  applyTransportSwitchLive(settingTransportSel.value);
});

settingHudModeSel?.addEventListener('change', () => {
  const mode = settingHudModeSel.value;
  settings.hudMode = mode;
  saveStoredSettings(settings);
  hud.setMode(mode);
});

btnApplyStreamSettings?.addEventListener('click', () => {
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

btnResetStreamSettings?.addEventListener('click', () => {
  const keepPinned = settings.topbarPinned;
  settings = { ...DEFAULT_SETTINGS, topbarPinned: keepPinned, userCustomized: true };
  syncSettingsControlsFromModel();
  hud.setMode(settings.hudMode);
  applyStreamSettingsLive();
});

btnBannerRetry?.addEventListener('click', () => {
  manualDisconnect = false;
  executeAutoReconnectAttempt({ manual: true }).catch(() => {});
});
btnBannerCancel?.addEventListener('click', () => cancelAutoReconnect());
btnBannerDismiss?.addEventListener('click', () => hideHostBanner());

btnReconnect?.addEventListener('click', async () => {
  btnReconnect.hidden = true;
  manualDisconnect = false;
  autoReconnectCanceled = false;
  clearAutoReconnect();
  try {
    if (isBridgeMode) {
      const stRes = await fetch('/api/client-status', { cache: 'no-store' });
      const st = stRes.ok ? await stRes.json().catch(() => null) : null;
      if (!st?.connected) {
        const recRes = await fetch('/api/reconnect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const recData = await recRes.json().catch(() => ({}));
        if (!recRes.ok) {
          throw new Error(recData.error || `Reconnect failed (HTTP ${recRes.status})`);
        }
        populateNics(recData);
      } else {
        populateNics(st);
      }
      await attachLocalWs();
    } else if (lastConnectOptions) {
      await streamClient.connect(lastConnectOptions);
    } else {
      connectDialog.showModal();
      return;
    }
    hideHostBanner(['RECONNECT']);
    hud.showStatus('');
  } catch (err) {
    hud.showStatus(`Reconnect failed: ${err.message}`, 'err');
    btnReconnect.hidden = false;
  }
});

nicSelect.addEventListener('change', async () => {
  if (!isBridgeMode) return;
  try {
    const res = await fetch('/api/select-nic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nic: nicSelect.value }),
    });
    const st = await res.json();
    if (!res.ok) {
      throw new Error(st.error || `NIC switch failed (HTTP ${res.status})`);
    }
    populateNics(st);
    if (st.connected) {
      await attachLocalWs();
    }
  } catch (err) {
    if (isBridgeMode) {
      try {
        const st = await refreshClientStatus();
        if (!st?.connected && streamClient.authenticated) {
          handleBridgeHostDisconnected(`NIC switch failed: ${err.message}`);
        }
      } catch {
        // ignore
      }
    }
    hud.showStatus(`NIC switch failed: ${err.message}`, 'err');
  }
});

btnMdnsScan.addEventListener('click', async () => {
  if (!isBridgeMode) {
    modalErrEl.hidden = false;
    modalErrEl.textContent = 'mDNS scan requires the Windows local bridge; enter URI or host IP directly.';
    return;
  }
  modalErrEl.hidden = false;
  modalErrEl.textContent = 'Scanning LAN via mDNS...';
  try {
    const res = await fetch('/api/discover/mdns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json();
    if (data.hosts && data.hosts.length > 0) {
      const h = data.hosts[0];
      connectForm.elements.host.value = h.ip || '';
      connectForm.elements.port.value = String(h.httpsPort || 48443);
      modalErrEl.textContent = `Discovered ${h.hostName || h.ip} (${h.ip})`;
    } else {
      modalErrEl.textContent = 'No hosts found via mDNS; enter URI or IP directly.';
    }
  } catch (err) {
    modalErrEl.textContent = err.message;
  }
});

connectForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  modalErrEl.hidden = true;
  clearAutoReconnect();
  autoReconnectCanceled = false;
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
      const res = await fetch('/api/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Connect failed');
      }
      populateNics(data);
      await attachLocalWs();
      connectDialog.close();
      return;
    }

    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let wsUrl = `${wsProto}//${window.location.host}/ws`;
    let pin = payload.pin || '';

    if (payload.uri) {
      const parsed = parsePairingInputBrowser(payload.uri);
      if (parsed.kind === 'bundle') {
        if (!pin) pin = parsed.bundle.pin || '';
        const sameHostEp = parsed.bundle.endpoints.find(
          (ep) => `${ep.ip}:${ep.httpsPort}` === window.location.host
        );
        const chosenEp = sameHostEp || parsed.bundle.endpoints[0];
        if (chosenEp) {
          const epPort = Number(chosenEp.httpsPort);
          if (!Number.isInteger(epPort) || epPort < 1 || epPort > 65535) {
            if (streamClient.authenticated) streamClient.disconnect();
            throw new Error(`Invalid port in pairing bundle: ${chosenEp.httpsPort}`);
          }
          wsUrl = `${wsProto}//${chosenEp.ip}:${epPort}/ws`;
        }
      } else if (parsed.kind === 'pin' && !pin) {
        pin = parsed.pin;
      }
    } else if (payload.host) {
      const port = rawPort ? payload.port : (Number(window.location.port) || 48443);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        if (streamClient.authenticated) streamClient.disconnect();
        throw new Error(`Invalid port: ${rawPort || port} (expected 1..65535)`);
      }
      wsUrl = `${wsProto}//${payload.host}:${port}/ws`;
    }

    try {
      const u = new URL(wsUrl);
      if (!['ws:', 'wss:'].includes(u.protocol)) {
        throw new Error(`Unsupported WebSocket protocol: ${u.protocol}`);
      }
    } catch (urlErr) {
      if (streamClient.authenticated) streamClient.disconnect();
      throw new Error(`Invalid WebSocket URL (${wsUrl}): ${urlErr.message}`);
    }

    const connectOpts = {
      wsUrl,
      pin,
      clientType: 'win',
      clientName: 'CampusStream-Win-UI',
      mediaTransport: 'wss',
      transportLabel: 'WSS Pinned',
      fecPercent: Number(settings.fecPercent),
    };
    const prevManualDisconnect = manualDisconnect;
    manualDisconnect = false;
    directConnectInFlight = true;
    directConnectCanceled = false;
    try {
      const connectPromise = streamClient.connect(connectOpts);
      updateTransportBadge(null, null);
      await connectPromise;
      lastConnectOptions = connectOpts;
      directConnectInFlight = false;
      connectDialog.close();
    } catch (connectErr) {
      directConnectInFlight = false;
      manualDisconnect = prevManualDisconnect;
      throw connectErr;
    }
  } catch (err) {
    if (isBridgeMode) {
      try {
        const st = await refreshClientStatus();
        if (!st?.connected && streamClient.authenticated) {
          handleBridgeHostDisconnected(`Disconnected: ${err.message}`);
        }
      } catch {
        // ignore
      }
    } else if (!streamClient.authenticated) {
      releaseAllHeldKeys();
      updateTransportBadge(null, null);
      if (!manualDisconnect && hasConnectedOnce && lastConnectOptions && btnReconnect) {
        hud.showStatus('Disconnected — click Reconnect to resume', 'warn');
        btnReconnect.hidden = false;
      }
    }
    if (directConnectCanceled) {
      directConnectCanceled = false;
      modalErrEl.hidden = true;
    } else {
      modalErrEl.textContent = err.message;
      modalErrEl.hidden = false;
    }
  }
});

// Expose diagnostic handle for verification & testing
window.__campusWinApp = {
  streamClient,
  hud,
  getState: () => ({
    connected: streamClient.connected,
    authenticated: streamClient.authenticated,
    bridgeMode: isBridgeMode,
    hotkeyCaptureEnabled,
    pointerLocked,
    drawerOpen,
    topbarCollapsed,
    topbarPinned: settings.topbarPinned,
    hostBannerKind: activeHostBannerKind,
    autoReconnectAttempt,
    settings: { ...settings },
    customHotkeys: customHotkeys.map((h) => ({ ...h, codes: [...h.codes] })),
    pressedCodes: Array.from(pressedCodes),
    metrics: streamClient.getHudSnapshot(),
    bridgeStatus,
  }),
};

// Initialize UI state from stored preferences before connecting
setTopbarPinned(settings.topbarPinned, false);
syncSettingsControlsFromModel();
renderHotkeyGrid();
updateHotkeyComboPreview();

(async () => {
  let statusPayload = null;
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && ct.includes('application/json')) {
      statusPayload = await res.json();
    }
  } catch {
    // Ignore transient / mock fetch failure; proceed in direct host mode.
  }

  if (
    statusPayload &&
    (statusPayload.bridgeMode === true || (typeof statusPayload.ok === 'boolean' && 'localPort' in statusPayload))
  ) {
    isBridgeMode = true;
    populateNics(statusPayload);
    updateTransportBadge(statusPayload.activeTransport, statusPayload.selectedLocalNic?.ifIndex);
    if (statusPayload.connected) {
      try {
        await attachLocalWs();
      } catch (err) {
        await refreshClientStatus().catch(() => {});
        hud.showStatus(`Bridge attach failed: ${err.message}`, 'warn');
        if (btnReconnect) btnReconnect.hidden = false;
      }
    } else {
      connectDialog.showModal();
    }
    return;
  }

  isBridgeMode = false;
  const nics = statusPayload?.network?.validNics || [];
  if (nics.length > 0) {
    populateNics({ localNics: nics, rejectedNics: [] });
  }
  updateTransportBadge(null, null);
  connectDialog.showModal();
})();
