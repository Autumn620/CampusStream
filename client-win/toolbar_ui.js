import { mapCodeToWin32 } from '/shared/ime_bridge.js';
import { parsePairingInputBrowser } from '/shared/protocol_browser.js';
import { getShortcutPrefixLabel } from './input_capture.js';

const CUSTOM_HOTKEYS_STORAGE_KEY = 'campusstream.win.customHotkeys.v1';

const KEY_CODE_LABELS = Object.freeze({
  ControlLeft: 'Ctrl', ControlRight: 'Ctrl', AltLeft: 'Alt', AltRight: 'Alt',
  ShiftLeft: 'Shift', ShiftRight: 'Shift', MetaLeft: 'Win', MetaRight: 'Win',
  Escape: 'Esc', Backspace: 'Backspace', Delete: 'Del', Insert: 'Ins',
  PrintScreen: 'PrtSc', ContextMenu: 'Menu', ArrowUp: '↑', ArrowDown: '↓',
  ArrowLeft: '←', ArrowRight: '→', Minus: '-', Equal: '=', BracketLeft: '[',
  BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`',
  Comma: ',', Period: '.', Slash: '/',
});

const formatKey = (c) => KEY_CODE_LABELS[c] || (c.startsWith('Key') ? c.slice(3) : c.startsWith('Digit') ? c.slice(5) : c);
const formatCombo = (codes) => codes.map(formatKey).join('+');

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

const cloneDefaultHotkeys = () => DEFAULT_CUSTOM_HOTKEYS.map((h) => ({ ...h, codes: [...h.codes] }));

function loadCustomHotkeys() {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem(CUSTOM_HOTKEYS_STORAGE_KEY) || 'null');
    if (!Array.isArray(parsed)) return cloneDefaultHotkeys();
    const clean = parsed.map((raw) => {
      if (!raw || typeof raw !== 'object') return null;
      const codes = Array.isArray(raw.codes) ? [...new Set(raw.codes.map((c) => String(c || '').trim()))].filter((c) => Boolean(mapCodeToWin32(c))) : [];
      if (codes.length === 0) return null;
      return {
        id: String(raw.id || '').trim() || `custom-${Date.now().toString(36)}`,
        label: (String(raw.label || '').trim() || formatCombo(codes)).slice(0, 32),
        codes,
        builtIn: Boolean(raw.builtIn),
        testId: raw.testId ? String(raw.testId) : undefined,
      };
    }).filter(Boolean);
    return clean.length > 0 ? clean : cloneDefaultHotkeys();
  } catch { return cloneDefaultHotkeys(); }
}

function saveCustomHotkeys(list) {
  try { window.localStorage?.setItem(CUSTOM_HOTKEYS_STORAGE_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

function decodeBase64UrlToUtf8(b64url) {
  const norm = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function parsePairingInputWithV2(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed.startsWith('campusrdp://v2/')) {
    let b64 = trimmed.slice('campusrdp://v2/'.length);
    if (b64.startsWith('connect?')) b64 = new URL(trimmed).searchParams.get('d') || '';
    if (!b64) throw new Error('Invalid campusrdp://v2 URI');
    const obj = JSON.parse(decodeBase64UrlToUtf8(b64));
    if (!obj || obj.v !== 2 || !Array.isArray(obj.endpoints) || obj.endpoints.length === 0) throw new Error('Invalid campusrdp://v2 payload');
    return { kind: 'bundle', bundle: obj };
  }
  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed);
    if (obj && obj.v === 2 && Array.isArray(obj.endpoints) && obj.endpoints.length > 0) return { kind: 'bundle', bundle: obj };
  }
  return parsePairingInputBrowser(raw);
}

export function resolveDirectConnectTarget(payload, rawPort, savedTokenMap = {}) {
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  let wsUrl = `${wsProto}//${window.location.host}/ws`;
  let pin = payload.pin || '';
  let hostKey = payload.host ? `${payload.host}:${payload.port}` : window.location.host;
  if (payload.uri) {
    const parsed = parsePairingInputWithV2(payload.uri);
    if (parsed.kind === 'bundle') {
      if (!pin) pin = parsed.bundle.pairCode || parsed.bundle.pin || '';
      if (parsed.bundle.hostId) hostKey = parsed.bundle.hostId;
      const chosenEp = parsed.bundle.endpoints.find((ep) => `${ep.ip}:${ep.httpsPort}` === window.location.host) || parsed.bundle.endpoints[0];
      if (chosenEp) {
        const epPort = Number(chosenEp.httpsPort);
        if (!Number.isInteger(epPort) || epPort < 1 || epPort > 65535) throw new Error(`Invalid port in pairing bundle: ${chosenEp.httpsPort}`);
        wsUrl = `${wsProto}//${chosenEp.ip}:${epPort}/ws`;
      }
    } else if (parsed.kind === 'pin' && !pin) pin = parsed.pin;
  } else if (payload.host) {
    const port = rawPort ? payload.port : (Number(window.location.port) || 48443);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${rawPort || port} (expected 1..65535)`);
    wsUrl = `${wsProto}//${payload.host}:${port}/ws`;
  }
  const u = new URL(wsUrl);
  if (!['ws:', 'wss:'].includes(u.protocol)) throw new Error(`Unsupported WebSocket protocol: ${u.protocol}`);
  const savedTok = !pin && hostKey ? savedTokenMap[hostKey] : null;
  return { wsUrl, pin, hostKey, savedTok };
}

export function buildPresetRpcPayload(s, streamClient) {
  let targetPresetId = s.presetId;
  let explicitWidth;
  let explicitHeight;
  if (targetPresetId === 'native' && !(streamClient.presets || []).some((p) => p.id === 'native')) {
    targetPresetId = 'ultra';
    const d = (streamClient.displays || []).find((x) => x.id === streamClient.activeDisplay);
    if (d?.rect?.width && d?.rect?.height) { explicitWidth = d.rect.width; explicitHeight = d.rect.height; }
  }
  return {
    presetId: targetPresetId,
    fps: Number(s.fps),
    bitrateKbps: Number(s.bitrateMbps) * 1000,
    codec: s.codec,
    rc: s.rc,
    gopSeconds: Number(s.gopSeconds),
    fecPercent: Number(s.fecPercent),
    ...(explicitWidth && explicitHeight ? { width: explicitWidth, height: explicitHeight } : {}),
  };
}

export function createToolbarUiController({
  streamClient, settings, saveSettings, getInputController, getBridgeMode, getConnectDialogOpen,
  onApplyStreamSettings, onApplyTransportSwitch, onSetHudMode, onDisconnect, onToggleAudio, onUploadFile, showToast,
}) {
  const $ = (sel) => document.querySelector(sel);
  const canvas = document.getElementById('remote-canvas');
  const topbarEl = $('[data-testid="win-topbar"]');
  const topbarHotzone = $('[data-testid="win-topbar-hotzone"]');
  const pullTabBtn = $('[data-testid="win-pull-tab"]');
  const btnTopbarPin = $('[data-testid="btn-topbar-pin"]');
  const btnFullscreen = $('[data-testid="btn-fullscreen"]');
  const btnDrawerToggle = $('[data-testid="btn-drawer-toggle"]');
  const btnDrawerClose = $('[data-testid="btn-drawer-close"]');
  const drawerEl = $('[data-testid="control-drawer"]');
  const drawerBackdrop = $('[data-testid="drawer-backdrop"]');
  const drawerSessionSummary = $('[data-testid="drawer-session-summary"]');
  const drawerBtnPointerLock = $('[data-testid="drawer-btn-pointer-lock"]');
  const drawerBtnFullscreen = $('[data-testid="drawer-btn-fullscreen"]');
  const drawerBtnCapture = $('[data-testid="drawer-btn-capture"]');
  const drawerBtnIdr = $('[data-testid="drawer-btn-idr"]');
  const drawerBtnAudio = $('[data-testid="drawer-btn-audio"]');
  const drawerBtnDisconnect = $('[data-testid="drawer-btn-disconnect"]');
  const drawerDisplaySelect = $('[data-testid="drawer-display-select"]');
  const winHotkeyGrid = $('[data-testid="win-hotkey-grid"]');
  const hotkeyCreatorEl = $('[data-testid="hotkey-creator"]');
  const hotkeyComboPreview = $('[data-testid="hotkey-combo-preview"]');
  const hotkeyNameInput = $('[data-testid="hotkey-name-input"]');
  const hotkeyTargetKeySel = $('[data-testid="hotkey-target-key"]');
  const hotkeyCreatorErr = $('[data-testid="hotkey-creator-error"]');
  const settingPresetSel = $('[data-testid="setting-preset"]');
  const settingFpsSel = $('[data-testid="setting-fps"]');
  const settingBitrateInput = $('[data-testid="setting-bitrate"]');
  const settingBitrateVal = $('[data-testid="setting-bitrate-val"]');
  const settingCodecSel = $('[data-testid="setting-codec"]');
  const settingRcSel = $('[data-testid="setting-rc"]');
  const settingGopSel = $('[data-testid="setting-gop"]');
  const settingFecSel = $('[data-testid="setting-fec"]');
  const settingTransportSel = $('[data-testid="setting-transport"]');
  const settingHudModeSel = $('[data-testid="setting-hud-mode"]');
  const settingShortcutPrefixSel = $('[data-testid="setting-shortcut-prefix"]');
  const fileUploadInput = $('[data-testid="file-upload-input"]');
  const fileUploadStatus = $('[data-testid="file-upload-status"]');
  const fsHintEl = $('[data-testid="win-fs-hint"]');
  const connectForm = $('[data-testid="connect-form"]');
  const modChecks = ['ctrl', 'alt', 'shift', 'win'].map((k) => $(`[data-testid="hotkey-mod-${k}"]`));

  let customHotkeys = loadCustomHotkeys();
  let drawerOpen = false;
  let drawerCloseTimer = null;
  let topbarCollapsed = false;
  let topbarHovered = false;
  let topbarTimer = null;
  let lastHoverExpandMs = 0;
  let bitrateApplyTimer = null;
  let fsHintTimer = null;

  const PRESET_BASELINE = Object.freeze({
    smooth: { fps: 30, bitrateMbps: 4, rc: 'vbr' },
    balanced: { fps: 60, bitrateMbps: 12, rc: 'vbr' },
    ultra: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
    max: { fps: 60, bitrateMbps: 120, rc: 'cbr' },
    native: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
  });

  function setTopbarCollapsed(collapsed) {
    topbarCollapsed = Boolean(collapsed);
    if (topbarEl) topbarEl.dataset.collapsed = String(topbarCollapsed);
  }

  function scheduleTopbarAutoHide(delayMs = 2200) {
    if (topbarTimer) { clearTimeout(topbarTimer); topbarTimer = null; }
    if (settings.topbarPinned || !streamClient.authenticated || topbarHovered || drawerOpen || getConnectDialogOpen?.()) return;
    topbarTimer = setTimeout(() => {
      topbarTimer = null;
      if (!settings.topbarPinned && streamClient.authenticated && !topbarHovered && !drawerOpen && !getConnectDialogOpen?.()) {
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
    if (persist) saveSettings(settings);
    if (settings.topbarPinned) {
      if (topbarTimer) { clearTimeout(topbarTimer); topbarTimer = null; }
      setTopbarCollapsed(false);
    } else if (streamClient.authenticated) scheduleTopbarAutoHide(1800);
  }

  function toggleToolbarFromShortcut() {
    if (settings.topbarPinned) { setDrawerOpen(!drawerOpen); return; }
    if (topbarCollapsed) expandTopbar(4500);
    else { if (topbarTimer) { clearTimeout(topbarTimer); topbarTimer = null; } setTopbarCollapsed(true); }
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
    if (settingShortcutPrefixSel) settingShortcutPrefixSel.value = settings.shortcutPrefix || 'ctrl_alt_shift';
    if (connectForm?.elements?.transport && !getBridgeMode?.()) connectForm.elements.transport.value = settings.transport;
  }

  function syncModelFromPresetPayload(preset) {
    if (!preset || typeof preset !== 'object') return;
    if (['smooth', 'balanced', 'ultra', 'max', 'native'].includes(preset.id)) settings.presetId = preset.id;
    if ([30, 60, 90, 120].includes(Number(preset.fps))) settings.fps = Number(preset.fps);
    if (Number.isFinite(Number(preset.bitrateKbps))) settings.bitrateMbps = Math.max(4, Math.min(150, Math.round(Number(preset.bitrateKbps) / 1000)));
    if (preset.codec) settings.codec = String(preset.codec).toLowerCase().includes('hevc') || String(preset.codec).includes('265') ? 'hevc' : 'h264';
    if (['vbr', 'cbr'].includes(String(preset.rc || '').toLowerCase())) settings.rc = String(preset.rc).toLowerCase();
    if ([1, 3, 5].includes(Number(preset.gopSeconds))) settings.gopSeconds = Number(preset.gopSeconds);
    if ([0, 15, 25].includes(Number(preset.fecPercent))) settings.fecPercent = Number(preset.fecPercent);
    syncSettingsControlsFromModel();
  }

  function updateDrawerAudioAndDisplayState() {
    const ic = getInputController?.();
    const captureOn = ic ? ic.isCaptureEnabled() : true;
    const pointerLocked = ic ? ic.isPointerLocked() : false;
    const audioStats = streamClient.audioPlayer.getStats();
    if (drawerBtnAudio && audioStats) {
      drawerBtnAudio.textContent = audioStats.muted ? '声音: 已静音' : audioStats.state === 'running' ? '声音: 开启中' : '启用声音';
      drawerBtnAudio.classList.toggle('cs-btn-active', !audioStats.muted && audioStats.state === 'running');
    }
    if (drawerBtnCapture) {
      drawerBtnCapture.textContent = captureOn ? '热键接管: ON' : '热键接管: OFF';
      drawerBtnCapture.classList.toggle('cs-btn-active', captureOn);
    }
    if (drawerBtnPointerLock) {
      drawerBtnPointerLock.textContent = pointerLocked ? '取消鼠标锁定 (F9)' : '鼠标锁定 (F9)';
      drawerBtnPointerLock.classList.toggle('cs-btn-active', pointerLocked);
    }
    const fs = Boolean(document.fullscreenElement);
    if (btnFullscreen) { btnFullscreen.classList.toggle('cs-btn-active', fs); btnFullscreen.textContent = fs ? 'Exit Full' : 'Fullscreen'; }
    if (drawerBtnFullscreen) { drawerBtnFullscreen.classList.toggle('cs-btn-active', fs); drawerBtnFullscreen.textContent = fs ? '退出全屏 (F11)' : '全屏切换 (F11)'; }
    if (drawerBtnDisconnect) drawerBtnDisconnect.disabled = !streamClient.authenticated;
    if (drawerDisplaySelect) {
      drawerDisplaySelect.innerHTML = '';
      for (const d of streamClient.displays || []) {
        const opt = document.createElement('option');
        opt.value = d.id;
        opt.textContent = `${d.name || d.id} (${d.rect?.width || 0}x${d.rect?.height || 0}@${d.hz || 60}Hz)`;
        if (d.id === streamClient.activeDisplay) opt.selected = true;
        drawerDisplaySelect.appendChild(opt);
      }
    }
    if (drawerSessionSummary) {
      if (streamClient.authenticated) {
        const m = streamClient.metrics;
        const res = m.width && m.height ? `${m.width}x${m.height}` : '--';
        drawerSessionSummary.textContent = `${(streamClient.activeTransport || 'wss').toUpperCase()} · ${res} · ${Number(m.fps || 0).toFixed(0)}fps · FEC +${m.fecRecoveredFrames || 0}`;
      } else drawerSessionSummary.textContent = '未连接到远程主机';
    }
  }

  function setDrawerOpen(open) {
    drawerOpen = Boolean(open);
    if (drawerCloseTimer) { clearTimeout(drawerCloseTimer); drawerCloseTimer = null; }
    if (drawerOpen) {
      getInputController?.()?.releaseAllHeldKeys();
      if (document.pointerLockElement === canvas) try { document.exitPointerLock(); } catch { /* ignore */ }
      if (topbarTimer) { clearTimeout(topbarTimer); topbarTimer = null; }
      updateDrawerAudioAndDisplayState();
      if (drawerBackdrop) drawerBackdrop.hidden = false;
      if (drawerEl) { drawerEl.hidden = false; drawerEl.setAttribute('aria-hidden', 'false'); drawerEl.classList.add('is-open'); }
    } else {
      if (drawerBackdrop) drawerBackdrop.hidden = true;
      if (drawerEl) {
        drawerEl.classList.remove('is-open');
        drawerEl.setAttribute('aria-hidden', 'true');
        drawerCloseTimer = setTimeout(() => { if (!drawerOpen && drawerEl) drawerEl.hidden = true; }, 220);
      }
      if (streamClient.authenticated && !settings.topbarPinned) scheduleTopbarAutoHide(1800);
    }
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { showToast('切换全屏失败（可尝试直接按 F11）'); }
  }

  async function sendHotkeyCombo(codes, label) {
    if (!streamClient.authenticated) { showToast('未连接主机，无法发送热键'); return; }
    const mapped = codes.map((c) => mapCodeToWin32(c)).filter(Boolean);
    if (mapped.length === 0) return;
    try {
      for (const k of mapped) streamClient.sendKey({ ...k, down: true });
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      if (streamClient.authenticated) for (let i = mapped.length - 1; i >= 0; i -= 1) streamClient.sendKey({ ...mapped[i], down: false });
    }
    showToast(`已发送 ${label}`);
  }

  const getCreatorCodes = () => {
    const mods = modChecks.filter((cb) => cb?.checked).map((cb) => cb.value);
    const target = String(hotkeyTargetKeySel?.value || '').trim();
    return [...new Set(target ? [...mods, target] : mods)].filter((c) => Boolean(mapCodeToWin32(c)));
  };
  const updatePreview = () => {
    if (!hotkeyComboPreview) return;
    const codes = getCreatorCodes();
    hotkeyComboPreview.textContent = codes.length > 0 ? formatCombo(codes) : '未选择按键';
  };

  function renderHotkeyGrid() {
    if (!winHotkeyGrid) return;
    winHotkeyGrid.innerHTML = '';
    for (const item of customHotkeys) {
      const wrap = document.createElement('div');
      wrap.className = 'win-hotkey-item';
      wrap.dataset.hotkeyId = item.id;
      wrap.dataset.builtIn = String(Boolean(item.builtIn));
      const comboStr = formatCombo(item.codes);
      const triggerBtn = document.createElement('button');
      triggerBtn.type = 'button';
      triggerBtn.className = 'cs-btn win-hotkey-trigger';
      triggerBtn.dataset.testid = item.testId || `hotkey-custom-${item.id}`;
      triggerBtn.title = `${item.label} (${comboStr})`;
      triggerBtn.innerHTML = item.label !== comboStr
        ? `<span class="win-hotkey-name"></span><span class="win-hotkey-combo"></span>`
        : `<span class="win-hotkey-name"></span>`;
      triggerBtn.querySelector('.win-hotkey-name').textContent = item.label;
      if (item.label !== comboStr) triggerBtn.querySelector('.win-hotkey-combo').textContent = comboStr;
      triggerBtn.addEventListener('click', () => sendHotkeyCombo(item.codes, item.label).catch(() => {}));
      wrap.appendChild(triggerBtn);
      if (!item.builtIn) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'cs-btn win-hotkey-del';
        delBtn.dataset.testid = `hotkey-delete-${item.id}`;
        delBtn.setAttribute('aria-label', `删除自定义快捷键 ${item.label}`);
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

  document.addEventListener('fullscreenchange', () => {
    updateDrawerAudioAndDisplayState();
    if (document.fullscreenElement && fsHintEl) {
      const p = getShortcutPrefixLabel(settings.shortcutPrefix);
      fsHintEl.textContent = `控制快捷键：按 ${p}Q 退出控制 / ${p}K 切换工具栏`;
      fsHintEl.hidden = false;
      if (fsHintTimer) clearTimeout(fsHintTimer);
      fsHintTimer = setTimeout(() => { if (fsHintEl) fsHintEl.hidden = true; }, 3000);
    } else if (!document.fullscreenElement && fsHintEl) fsHintEl.hidden = true;
  });

  const onHoverEnter = (ms = 4000) => {
    topbarHovered = true;
    if (topbarTimer) { clearTimeout(topbarTimer); topbarTimer = null; }
    if (topbarCollapsed) { lastHoverExpandMs = Date.now(); expandTopbar(ms); }
  };
  topbarHotzone?.addEventListener('mouseenter', () => onHoverEnter(4000));
  topbarEl?.addEventListener('mouseenter', () => onHoverEnter(4000));
  topbarEl?.addEventListener('mouseleave', () => { topbarHovered = false; scheduleTopbarAutoHide(1600); });
  topbarEl?.addEventListener('focusin', () => { if (topbarTimer) { clearTimeout(topbarTimer); topbarTimer = null; } setTopbarCollapsed(false); });
  pullTabBtn?.addEventListener('click', () => {
    if (topbarCollapsed) expandTopbar(4000);
    else if (Date.now() - lastHoverExpandMs < 400) setTopbarCollapsed(false);
    else if (!settings.topbarPinned && streamClient.authenticated) setTopbarCollapsed(true);
  });
  btnTopbarPin?.addEventListener('click', () => setTopbarPinned(!settings.topbarPinned));
  btnFullscreen?.addEventListener('click', () => toggleFullscreen());
  btnDrawerToggle?.addEventListener('click', () => setDrawerOpen(!drawerOpen));
  btnDrawerClose?.addEventListener('click', () => setDrawerOpen(false));
  drawerBackdrop?.addEventListener('click', () => setDrawerOpen(false));
  drawerBtnDisconnect?.addEventListener('click', () => onDisconnect?.());
  drawerBtnPointerLock?.addEventListener('click', () => { setDrawerOpen(false); getInputController?.()?.togglePointerLock(); });
  drawerBtnFullscreen?.addEventListener('click', () => toggleFullscreen());
  drawerBtnCapture?.addEventListener('click', () => { const ic = getInputController?.(); if (ic) ic.setHotkeyCapture(!ic.isCaptureEnabled()); });
  drawerBtnIdr?.addEventListener('click', () => { streamClient.requestIdr(false); showToast('已请求强制关键帧 (IDR)'); });
  drawerBtnAudio?.addEventListener('click', () => onToggleAudio?.());
  drawerDisplaySelect?.addEventListener('change', async () => {
    try { await streamClient.selectDisplay(drawerDisplaySelect.value); showToast('已切换被控显示器'); }
    catch (err) { showToast(`切换显示器失败: ${err.message}`); }
  });
  $('[data-testid="btn-send-file"]')?.addEventListener('click', () => fileUploadInput?.click());
  fileUploadInput?.addEventListener('change', () => {
    const file = fileUploadInput.files?.[0];
    if (file) onUploadFile?.(file);
    fileUploadInput.value = '';
  });
  $('[data-testid="btn-hotkey-add-toggle"]')?.addEventListener('click', () => {
    if (!hotkeyCreatorEl) return;
    hotkeyCreatorEl.hidden = !hotkeyCreatorEl.hidden;
    if (!hotkeyCreatorEl.hidden) { if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true; updatePreview(); }
  });
  $('[data-testid="btn-hotkey-cancel"]')?.addEventListener('click', () => {
    if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
    if (hotkeyCreatorEl) hotkeyCreatorEl.hidden = true;
  });
  $('[data-testid="btn-hotkey-reset"]')?.addEventListener('click', () => {
    customHotkeys = cloneDefaultHotkeys();
    saveCustomHotkeys(customHotkeys);
    renderHotkeyGrid();
    showToast('已恢复默认组合快捷键');
  });
  for (const cb of modChecks) cb?.addEventListener('change', () => { if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true; updatePreview(); });
  hotkeyTargetKeySel?.addEventListener('change', () => { if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true; updatePreview(); });
  $('[data-testid="hotkey-templates"]')?.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('button[data-template-key]');
    if (!btn) return;
    const mods = new Set(String(btn.dataset.templateMods || '').split(',').filter(Boolean));
    for (const cb of modChecks) if (cb) cb.checked = mods.has(cb.value);
    if (hotkeyTargetKeySel) hotkeyTargetKeySel.value = btn.dataset.templateKey || '';
    if (hotkeyNameInput) hotkeyNameInput.value = btn.dataset.templateName || '';
    if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
    updatePreview();
  });
  $('[data-testid="btn-hotkey-save"]')?.addEventListener('click', () => {
    const codes = getCreatorCodes();
    if (codes.length === 0) {
      if (hotkeyCreatorErr) { hotkeyCreatorErr.textContent = '请至少选择一个修饰键或目标按键'; hotkeyCreatorErr.hidden = false; }
      return;
    }
    const label = (String(hotkeyNameInput?.value || '').trim() || formatCombo(codes)).slice(0, 32);
    customHotkeys.push({ id: `custom-${Date.now().toString(36)}`, label, codes, builtIn: false });
    saveCustomHotkeys(customHotkeys);
    renderHotkeyGrid();
    if (hotkeyNameInput) hotkeyNameInput.value = '';
    if (hotkeyCreatorErr) hotkeyCreatorErr.hidden = true;
    if (hotkeyCreatorEl) hotkeyCreatorEl.hidden = true;
    showToast(`已添加快捷键: ${label}`);
  });

  settingPresetSel?.addEventListener('change', () => {
    settings.presetId = settingPresetSel.value;
    const base = PRESET_BASELINE[settings.presetId];
    if (base) { settings.fps = base.fps; settings.bitrateMbps = base.bitrateMbps; settings.rc = base.rc; }
    settings.userCustomized = true;
    syncSettingsControlsFromModel();
    onApplyStreamSettings?.();
  });
  settingBitrateInput?.addEventListener('input', () => {
    settings.bitrateMbps = Math.max(4, Math.min(150, Number(settingBitrateInput.value || 12)));
    if (settingBitrateVal) settingBitrateVal.textContent = `${settings.bitrateMbps} Mbps`;
    settings.userCustomized = true;
    if (bitrateApplyTimer) clearTimeout(bitrateApplyTimer);
    bitrateApplyTimer = setTimeout(() => { bitrateApplyTimer = null; onApplyStreamSettings?.(); }, 240);
  });
  settingBitrateInput?.addEventListener('change', () => {
    if (bitrateApplyTimer) { clearTimeout(bitrateApplyTimer); bitrateApplyTimer = null; }
    settings.bitrateMbps = Math.max(4, Math.min(150, Number(settingBitrateInput.value || 12)));
    if (settingBitrateVal) settingBitrateVal.textContent = `${settings.bitrateMbps} Mbps`;
    settings.userCustomized = true;
    onApplyStreamSettings?.();
  });
  for (const [el, key, fn] of [[settingFpsSel, 'fps', Number], [settingCodecSel, 'codec', String], [settingRcSel, 'rc', String], [settingGopSel, 'gopSeconds', Number], [settingFecSel, 'fecPercent', Number]]) {
    el?.addEventListener('change', () => { settings[key] = fn(el.value); settings.userCustomized = true; onApplyStreamSettings?.(); });
  }
  settingTransportSel?.addEventListener('change', () => onApplyTransportSwitch?.(settingTransportSel.value));
  settingHudModeSel?.addEventListener('change', () => { settings.hudMode = settingHudModeSel.value; saveSettings(settings); onSetHudMode?.(settings.hudMode); });
  settingShortcutPrefixSel?.addEventListener('change', () => {
    settings.shortcutPrefix = settingShortcutPrefixSel.value === 'alt_shift' ? 'alt_shift' : 'ctrl_alt_shift';
    saveSettings(settings);
    showToast(`控制快捷键前缀已设为 ${getShortcutPrefixLabel(settings.shortcutPrefix)}`);
  });
  $('[data-testid="btn-apply-stream-settings"]')?.addEventListener('click', () => { settings.userCustomized = true; onApplyStreamSettings?.(); });

  setTopbarPinned(settings.topbarPinned, false);
  syncSettingsControlsFromModel();
  renderHotkeyGrid();
  updatePreview();

  return {
    setTopbarCollapsed, scheduleTopbarAutoHide, expandTopbar, setTopbarPinned, toggleToolbarFromShortcut,
    syncSettingsControlsFromModel, syncModelFromPresetPayload, updateDrawerAudioAndDisplayState,
    setDrawerOpen, toggleFullscreen, renderHotkeyGrid,
    setFileUploadStatus: (msg) => { if (fileUploadStatus) fileUploadStatus.textContent = String(msg || ''); },
    isDrawerOpen: () => drawerOpen,
    isTopbarCollapsed: () => topbarCollapsed,
    getCustomHotkeys: () => customHotkeys.map((h) => ({ ...h, codes: [...h.codes] })),
    clearTopbarTimer: () => { if (topbarTimer) { clearTimeout(topbarTimer); topbarTimer = null; } },
  };
}
