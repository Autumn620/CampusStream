import { StatsHud } from '/shared/hud.js';

export const DISCONNECT_REASON_MESSAGES = Object.freeze({
  HOST_STOPPED: { title: '被控端已关闭远程共享服务', tone: 'warn', icon: '⏹️', canAutoReconnect: false, clearDeviceToken: false },
  KICKED_BY_HOST: { title: '被控电脑已点击「一键断开」，结束了本次远控连接', tone: 'warn', icon: '🔌', canAutoReconnect: false, clearDeviceToken: false },
  DEVICE_REVOKED: { title: '此设备的信任权限已被电脑端撤销，请重新扫码或输入配对码连接', tone: 'err', icon: '🔒', canAutoReconnect: false, clearDeviceToken: true },
  ERR_DEVICE_REVOKED: { title: '此设备的信任权限已被电脑端撤销，请重新扫码或输入配对码连接', tone: 'err', icon: '🔒', canAutoReconnect: false, clearDeviceToken: true },
  AUTH_LOCKED: { title: '验证失败次数过多，主机已暂时锁定登录，请稍后重试', tone: 'err', icon: '🛡️', canAutoReconnect: false, clearDeviceToken: false },
  ERR_AUTH_LOCKED: { title: '验证失败次数过多，主机已暂时锁定登录，请稍后重试', tone: 'err', icon: '🛡️', canAutoReconnect: false, clearDeviceToken: false },
  HOST_SLEEP: { title: '被控电脑已进入休眠或息屏离线状态', tone: 'warn', icon: '🌙', canAutoReconnect: true, clearDeviceToken: false },
  UDP_BLOCKED: { title: '校园网拦截了 UDP 48444 媒体通道，建议在设置中切换为 WSS TLS 传输', tone: 'warn', icon: '🌐', canAutoReconnect: false, clearDeviceToken: false },
  ERR_PAIR_REJECTED: { title: '主机端拒绝了本次配对连接请求', tone: 'err', icon: '⛔', canAutoReconnect: false, clearDeviceToken: false },
  ERR_PAIR_TIMEOUT: { title: '主机端 30 秒内未确认配对请求，已自动拒绝', tone: 'warn', icon: '⏱️', canAutoReconnect: false, clearDeviceToken: false },
  ERR_INVALID_PAIR_CODE: { title: '一次性配对码无效或已过期，请刷新电脑端配对码后重试', tone: 'err', icon: '🔑', canAutoReconnect: false, clearDeviceToken: false },
  ERR_FIXED_PIN_DISABLED: { title: '电脑端未开启固定 PIN 登录，请使用 5 分钟一次性配对码或扫码配对', tone: 'warn', icon: '🔑', canAutoReconnect: false, clearDeviceToken: false },
  ERR_INVALID_PIN: { title: '主机连接码或配对码不正确，请核对后重新连接', tone: 'err', icon: '🔐', canAutoReconnect: false, clearDeviceToken: false },
  CERT_MISMATCH: { title: '主机 TLS 证书指纹与本地记录不一致，请核对后重新配对', tone: 'err', icon: '⚠️', canAutoReconnect: false, clearDeviceToken: false },
});

export function translateDisconnectReason(code, fallbackMessage = '') {
  const cleanCode = String(code || '').trim().toUpperCase();
  if (DISCONNECT_REASON_MESSAGES[cleanCode]) {
    return { code: cleanCode, ...DISCONNECT_REASON_MESSAGES[cleanCode] };
  }
  const msg = String(fallbackMessage || '').trim();
  for (const [key, entry] of Object.entries(DISCONNECT_REASON_MESSAGES)) {
    if (msg.toUpperCase().includes(key)) return { code: key, ...entry };
  }
  return { code: cleanCode || 'UNKNOWN', title: msg || '远程连接已断开', tone: 'warn', icon: '⚠️', canAutoReconnect: true, clearDeviceToken: false };
}

export function formatTransportLabel(mode, ifIndex) {
  if (!mode) return 'Disconnected';
  const m = String(mode).toUpperCase();
  return ifIndex ? `${m} Pinned (IF #${ifIndex})` : `${m} Pinned`;
}

export function createHudController({ hudRoot, initialMode = 'detailed', callbacks = {} }) {
  const $ = (sel) => document.querySelector(sel);
  const hostBannerEl = $('[data-testid="win-host-banner"]');
  const hostBannerIconEl = $('[data-testid="win-host-banner-icon"]');
  const hostBannerTextEl = $('[data-testid="win-host-banner-text"]');
  const hostBannerActionsEl = $('[data-testid="win-host-banner-actions"]');
  const btnBannerCancel = $('[data-testid="win-banner-cancel"]');
  const btnBannerDismiss = $('[data-testid="win-banner-dismiss"]');
  const nicSelect = $('[data-testid="nic-select"]');
  const rejectedPill = $('[data-testid="rejected-nics-pill"]');
  const connDot = $('[data-testid="conn-dot"]');
  const transportPill = $('[data-testid="transport-pill"]');
  const btnDisconnect = $('[data-testid="btn-disconnect"]');
  const pullTabDot = $('[data-testid="pull-tab-dot"]');
  const pullTabLabel = $('[data-testid="pull-tab-label"]');

  let activeHostBannerKind = null;
  let hostBannerDismissTimer = null;

  const hud = new StatsHud(hudRoot, { mode: initialMode, ...callbacks });

  function showHostBanner({ kind, text, icon = '🛡️', tone = 'warn', showReconnectActions = false, showCancelAction = true, dismissible = false, autoHideMs = 0 }) {
    if (!hostBannerEl) return;
    if (hostBannerDismissTimer) { clearTimeout(hostBannerDismissTimer); hostBannerDismissTimer = null; }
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
      hostBannerDismissTimer = setTimeout(() => { hostBannerDismissTimer = null; hideHostBanner([activeHostBannerKind]); }, autoHideMs);
    }
  }

  function hideHostBanner(expectedKinds = null) {
    if (!hostBannerEl || (expectedKinds && !expectedKinds.includes(activeHostBannerKind))) return;
    if (hostBannerDismissTimer) { clearTimeout(hostBannerDismissTimer); hostBannerDismissTimer = null; }
    activeHostBannerKind = null;
    hostBannerEl.hidden = true;
    delete hostBannerEl.dataset.kind;
  }

  function populateNics(status) {
    if (!nicSelect) return status;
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
      if (selectedIf && n.ifIndex === selectedIf) opt.selected = true;
      nicSelect.appendChild(opt);
    }
    if (rejectedPill) {
      const rejCount = (status.rejectedNics || []).length;
      rejectedPill.textContent = `${rejCount} excluded`;
      rejectedPill.title = (status.rejectedNics || []).map((r) => `${r.name} (${r.reason})`).join(', ') || 'No virtual/TUN adapters excluded';
    }
    return status;
  }

  function updateTransportBadge({ authenticated, activeTransport, mode, ifIndex, bridgeStatus }) {
    const connected = Boolean(authenticated);
    const m = mode ? String(mode).toLowerCase() : (connected ? String(activeTransport || 'wss').toLowerCase() : '');
    if (connDot) {
      connDot.dataset.connected = String(connected);
      connDot.dataset.status = connected ? 'connected' : 'disconnected';
    }
    if (transportPill) {
      transportPill.dataset.mode = m;
      const label = connected ? formatTransportLabel(m, ifIndex ?? bridgeStatus?.selectedLocalNic?.ifIndex) : 'Disconnected';
      transportPill.textContent = connected ? `Connected — ${label}` : 'Disconnected';
    }
    if (btnDisconnect) btnDisconnect.hidden = !connected;
    if (pullTabDot) pullTabDot.dataset.connected = String(connected);
    if (pullTabLabel) pullTabLabel.textContent = connected ? `${(m || 'WSS').toUpperCase()} · 控制 ▾` : 'CampusStream ▾';
  }

  function cycleHudMode() {
    const order = ['detailed', 'mini', 'hidden'];
    const next = order[(order.indexOf(hud.getMode()) + 1) % order.length];
    hud.setMode(next);
    return next;
  }

  return {
    hud,
    showHostBanner,
    hideHostBanner,
    populateNics,
    updateTransportBadge,
    cycleHudMode,
    getActiveBannerKind: () => activeHostBannerKind,
  };
}

export function createReconnectController({
  hudCtrl,
  streamClient,
  btnReconnect,
  getState,
  onClearToken,
  onBridgeReconnected,
  onBridgeDisconnected,
  attachLocalWs,
}) {
  const RECONNECT_DELAYS_MS = [1200, 1500, 2000, 3000, 4000, 5000];
  const MAX_ATTEMPTS = 12;
  let timer = null;
  let attempt = 0;
  let inFlight = false;
  let canceled = false;
  let lastReason = null;

  function clear() {
    if (timer) { clearTimeout(timer); timer = null; }
    attempt = 0;
    inFlight = false;
  }

  function resetOnConnect() {
    canceled = false;
    lastReason = null;
    clear();
  }

  function cancel({ showManual = true } = {}) {
    canceled = true;
    clear();
    hudCtrl.hideHostBanner(['RECONNECT']);
    if (showManual) {
      const { lastConnectOptions, isBridgeMode } = getState();
      if (btnReconnect && (lastConnectOptions || isBridgeMode)) btnReconnect.hidden = false;
      hudCtrl.hud.showStatus('已取消自动重连 — 点击 Reconnect 可手动重连', 'warn');
    }
  }

  function handleReasonedDisconnect(reasonCode, fallbackMsg = '') {
    const info = translateDisconnectReason(reasonCode, fallbackMsg);
    lastReason = info.code;
    if (info.clearDeviceToken) onClearToken?.();
    if (!info.canAutoReconnect) {
      canceled = true;
      clear();
      const { lastConnectOptions, isBridgeMode } = getState();
      hudCtrl.showHostBanner({
        kind: 'DISCONNECT_REASON',
        icon: info.icon,
        tone: info.tone,
        text: info.title,
        showReconnectActions: !info.clearDeviceToken,
        showCancelAction: false,
        dismissible: true,
      });
      hudCtrl.hud.showStatus(info.title, info.tone === 'err' ? 'err' : 'warn');
      if (btnReconnect && !info.clearDeviceToken && (lastConnectOptions || isBridgeMode)) {
        btnReconnect.hidden = false;
      }
      return true;
    }
    return false;
  }

  function schedule(reason = '') {
    const { manualDisconnect, hasConnectedOnce, isBridgeMode, lastConnectOptions } = getState();
    if (manualDisconnect || !hasConnectedOnce || canceled || inFlight || timer) return;
    if (!isBridgeMode && !lastConnectOptions) return;
    if (attempt >= MAX_ATTEMPTS) {
      hudCtrl.showHostBanner({ kind: 'RECONNECT', icon: '⚠️', tone: 'err', text: '多次自动重连未成功，请确认主机已就绪后点击手动重连', showReconnectActions: true, showCancelAction: false });
      if (btnReconnect) btnReconnect.hidden = false;
      return;
    }
    attempt += 1;
    const delayMs = RECONNECT_DELAYS_MS[Math.min(attempt - 1, RECONNECT_DELAYS_MS.length - 1)];
    hudCtrl.showHostBanner({ kind: 'RECONNECT', icon: '🔄', tone: 'warn', text: `连接已断开${reason ? ` (${reason})` : ''}，正在自动重连 (${attempt}/${MAX_ATTEMPTS})...`, showReconnectActions: true, showCancelAction: true });
    if (btnReconnect) btnReconnect.hidden = false;
    timer = setTimeout(() => { timer = null; execute().catch(() => {}); }, delayMs);
  }

  async function execute({ manual = false } = {}) {
    if (manual) {
      if (timer) { clearTimeout(timer); timer = null; }
      canceled = false;
      lastReason = null;
      if (attempt >= MAX_ATTEMPTS) attempt = 0;
    }
    const { manualDisconnect, isBridgeMode, lastConnectOptions } = getState();
    if (inFlight || manualDisconnect || (!isBridgeMode && !lastConnectOptions)) return;
    inFlight = true;
    hudCtrl.showHostBanner({ kind: 'RECONNECT', icon: '🔄', tone: 'info', text: `正在重连远程主机${attempt > 0 ? ` (${attempt}/${MAX_ATTEMPTS})` : ''}...`, showReconnectActions: true, showCancelAction: true });
    try {
      if (isBridgeMode) {
        const stRes = await fetch('/api/client-status', { cache: 'no-store' });
        const st = stRes.ok ? await stRes.json().catch(() => null) : null;
        if (!st?.connected) {
          const recRes = await fetch('/api/reconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
          const recData = await recRes.json().catch(() => ({}));
          if (!recRes.ok) throw Object.assign(new Error(recData.error || `Reconnect failed (${recRes.status})`), { code: recData.code });
          onBridgeReconnected?.(recData);
        } else {
          onBridgeReconnected?.(st);
        }
        await attachLocalWs();
      } else if (lastConnectOptions) {
        await streamClient.connect(lastConnectOptions);
      }
      inFlight = false;
    } catch (err) {
      inFlight = false;
      if (['ERR_INVALID_PIN', 'DEVICE_REVOKED', 'ERR_DEVICE_REVOKED', 'ERR_AUTH_LOCKED', 'AUTH_LOCKED'].includes(err?.code)) {
        canceled = true;
        handleReasonedDisconnect(err.code, err.message);
        return;
      }
      if (!getState().manualDisconnect && !canceled) schedule(err?.message || '');
    }
  }

  function handleBridgeDrop(msg) {
    onBridgeDisconnected?.();
    hudCtrl.hud.showStatus(msg || 'Disconnected — reconnecting...', 'warn');
    const { manualDisconnect, hasConnectedOnce } = getState();
    if (!manualDisconnect && btnReconnect) btnReconnect.hidden = false;
    if (!manualDisconnect && hasConnectedOnce && !canceled && !inFlight) schedule();
  }

  return {
    clear,
    resetOnConnect,
    cancel,
    schedule,
    execute,
    handleReasonedDisconnect,
    handleBridgeDrop,
    getAttempt: () => attempt,
    isCanceled: () => canceled,
    getLastReason: () => lastReason,
  };
}
