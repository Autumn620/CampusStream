import { StatsHud } from '/shared/hud.js';
import { mapCodeToWin32 } from '/shared/ime_bridge.js';
import { parsePairingInputBrowser } from '/shared/protocol_browser.js';
import { StreamClient } from '/shared/stream_client.js';

const canvas = document.getElementById('remote-canvas');
const hudRoot = document.getElementById('hud-root');
const connDot = document.querySelector('[data-testid="conn-dot"]');
const transportPill = document.querySelector('[data-testid="transport-pill"]');
const nicSelect = document.querySelector('[data-testid="nic-select"]');
const rejectedPill = document.querySelector('[data-testid="rejected-nics-pill"]');
const btnPointerLock = document.querySelector('[data-testid="btn-pointer-lock"]');
const btnHudToggle = document.querySelector('[data-testid="btn-hud-toggle"]');
const btnConnectModal = document.querySelector('[data-testid="btn-connect-modal"]');
const btnReconnect = document.querySelector('[data-testid="reconnect-btn"]');
const btnDisconnect = document.querySelector('[data-testid="btn-disconnect"]');
const toastEl = document.querySelector('[data-testid="win-toast"]');

const connectDialog = document.querySelector('[data-testid="connect-dialog"]');
const connectForm = document.querySelector('[data-testid="connect-form"]');
const modalErrEl = document.querySelector('[data-testid="modal-error"]');
const btnModalCancel = document.querySelector('[data-testid="btn-modal-cancel"]');
const btnMdnsScan = document.querySelector('[data-testid="btn-mdns-scan"]');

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
const pressedCodes = new Set();
let toastTimer = null;

function showToast(msg, durationMs = 2600) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, durationMs);
}

const hud = new StatsHud(hudRoot, {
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
      hud.setClipboardText(res.text || '', `Pulled ${res.byteLength ?? 0} B`);
    } catch (err) {
      hud.setClipboardStatus(`Pull failed: ${err.message}`, true);
    }
  },
  onClipboardSet: async (text) => {
    try {
      const res = await streamClient.setClipboard(text);
      hud.setClipboardStatus(`Pushed ${res.byteLength ?? 0} B`);
    } catch (err) {
      hud.setClipboardStatus(`Push failed: ${err.message}`, true);
    }
  },
  onToggleCapture: () => {
    setHotkeyCapture(!hotkeyCaptureEnabled);
  },
  onUnlockAudio: async () => {
    const wasRunning = streamClient.audioPlayer.ctx?.state === 'running';
    await streamClient.audioPlayer.unlock();
    if (!wasRunning) {
      streamClient.audioPlayer.setMuted(false);
    } else {
      streamClient.audioPlayer.setMuted(!streamClient.audioPlayer.muted);
    }
    hud.setAudioState(streamClient.audioPlayer.getStats());
  },
});
hud.setCaptureActive(hotkeyCaptureEnabled);

const streamClient = new StreamClient({
  canvas,
  workerUrl: '/shared/video_worker.js',
  workletUrl: '/shared/pcm_worklet.js',
  telemetryUrl: '/api/telemetry',
  onAuthOk: (authOk) => {
    hasConnectedOnce = true;
    manualDisconnect = false;
    if (btnReconnect) btnReconnect.hidden = true;
    hud.setPresets(authOk.presets || [], authOk.activePreset?.id || 'balanced');
    hud.setDisplays(authOk.displays || [], authOk.activeDisplay || null);
    hud.setAudioState(streamClient.audioPlayer.getStats());
    updateTransportBadge(authOk.mediaTransport || streamClient.activeTransport || 'wss', authOk.localIfIndex);
    hud.updateStats({
      ...streamClient.getHudSnapshot(),
      transportLabel: formatTransportLabel(
        authOk.mediaTransport || streamClient.activeTransport || 'wss',
        authOk.localIfIndex ?? bridgeStatus?.selectedLocalNic?.ifIndex
      ),
    });
  },
  onPresetChanged: (msg) => {
    if (msg.preset) hud.setPresets(streamClient.presets, msg.preset.id);
  },
  onDisplayChanged: (msg) => {
    if (msg.displayId) hud.setDisplays(streamClient.displays, msg.displayId);
  },
  onClipboardData: (msg) => {
    hud.setClipboardText(msg.text || '', `Clipboard (${msg.byteLength ?? 0} B)`);
  },
  onStatus: (msg) => {
    const code = msg.statusType || 'STATUS';
    const detail = msg.detail ? JSON.stringify(msg.detail) : '';
    if (isBridgeMode && code === 'HOST_DISCONNECTED') {
      handleBridgeHostDisconnected('Host disconnected — click Reconnect to resume');
      return;
    }
    hud.showStatus(`${code}: ${detail}`);
    if (isBridgeMode && code === 'HOST_WS_ERROR') {
      refreshClientStatus()
        .then((st) => {
          if (!st?.connected && streamClient.authenticated) {
            handleBridgeHostDisconnected(`Host disconnected (${msg.detail?.message || 'WS error'}) — click Reconnect to resume`);
          }
        })
        .catch(() => {});
    }
  },
  onHudUpdate: (snap) => {
    hud.updateStats({
      ...snap,
      transportLabel: formatTransportLabel(snap.transport, bridgeStatus?.selectedLocalNic?.ifIndex),
    });
    hud.setAudioState(snap.audio);
  },
  onError: (err) => {
    hud.showStatus(err.message || String(err), 'err');
  },
  onClose: () => {
    releaseAllHeldKeys();
    updateTransportBadge(null, null);
    if (!manualDisconnect && hasConnectedOnce) {
      hud.showStatus('Disconnected — click Reconnect to resume', 'warn');
      if (btnReconnect && (lastConnectOptions || isBridgeMode)) {
        btnReconnect.hidden = false;
      }
    }
  },
});

function formatTransportLabel(mode, ifIndex) {
  if (!mode) return 'Disconnected';
  const m = String(mode).toUpperCase();
  return ifIndex ? `${m} Pinned (IF #${ifIndex})` : `${m} Pinned`;
}

function handleBridgeHostDisconnected(statusMessage) {
  releaseAllHeldKeys();
  streamClient.disconnect();
  if (bridgeStatus) {
    bridgeStatus = { ...bridgeStatus, connected: false, activeTransport: null };
  }
  updateTransportBadge(null, null);
  hud.showStatus(statusMessage || 'Disconnected — click Reconnect to resume', 'warn');
  if (!manualDisconnect && btnReconnect) {
    btnReconnect.hidden = false;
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
    transportLabel: formatTransportLabel(
      bridgeStatus?.activeTransport || 'wss',
      bridgeStatus?.selectedLocalNic?.ifIndex
    ),
  };
  lastConnectOptions = opts;
  manualDisconnect = false;
  await streamClient.connect(opts);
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
});

window.addEventListener('keydown', (ev) => {
  if (connectDialog.open) return;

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

btnPointerLock.addEventListener('click', () => togglePointerLock());
btnHudToggle.addEventListener('click', () => hud.setVisible(!hud.visible));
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

btnDisconnect.addEventListener('click', async () => {
  manualDisconnect = true;
  hasConnectedOnce = false;
  if (btnReconnect) btnReconnect.hidden = true;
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
});

btnReconnect?.addEventListener('click', async () => {
  btnReconnect.hidden = true;
  manualDisconnect = false;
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
  const fd = new FormData(connectForm);
  const rawPort = String(fd.get('port') ?? '').trim();
  const payload = {
    uri: String(fd.get('uri') || '').trim() || undefined,
    host: String(fd.get('host') || '').trim() || undefined,
    port: rawPort ? Number(rawPort) : 48443,
    pin: String(fd.get('pin') || '').trim() || undefined,
    transport: String(fd.get('transport') || 'auto'),
    nic: nicSelect.value,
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
    pressedCodes: Array.from(pressedCodes),
    metrics: streamClient.getHudSnapshot(),
    bridgeStatus,
  }),
};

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
