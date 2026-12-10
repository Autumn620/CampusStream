// HarmonyOS Tablet UI Chrome: auto-hide floating dock, live decoder diagnostic HUD,
// slide-over control drawer, XHR progress file upload, WakeLock + Fullscreen + landscape lock.

export const TIER_BADGE_TEXT = Object.freeze({
  1: 'HW',
  2: 'SW',
  3: 'MSE',
  4: '诊断',
});

export const HARMONY_QUICK_HOTKEYS = Object.freeze({
  win: { label: 'Win', codes: ['MetaLeft'] },
  alt_tab: { label: 'Alt+Tab', codes: ['AltLeft', 'Tab'] },
  ctrl_alt_del: { label: 'Ctrl+Alt+Del', codes: ['ControlLeft', 'AltLeft', 'Delete'] },
  ctrl_shift_esc: { label: 'Ctrl+Shift+Esc', codes: ['ControlLeft', 'ShiftLeft', 'Escape'] },
  win_d: { label: 'Win+D', codes: ['MetaLeft', 'KeyD'] },
  esc: { label: 'Esc', codes: ['Escape'] },
});

export function buildDiagnosticReport({ diag, hudSnap, hostMeta, nav, win } = {}) {
  const safeNav = nav || (typeof navigator !== 'undefined' ? navigator : {});
  const safeWin = win || (typeof window !== 'undefined' ? window : {});
  const payload = {
    app: 'CampusStream-Harmony-PWA',
    timestamp: new Date().toISOString(),
    userAgent: String(safeNav.userAgent || ''),
    secureContext: Boolean(safeWin.isSecureContext),
    viewport: {
      width: Number(safeWin.innerWidth || 0),
      height: Number(safeWin.innerHeight || 0),
      dpr: Number(safeWin.devicePixelRatio || 1),
    },
    host: {
      hostId: hostMeta?.hostId || '',
      hostName: hostMeta?.hostName || '',
    },
    decoder: diag || {},
    stream: {
      connected: Boolean(hudSnap?.connected),
      authenticated: Boolean(hudSnap?.authenticated),
      transport: hudSnap?.transport || 'wss',
      fps: Number(hudSnap?.fps || 0),
      mbps: Number(hudSnap?.mbps || 0),
      e2eMs: hudSnap?.e2eMs ?? null,
      rttMs: hudSnap?.rttMs ?? null,
      activePreset: hudSnap?.activePreset?.id || '',
      activeDisplay: hudSnap?.activeDisplay || '',
    },
  };
  return JSON.stringify(payload, null, 2);
}

export async function copyTextToClipboard(text, { nav, doc } = {}) {
  const safeNav = nav || (typeof navigator !== 'undefined' ? navigator : null);
  const safeDoc = doc || (typeof document !== 'undefined' ? document : null);
  if (safeNav?.clipboard && typeof safeNav.clipboard.writeText === 'function') {
    try {
      await safeNav.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand below
    }
  }
  if (!safeDoc?.body) return false;
  const ta = safeDoc.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.fontSize = '16px';
  safeDoc.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = Boolean(safeDoc.execCommand?.('copy'));
  } catch {
    ok = false;
  } finally {
    safeDoc.body.removeChild(ta);
  }
  return ok;
}

export function uploadFileWithXhr(
  file,
  {
    url = '/api/files/upload',
    sessionToken = '',
    onProgress = () => {},
    XhrCtor = typeof XMLHttpRequest !== 'undefined' ? XMLHttpRequest : null,
  } = {}
) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('未选择文件'));
      return;
    }
    if (!XhrCtor) {
      reject(new Error('当前环境不支持 XHR 文件上传'));
      return;
    }
    const xhr = new XhrCtor();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'upload.bin'));
    if (sessionToken) {
      xhr.setRequestHeader('Authorization', `Bearer ${sessionToken}`);
    }
    if (xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
    }
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.ok !== false) {
        onProgress(100);
        resolve(data);
      } else {
        reject(new Error(data.error || `上传失败 (HTTP ${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('网络错误导致文件上传中断'));
    xhr.onabort = () => reject(new Error('文件上传已取消'));
    xhr.send(file);
  });
}

export function createHarmonyUiController({
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  nav = typeof navigator !== 'undefined' ? navigator : null,
  onToggleImeMode = () => {},
  onTogglePointerLock = () => {},
  onToggleAudio = () => {},
  onRequestIdr = () => {},
  onForceTier = () => {},
  onResetDecoder = () => {},
  onCopyDiagnostics = () => {},
  onSelectDisplay = () => {},
  onApplyStreamSettings = () => {},
  onResetZoom = () => {},
  onSendQuickHotkey = () => {},
  onReleaseAllKeys = () => {},
  onClipboardPull = () => {},
  onClipboardPush = () => {},
  onUploadFile = () => {},
  onOpenOnboarding = () => {},
  onDisconnect = () => {},
  onDrawerStateChange = () => {},
  isAuthenticated = () => false,
  nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  diagThrottleMs = 250,
} = {}) {
  const $ = (sel) => (doc ? doc.querySelector(sel) : null);

  const el = {
    dock: $('[data-testid="harmony-dock"]'),
    dockHotzone: $('[data-testid="dock-hotzone"]'),
    dockReveal: $('[data-testid="harmony-dock-reveal"]'),
    dockTierBadge: $('[data-testid="dock-tier-badge"]'),
    dockStats: $('[data-testid="dock-stats"]'),
    imeComposingPill: $('[data-testid="ime-composing-pill"]'),
    btnImeMode: $('[data-testid="btn-ime-mode"]'),
    btnPointerLock: $('[data-testid="btn-pointer-lock"]'),
    btnAudio: $('[data-testid="btn-audio-toggle"]'),
    btnHudToggle: $('[data-testid="btn-hud-toggle"]'),
    btnFullscreen: $('[data-testid="btn-fullscreen"]'),
    btnDrawerToggle: $('[data-testid="btn-drawer-toggle"]'),
    statusBanner: $('[data-testid="harmony-status-banner"]'),
    statusBannerText: $('[data-testid="status-banner-text"]'),
    btnBannerDismiss: $('[data-testid="btn-banner-dismiss"]'),
    diagHud: $('[data-testid="harmony-diag-hud"]'),
    hudTierBadge: $('[data-testid="hud-tier-badge"]'),
    hudTierLabel: $('[data-testid="hud-tier-label"]'),
    hudFpsLatency: $('[data-testid="hud-fps-latency"]'),
    hudCodecRes: $('[data-testid="hud-codec-res"]'),
    hudFrameCounts: $('[data-testid="hud-frame-counts"]'),
    hudErrorCounts: $('[data-testid="hud-error-counts"]'),
    hudLastError: $('[data-testid="hud-last-error"]'),
    hudTierSelect: $('[data-testid="hud-tier-select"]'),
    btnHudClose: $('[data-testid="btn-hud-close"]'),
    btnHudIdr: $('[data-testid="btn-hud-idr"]'),
    btnHudReset: $('[data-testid="btn-hud-reset-decoder"]'),
    btnCopyDiag: $('[data-testid="btn-copy-diagnostics"]'),
    drawerBackdrop: $('[data-testid="drawer-backdrop"]'),
    drawer: $('[data-testid="harmony-drawer"]'),
    drawerSummary: $('[data-testid="drawer-session-summary"]'),
    btnDrawerClose: $('[data-testid="btn-drawer-close"]'),
    displaySelect: $('[data-testid="drawer-display-select"]'),
    presetSelect: $('[data-testid="setting-preset"]'),
    codecSelect: $('[data-testid="setting-codec"]'),
    fpsSelect: $('[data-testid="setting-fps"]'),
    bitrateRange: $('[data-testid="setting-bitrate"]'),
    bitrateVal: $('[data-testid="setting-bitrate-val"]'),
    btnApplyStream: $('[data-testid="btn-apply-stream"]'),
    btnDrawerIdr: $('[data-testid="btn-drawer-idr"]'),
    btnResetZoom: $('[data-testid="btn-reset-zoom"]'),
    hotkeyGrid: $('[data-testid="harmony-hotkey-grid"]'),
    btnHotkeyPointerCapture: $('[data-testid="hotkey-pointer-capture"]'),
    btnHotkeyReleaseAll: $('[data-testid="hotkey-release-all"]'),
    clipText: $('[data-testid="drawer-clipboard-text"]'),
    clipMsg: $('[data-testid="drawer-clipboard-msg"]'),
    btnClipPull: $('[data-testid="btn-clip-pull"]'),
    btnClipPush: $('[data-testid="btn-clip-push"]'),
    fileInput: $('[data-testid="file-upload-input"]'),
    btnUploadPick: $('[data-testid="btn-upload-pick"]'),
    uploadStatus: $('[data-testid="upload-status-text"]'),
    uploadProgressWrap: $('[data-testid="upload-progress-wrap"]'),
    uploadProgressBar: $('[data-testid="upload-progress-bar"]'),
    btnOpenOnboarding: $('[data-testid="btn-open-onboarding"]'),
    btnDrawerCopyDiag: $('[data-testid="btn-drawer-copy-diag"]'),
    btnDisconnect: $('[data-testid="btn-disconnect"]'),
    wakeLockStatus: $('[data-testid="wakelock-status"]'),
    ripple: $('[data-testid="touch-ripple"]'),
    toast: $('[data-testid="harmony-toast"]'),
  };

  let dockCollapsed = false;
  let dockHovered = false;
  let dockHideTimer = null;
  let hudVisible = false;
  let hudUserClosed = false;
  let drawerOpen = false;
  let drawerCloseTimer = null;
  let toastTimer = null;
  let rippleTimer = null;
  let wakeLockSentinel = null;
  let bannerActionBtn = null;
  let bannerActionHandler = null;
  let lastDiagRenderMs = -Infinity;
  let lastDiagTier = null;
  let seenFirstRenderedFrame = false;
  let pendingDiagArgs = null;
  let diagThrottleTimer = null;
  let diagRenderCount = 0;

  function showToast(msg, durationMs = 2600) {
    if (!el.toast) return;
    el.toast.textContent = String(msg || '');
    el.toast.hidden = !msg;
    if (toastTimer) clearTimeout(toastTimer);
    if (msg) {
      toastTimer = setTimeout(() => {
        if (el.toast) el.toast.hidden = true;
      }, durationMs);
      toastTimer.unref?.();
    }
  }

  function showRipple({ clientX, clientY }) {
    if (!el.ripple) return;
    el.ripple.style.left = `${clientX}px`;
    el.ripple.style.top = `${clientY}px`;
    el.ripple.hidden = false;
    if (rippleTimer) clearTimeout(rippleTimer);
    rippleTimer = setTimeout(() => {
      if (el.ripple) el.ripple.hidden = true;
    }, 360);
    rippleTimer.unref?.();
  }

  function setDockCollapsed(collapsed) {
    dockCollapsed = Boolean(collapsed);
    if (el.dock) el.dock.dataset.collapsed = String(dockCollapsed);
    if (el.dockReveal) el.dockReveal.hidden = !dockCollapsed || !isAuthenticated();
  }

  function scheduleDockAutoHide(delayMs = 3600) {
    if (dockHideTimer) {
      clearTimeout(dockHideTimer);
      dockHideTimer = null;
    }
    if (!isAuthenticated() || dockHovered || drawerOpen) return;
    dockHideTimer = setTimeout(() => {
      dockHideTimer = null;
      if (isAuthenticated() && !dockHovered && !drawerOpen) {
        setDockCollapsed(true);
      }
    }, delayMs);
    dockHideTimer.unref?.();
  }

  function expandDock(autoHideMs = 4000) {
    setDockCollapsed(false);
    scheduleDockAutoHide(autoHideMs);
  }

  function setHudVisible(visible, { byUser = false } = {}) {
    hudVisible = Boolean(visible);
    if (byUser) hudUserClosed = !hudVisible;
    if (el.diagHud) el.diagHud.hidden = !hudVisible;
    el.btnHudToggle?.classList.toggle('is-active', hudVisible);
  }

  function setDrawerOpen(open) {
    drawerOpen = Boolean(open);
    if (drawerCloseTimer) {
      clearTimeout(drawerCloseTimer);
      drawerCloseTimer = null;
    }
    if (drawerOpen) {
      if (dockHideTimer) {
        clearTimeout(dockHideTimer);
        dockHideTimer = null;
      }
      if (el.drawerBackdrop) el.drawerBackdrop.hidden = false;
      if (el.drawer) {
        el.drawer.hidden = false;
        el.drawer.setAttribute('aria-hidden', 'false');
        el.drawer.classList.add('is-open');
      }
    } else {
      if (el.drawerBackdrop) el.drawerBackdrop.hidden = true;
      if (el.drawer) {
        el.drawer.classList.remove('is-open');
        el.drawer.setAttribute('aria-hidden', 'true');
        drawerCloseTimer = setTimeout(() => {
          if (!drawerOpen && el.drawer) el.drawer.hidden = true;
        }, 200);
        drawerCloseTimer.unref?.();
      }
      if (isAuthenticated()) scheduleDockAutoHide(2400);
    }
    onDrawerStateChange(drawerOpen);
  }

  function showStatusBanner(text, tone = 'info', { actionLabel = '', onAction = null } = {}) {
    if (!el.statusBanner || !el.statusBannerText) return;
    el.statusBanner.dataset.tone = tone;
    el.statusBannerText.textContent = String(text || '');
    bannerActionHandler = typeof onAction === 'function' ? onAction : null;
    if (actionLabel && bannerActionHandler && doc) {
      if (!bannerActionBtn) {
        bannerActionBtn = doc.createElement('button');
        bannerActionBtn.type = 'button';
        bannerActionBtn.className = 'hm-btn hm-btn-sm hm-btn-accent';
        bannerActionBtn.dataset.testid = 'btn-banner-action';
        bannerActionBtn.addEventListener('click', () => bannerActionHandler?.());
        if (el.btnBannerDismiss && el.statusBanner.contains(el.btnBannerDismiss)) {
          el.statusBanner.insertBefore(bannerActionBtn, el.btnBannerDismiss);
        } else {
          el.statusBanner.appendChild(bannerActionBtn);
        }
      }
      bannerActionBtn.textContent = String(actionLabel);
      bannerActionBtn.hidden = false;
    } else if (bannerActionBtn) {
      bannerActionBtn.hidden = true;
    }
    el.statusBanner.hidden = !text;
  }

  function hideStatusBanner() {
    if (el.statusBanner) el.statusBanner.hidden = true;
    if (bannerActionBtn) bannerActionBtn.hidden = true;
    bannerActionHandler = null;
  }

  function renderDiagnosticsNow(diag, hudSnap) {
    diagRenderCount += 1;
    lastDiagRenderMs = nowFn();
    const tier = Number(diag?.tier || 1);
    lastDiagTier = tier;
    if (Number(diag?.framesRendered || 0) > 0) {
      seenFirstRenderedFrame = true;
    }
    const badge = TIER_BADGE_TEXT[tier] || `T${tier}`;
    for (const node of [el.dockTierBadge, el.hudTierBadge]) {
      if (node) {
        node.textContent = badge;
        node.dataset.tier = String(tier);
      }
    }

    const fps = Number(hudSnap?.fps || 0);
    const e2eMs = Number.isFinite(hudSnap?.e2eMs) ? Math.round(hudSnap.e2eMs) : null;
    const rttMs = Number.isFinite(hudSnap?.rttMs) ? Math.round(hudSnap.rttMs) : null;
    const latencyStr = e2eMs !== null ? `${e2eMs}ms` : rttMs !== null ? `RTT ${rttMs}ms` : '-- ms';
    const codecText = String(diag?.codec || hudSnap?.codec || 'h264').toUpperCase();
    const resText =
      diag?.width && diag?.height
        ? `${diag.width}x${diag.height}`
        : hudSnap?.width && hudSnap?.height
          ? `${hudSnap.width}x${hudSnap.height}`
          : '--';

    if (el.dockStats) {
      el.dockStats.textContent = `${codecText} · ${fps.toFixed(0)} fps · ${latencyStr}`;
    }
    if (el.hudTierLabel) {
      el.hudTierLabel.textContent = diag?.tierLabel || `Tier ${tier}`;
    }
    if (el.hudFpsLatency) {
      el.hudFpsLatency.textContent = `${fps.toFixed(1)} fps · ${latencyStr}`;
    }
    if (el.hudCodecRes) {
      el.hudCodecRes.textContent = `${codecText}${diag?.codecString ? ` (${diag.codecString})` : ''} · ${resText}`;
    }
    if (el.hudFrameCounts) {
      el.hudFrameCounts.textContent = `${diag?.framesReceived || 0} / ${diag?.framesDecoded || 0} / ${diag?.framesRendered || 0}`;
    }
    if (el.hudErrorCounts) {
      const q = tier === 3 ? diag?.mseQueueSize || 0 : diag?.decodeQueueSize || 0;
      const drops = (diag?.framesDroppedWaitIdr || 0) + (diag?.framesDroppedQueue || 0);
      el.hudErrorCounts.textContent = `Q${q} · D${drops} · E${diag?.decodeErrors || 0}`;
    }
    if (el.hudLastError) {
      const msg = diag?.lastError || diag?.lastDemotionReason || '';
      el.hudLastError.hidden = !msg;
      el.hudLastError.textContent = msg ? `诊断信息：${msg}` : '';
    }
    if (el.drawerSummary) {
      el.drawerSummary.textContent = isAuthenticated()
        ? `WSS · ${badge} · ${resText} · ${fps.toFixed(0)}fps · ${latencyStr}`
        : '未连接到主机';
    }

    // Auto-surface diagnostic HUD on Tier 4 or zero-render stall unless explicitly dismissed
    if (!hudUserClosed && isAuthenticated() && (tier === 4 || (diag?.framesReceived >= 20 && diag?.framesRendered === 0))) {
      setHudVisible(true);
    }
  }

  function updateDiagnostics(diag, hudSnap, { force = false } = {}) {
    const now = nowFn();
    const tier = Number(diag?.tier || 1);
    const isFirstFrame = !seenFirstRenderedFrame && Number(diag?.framesRendered || 0) > 0;
    const tierChanged = lastDiagTier !== null && tier !== lastDiagTier;
    const interval = Math.max(0, Number(diagThrottleMs) || 0);
    const elapsed = now - lastDiagRenderMs;

    if (force || isFirstFrame || tierChanged || elapsed >= interval) {
      if (diagThrottleTimer) {
        clearTimeout(diagThrottleTimer);
        diagThrottleTimer = null;
      }
      pendingDiagArgs = null;
      renderDiagnosticsNow(diag, hudSnap);
      return true;
    }

    pendingDiagArgs = { diag, hudSnap };
    if (!diagThrottleTimer) {
      const waitMs = Math.max(1, Math.ceil(interval - elapsed));
      diagThrottleTimer = setTimeout(() => {
        diagThrottleTimer = null;
        if (pendingDiagArgs) {
          const next = pendingDiagArgs;
          pendingDiagArgs = null;
          renderDiagnosticsNow(next.diag, next.hudSnap);
        }
      }, waitMs);
      diagThrottleTimer.unref?.();
    }
    return false;
  }

  function syncDisplays(displays, activeDisplayId) {
    if (!el.displaySelect) return;
    el.displaySelect.innerHTML = '';
    for (const d of displays || []) {
      const opt = doc.createElement('option');
      opt.value = d.id;
      opt.textContent = `${d.name || d.id} (${d.rect?.width || 0}x${d.rect?.height || 0}@${d.hz || 60}Hz)`;
      if (d.id === activeDisplayId) opt.selected = true;
      el.displaySelect.appendChild(opt);
    }
  }

  function syncPresetModel(preset) {
    if (!preset || typeof preset !== 'object') return;
    if (el.presetSelect && ['smooth', 'balanced', 'ultra', 'max'].includes(preset.id)) {
      el.presetSelect.value = preset.id;
    }
    if (el.codecSelect && preset.codec) {
      const isHevc = String(preset.codec).toLowerCase().includes('hevc') || String(preset.codec).includes('265');
      el.codecSelect.value = isHevc ? 'hevc' : 'h264';
    }
    if (el.fpsSelect && [30, 60, 90, 120].includes(Number(preset.fps))) {
      el.fpsSelect.value = String(preset.fps);
    }
    if (el.bitrateRange && Number.isFinite(Number(preset.bitrateKbps))) {
      const mbps = Math.max(4, Math.min(60, Math.round(Number(preset.bitrateKbps) / 1000)));
      el.bitrateRange.value = String(mbps);
      if (el.bitrateVal) el.bitrateVal.textContent = `${mbps} Mbps`;
    }
  }

  function readStreamSettings() {
    const bitrateMbps = Number(el.bitrateRange?.value || 12);
    return {
      presetId: String(el.presetSelect?.value || 'balanced'),
      codec: String(el.codecSelect?.value || 'h264'),
      fps: Number(el.fpsSelect?.value || 60),
      bitrateKbps: Math.max(4000, Math.min(60000, bitrateMbps * 1000)),
    };
  }

  function setImeModeUi(mode) {
    const isLocalIme = mode === 'ime';
    if (el.btnImeMode) {
      el.btnImeMode.textContent = isLocalIme ? '本地输入法' : '直通键鼠';
      el.btnImeMode.classList.toggle('is-active', isLocalIme);
    }
  }

  function setCompositionUi({ active, text }) {
    if (!el.imeComposingPill) return;
    el.imeComposingPill.hidden = !active || !text;
    el.imeComposingPill.textContent = text ? `输入中：${text}` : '';
  }

  function setPointerLockUi(locked) {
    if (el.btnPointerLock) {
      el.btnPointerLock.textContent = locked ? '指针已锁定' : '锁定指针';
      el.btnPointerLock.classList.toggle('is-active', Boolean(locked));
    }
  }

  function setAudioUi(audioStats) {
    if (!el.btnAudio || !audioStats) return;
    const active = !audioStats.muted && audioStats.state === 'running';
    el.btnAudio.textContent = audioStats.muted ? '已静音' : active ? '声音开' : '启用声音';
    el.btnAudio.classList.toggle('is-active', active);
  }

  function setClipboardUi(text, statusMsg = '') {
    if (el.clipText && text !== undefined) el.clipText.value = String(text);
    if (el.clipMsg && statusMsg) el.clipMsg.textContent = String(statusMsg);
  }

  function setUploadUi({ status = '', percent = null } = {}) {
    if (el.uploadStatus && status) el.uploadStatus.textContent = status;
    if (el.uploadProgressWrap && el.uploadProgressBar) {
      if (percent === null || percent === undefined) {
        el.uploadProgressWrap.hidden = true;
      } else {
        el.uploadProgressWrap.hidden = false;
        el.uploadProgressBar.style.width = `${Math.max(0, Math.min(100, Number(percent)))}%`;
      }
    }
  }

  async function acquireWakeLock() {
    if (!nav?.wakeLock || typeof nav.wakeLock.request !== 'function') {
      if (el.wakeLockStatus) el.wakeLockStatus.textContent = '屏幕常亮：当前浏览器不支持 WakeLock';
      return false;
    }
    try {
      wakeLockSentinel = await nav.wakeLock.request('screen');
      if (el.wakeLockStatus) el.wakeLockStatus.textContent = '屏幕常亮：已开启 (WakeLock)';
      wakeLockSentinel.addEventListener?.('release', () => {
        wakeLockSentinel = null;
        if (el.wakeLockStatus) el.wakeLockStatus.textContent = '屏幕常亮：已释放';
      });
      return true;
    } catch {
      if (el.wakeLockStatus) el.wakeLockStatus.textContent = '屏幕常亮：待激活';
      return false;
    }
  }

  async function releaseWakeLock() {
    if (!wakeLockSentinel) return;
    try {
      await wakeLockSentinel.release();
    } catch {
      // ignore
    } finally {
      wakeLockSentinel = null;
      if (el.wakeLockStatus) el.wakeLockStatus.textContent = '屏幕常亮：已释放';
    }
  }

  async function lockLandscapeBestEffort() {
    try {
      if (typeof win?.screen?.orientation?.lock === 'function') {
        await win.screen.orientation.lock('landscape');
        return true;
      }
    } catch {
      // Best-effort only
    }
    return false;
  }

  async function toggleFullscreen() {
    try {
      if (doc?.fullscreenElement) {
        await doc.exitFullscreen();
      } else if (doc?.documentElement?.requestFullscreen) {
        await doc.documentElement.requestFullscreen();
        await lockLandscapeBestEffort();
      }
    } catch {
      showToast('全屏切换受限，建议将网页添加到桌面以全屏运行');
    }
  }

  function syncFullscreenButton() {
    const fs = Boolean(doc?.fullscreenElement);
    if (el.btnFullscreen) {
      el.btnFullscreen.textContent = fs ? '退出全屏' : '全屏';
      el.btnFullscreen.classList.toggle('is-active', fs);
    }
  }

  // Event wiring
  el.dockHotzone?.addEventListener('mouseenter', () => expandDock(4000));
  el.dockReveal?.addEventListener('click', () => expandDock(4500));
  el.dock?.addEventListener('mouseenter', () => {
    dockHovered = true;
    if (dockHideTimer) {
      clearTimeout(dockHideTimer);
      dockHideTimer = null;
    }
  });
  el.dock?.addEventListener('mouseleave', () => {
    dockHovered = false;
    scheduleDockAutoHide(2200);
  });

  el.btnImeMode?.addEventListener('click', () => onToggleImeMode());
  el.btnPointerLock?.addEventListener('click', () => onTogglePointerLock());
  el.btnAudio?.addEventListener('click', () => onToggleAudio());
  el.btnHudToggle?.addEventListener('click', () => setHudVisible(!hudVisible, { byUser: true }));
  el.btnHudClose?.addEventListener('click', () => setHudVisible(false, { byUser: true }));
  el.btnFullscreen?.addEventListener('click', () => toggleFullscreen());
  el.btnDrawerToggle?.addEventListener('click', () => setDrawerOpen(!drawerOpen));
  el.btnDrawerClose?.addEventListener('click', () => setDrawerOpen(false));
  el.drawerBackdrop?.addEventListener('click', () => setDrawerOpen(false));
  el.btnBannerDismiss?.addEventListener('click', () => hideStatusBanner());

  el.btnHudIdr?.addEventListener('click', () => onRequestIdr());
  el.btnDrawerIdr?.addEventListener('click', () => onRequestIdr());
  el.btnHudReset?.addEventListener('click', () => {
    if (el.hudTierSelect) el.hudTierSelect.value = 'auto';
    onResetDecoder();
  });
  el.hudTierSelect?.addEventListener('change', () => {
    const val = el.hudTierSelect.value;
    onForceTier(val === 'auto' ? 'auto' : Number(val));
  });
  el.btnCopyDiag?.addEventListener('click', () => onCopyDiagnostics());
  el.btnDrawerCopyDiag?.addEventListener('click', () => onCopyDiagnostics());

  el.displaySelect?.addEventListener('change', () => onSelectDisplay(el.displaySelect.value));
  el.bitrateRange?.addEventListener('input', () => {
    if (el.bitrateVal) el.bitrateVal.textContent = `${el.bitrateRange.value} Mbps`;
  });
  el.btnApplyStream?.addEventListener('click', () => onApplyStreamSettings(readStreamSettings()));
  el.btnResetZoom?.addEventListener('click', () => onResetZoom());

  el.hotkeyGrid?.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('button[data-hotkey]');
    if (!btn) return;
    const item = HARMONY_QUICK_HOTKEYS[btn.dataset.hotkey];
    if (item) onSendQuickHotkey(item);
  });
  el.btnHotkeyPointerCapture?.addEventListener('click', () => {
    setDrawerOpen(false);
    onTogglePointerLock();
  });
  el.btnHotkeyReleaseAll?.addEventListener('click', () => onReleaseAllKeys());

  el.btnClipPull?.addEventListener('click', () => onClipboardPull());
  el.btnClipPush?.addEventListener('click', () => onClipboardPush(el.clipText?.value || ''));

  el.btnUploadPick?.addEventListener('click', () => el.fileInput?.click());
  el.fileInput?.addEventListener('change', () => {
    const f = el.fileInput.files?.[0];
    if (f) onUploadFile(f);
    el.fileInput.value = '';
  });

  el.btnOpenOnboarding?.addEventListener('click', () => {
    setDrawerOpen(false);
    onOpenOnboarding();
  });
  el.btnDisconnect?.addEventListener('click', () => onDisconnect());

  const onFsChange = () => syncFullscreenButton();
  const onVisChange = () => {
    if (doc && !doc.hidden && isAuthenticated() && !wakeLockSentinel) {
      acquireWakeLock().catch(() => {});
    }
  };
  doc?.addEventListener('fullscreenchange', onFsChange);
  doc?.addEventListener('visibilitychange', onVisChange);

  return {
    showToast,
    showRipple,
    setDockCollapsed,
    scheduleDockAutoHide,
    expandDock,
    setHudVisible,
    setDrawerOpen,
    showStatusBanner,
    hideStatusBanner,
    updateDiagnostics,
    syncDisplays,
    syncPresetModel,
    readStreamSettings,
    setImeModeUi,
    setCompositionUi,
    setPointerLockUi,
    setAudioUi,
    setClipboardUi,
    setUploadUi,
    acquireWakeLock,
    releaseWakeLock,
    lockLandscapeBestEffort,
    toggleFullscreen,
    isDrawerOpen: () => drawerOpen,
    isHudVisible: () => hudVisible,
    isDockCollapsed: () => dockCollapsed,
    getDiagRenderCount: () => diagRenderCount,
    setTierSelectValue: (val) => {
      if (el.hudTierSelect) el.hudTierSelect.value = String(val);
    },
    destroy: () => {
      if (dockHideTimer) clearTimeout(dockHideTimer);
      if (drawerCloseTimer) clearTimeout(drawerCloseTimer);
      if (toastTimer) clearTimeout(toastTimer);
      if (rippleTimer) clearTimeout(rippleTimer);
      if (diagThrottleTimer) clearTimeout(diagThrottleTimer);
      pendingDiagArgs = null;
      releaseWakeLock().catch(() => {});
      doc?.removeEventListener('fullscreenchange', onFsChange);
      doc?.removeEventListener('visibilitychange', onVisChange);
    },
  };
}
