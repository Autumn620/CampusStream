// Same-origin HarmonyOS pairing, per-hostId trusted token storage,
// 30s pair_pending countdown, disconnect reason banner, and /ca.crt onboarding.

export const TRUSTED_DEVICES_STORAGE_KEY = 'campusstream.harmony.trustedDevices.v1';

export const DEFAULT_HARMONY_CA_STEPS = Object.freeze([
  '在 HarmonyOS 5/6 平板「华为浏览器」点击「一键下载 /ca.crt」（导入用户 CA 证书前须先设置平板锁屏密码/PIN）。',
  '打开平板「设置 -> 安全与隐私 -> 更多安全设置 -> 加密和凭据 -> 安装证书 -> CA 证书」，如弹出风险提示请点击「仍然安装」。',
  '选中刚下载的 campusstream-root-ca.crt 并确认信任（此证书仅限校园局域网私有网段使用，有效期 365 天）。',
  '安装完成后彻底重启华为浏览器，再次访问 /harmony/，确认地址栏显示安全锁即可启用 WebCodecs 硬解与全屏 PWA。',
]);

const DISCONNECT_REASON_MAP = Object.freeze({
  HOST_STOPPED: {
    title: '被控电脑已停止共享',
    desc: '主机服务已关闭或退出，请在电脑端重新启动共享后再连接。',
  },
  KICKED_BY_HOST: {
    title: '已被电脑端断开连接',
    desc: '电脑端主动结束了本次远程会话，如需继续请重新发起连接。',
  },
  DEVICE_REVOKED: {
    title: '受信任设备已被撤销',
    desc: '电脑端已撤销本平板的自动信任凭据，本地凭据已自动清除，请输入最新 6 位配对码重新配对。',
  },
  ERR_DEVICE_REVOKED: {
    title: '受信任设备已被撤销',
    desc: '电脑端已撤销本平板的自动信任凭据，本地凭据已自动清除，请输入最新 6 位配对码重新配对。',
  },
  ERR_INVALID_DEVICE_TOKEN: {
    title: '受信任凭据已失效',
    desc: '本地保存的设备令牌无效或已过期，已自动清理，请输入最新 6 位配对码重新连接。',
  },
  AUTH_LOCKED: {
    title: '认证已临时锁定',
    desc: '连续验证失败次数过多，请稍候片刻再重试。',
  },
  ERR_AUTH_LOCKED: {
    title: '认证已临时锁定',
    desc: '连续验证失败次数过多，请稍候片刻再重试。',
  },
  HOST_SLEEP: {
    title: '被控电脑进入睡眠',
    desc: '电脑系统已进入休眠/睡眠状态，唤醒电脑后可一键重连。',
  },
  UDP_BLOCKED: {
    title: '校园网拦截 UDP 通道',
    desc: '当前网络阻断了 UDP 媒体端口，平板浏览器将继续使用 WSS 加密通道传输。',
  },
  ERR_PAIR_REJECTED: {
    title: '配对请求被拒绝',
    desc: '被控电脑拒绝了本次配对授权，请确认后重试。',
  },
  ERR_PAIR_TIMEOUT: {
    title: '等待电脑端确认超时',
    desc: '30 秒内未收到被控电脑的「允许」确认，请重新点击连接并在电脑端确认。',
  },
  ERR_AUTH_TIMEOUT: {
    title: '连接认证超时',
    desc: '与同源主机建立认证超时，请检查校园网连接后重试。',
  },
});

export function isTokenRevocationError(codeOrReason) {
  const s = String(codeOrReason || '').trim().toUpperCase();
  return (
    s === 'DEVICE_REVOKED' ||
    s === 'ERR_DEVICE_REVOKED' ||
    s === 'ERR_INVALID_DEVICE_TOKEN' ||
    s === 'ERR_TOKEN_REVOKED'
  );
}

export function formatDisconnectReason(reason, fallbackMsg = '') {
  const key = String(reason || '').trim().toUpperCase();
  if (DISCONNECT_REASON_MAP[key]) {
    return { code: key, ...DISCONNECT_REASON_MAP[key] };
  }
  const desc = fallbackMsg || (key ? `断开原因：${key}` : '与远程主机的连接已中断，请点击重连。');
  return { code: key || 'DISCONNECTED', title: '远程连接已断开', desc };
}

export function buildSameOriginWsUrl(loc = typeof window !== 'undefined' ? window.location : null) {
  if (!loc || !loc.host) {
    throw new Error('缺少同源主机地址');
  }
  const proto = loc.protocol === 'http:' ? 'ws:' : 'wss:';
  return `${proto}//${loc.host}/ws`;
}

/**
 * Attempts pairCode auth first and falls back to legacy fixed PIN ONLY on
 * ERR_INVALID_PAIR_CODE. If the PIN retry fails with ERR_FIXED_PIN_DISABLED,
 * rethrows the original ERR_INVALID_PAIR_CODE so lockout strikes aren't doubled
 * and the real error is never masked.
 */
export async function connectWithCodeFallback(code, connectFn) {
  try {
    return await connectFn({ pairCode: code });
  } catch (origErr) {
    const errCode = String(origErr?.code || '');
    if (errCode !== 'ERR_INVALID_PAIR_CODE') {
      throw origErr;
    }
    try {
      return await connectFn({ pin: code });
    } catch (pinErr) {
      if (String(pinErr?.code || '') === 'ERR_FIXED_PIN_DISABLED') {
        throw origErr;
      }
      throw pinErr;
    }
  }
}

export function evaluateCaTrustWarning({ isSecureContext = true, swRejected = false } = {}) {
  if (!isSecureContext) {
    return '当前页面非受信任 HTTPS 安全上下文，WebCodecs 硬解与全屏 PWA 受限，请先下载并安装 /ca.crt 根证书。';
  }
  if (swRejected) {
    return '浏览器未信任当前局域网证书（Service Worker 注册失败），请先安装 /ca.crt 根证书并重启华为浏览器。';
  }
  return '';
}

function getStorage(explicitStorage) {
  if (explicitStorage) return explicitStorage;
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadTrustedDeviceMap(storage = null) {
  const st = getStorage(storage);
  if (!st) return {};
  try {
    const parsed = JSON.parse(st.getItem(TRUSTED_DEVICES_STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function getTrustedDevice(hostId, storage = null) {
  if (!hostId) return null;
  const map = loadTrustedDeviceMap(storage);
  const entry = map[String(hostId)];
  if (!entry || typeof entry !== 'object' || !entry.deviceId || !entry.deviceToken) return null;
  return entry;
}

export function saveTrustedDevice(hostId, entry, storage = null) {
  const st = getStorage(storage);
  if (!st || !hostId || !entry?.deviceId || !entry?.deviceToken) return false;
  try {
    const map = loadTrustedDeviceMap(st);
    map[String(hostId)] = {
      deviceId: String(entry.deviceId),
      deviceToken: String(entry.deviceToken),
      hostName: String(entry.hostName || ''),
      updatedAt: Date.now(),
    };
    st.setItem(TRUSTED_DEVICES_STORAGE_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function clearTrustedDevice(hostId, storage = null) {
  const st = getStorage(storage);
  if (!st || !hostId) return false;
  try {
    const map = loadTrustedDeviceMap(st);
    if (!Object.prototype.hasOwnProperty.call(map, String(hostId))) return false;
    delete map[String(hostId)];
    st.setItem(TRUSTED_DEVICES_STORAGE_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function createHarmonyPairingController({
  doc = typeof document !== 'undefined' ? document : null,
  storage = null,
  parsePairingInput,
  isPairingBundleExpired = () => false,
  onConnectRequest = async () => {},
  onTrustedReconnect = async () => {},
  onCancelPending = () => {},
  onFirstGesture = () => {},
} = {}) {
  const $ = (sel) => (doc ? doc.querySelector(sel) : null);

  const el = {
    overlay: $('[data-testid="harmony-pairing-overlay"]'),
    hostSummary: $('[data-testid="pairing-host-summary"]'),
    form: $('[data-testid="pairing-form"]'),
    input: $('[data-testid="pairing-input"]'),
    btnConnect: $('[data-testid="btn-pair-connect"]'),
    btnTrusted: $('[data-testid="btn-trusted-reconnect"]'),
    btnOnboarding: $('[data-testid="btn-pairing-onboarding"]'),
    trustedRow: $('[data-testid="trusted-device-row"]'),
    trustedLabel: $('[data-testid="trusted-device-label"]'),
    btnClearTrusted: $('[data-testid="btn-clear-trusted"]'),
    err: $('[data-testid="pairing-err"]'),
    disconnectCard: $('[data-testid="pairing-disconnect-banner"]'),
    disconnectTitle: $('[data-testid="pairing-disconnect-title"]'),
    disconnectDesc: $('[data-testid="pairing-disconnect-desc"]'),
    pendingCard: $('[data-testid="pair-pending-card"]'),
    pendingTimer: $('[data-testid="pair-pending-countdown"]'),
    pendingMsg: $('[data-testid="pair-pending-message"]'),
    btnCancelPending: $('[data-testid="btn-cancel-pending"]'),
    caFp: $('[data-testid="ca-fingerprint"]'),
    modalBackdrop: $('[data-testid="onboarding-backdrop"]'),
    modal: $('[data-testid="onboarding-modal"]'),
    btnModalClose: $('[data-testid="btn-onboarding-close"]'),
    modalCaFp: $('[data-testid="modal-ca-fingerprint"]'),
    modalCaSteps: $('[data-testid="onboarding-ca-steps"]'),
  };

  let hostMeta = {
    hostId: 'same-origin-default',
    hostName: '校园网主机',
    httpsPort: '',
    certSha256: '',
    caSteps: [...DEFAULT_HARMONY_CA_STEPS],
  };
  let pendingTimerId = null;
  let pendingDeadlineMs = 0;
  let onboardingOpen = false;

  function renderCaSteps(steps, sha256) {
    const fpText = sha256 ? `SHA-256：${sha256}` : 'SHA-256：--';
    if (el.caFp) el.caFp.textContent = fpText;
    if (el.modalCaFp) el.modalCaFp.textContent = `证书指纹 ${fpText}`;
    if (el.modalCaSteps) {
      el.modalCaSteps.innerHTML = '';
      const list = Array.isArray(steps) && steps.length > 0 ? steps : DEFAULT_HARMONY_CA_STEPS;
      for (const s of list) {
        const li = doc.createElement('li');
        li.textContent = String(s);
        el.modalCaSteps.appendChild(li);
      }
    }
  }

  function refreshTrustedUi() {
    const saved = getTrustedDevice(hostMeta.hostId, storage);
    const hasSaved = Boolean(saved);
    if (el.trustedRow) el.trustedRow.hidden = !hasSaved;
    if (el.btnTrusted) el.btnTrusted.hidden = !hasSaved;
    if (el.trustedLabel && hasSaved) {
      const name = saved.hostName || hostMeta.hostName || '当前主机';
      el.trustedLabel.textContent = `已保存「${name}」受信任凭据，可一键免码重连`;
    }
    return saved;
  }

  function setError(msg) {
    if (!el.err) return;
    if (!msg) {
      el.err.hidden = true;
      el.err.textContent = '';
    } else {
      el.err.hidden = false;
      el.err.textContent = String(msg);
    }
  }

  function showDisconnectReason(reason, fallbackMsg = '') {
    const info = formatDisconnectReason(reason, fallbackMsg);
    if (el.disconnectTitle) el.disconnectTitle.textContent = info.title;
    if (el.disconnectDesc) el.disconnectDesc.textContent = info.desc;
    if (el.disconnectCard) el.disconnectCard.hidden = false;
    return info;
  }

  function showCaWarning(message) {
    if (!message) return;
    if (el.disconnectTitle) el.disconnectTitle.textContent = '需安装并信任 /ca.crt 根证书';
    if (el.disconnectDesc) el.disconnectDesc.textContent = String(message);
    if (el.disconnectCard) el.disconnectCard.hidden = false;
  }

  function hideDisconnectReason() {
    if (el.disconnectCard) el.disconnectCard.hidden = true;
  }

  function hidePairPending() {
    if (pendingTimerId) {
      clearInterval(pendingTimerId);
      pendingTimerId = null;
    }
    pendingDeadlineMs = 0;
    if (el.pendingCard) el.pendingCard.hidden = true;
  }

  function showPairPending({ timeoutMs = 30000, message = '' } = {}) {
    hidePairPending();
    const totalMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 30000;
    pendingDeadlineMs = Date.now() + totalMs;
    if (el.pendingMsg) {
      el.pendingMsg.textContent =
        message || '请在被控电脑弹出的授权窗口中点击「允许」以建立受信任连接。';
    }
    const updateTick = () => {
      const remSec = Math.max(0, Math.ceil((pendingDeadlineMs - Date.now()) / 1000));
      if (el.pendingTimer) el.pendingTimer.textContent = `${remSec}s`;
      if (remSec <= 0 && pendingTimerId) {
        clearInterval(pendingTimerId);
        pendingTimerId = null;
      }
    };
    updateTick();
    if (el.pendingCard) el.pendingCard.hidden = false;
    pendingTimerId = setInterval(updateTick, 500);
    pendingTimerId.unref?.();
  }

  function setVisible(visible) {
    if (el.overlay) el.overlay.hidden = !visible;
    if (!visible) {
      hidePairPending();
    }
  }

  function openOnboarding() {
    onboardingOpen = true;
    if (el.modalBackdrop) el.modalBackdrop.hidden = false;
    if (el.modal) el.modal.hidden = false;
  }

  function closeOnboarding() {
    onboardingOpen = false;
    if (el.modalBackdrop) el.modalBackdrop.hidden = true;
    if (el.modal) el.modal.hidden = true;
  }

  function setHostId(nextHostId, nextHostName = '') {
    if (nextHostId) hostMeta.hostId = String(nextHostId);
    if (nextHostName) hostMeta.hostName = String(nextHostName);
    refreshTrustedUi();
  }

  async function loadHostMetadata(fetchFn = typeof fetch === 'function' ? fetch : null) {
    renderCaSteps(hostMeta.caSteps, hostMeta.certSha256);
    if (!fetchFn) return hostMeta;
    try {
      const [statusRes, pairingRes] = await Promise.all([
        fetchFn('/api/status', { cache: 'no-store' }),
        fetchFn('/api/pairing', { cache: 'no-store' }),
      ]);
      const statusData = statusRes.ok ? await statusRes.json().catch(() => null) : null;
      const pairingData = pairingRes.ok ? await pairingRes.json().catch(() => null) : null;

      const resolvedHostId =
        statusData?.hostId ||
        pairingData?.hostId ||
        pairingData?.bundleV2?.hostId ||
        pairingData?.bundle?.hostId ||
        (typeof window !== 'undefined' ? window.location.host : 'same-origin-default');
      const resolvedHostName =
        statusData?.hostName ||
        pairingData?.hostName ||
        pairingData?.bundleV2?.hostName ||
        pairingData?.bundle?.hostName ||
        '校园网主机';
      const resolvedPort =
        statusData?.ports?.https ||
        pairingData?.bundleV2?.httpsPort ||
        pairingData?.endpoints?.[0]?.httpsPort ||
        (typeof window !== 'undefined' ? window.location.port : '');
      const sha256 =
        pairingData?.caTrust?.sha256 ||
        pairingData?.certSha256 ||
        statusData?.tls?.certSha256 ||
        '';
      const caSteps =
        Array.isArray(pairingData?.caTrust?.harmonyos) && pairingData.caTrust.harmonyos.length > 0
          ? pairingData.caTrust.harmonyos
          : DEFAULT_HARMONY_CA_STEPS;

      hostMeta = {
        hostId: String(resolvedHostId),
        hostName: String(resolvedHostName),
        httpsPort: String(resolvedPort || ''),
        certSha256: String(sha256),
        caSteps,
      };

      if (el.hostSummary) {
        el.hostSummary.textContent = hostMeta.httpsPort
          ? `同源主机：${hostMeta.hostName} (HTTPS:${hostMeta.httpsPort})`
          : `同源主机：${hostMeta.hostName}`;
      }
      renderCaSteps(caSteps, sha256);
      refreshTrustedUi();

      const autoCode =
        pairingData && !pairingData.redacted
          ? pairingData.bundleV2?.pairCode ||
            pairingData.pairCodeInfo?.pairCode ||
            pairingData.bundle?.pin ||
            ''
          : '';
      if (autoCode && el.input && !el.input.value) {
        el.input.value = String(autoCode);
      }
    } catch (err) {
      if (el.hostSummary) {
        el.hostSummary.textContent = '同源主机探测失败，请确认网络或证书已信任';
      }
      setError(`主机探测异常：${err?.message || String(err)}`);
    }
    return hostMeta;
  }

  function parseSubmission(rawValue) {
    const trimmed = String(rawValue || '').trim();
    if (!trimmed) {
      const saved = getTrustedDevice(hostMeta.hostId, storage);
      if (saved) {
        return { kind: 'trusted', hostId: hostMeta.hostId, ...saved };
      }
      throw new Error('请输入 6 位配对码 / PIN，或粘贴 campusrdp://v2/... 连接码');
    }
    if (typeof parsePairingInput !== 'function') {
      throw new Error('Pairing parser unavailable');
    }
    const parsed = parsePairingInput(trimmed, { rejectExpired: false });
    if (parsed.kind === 'bundle') {
      const b = parsed.bundle;
      if (b.v === 2 && isPairingBundleExpired(b)) {
        throw new Error('该 v2 连接码已过期，请在被控电脑刷新最新配对码');
      }
      return {
        kind: 'bundle',
        bundle: b,
        hostId: b.hostId || hostMeta.hostId,
        pairCode: b.v === 2 ? String(b.pairCode || b.pin || '') : '',
        pin: b.v === 1 ? String(b.pin || '') : '',
      };
    }
    return {
      kind: 'code',
      code: parsed.pin,
      hostId: hostMeta.hostId,
    };
  }

  el.form?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    onFirstGesture();
    setError('');
    hideDisconnectReason();
    try {
      const parsed = parseSubmission(el.input?.value || '');
      if (parsed.kind === 'trusted') {
        await onTrustedReconnect(parsed);
      } else {
        await onConnectRequest(parsed);
      }
    } catch (err) {
      hidePairPending();
      setError(err?.message || String(err));
    }
  });

  el.btnTrusted?.addEventListener('click', async () => {
    onFirstGesture();
    setError('');
    hideDisconnectReason();
    const saved = getTrustedDevice(hostMeta.hostId, storage);
    if (!saved) {
      refreshTrustedUi();
      setError('未找到本地受信任凭据，请输入配对码连接');
      return;
    }
    try {
      await onTrustedReconnect({ kind: 'trusted', hostId: hostMeta.hostId, ...saved });
    } catch (err) {
      hidePairPending();
      setError(err?.message || String(err));
    }
  });

  el.btnClearTrusted?.addEventListener('click', () => {
    clearTrustedDevice(hostMeta.hostId, storage);
    refreshTrustedUi();
  });

  el.btnCancelPending?.addEventListener('click', () => {
    hidePairPending();
    onCancelPending();
  });

  el.btnOnboarding?.addEventListener('click', () => openOnboarding());
  el.btnModalClose?.addEventListener('click', () => closeOnboarding());
  el.modalBackdrop?.addEventListener('click', () => closeOnboarding());

  renderCaSteps(hostMeta.caSteps, hostMeta.certSha256);

  return {
    loadHostMetadata,
    parseSubmission,
    refreshTrustedUi,
    setHostId,
    getHostMeta: () => ({ ...hostMeta }),
    getTrustedForCurrentHost: () => getTrustedDevice(hostMeta.hostId, storage),
    saveTrustedForHost: (hostId, entry) => {
      const ok = saveTrustedDevice(hostId || hostMeta.hostId, entry, storage);
      refreshTrustedUi();
      return ok;
    },
    clearTrustedForHost: (hostId) => {
      const ok = clearTrustedDevice(hostId || hostMeta.hostId, storage);
      refreshTrustedUi();
      return ok;
    },
    setError,
    showDisconnectReason,
    showCaWarning,
    hideDisconnectReason,
    showPairPending,
    hidePairPending,
    setVisible,
    isVisible: () => Boolean(el.overlay && !el.overlay.hidden),
    openOnboarding,
    closeOnboarding,
    isOnboardingOpen: () => onboardingOpen,
    destroy: () => {
      hidePairPending();
    },
  };
}
