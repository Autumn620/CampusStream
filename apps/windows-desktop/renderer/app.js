const api = window.campusDesktop;

const navItems = document.querySelectorAll('.nav-item[data-tab]');
const panels = document.querySelectorAll('.tab-panel');

const sidebarHostDot = document.getElementById('sidebar-host-dot');
const sidebarHostText = document.getElementById('sidebar-host-text');
const sidebarClientDot = document.getElementById('sidebar-client-dot');
const sidebarClientText = document.getElementById('sidebar-client-text');
const sidebarTrayHint = document.getElementById('sidebar-tray-hint');
const appVersionEl = document.getElementById('app-version');

const caUpgradeBanner = document.getElementById('ca-upgrade-banner');
const caUpgradeDesc = document.getElementById('ca-upgrade-desc');
const btnUpgradeCa = document.getElementById('btn-upgrade-ca');
const btnDismissCaBanner = document.getElementById('btn-dismiss-ca-banner');

const autostartPromptBanner = document.getElementById('autostart-prompt-banner');
const btnEnableAutostartPrompt = document.getElementById('btn-enable-autostart-prompt');
const btnDismissAutostartPrompt = document.getElementById('btn-dismiss-autostart-prompt');

const hostElevationPill = document.getElementById('host-elevation-pill');
const btnRestartAdmin = document.getElementById('btn-restart-admin');
const btnHostToggle = document.getElementById('btn-host-toggle');
const hostIdleBox = document.getElementById('host-idle-box');
const hostActiveBox = document.getElementById('host-active-box');
const hostPinEl = document.getElementById('host-pin');
const hostPinInput = document.getElementById('host-pin-input');
const hostPinErrorEl = document.getElementById('host-pin-error');
const btnSetPin = document.getElementById('btn-set-pin');
const btnRegenPin = document.getElementById('btn-regen-pin');
const hostEndpointsEl = document.getElementById('host-endpoints');
const hostUriEl = document.getElementById('host-uri');
const hostClientsBar = document.getElementById('host-clients-bar');
const hostClientsText = document.getElementById('host-clients-text');
const btnKickAllMain = document.getElementById('btn-kick-all-main');
const hostFirewallBadge = document.getElementById('host-firewall-badge');
const btnFixFirewall = document.getElementById('btn-fix-firewall');
const btnFixFirewallBanner = document.getElementById('btn-fix-firewall-banner');
const btnFixFirewallNet = document.getElementById('btn-fix-firewall-net');
const hostFirewallTip = document.getElementById('host-firewall-tip');
const hostFirewallTipText = document.getElementById('host-firewall-tip-text');
const hostQrPlaceholder = document.getElementById('host-qr-placeholder');
const hostQrImg = document.getElementById('host-qr-img');
const hostNicSel = document.getElementById('host-nic');
const hostPresetSel = document.getElementById('host-preset');
const hostAudioSel = document.getElementById('host-audio');
const hostLoopbackChk = document.getElementById('host-loopback');
const hostFpsSel = document.getElementById('host-fps');
const hostCodecSel = document.getElementById('host-codec');
const hostRcSel = document.getElementById('host-rc');
const hostGopSel = document.getElementById('host-gop');
const hostFecSel = document.getElementById('host-fec');
const hostBitrateInput = document.getElementById('host-bitrate');
const hostBitrateVal = document.getElementById('host-bitrate-val');
const hostSettingsSummary = document.getElementById('host-settings-summary');
const btnHostResetSettings = document.getElementById('btn-host-reset-settings');
const hostLogsEl = document.getElementById('host-logs');

const hostDisplaySummary = document.getElementById('host-display-summary');
const hostHzWarning = document.getElementById('host-hz-warning');
const hostDisplayHzSelect = document.getElementById('host-display-hz-select');
const btnApplyDisplayHz = document.getElementById('btn-apply-display-hz');
const btnSwitchHz120 = document.getElementById('btn-switch-hz-120');

const cfgAutostartHost = document.getElementById('cfg-autostart-host');
const cfgMinimizeTray = document.getElementById('cfg-minimize-tray');
const cfgLaunchLogin = document.getElementById('cfg-launch-login');
const cfgElevatedAutostart = document.getElementById('cfg-elevated-autostart');

const HOST_SETTINGS_KEY = 'campusstream.desktop.hostSettings.v1';
const DEFAULT_HOST_SETTINGS = Object.freeze({
  nic: 'auto',
  presetId: 'ultra',
  audioSource: 'wasapi',
  allowLoopback: false,
  fps: 60,
  bitrateMbps: 25,
  codec: 'h264',
  rc: 'vbr',
  gopSeconds: 3,
  fecPercent: 15,
});

const HOST_PRESET_BASELINES = Object.freeze({
  smooth: { fps: 30, bitrateMbps: 4, rc: 'vbr' },
  balanced: { fps: 60, bitrateMbps: 12, rc: 'vbr' },
  ultra: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
  max: { fps: 60, bitrateMbps: 120, rc: 'cbr' },
  native: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
});

function normalizeSettings(p) {
  if (!p || typeof p !== 'object') return { ...DEFAULT_HOST_SETTINGS };
  return {
    nic: String(p.nic || 'auto'),
    presetId: ['smooth', 'balanced', 'ultra', 'max', 'native'].includes(p.presetId)
      ? p.presetId
      : DEFAULT_HOST_SETTINGS.presetId,
    audioSource: ['wasapi', 'off'].includes(p.audioSource)
      ? p.audioSource
      : DEFAULT_HOST_SETTINGS.audioSource,
    allowLoopback: Boolean(p.allowLoopback),
    fps: [30, 60, 90, 120].includes(Number(p.fps)) ? Number(p.fps) : DEFAULT_HOST_SETTINGS.fps,
    bitrateMbps: Number.isFinite(Number(p.bitrateMbps))
      ? Math.max(4, Math.min(150, Math.round(Number(p.bitrateMbps))))
      : DEFAULT_HOST_SETTINGS.bitrateMbps,
    codec: ['h264', 'hevc'].includes(p.codec) ? p.codec : DEFAULT_HOST_SETTINGS.codec,
    rc: ['vbr', 'cbr'].includes(p.rc) ? p.rc : DEFAULT_HOST_SETTINGS.rc,
    gopSeconds: [1, 3, 5].includes(Number(p.gopSeconds))
      ? Number(p.gopSeconds)
      : DEFAULT_HOST_SETTINGS.gopSeconds,
    fecPercent: [0, 15, 25].includes(Number(p.fecPercent))
      ? Number(p.fecPercent)
      : DEFAULT_HOST_SETTINGS.fecPercent,
  };
}

function loadHostSettingsLocal() {
  try {
    const raw = window.localStorage?.getItem(HOST_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_HOST_SETTINGS };
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_HOST_SETTINGS };
  }
}

let hostSettings = loadHostSettingsLocal();
let currentHostConfig = null;
let elevationState = { isAdminElevated: false, elevatedTaskInstalled: false, launchAtLogin: false };

function saveHostSettings({ persistMain = true } = {}) {
  try {
    window.localStorage?.setItem(HOST_SETTINGS_KEY, JSON.stringify(hostSettings));
  } catch {
    // ignore
  }
  if (persistMain && api.updateHostConfig) {
    api.updateHostConfig({ hostOptions: hostSettings }).catch(() => {});
  }
}

function updateHostSettingsUi() {
  if (hostNicSel && [...hostNicSel.options].some((o) => o.value === hostSettings.nic)) {
    hostNicSel.value = hostSettings.nic;
  }
  if (hostPresetSel) hostPresetSel.value = hostSettings.presetId;
  if (hostAudioSel) hostAudioSel.value = hostSettings.audioSource;
  if (hostLoopbackChk) hostLoopbackChk.checked = Boolean(hostSettings.allowLoopback);
  if (hostFpsSel) hostFpsSel.value = String(hostSettings.fps);
  if (hostCodecSel) hostCodecSel.value = hostSettings.codec;
  if (hostRcSel) hostRcSel.value = hostSettings.rc;
  if (hostGopSel) hostGopSel.value = String(hostSettings.gopSeconds);
  if (hostFecSel) hostFecSel.value = String(hostSettings.fecPercent);
  if (hostBitrateInput) hostBitrateInput.value = String(hostSettings.bitrateMbps);
  if (hostBitrateVal) hostBitrateVal.textContent = `${hostSettings.bitrateMbps} Mbps`;
  if (hostSettingsSummary) {
    const codecLabel = hostSettings.codec === 'hevc' ? 'H.265' : 'H.264';
    hostSettingsSummary.textContent = `${hostSettings.fps}fps · ${hostSettings.bitrateMbps} Mbps · ${codecLabel} ${hostSettings.rc.toUpperCase()} · GOP ${hostSettings.gopSeconds}s · FEC ${hostSettings.fecPercent}%`;
  }
  renderDisplayRefreshRateBar();
}

function syncHostSettingsFromDom() {
  hostSettings = {
    nic: hostNicSel?.value || 'auto',
    presetId: hostPresetSel?.value || DEFAULT_HOST_SETTINGS.presetId,
    audioSource: hostAudioSel?.value || DEFAULT_HOST_SETTINGS.audioSource,
    allowLoopback: Boolean(hostLoopbackChk?.checked),
    fps: Number(hostFpsSel?.value || DEFAULT_HOST_SETTINGS.fps),
    bitrateMbps: Math.max(
      4,
      Math.min(150, Number(hostBitrateInput?.value || DEFAULT_HOST_SETTINGS.bitrateMbps))
    ),
    codec: hostCodecSel?.value || DEFAULT_HOST_SETTINGS.codec,
    rc: hostRcSel?.value || DEFAULT_HOST_SETTINGS.rc,
    gopSeconds: Number(hostGopSel?.value || DEFAULT_HOST_SETTINGS.gopSeconds),
    fecPercent: Number(hostFecSel?.value ?? DEFAULT_HOST_SETTINGS.fecPercent),
  };
  saveHostSettings();
  updateHostSettingsUi();
}

const connUriEl = document.getElementById('conn-uri');
const connHostEl = document.getElementById('conn-host');
const connPortEl = document.getElementById('conn-port');
const connPinEl = document.getElementById('conn-pin');
const connNameEl = document.getElementById('conn-name');
const connTransportSel = document.getElementById('conn-transport');
const connNicSel = document.getElementById('conn-nic');
const connLoopbackChk = document.getElementById('conn-loopback');
const connErrEl = document.getElementById('conn-error');
const btnConnect = document.getElementById('btn-client-connect');
const btnDisconnectClient = document.getElementById('btn-disconnect-client');
const devicesListEl = document.getElementById('devices-list');
const devicesCountEl = document.getElementById('devices-count');

const nicValidListEl = document.getElementById('nic-valid-list');
const nicRejectedListEl = document.getElementById('nic-rejected-list');
const toastEl = document.getElementById('toast');

let currentHostState = { running: false, starting: false };
let toastTimer = null;
let caBannerDismissed = false;
let lastFirewallStatus = null;

function showToast(msg, durationMs = 2400) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, durationMs);
}

for (const btn of navItems) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    navItems.forEach((b) => b.classList.toggle('active', b === btn));
    panels.forEach((p) => p.classList.toggle('active', p.id === `panel-${target}`));
  });
}

function renderNicOptions(selectEl, validNics, preferredVal = null) {
  const prev = preferredVal || selectEl.value || 'auto';
  selectEl.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = '自动优选物理校园网卡（推荐）';
  selectEl.appendChild(autoOpt);

  for (const nic of validNics) {
    const opt = document.createElement('option');
    opt.value = String(nic.ifIndex);
    opt.textContent = `${nic.name} (${nic.ipv4} · ${nic.linkSpeedMbps || 0} Mbps)`;
    selectEl.appendChild(opt);
  }
  if ([...selectEl.options].some((o) => o.value === prev)) {
    selectEl.value = prev;
  }
}

async function refreshNics() {
  const report = await api.listNics({ allowLoopback: false });
  const valid = report.valid || [];
  const rejected = report.rejected || [];
  renderNicOptions(hostNicSel, valid, hostSettings.nic);
  renderNicOptions(connNicSel, valid);

  nicValidListEl.innerHTML = valid.length === 0
    ? '<div class="empty-desc">暂未检测到物理校园网卡（可使用回环自测模式）。</div>'
    : valid
        .map(
          (n) => `
      <div class="nic-row">
        <div class="device-main">
          <div class="device-name">${escapeHtml(n.name)} <span class="badge badge-ok">${escapeHtml(n.kind || 'LAN')}</span></div>
          <div class="device-sub mono">IP: ${escapeHtml(n.ipv4)}/${n.prefixLen || 24} · 网关: ${escapeHtml(n.gateway || '-')} · IF#${n.ifIndex} · ${n.linkSpeedMbps || 0} Mbps</div>
        </div>
      </div>`
        )
        .join('');

  nicRejectedListEl.innerHTML = rejected.length === 0
    ? '<div class="empty-desc">无被拦截虚拟网卡。</div>'
    : rejected
        .map(
          (r) => `
      <div class="nic-row">
        <div class="device-main">
          <div class="device-name">${escapeHtml(r.name || '未知适配器')} <span class="badge badge-rej">${escapeHtml(r.reason || 'FILTERED')}</span></div>
          <div class="device-sub mono">IP: ${escapeHtml(r.ipv4 || '-')} · ${escapeHtml(r.description || '')}</div>
        </div>
      </div>`
        )
        .join('');
}

function getActiveDisplayInfo() {
  const displays = currentHostState.status?.transport?.displays || [];
  if (!Array.isArray(displays) || displays.length === 0) return null;
  const activeId = currentHostState.status?.transport?.activeDisplay;
  return (
    displays.find((d) => (d.displayId || d.id) === activeId) ||
    displays.find((d) => d.isPrimary) ||
    displays[0]
  );
}

function renderDisplayRefreshRateBar() {
  if (!hostDisplaySummary) return;
  const disp = getActiveDisplayInfo();
  const running = Boolean(currentHostState.running);

  if (!disp) {
    hostDisplaySummary.textContent = running
      ? '未获取到显示器刷新率信息'
      : '开启共享后读取实时显示器刷新率与支持档位';
    if (hostDisplayHzSelect) {
      hostDisplayHzSelect.innerHTML = '<option value="">-- Hz</option>';
      hostDisplayHzSelect.disabled = true;
    }
    if (btnApplyDisplayHz) btnApplyDisplayHz.disabled = true;
    if (btnSwitchHz120) btnSwitchHz120.hidden = true;
    if (hostHzWarning) hostHzWarning.hidden = true;
    return;
  }

  const w = disp.rect?.width || 0;
  const h = disp.rect?.height || 0;
  const curHz = Number(disp.hz || 0);
  const hzExact = Number(disp.hzExact || 0);
  const supportedRaw = Array.isArray(disp.supportedHz) ? disp.supportedHz : [];
  const supported = [...new Set(supportedRaw.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0))].sort((a, b) => a - b);
  const highSupported = supported.filter((hz) => hz >= 60);

  const exactSuffix = hzExact > 0 && Math.abs(hzExact - curHz) >= 0.05
    ? ` (实测 ${hzExact.toFixed(2)}Hz)`
    : '';
  const supportedLabel = supported.length > 0 ? ` · 支持 ${supported.join(' / ')} Hz` : '';
  hostDisplaySummary.textContent = `${disp.name || disp.displayId || disp.id || '主显示器'} · ${w}x${h} @ ${curHz || '--'}Hz${exactSuffix}${supportedLabel}`;

  if (hostDisplayHzSelect) {
    const prevSel = Number(hostDisplayHzSelect.value || 0);
    hostDisplayHzSelect.innerHTML = '';
    if (highSupported.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = curHz ? `${curHz} Hz` : '-- Hz';
      hostDisplayHzSelect.appendChild(opt);
      hostDisplayHzSelect.disabled = true;
      if (btnApplyDisplayHz) btnApplyDisplayHz.disabled = true;
    } else {
      for (const hz of highSupported) {
        const opt = document.createElement('option');
        opt.value = String(hz);
        opt.textContent = hz === curHz ? `${hz} Hz (当前)` : `${hz} Hz`;
        hostDisplayHzSelect.appendChild(opt);
      }
      const preferred = highSupported.includes(prevSel)
        ? prevSel
        : highSupported.includes(120) && curHz < 115
          ? 120
          : (highSupported.includes(curHz) ? curHz : highSupported[0]);
      hostDisplayHzSelect.value = String(preferred);
      hostDisplayHzSelect.disabled = !running;
      if (btnApplyDisplayHz) btnApplyDisplayHz.disabled = !running;
    }
  }

  if (hostHzWarning) {
    if (curHz > 0 && hostSettings.fps >= 90 && hostSettings.fps > curHz + 5) {
      hostHzWarning.hidden = false;
      hostHzWarning.textContent =
        `⚠️ 当前显示器运行于 ${curHz}Hz，但串流设定为 ${hostSettings.fps}fps（实际画面会被系统限制在 ${curHz}Hz），建议切换显示器刷新率。`;
    } else {
      hostHzWarning.hidden = true;
    }
  }

  if (btnSwitchHz120) {
    const quickTarget = highSupported.includes(120)
      ? 120
      : (highSupported.find((hz) => hz >= 90) || null);
    if (running && quickTarget && curHz > 0 && curHz < quickTarget - 5) {
      btnSwitchHz120.hidden = false;
      btnSwitchHz120.dataset.targetHz = String(quickTarget);
      btnSwitchHz120.textContent = `切换显示器至 ${quickTarget}Hz`;
    } else {
      btnSwitchHz120.hidden = true;
    }
  }
}

function renderCaUpgradeBanner(caStatus) {
  if (!caUpgradeBanner) return;
  const status = caStatus || currentHostState?.caStatus || currentHostConfig?.caStatus || null;
  if (!caBannerDismissed && status && status.exists && status.hasPrivateNameConstraints === false) {
    if (caUpgradeDesc) {
      const daysInfo = Number.isFinite(Number(status.daysRemaining))
        ? `当前剩余有效期约 ${status.daysRemaining} 天，`
        : '';
      caUpgradeDesc.textContent =
        `检测到旧版 Root CA 证书（${daysInfo}缺少 RFC 5280 私有网段约束 / nameConstraints，作用域过宽）。建议一键升级为 365 天私有网段限制 CA（Windows / Android 原生端无需安装 CA，仅浏览器 PWA 需重新信任）。`;
    }
    caUpgradeBanner.hidden = false;
  } else {
    caUpgradeBanner.hidden = true;
  }
}

function renderAutostartPromptBanner() {
  if (!autostartPromptBanner) return;
  const shouldShow =
    Boolean(currentHostState?.running) &&
    Boolean(currentHostState?.shouldPromptAutoStart) &&
    Boolean(currentHostConfig) &&
    !currentHostConfig.autoStartHost &&
    !currentHostConfig.autoStartPrompted;
  autostartPromptBanner.hidden = !shouldShow;
}

function isFirewallFixNeeded(fw) {
  return Boolean(
    fw &&
      fw.supported &&
      fw.publicProfileActive &&
      fw.firewallEnabled &&
      fw.defaultInboundAction === 'block' &&
      Array.isArray(fw.missingPorts) &&
      fw.missingPorts.length > 0
  );
}

function renderFirewallDiagnostics(fw) {
  if (fw) lastFirewallStatus = fw;
  const diag = fw || lastFirewallStatus;
  const needsFix = isFirewallFixNeeded(diag);

  if (hostFirewallBadge) {
    if (!diag || !diag.supported) {
      hostFirewallBadge.className = 'badge badge-info';
      hostFirewallBadge.textContent = '防火墙检测待命';
    } else if (needsFix) {
      hostFirewallBadge.className = 'badge badge-warn';
      hostFirewallBadge.textContent = `⚠️ 公用防火墙未放行 (${diag.missingPorts.join('/')})`;
    } else {
      hostFirewallBadge.className = 'badge badge-ok';
      hostFirewallBadge.textContent = '🛡️ 校园网防火墙已放行';
    }
  }

  if (hostFirewallTip) {
    if (currentHostState?.running && needsFix) {
      hostFirewallTip.hidden = false;
      const missingText = Array.isArray(diag.missingPorts) && diag.missingPorts.length > 0
        ? diag.missingPorts.join(', ')
        : `${currentHostState.info?.httpsPort || 48443}, ${currentHostState.info?.udpPort || 48444}`;
      if (hostFirewallTipText) {
        hostFirewallTipText.textContent =
          `提示：当前校园网处于 Windows“公用网络”防火墙，端口 ${missingText} 尚未放行，可能导致其他设备无法连入。`;
      }
    } else {
      hostFirewallTip.hidden = true;
    }
  }
}

function renderActiveClientsBar(state) {
  if (!hostClientsBar || !hostClientsText) return;
  const activeCount = Number(
    state?.activeClients ?? state?.status?.transport?.activeClients ?? 0
  );
  const clients = Array.isArray(state?.clients)
    ? state.clients
    : (Array.isArray(state?.status?.transport?.clients) ? state.status.transport.clients : []);
  if (state?.running && activeCount > 0) {
    const names = clients
      .map((c) => c?.clientName || c?.remoteIp || '')
      .filter(Boolean);
    const desc = names.length > 0 ? names.join('、') : `${activeCount} 台设备`;
    hostClientsText.textContent = `⚡ 正在被远程控制 (${activeCount})：${desc}`;
    hostClientsBar.hidden = false;
  } else {
    hostClientsBar.hidden = true;
  }
}

function renderElevationAndConfig(statusPayload) {
  if (!statusPayload) return;
  elevationState = {
    isAdminElevated: Boolean(statusPayload.isAdminElevated),
    elevatedTaskInstalled: Boolean(statusPayload.elevatedTaskInstalled),
    launchAtLogin: Boolean(statusPayload.launchAtLogin),
  };
  if (statusPayload.hostConfig) {
    currentHostConfig = statusPayload.hostConfig;
  }

  if (hostElevationPill) {
    if (elevationState.isAdminElevated) {
      hostElevationPill.className = 'badge badge-ok';
      hostElevationPill.textContent = '🛡️ 管理员模式已开启';
    } else {
      hostElevationPill.className = 'badge badge-warn';
      hostElevationPill.textContent = '⚠️ 普通权限（操作管理员软件/UAC时可能受限）';
    }
  }

  if (btnRestartAdmin) {
    btnRestartAdmin.hidden = elevationState.isAdminElevated;
  }

  if (currentHostConfig) {
    if (cfgAutostartHost) cfgAutostartHost.checked = Boolean(currentHostConfig.autoStartHost);
    if (cfgMinimizeTray) cfgMinimizeTray.checked = Boolean(currentHostConfig.minimizeToTray);
    if (cfgLaunchLogin) cfgLaunchLogin.checked = Boolean(elevationState.launchAtLogin);
    if (cfgElevatedAutostart) {
      cfgElevatedAutostart.checked = Boolean(currentHostConfig.elevatedAutostart);
      cfgElevatedAutostart.disabled = !elevationState.isAdminElevated && !currentHostConfig.elevatedAutostart;
    }
    if (sidebarTrayHint) {
      sidebarTrayHint.textContent = currentHostConfig.minimizeToTray
        ? '共享运行中关闭主窗口将最小化到系统托盘后台常驻，可通过托盘菜单彻底退出'
        : '已关闭最小化到托盘；关闭主窗口将安全停止本机共享并退出';
    }
    if (!currentHostState.running && currentHostConfig.permanentPin) {
      hostPinEl.textContent = currentHostConfig.permanentPin;
    }
    renderCaUpgradeBanner(currentHostConfig.caStatus);
    renderAutostartPromptBanner();
  }
}

function renderHostState(state) {
  currentHostState = state || { running: false, starting: false };
  const running = Boolean(currentHostState.running);
  const starting = Boolean(currentHostState.starting);

  sidebarHostDot.classList.toggle('on', running);
  sidebarHostText.textContent = starting
    ? '本机共享启动中...'
    : running
      ? `共享中 · PIN ${currentHostState.info?.pin || currentHostConfig?.permanentPin || ''}`
      : '本机共享未开启';

  btnHostToggle.disabled = starting;
  if (starting) {
    btnHostToggle.textContent = '正在启动共享...';
    btnHostToggle.className = 'btn btn-secondary btn-lg';
  } else if (running) {
    btnHostToggle.textContent = '停止远程共享';
    btnHostToggle.className = 'btn btn-danger btn-lg';
  } else {
    btnHostToggle.textContent = '开启远程共享';
    btnHostToggle.className = 'btn btn-primary btn-lg';
  }

  hostIdleBox.hidden = running;
  hostActiveBox.hidden = !running;
  hostPinEl.textContent =
    currentHostState.info?.pin || currentHostConfig?.permanentPin || '------';

  if (running && currentHostState.info) {
    const info = currentHostState.info;
    hostUriEl.value = info.uri || '';

    const eps = info.endpoints || [];
    hostEndpointsEl.innerHTML = eps
      .map(
        (ep) => `
      <div class="kv-item">
        <span>物理接口 (${escapeHtml(ep.kind || 'lan')} · IF#${ep.ifIndex})</span>
        <span class="mono">${escapeHtml(ep.ip)} : HTTPS ${ep.httpsPort} / UDP ${ep.udpPort}</span>
      </div>`
      )
      .join('');

    if (currentHostState.qrDataUrl) {
      hostQrImg.src = currentHostState.qrDataUrl;
      hostQrImg.hidden = false;
      hostQrPlaceholder.hidden = true;
    }

    const fw = currentHostState.firewall || currentHostState.status?.network?.firewall;
    renderFirewallDiagnostics(fw);
  } else {
    hostQrImg.hidden = true;
    hostQrPlaceholder.hidden = false;
    if (currentHostState.firewall) {
      renderFirewallDiagnostics(currentHostState.firewall);
    } else if (hostFirewallTip) {
      hostFirewallTip.hidden = true;
    }
  }

  renderActiveClientsBar(currentHostState);
  renderCaUpgradeBanner(currentHostState.caStatus);
  renderAutostartPromptBanner();
  renderDisplayRefreshRateBar();

  if (Array.isArray(currentHostState.logs)) {
    renderLogs(currentHostState.logs);
  }
}

function renderLogs(logs) {
  if (!logs || logs.length === 0) {
    hostLogsEl.textContent = '等待启动共享...';
    return;
  }
  hostLogsEl.textContent = logs.map((l) => `[${l.ts}] [${l.level.toUpperCase()}] ${l.message}`).join('\n');
  hostLogsEl.scrollTop = hostLogsEl.scrollHeight;
}

function renderClientState(state) {
  const connected = Boolean(state?.connected);
  sidebarClientDot.classList.toggle('on', connected);
  sidebarClientText.textContent = connected
    ? `已控: ${state.meta?.hostName || state.meta?.host}`
    : '远控窗口未连接';
  btnDisconnectClient.hidden = !connected;
}

async function refreshDevices() {
  const devices = await api.listDevices();
  devicesCountEl.textContent = `${devices.length} 台设备`;
  if (devices.length === 0) {
    devicesListEl.innerHTML = '<div class="empty-desc">暂无历史连接设备，连接一次后将自动保存在这里。</div>';
    return;
  }
  devicesListEl.innerHTML = devices
    .map(
      (d) => `
    <div class="device-row">
      <div class="device-main">
        <div class="device-name">${escapeHtml(d.name || d.host)}</div>
        <div class="device-sub mono">${escapeHtml(d.host)}:${d.port} · ${escapeHtml((d.transport || 'auto').toUpperCase())} · 上次连接 ${new Date(d.lastConnectedAt || Date.now()).toLocaleString('zh-CN')}</div>
      </div>
      <div class="device-actions">
        <button type="button" class="btn btn-primary btn-sm" data-connect-id="${escapeHtml(d.id)}">一键连接</button>
        <button type="button" class="btn btn-ghost btn-sm" data-delete-id="${escapeHtml(d.id)}">删除</button>
      </div>
    </div>`
    )
    .join('');

  for (const btn of devicesListEl.querySelectorAll('[data-connect-id]')) {
    btn.addEventListener('click', () => {
      const dev = devices.find((x) => x.id === btn.dataset.connectId);
      if (!dev) return;
      connHostEl.value = dev.host;
      connPortEl.value = String(dev.port || 48443);
      connPinEl.value = dev.pin || '';
      connNameEl.value = dev.name || '';
      connTransportSel.value = dev.transport || 'auto';
      startClientConnect({ certSha256: dev.certSha256 || undefined, deviceId: dev.id });
    });
  }

  for (const btn of devicesListEl.querySelectorAll('[data-delete-id]')) {
    btn.addEventListener('click', async () => {
      await api.deleteDevice(btn.dataset.deleteId);
      await refreshDevices();
      showToast('已删除设备记录');
    });
  }
}

async function startClientConnect(extra = {}) {
  connErrEl.hidden = true;
  btnConnect.disabled = true;
  btnConnect.textContent = '正在建立低延迟连接...';
  try {
    const uri = connUriEl.value.trim();
    const host = connHostEl.value.trim();
    const port = Number(connPortEl.value || 48443);
    const pin = connPinEl.value.trim();
    const saveName = connNameEl.value.trim();
    if (!uri && (!host || !pin)) {
      throw new Error('请填写目标设备 IP 和 6 位 PIN，或粘贴配对链接');
    }
    await api.connectClient({
      uri: uri || undefined,
      host: uri ? undefined : host,
      port: uri ? undefined : port,
      pin: pin || undefined,
      saveName: saveName || undefined,
      transport: connTransportSel.value,
      nic: connNicSel.value,
      allowLoopback: connLoopbackChk.checked,
      certSha256: extra.certSha256,
      deviceId: extra.deviceId,
    });
    await refreshDevices();
    showToast('已打开独立远控窗口');
  } catch (err) {
    connErrEl.textContent = err.message || String(err);
    connErrEl.hidden = false;
  } finally {
    btnConnect.disabled = false;
    btnConnect.textContent = '立即连接';
  }
}

async function applyDisplayRefreshHz(hz) {
  const disp = getActiveDisplayInfo();
  if (!disp) {
    showToast('请先开启本机共享服务');
    return;
  }
  const targetHz = Number(hz);
  if (!Number.isInteger(targetHz) || targetHz < 60) return;
  try {
    await api.setDisplayRefreshRate({
      displayId: disp.displayId || disp.id,
      hz: targetHz,
    });
    showToast(`显示器已切换为 ${targetHz}Hz`);
  } catch (err) {
    showToast(`切换刷新率失败: ${err.message}`);
  }
}

btnRestartAdmin?.addEventListener('click', async () => {
  btnRestartAdmin.disabled = true;
  btnRestartAdmin.textContent = '等待管理员授权...';
  try {
    const res = await api.restartAsAdmin();
    if (res && !res.ok) {
      showToast(res.error || '未完成管理员授权，保持当前普通权限运行', 3200);
    }
  } catch (err) {
    showToast(`管理员重启失败: ${err.message}`, 3200);
  } finally {
    btnRestartAdmin.disabled = false;
    btnRestartAdmin.textContent = '以管理员权限重启';
  }
});

btnSetPin?.addEventListener('click', async () => {
  const raw = String(hostPinInput?.value || '').trim();
  if (hostPinErrorEl) {
    hostPinErrorEl.hidden = true;
    hostPinErrorEl.textContent = '';
  }
  if (!/^\d{6,12}$/.test(raw)) {
    const msg = '固定连接码须为至少 6 位纯数字（6–12 位）';
    if (hostPinErrorEl) {
      hostPinErrorEl.textContent = msg;
      hostPinErrorEl.hidden = false;
    }
    showToast(msg, 3200);
    return;
  }
  btnSetPin.disabled = true;
  try {
    const res = await api.setPin(raw);
    if (hostPinInput) hostPinInput.value = '';
    if (res?.hostState) renderHostState(res.hostState);
    showToast(res?.restarted ? `已保存固定 PIN ${raw} 并平滑重启共享` : `已保存固定 PIN ${raw}`);
  } catch (err) {
    const errMsg = err?.message || String(err);
    if (hostPinErrorEl) {
      hostPinErrorEl.textContent = errMsg;
      hostPinErrorEl.hidden = false;
    }
    showToast(`修改 PIN 失败: ${errMsg}`, 3800);
  } finally {
    btnSetPin.disabled = false;
  }
});

btnUpgradeCa?.addEventListener('click', async () => {
  btnUpgradeCa.disabled = true;
  const prevText = btnUpgradeCa.textContent;
  btnUpgradeCa.textContent = '正在升级证书...';
  try {
    const res = await api.rotateCa();
    if (res?.hostState) renderHostState(res.hostState);
    renderCaUpgradeBanner(res?.caStatus);
    showToast('已升级为 365 天私有网段限制 CA', 3200);
  } catch (err) {
    showToast(`升级 CA 失败: ${err.message}`, 3600);
  } finally {
    btnUpgradeCa.disabled = false;
    btnUpgradeCa.textContent = prevText;
  }
});

btnDismissCaBanner?.addEventListener('click', () => {
  caBannerDismissed = true;
  if (caUpgradeBanner) caUpgradeBanner.hidden = true;
});

btnEnableAutostartPrompt?.addEventListener('click', async () => {
  btnEnableAutostartPrompt.disabled = true;
  try {
    const next = await api.updateHostConfig({ autoStartHost: true, autoStartPrompted: true });
    currentHostConfig = next;
    renderElevationAndConfig({ ...elevationState, hostConfig: next });
    showToast('已开启：以后启动软件将自动开启共享', 2800);
  } catch (err) {
    showToast(`保存失败: ${err.message}`, 3200);
  } finally {
    btnEnableAutostartPrompt.disabled = false;
  }
});

btnDismissAutostartPrompt?.addEventListener('click', async () => {
  try {
    const next = await api.updateHostConfig({ autoStartPrompted: true });
    currentHostConfig = next;
    renderAutostartPromptBanner();
  } catch {
    if (autostartPromptBanner) autostartPromptBanner.hidden = true;
  }
});

async function handleFixFirewallClick(triggerBtn) {
  const buttons = [btnFixFirewall, btnFixFirewallBanner, btnFixFirewallNet].filter(Boolean);
  const prevTexts = new Map(buttons.map((b) => [b, b.textContent]));
  for (const b of buttons) b.disabled = true;
  if (triggerBtn) triggerBtn.textContent = '正在修复防火墙...';
  try {
    const res = await api.fixFirewall();
    if (res?.firewall) {
      renderFirewallDiagnostics(res.firewall);
    }
    if (res?.ok) {
      showToast('已成功添加校园网私网段防火墙规则（TCP 48443 / UDP 48444）', 3200);
    } else if (res?.canceled) {
      showToast(res.error || '未完成 UAC 授权，已取消防火墙修复', 3200);
    } else {
      showToast(`修复防火墙失败: ${res?.error || '未知错误'}`, 3600);
    }
  } catch (err) {
    showToast(`修复防火墙失败: ${err.message}`, 3600);
  } finally {
    for (const b of buttons) {
      b.disabled = false;
      b.textContent = prevTexts.get(b) || '修复防火墙规则';
    }
  }
}

btnFixFirewall?.addEventListener('click', () => handleFixFirewallClick(btnFixFirewall));
btnFixFirewallBanner?.addEventListener('click', () => handleFixFirewallClick(btnFixFirewallBanner));
btnFixFirewallNet?.addEventListener('click', () => handleFixFirewallClick(btnFixFirewallNet));

btnKickAllMain?.addEventListener('click', async () => {
  btnKickAllMain.disabled = true;
  try {
    await api.disconnectAllClients();
    showToast('已断开所有远程控制连接');
  } catch (err) {
    showToast(`断开连接失败: ${err.message}`);
  } finally {
    btnKickAllMain.disabled = false;
  }
});

btnRegenPin?.addEventListener('click', async () => {
  btnRegenPin.disabled = true;
  try {
    const res = await api.regeneratePin();
    if (res?.hostState) renderHostState(res.hostState);
    showToast(
      res?.restarted
        ? `已重置固定 PIN 为 ${res.permanentPin} 并重启共享`
        : `已重置固定 PIN 为 ${res.permanentPin}`
    );
  } catch (err) {
    showToast(`重置 PIN 失败: ${err.message}`);
  } finally {
    btnRegenPin.disabled = false;
  }
});

btnApplyDisplayHz?.addEventListener('click', () => {
  const val = Number(hostDisplayHzSelect?.value || 0);
  if (val >= 60) applyDisplayRefreshHz(val);
});

btnSwitchHz120?.addEventListener('click', () => {
  const val = Number(btnSwitchHz120.dataset.targetHz || 120);
  applyDisplayRefreshHz(val);
});

cfgAutostartHost?.addEventListener('change', async () => {
  try {
    const next = await api.updateHostConfig({ autoStartHost: cfgAutostartHost.checked });
    currentHostConfig = next;
    showToast(cfgAutostartHost.checked ? '已开启：启动软件自动共享本机' : '已关闭：启动软件自动共享');
  } catch (err) {
    showToast(`保存失败: ${err.message}`);
  }
});

cfgMinimizeTray?.addEventListener('change', async () => {
  try {
    const next = await api.updateHostConfig({ minimizeToTray: cfgMinimizeTray.checked });
    currentHostConfig = next;
    const status = await api.getElevationStatus();
    renderElevationAndConfig(status);
    showToast(cfgMinimizeTray.checked ? '关闭主窗口将最小化到托盘常驻' : '已关闭最小化到托盘');
  } catch (err) {
    showToast(`保存失败: ${err.message}`);
  }
});

cfgLaunchLogin?.addEventListener('change', async () => {
  const want = cfgLaunchLogin.checked;
  const wantElevated = want && elevationState.isAdminElevated && Boolean(cfgElevatedAutostart?.checked);
  try {
    const res = await api.setAutostart({ enabled: want, elevated: wantElevated });
    renderElevationAndConfig(res);
    showToast(want ? '已开启开机自启' : '已关闭开机自启');
  } catch (err) {
    cfgLaunchLogin.checked = !want;
    showToast(`设置开机自启失败: ${err.message}`, 3200);
  }
});

cfgElevatedAutostart?.addEventListener('change', async () => {
  const wantElevated = cfgElevatedAutostart.checked;
  if (wantElevated && !elevationState.isAdminElevated) {
    cfgElevatedAutostart.checked = false;
    showToast('需先点击右上角「以管理员权限重启」后再开启免 UAC 自启', 3200);
    return;
  }
  try {
    const res = await api.setAutostart({
      enabled: wantElevated ? true : Boolean(cfgLaunchLogin?.checked),
      elevated: wantElevated,
    });
    renderElevationAndConfig(res);
    showToast(wantElevated ? '已开启高权限免 UAC 自启' : '已切换为普通权限开机自启');
  } catch (err) {
    cfgElevatedAutostart.checked = !wantElevated;
    showToast(`设置高权限自启失败: ${err.message}`, 3200);
  }
});

btnHostToggle.addEventListener('click', async () => {
  try {
    if (currentHostState.running) {
      await api.stopHost();
      showToast('已停止远程共享');
    } else {
      syncHostSettingsFromDom();
      await api.startHost({
        nic: hostSettings.nic,
        presetId: hostSettings.presetId,
        audioSource: hostSettings.audioSource,
        allowLoopback: hostSettings.allowLoopback,
        fps: hostSettings.fps,
        bitrateKbps: hostSettings.bitrateMbps * 1000,
        codec: hostSettings.codec,
        rc: hostSettings.rc,
        gopSeconds: hostSettings.gopSeconds,
        fecPercent: hostSettings.fecPercent,
      });
      showToast('本机共享已开启');
    }
  } catch (err) {
    showToast(`操作失败: ${err.message}`);
  }
});

hostPresetSel?.addEventListener('change', () => {
  const pid = hostPresetSel.value;
  const base = HOST_PRESET_BASELINES[pid];
  hostSettings.presetId = pid;
  if (base) {
    hostSettings.fps = base.fps;
    hostSettings.bitrateMbps = base.bitrateMbps;
    hostSettings.rc = base.rc;
  }
  updateHostSettingsUi();
  saveHostSettings();
});

for (const el of [hostNicSel, hostAudioSel, hostLoopbackChk, hostFpsSel, hostCodecSel, hostRcSel, hostGopSel, hostFecSel]) {
  el?.addEventListener('change', () => syncHostSettingsFromDom());
}

hostBitrateInput?.addEventListener('input', () => {
  hostSettings.bitrateMbps = Math.max(4, Math.min(150, Number(hostBitrateInput.value || 25)));
  updateHostSettingsUi();
});
hostBitrateInput?.addEventListener('change', () => syncHostSettingsFromDom());

btnHostResetSettings?.addEventListener('click', () => {
  hostSettings = { ...DEFAULT_HOST_SETTINGS, nic: hostNicSel?.value || 'auto' };
  updateHostSettingsUi();
  saveHostSettings();
  showToast('已恢复推荐串流参数');
});

document.getElementById('btn-copy-pin').addEventListener('click', async () => {
  await api.copyText(hostPinEl.textContent);
  showToast('已复制固定 6 位连接码');
});

document.getElementById('btn-copy-uri').addEventListener('click', async () => {
  await api.copyText(hostUriEl.value);
  showToast('已复制配对链接');
});

document.getElementById('btn-parse-uri').addEventListener('click', async () => {
  connErrEl.hidden = true;
  try {
    const bundle = await api.parsePairingUri(connUriEl.value);
    const ep = bundle.endpoints?.[0];
    if (ep) {
      connHostEl.value = ep.ip;
      connPortEl.value = String(ep.httpsPort || 48443);
      if (String(ep.ip).startsWith('127.')) connLoopbackChk.checked = true;
    }
    if (bundle.pin) connPinEl.value = bundle.pin;
    if (bundle.hostName) connNameEl.value = bundle.hostName;
    showToast(`已解析主机: ${bundle.hostName || ep?.ip}`);
  } catch (err) {
    connErrEl.textContent = `解析配对链接失败: ${err.message}`;
    connErrEl.hidden = false;
  }
});

btnConnect.addEventListener('click', () => startClientConnect());
btnDisconnectClient.addEventListener('click', async () => {
  await api.disconnectClient();
  showToast('已断开远控窗口');
});

document.getElementById('btn-refresh-nics-1').addEventListener('click', refreshNics);
document.getElementById('btn-refresh-nics-2').addEventListener('click', refreshNics);

api.onHostStateChanged(renderHostState);
api.onHostConfigChanged?.((cfg) => {
  currentHostConfig = cfg;
  if (cfg?.hostOptions) {
    hostSettings = normalizeSettings(cfg.hostOptions);
    saveHostSettings({ persistMain: false });
    updateHostSettingsUi();
  }
  renderElevationAndConfig({ ...elevationState, hostConfig: cfg, launchAtLogin: cfg?.launchAtLogin });
});
api.onHostLog((entry) => {
  if (!Array.isArray(currentHostState.logs)) currentHostState.logs = [];
  currentHostState.logs.push(entry);
  renderLogs(currentHostState.logs);
});
api.onClientStateChanged(renderClientState);

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

(async () => {
  const [appInfo, elev, fwCheck] = await Promise.all([
    api.getAppInfo().catch(() => null),
    api.getElevationStatus().catch(() => null),
    api.checkFirewall?.().catch(() => null),
  ]);
  if (appInfo?.version) {
    const vLabel = `v${appInfo.version}`;
    if (appVersionEl) appVersionEl.textContent = vLabel;
    document.title = `CampusStream 校园极速远控 ${vLabel}`;
  }
  if (elev?.hostConfig?.hostOptions && elev.hostConfig.permanentPin !== '000000') {
    hostSettings = normalizeSettings(elev.hostConfig.hostOptions);
    saveHostSettings({ persistMain: false });
  }
  updateHostSettingsUi();
  if (fwCheck) renderFirewallDiagnostics(fwCheck);
  await refreshNics();
  const [hostState, clientState] = await Promise.all([api.getHostState(), api.getClientState()]);
  if (elev) renderElevationAndConfig(elev);
  renderHostState(hostState);
  renderClientState(clientState);
  await refreshDevices();
})();
