// CampusStream HarmonyOS MatePad PWA Main Entry (STRICTLY <= 600 lines)
import { ImeBridge } from '/shared/ime_bridge.js';
import {
  isPairingBundleExpired,
  parsePairingInputBrowser,
} from '/shared/protocol_browser.js';
import { StreamClient } from '/shared/stream_client.js';
import {
  VIDEO_TIERS,
  createHarmonyVideoPipeline,
} from './harmony_video_pipeline.js';
import { createHarmonyInputController } from './harmony_input.js';
import {
  buildSameOriginWsUrl,
  connectWithCodeFallback,
  createHarmonyPairingController,
  evaluateCaTrustWarning,
  formatDisconnectReason,
  isTokenRevocationError,
} from './harmony_pairing.js';
import {
  buildDiagnosticReport,
  copyTextToClipboard,
  createHarmonyUiController,
  uploadFileWithXhr,
} from './harmony_ui.js';

const stageEl = document.getElementById('harmony-stage');
const mediaWrapEl = document.getElementById('media-transform-wrap');
const canvas = document.getElementById('remote-canvas');
const video = document.getElementById('remote-video');
const dropOverlayEl = document.getElementById('drop-overlay');
const imeTextarea = document.getElementById('harmony-ime-input');

let activeHostId = window.location.host || 'same-origin-default';
let lastAuthMode = null; // 'trusted' | 'code' | 'bundle'
let manualDisconnect = false;
let hevcDowngradeSent = false;
let firstGestureDone = false;
let lastDisconnectReason = '';

function notifyCaTrustWarning(msg) {
  if (!msg) return;
  uiCtrl?.showStatusBanner(msg, 'warn', {
    actionLabel: '查看证书向导',
    onAction: () => pairingCtrl?.openOnboarding(),
  });
  pairingCtrl?.showCaWarning(msg);
}

function resolveHarmonyClientName() {
  const ua = String(navigator.userAgent || '');
  if (/MatePad/i.test(ua)) return '华为 MatePad 浏览器';
  return '华为平板浏览器';
}

let streamClient = null;
let videoPipeline = null;
let inputCtrl = null;
let pairingCtrl = null;
let uiCtrl = null;

function createPipelineForHost(hostId) {
  videoPipeline?.destroy?.();
  videoPipeline = createHarmonyVideoPipeline({
    canvas,
    video,
    hostId: hostId || activeHostId,
    onDiag: (diag) => {
      uiCtrl?.updateDiagnostics(diag, streamClient?.getHudSnapshot());
    },
    onRendered: (ev) => {
      streamClient?.reportFrameRendered(ev);
    },
    onNeedIdr: () => {
      if (streamClient?.authenticated) {
        streamClient.requestIdr(true);
      }
    },
    onCodecUnsupported: async (codec) => {
      if (hevcDowngradeSent || !streamClient?.authenticated) return;
      if (String(codec || '').toLowerCase() === 'hevc') {
        hevcDowngradeSent = true;
        uiCtrl?.showToast('当前解码层不支持 HEVC，正在自动切换为 H.264...');
        try {
          await streamClient.setPreset({
            presetId: streamClient.activePreset?.id || 'balanced',
            codec: 'h264',
          });
        } catch (err) {
          uiCtrl?.showToast(`自动切换 H.264 失败：${err.message}`);
        }
      }
    },
    onError: (err) => {
      const diag = videoPipeline?.getDiagnostics?.();
      uiCtrl?.updateDiagnostics(diag, streamClient?.getHudSnapshot());
      if (diag?.tier === VIDEO_TIERS.DIAGNOSTIC_FALLBACK) {
        uiCtrl?.showToast(`视频解码降级：${err?.message || '已切换诊断模式'}`);
      }
    },
  });
  return videoPipeline;
}

createPipelineForHost(activeHostId);

async function activateFirstGestureOptimizations() {
  if (firstGestureDone) return;
  firstGestureDone = true;
  uiCtrl?.acquireWakeLock().catch(() => {});
  uiCtrl?.lockLandscapeBestEffort().catch(() => {});
}

async function uploadFile(file) {
  if (!file) return null;
  if (!streamClient?.authenticated) {
    uiCtrl?.showToast('请先连接远程电脑后再发送文件');
    return null;
  }
  uiCtrl?.setUploadUi({ status: `正在上传 ${file.name}...`, percent: 5 });
  try {
    const res = await uploadFileWithXhr(file, {
      url: '/api/files/upload',
      sessionToken: streamClient.sessionToken || '',
      onProgress: (pct) => {
        uiCtrl?.setUploadUi({ status: `正在上传 ${file.name} (${pct}%)`, percent: pct });
      },
    });
    const savedName = res.savedName || file.name;
    uiCtrl?.setUploadUi({ status: `已发送 ${savedName} 至电脑下载目录`, percent: 100 });
    uiCtrl?.showToast(`文件已发送：${savedName}`);
    return res;
  } catch (err) {
    uiCtrl?.setUploadUi({ status: `上传失败：${err.message}`, percent: null });
    uiCtrl?.showToast(`文件上传失败：${err.message}`, 3600);
    return null;
  }
}

async function copyDiagnostics() {
  const report = buildDiagnosticReport({
    diag: videoPipeline?.getDiagnostics?.(),
    hudSnap: streamClient?.getHudSnapshot?.(),
    hostMeta: pairingCtrl?.getHostMeta?.(),
  });
  const ok = await copyTextToClipboard(report);
  uiCtrl?.showToast(ok ? '诊断信息已复制到剪贴板' : '复制失败，请检查浏览器剪贴板权限');
  return { ok, report };
}

function handleRevocationCleanup(codeOrReason) {
  if (isTokenRevocationError(codeOrReason)) {
    pairingCtrl?.clearTrustedForHost(activeHostId);
    return true;
  }
  if (lastAuthMode === 'trusted' && String(codeOrReason || '').toUpperCase() === 'ERR_AUTH_FAILED') {
    pairingCtrl?.clearTrustedForHost(activeHostId);
    return true;
  }
  return false;
}

streamClient = new StreamClient({
  videoSink: videoPipeline,
  workletUrl: '/shared/pcm_worklet.js',
  telemetryUrl: '/api/telemetry',
  authTimeoutMs: 12000,
  onPairPending: (msg) => {
    pairingCtrl?.showPairPending({
      timeoutMs: msg?.timeoutMs || 30000,
      message: msg?.message || '',
    });
  },
  onAuthOk: (authOk) => {
    manualDisconnect = false;
    hevcDowngradeSent = false;
    lastDisconnectReason = '';
    pairingCtrl?.hidePairPending();
    pairingCtrl?.hideDisconnectReason();
    pairingCtrl?.setError('');

    if (authOk?.hostId) {
      const nextHostId = String(authOk.hostId);
      if (nextHostId !== activeHostId) {
        activeHostId = nextHostId;
        pairingCtrl?.setHostId(nextHostId, authOk.hostName || '');
      }
    }
    if (authOk?.deviceId && authOk?.deviceToken) {
      pairingCtrl?.saveTrustedForHost(authOk.hostId || activeHostId, {
        deviceId: authOk.deviceId,
        deviceToken: authOk.deviceToken,
        hostName: authOk.hostName || pairingCtrl?.getHostMeta()?.hostName || '',
      });
    }

    pairingCtrl?.setVisible(false);
    uiCtrl?.hideStatusBanner();
    uiCtrl?.syncDisplays(authOk.displays || [], authOk.activeDisplay || null);
    if (authOk.activePreset) uiCtrl?.syncPresetModel(authOk.activePreset);
    uiCtrl?.setAudioUi(streamClient.audioPlayer.getStats());
    uiCtrl?.updateDiagnostics(videoPipeline?.getDiagnostics?.(), streamClient.getHudSnapshot());
    uiCtrl?.acquireWakeLock().catch(() => {});
    uiCtrl?.scheduleDockAutoHide(4200);
    canvas?.focus?.({ preventScroll: true });
    inputCtrl?.syncKeyboardLock().catch(() => {});
  },
  onPresetChanged: (msg) => {
    if (msg?.preset) uiCtrl?.syncPresetModel(msg.preset);
  },
  onDisplayChanged: () => {
    uiCtrl?.syncDisplays(streamClient.displays, streamClient.activeDisplay);
  },
  onClipboardData: (msg) => {
    uiCtrl?.setClipboardUi(msg?.text || '', `已同步电脑剪贴板 (${msg?.byteLength ?? 0} B)`);
  },
  onStatus: (msg) => {
    const st = String(msg?.statusType || '');
    if (st === 'UDP_BLOCKED') {
      uiCtrl?.showStatusBanner(formatDisconnectReason('UDP_BLOCKED').desc, 'info');
      return;
    }
    if (st === 'SECURE_DESKTOP_ACTIVE') {
      uiCtrl?.showStatusBanner('被控电脑正在显示 UAC 安全桌面/锁屏，处理完成后自动恢复画面', 'warn');
      return;
    }
    if (st === 'SECURE_DESKTOP_CLEARED') {
      uiCtrl?.hideStatusBanner();
      streamClient.requestIdr(true);
      return;
    }
    if (st === 'DISPLAY_WAKING') {
      uiCtrl?.showStatusBanner('被控端显示器正在唤醒，请稍候或轻移鼠标...', 'info');
      return;
    }
    if (st === 'UIPI_ELEVATION_REQUIRED') {
      uiCtrl?.showStatusBanner('目标窗口为管理员权限，请在被控电脑开启「管理员模式」', 'warn');
      return;
    }
    if (st === 'CAPTURE_ERROR' || st === 'STREAM_START_ERROR') {
      uiCtrl?.showStatusBanner('画面采集正在自动恢复，请稍候...', 'warn');
    }
  },
  onFrameRendered: () => {
    uiCtrl?.updateDiagnostics(videoPipeline?.getDiagnostics?.(), streamClient.getHudSnapshot());
  },
  onHudUpdate: (snap) => {
    uiCtrl?.updateDiagnostics(videoPipeline?.getDiagnostics?.(), snap);
    uiCtrl?.setAudioUi(snap.audio);
  },
  onDisconnect: (info) => {
    const reason = info?.reason || info?.code || 'DISCONNECTED';
    lastDisconnectReason = reason;
    handleRevocationCleanup(reason);
    pairingCtrl?.hidePairPending();
    pairingCtrl?.showDisconnectReason(reason, info?.message || '');
    uiCtrl?.showStatusBanner(formatDisconnectReason(reason, info?.message || '').title, 'warn');
  },
  onError: (err) => {
    const code = err?.code || err?.reason || '';
    handleRevocationCleanup(code);
    pairingCtrl?.hidePairPending();
    if (!streamClient.authenticated) {
      const info = code ? formatDisconnectReason(code, err?.message) : null;
      pairingCtrl?.setError(info ? `${info.title}：${info.desc}` : err?.message || String(err));
    } else {
      uiCtrl?.showToast(err?.message || String(err), 3400);
    }
  },
  onClose: (ev) => {
    inputCtrl?.releaseAllKeys('disconnect');
    inputCtrl?.exitPointerLock();
    inputCtrl?.unlockKeyboard();
    uiCtrl?.releaseWakeLock().catch(() => {});
    uiCtrl?.setDrawerOpen(false);
    uiCtrl?.setDockCollapsed(false);
    pairingCtrl?.hidePairPending();

    if (manualDisconnect) {
      manualDisconnect = false;
      pairingCtrl?.setVisible(true);
      return;
    }

    const reason = lastDisconnectReason || ev?.reason || '';
    if (reason) {
      handleRevocationCleanup(reason);
      pairingCtrl?.showDisconnectReason(reason);
    } else if (ev?.code && ev.code !== 1000) {
      pairingCtrl?.showDisconnectReason('DISCONNECTED', `连接已断开 (code=${ev.code})，可重新连接。`);
    }
    pairingCtrl?.setVisible(true);
  },
});

uiCtrl = createHarmonyUiController({
  isAuthenticated: () => Boolean(streamClient?.authenticated),
  onToggleImeMode: () => {
    activateFirstGestureOptimizations();
    const next = inputCtrl.toggleImeMode();
    uiCtrl.showToast(next === 'ime' ? '已切换：鸿蒙本地输入法模式' : '已切换：磁吸键盘 Win32 直通模式');
  },
  onTogglePointerLock: async () => {
    activateFirstGestureOptimizations();
    const ok = await inputCtrl.togglePointerLock();
    if (!ok && !inputCtrl.isPointerLocked()) {
      uiCtrl.showToast('当前浏览器上下文暂不支持指针锁定，已保持绝对坐标模式');
    }
  },
  onToggleAudio: async () => {
    activateFirstGestureOptimizations();
    const wasRunning = streamClient.audioPlayer.ctx?.state === 'running';
    await streamClient.audioPlayer.unlock();
    streamClient.audioPlayer.setMuted(wasRunning ? !streamClient.audioPlayer.muted : false);
    uiCtrl.setAudioUi(streamClient.audioPlayer.getStats());
  },
  onRequestIdr: () => {
    streamClient.requestIdr(false);
    uiCtrl.showToast('已向主机请求关键帧 (IDR)');
  },
  onForceTier: (tier) => {
    const diag = videoPipeline.forceTier(tier, { persist: tier !== 'auto' });
    uiCtrl.updateDiagnostics(diag, streamClient.getHudSnapshot(), { force: true });
    uiCtrl.showToast(tier === 'auto' ? '已恢复自动 4 级解码切换' : `已手动切换至 ${diag.tierLabel}`);
  },
  onResetDecoder: () => {
    hevcDowngradeSent = false;
    videoPipeline.reset({ clearPersistedTier: true });
    uiCtrl.updateDiagnostics(videoPipeline.getDiagnostics(), streamClient.getHudSnapshot(), { force: true });
    uiCtrl.showToast('已清除解码器缓存并重置至 Tier 1');
  },
  onCopyDiagnostics: () => copyDiagnostics(),
  onSelectDisplay: async (displayId) => {
    if (!streamClient.authenticated) return;
    try {
      await streamClient.selectDisplay(displayId);
      uiCtrl.showToast('已切换远程显示器');
    } catch (err) {
      uiCtrl.showToast(`切换显示器失败：${err.message}`);
    }
  },
  onApplyStreamSettings: async (params) => {
    if (!streamClient.authenticated) {
      uiCtrl.showToast('请先连接远程电脑再调整画质');
      return;
    }
    try {
      await streamClient.setPreset(params);
      uiCtrl.showToast(`已应用 ${params.presetId} · ${params.codec.toUpperCase()} · ${params.fps}fps`);
    } catch (err) {
      uiCtrl.showToast(`画质切换失败：${err.message}`);
    }
  },
  onResetZoom: () => {
    inputCtrl.resetZoom();
    uiCtrl.showToast('已重置画面缩放');
  },
  onSendQuickHotkey: async (item) => {
    const ok = await inputCtrl.sendHotkeyCombo(item.codes);
    uiCtrl.showToast(ok ? `已发送 ${item.label}` : '未连接主机，无法发送热键');
  },
  onReleaseAllKeys: () => {
    inputCtrl.releaseAllKeys('chord_q');
    uiCtrl.showToast('已释放全部按键与鼠标状态');
  },
  onClipboardPull: async () => {
    if (!streamClient.authenticated) return;
    try {
      const res = await streamClient.getClipboard();
      uiCtrl.setClipboardUi(res.text || '', `已拉取 ${res.byteLength ?? 0} B`);
    } catch (err) {
      uiCtrl.setClipboardUi(undefined, `拉取失败：${err.message}`);
    }
  },
  onClipboardPush: async (text) => {
    if (!streamClient.authenticated) return;
    try {
      const res = await streamClient.setClipboard(text);
      uiCtrl.setClipboardUi(undefined, `已发送 ${res.byteLength ?? 0} B 至电脑`);
    } catch (err) {
      uiCtrl.setClipboardUi(undefined, `发送失败：${err.message}`);
    }
  },
  onUploadFile: (file) => uploadFile(file),
  onOpenOnboarding: () => pairingCtrl.openOnboarding(),
  onDisconnect: () => {
    manualDisconnect = true;
    inputCtrl.releaseAllKeys('disconnect');
    streamClient.disconnect();
    pairingCtrl.setVisible(true);
    uiCtrl.showToast('已主动断开远程连接');
  },
  onDrawerStateChange: (open) => {
    if (open) {
      inputCtrl?.releaseAllKeys('drawer_open');
      inputCtrl?.exitPointerLock();
    }
  },
});

inputCtrl = createHarmonyInputController({
  stageEl,
  mediaWrapEl,
  canvas,
  video,
  dropOverlayEl,
  imeTextarea,
  ImeBridgeClass: ImeBridge,
  isAuthenticated: () => Boolean(streamClient?.authenticated),
  getVideoDims: () => {
    const diag = videoPipeline?.getDiagnostics?.();
    return {
      width: diag?.width || streamClient?.metrics?.width || canvas?.width || 1920,
      height: diag?.height || streamClient?.metrics?.height || canvas?.height || 1080,
    };
  },
  getInputBlocked: () =>
    Boolean(uiCtrl?.isDrawerOpen() || pairingCtrl?.isVisible() || pairingCtrl?.isOnboardingOpen()),
  onSendMouse: (cmd) => streamClient.sendMouse(cmd),
  onSendKey: (cmd) => streamClient.sendKey(cmd),
  onToggleDrawer: () => uiCtrl.setDrawerOpen(!uiCtrl.isDrawerOpen()),
  onPointerLockChange: (locked) => {
    uiCtrl.setPointerLockUi(locked);
    uiCtrl.showToast(locked ? '已锁定相对鼠标 (Ctrl+Alt+Shift+P 退出)' : '已退出相对鼠标锁定');
  },
  onImeModeChange: (mode) => uiCtrl.setImeModeUi(mode),
  onCompositionChange: (state) => uiCtrl.setCompositionUi(state),
  onRipple: (pos) => uiCtrl.showRipple(pos),
  onFileDrop: (file) => uploadFile(file),
  onEmergencyRelease: () => {
    uiCtrl.expandDock(4000);
    uiCtrl.showToast('已释放全部按键并退出指针锁定 (Ctrl+Alt+Shift+Q)');
  },
  onUserGesture: () => activateFirstGestureOptimizations(),
});

async function connectSameOrigin(authOpts, modeLabel) {
  const wsUrl = buildSameOriginWsUrl(window.location);
  const targetHostId = authOpts.hostId || activeHostId;
  if (targetHostId !== activeHostId) {
    activeHostId = targetHostId;
    createPipelineForHost(activeHostId);
    streamClient.videoSink = videoPipeline;
  }

  lastAuthMode = modeLabel;
  lastDisconnectReason = '';
  manualDisconnect = false;

  await streamClient.connect({
    wsUrl,
    pairCode: authOpts.pairCode || '',
    pin: authOpts.pin || '',
    deviceId: authOpts.deviceId || '',
    deviceToken: authOpts.deviceToken || '',
    remember: true,
    clientType: 'harmony',
    clientName: resolveHarmonyClientName(),
    mediaTransport: 'wss',
    transportLabel: 'WSS TLS',
    authTimeoutMs: 12000,
    videoSink: videoPipeline,
  });
}

pairingCtrl = createHarmonyPairingController({
  parsePairingInput: parsePairingInputBrowser,
  isPairingBundleExpired,
  onFirstGesture: () => activateFirstGestureOptimizations(),
  onConnectRequest: async (parsed) => {
    if (parsed.kind === 'bundle') {
      await connectSameOrigin(
        {
          hostId: parsed.hostId,
          pairCode: parsed.pairCode,
          pin: parsed.pin,
        },
        'bundle'
      );
      return;
    }
    // 6-digit pairCode works for v2 pairCode; fallback to legacy PIN ONLY on ERR_INVALID_PAIR_CODE
    await connectWithCodeFallback(parsed.code, (auth) =>
      connectSameOrigin({ hostId: parsed.hostId, ...auth }, 'code')
    );
  },
  onTrustedReconnect: async (saved) => {
    await connectSameOrigin(
      {
        hostId: saved.hostId,
        deviceId: saved.deviceId,
        deviceToken: saved.deviceToken,
      },
      'trusted'
    );
  },
  onCancelPending: () => {
    manualDisconnect = true;
    streamClient.disconnect();
    uiCtrl.showToast('已取消等待配对确认');
  },
});

window.__campusHarmonyApp = {
  streamClient,
  get videoPipeline() {
    return videoPipeline;
  },
  inputController: inputCtrl,
  pairingController: pairingCtrl,
  uiController: uiCtrl,
  forceTier: (tier, opts) => {
    const diag = videoPipeline.forceTier(tier, opts);
    uiCtrl.setTierSelectValue(tier === null || tier === 'auto' || tier === 0 ? 'auto' : diag.tier);
    uiCtrl.updateDiagnostics(diag, streamClient.getHudSnapshot(), { force: true });
    return diag;
  },
  resetDecoder: () => {
    hevcDowngradeSent = false;
    videoPipeline.reset({ clearPersistedTier: true });
    uiCtrl.setTierSelectValue('auto');
    uiCtrl.updateDiagnostics(videoPipeline.getDiagnostics(), streamClient.getHudSnapshot(), { force: true });
    return videoPipeline.getDiagnostics();
  },
  uploadFile,
  copyDiagnostics,
  getState: () => ({
    connected: streamClient.connected,
    authenticated: streamClient.authenticated,
    hostId: activeHostId,
    imeMode: inputCtrl.getImeMode(),
    pointerLocked: inputCtrl.isPointerLocked(),
    pressedCodes: inputCtrl.getPressedCodes(),
    buttonsMask: inputCtrl.getButtonsMask(),
    drawerOpen: uiCtrl.isDrawerOpen(),
    hudVisible: uiCtrl.isHudVisible(),
    dockCollapsed: uiCtrl.isDockCollapsed(),
    pairingVisible: pairingCtrl.isVisible(),
    lastDisconnectReason,
    diagnostics: videoPipeline?.getDiagnostics?.() || null,
    metrics: streamClient.getHudSnapshot(),
  }),
};

// Check HTTPS secure context & register Harmony PWA Service Worker strictly scoped to '/harmony/'
if (!window.isSecureContext) {
  notifyCaTrustWarning(evaluateCaTrustWarning({ isSecureContext: false }));
} else if ('serviceWorker' in navigator && !navigator.webdriver) {
  navigator.serviceWorker
    .register('/harmony/sw.js', { scope: '/harmony/' })
    .catch(() => {
      notifyCaTrustWarning(evaluateCaTrustWarning({ isSecureContext: true, swRejected: true }));
    });
}

pairingCtrl.loadHostMetadata().then((meta) => {
  if (meta?.hostId && meta.hostId !== activeHostId) {
    activeHostId = meta.hostId;
    createPipelineForHost(activeHostId);
    streamClient.videoSink = videoPipeline;
  }
});
