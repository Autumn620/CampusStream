const api = window.campusDesktop;

const PRESET_MAP = {
  smooth: { presetId: 'smooth', fps: 60, bitrateMbps: 6 },
  balanced: { presetId: 'balanced', fps: 60, bitrateMbps: 12 },
  ultra: { presetId: 'ultra', fps: 60, bitrateMbps: 25 },
};

const AUDIT_LABELS = {
  pair_approved: '配对弹窗已允许',
  pair_rejected: '配对弹窗已拒绝',
  pair_timeout: '配对请求超时拒绝',
  auth_pair_code_success: '动态配对码认证成功',
  auth_device_token_success: '信任设备免密认证',
  auth_pin_success: '固定 PIN 认证成功',
  auth_pin_failed: '认证码校验失败',
  auth_locked: '多次失败触发锁定',
  device_revoked: '吊销信任设备凭证',
  ca_rotated: 'Root CA 证书升级轮换',
  session_kicked: '主机强制断开远控',
};

const state = {
  appInfo: null,
  hostConfig: null,
  hostState: null,
  elevation: null,
  nics: { valid: [], rejected: [] },
  savedDevices: [],
  mdnsHosts: [],
  trustedDevices: [],
  auditLogs: [],
  sharedFiles: [],
  receiveDir: '',
  clientState: { connected: false, meta: null },
  hostOptionsDraft: null,
  parsedTarget: null,
  pairCountdownTimer: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(iso);
  }
}

function setConnectFeedback(text, kind = '') {
  const el = $('connect-feedback');
  if (!el) return;
  el.textContent = text || '';
  el.className = `feedback ${kind}`.trim();
}

function activateTab(tabName) {
  document.querySelectorAll('.nav-item[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  if (tabName === 'settings') {
    refreshTrustedDevices();
    refreshAuditLogs();
  }
}

function activateSubtab(subtabName) {
  document.querySelectorAll('.subtab-btn[data-subtab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.subtab === subtabName);
  });
  document.querySelectorAll('.subtab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `subtab-${subtabName}`);
  });
}

function collectHostOptionsFromUi() {
  const draft = state.hostOptionsDraft || state.hostConfig?.hostOptions || {};
  return {
    nic: $('host-nic')?.value || draft.nic || 'auto',
    presetId: $('cfg-preset-id')?.value || draft.presetId || 'balanced',
    fps: Number($('cfg-fps')?.value || draft.fps || 60),
    bitrateMbps: Number($('cfg-bitrate')?.value || draft.bitrateMbps || 12),
    codec: $('cfg-codec')?.value || draft.codec || 'h264',
    rc: $('cfg-rc')?.value || draft.rc || 'vbr',
    gopSeconds: Number($('cfg-gop')?.value || draft.gopSeconds || 3),
    fecPercent: Number($('cfg-fec')?.value ?? draft.fecPercent ?? 15),
    source: $('cfg-source')?.value || draft.source || 'ddagrab',
    encoderMode: $('cfg-encoder')?.value || draft.encoderMode || 'auto',
    audioSource: $('host-audio-source')?.value || draft.audioSource || 'wasapi',
    allowLoopback: Boolean($('host-allow-loopback')?.checked),
  };
}

function syncPresetCardsAndControls(opts) {
  const activePreset = opts.presetId === 'native' ? 'ultra' : (opts.presetId || 'balanced');
  document.querySelectorAll('#quick-preset-cards [data-preset]').forEach((card) => {
    card.classList.toggle('active', card.dataset.preset === activePreset);
  });
  if ($('cfg-preset-id')) {
    const val = PRESET_MAP[activePreset] ? activePreset : 'ultra';
    $('cfg-preset-id').value = val;
  }
  if ($('cfg-fps')) $('cfg-fps').value = String(opts.fps || 60);
  if ($('cfg-bitrate')) $('cfg-bitrate').value = String(opts.bitrateMbps || 12);
  if ($('cfg-codec')) $('cfg-codec').value = opts.codec || 'h264';
  if ($('cfg-rc')) $('cfg-rc').value = opts.rc || 'vbr';
  if ($('cfg-gop')) $('cfg-gop').value = String(opts.gopSeconds || 3);
  if ($('cfg-fec')) $('cfg-fec').value = String(opts.fecPercent ?? 15);
  if ($('cfg-source')) $('cfg-source').value = opts.source || 'ddagrab';
  if ($('cfg-encoder')) $('cfg-encoder').value = opts.encoderMode || 'auto';
  if ($('host-audio-source')) $('host-audio-source').value = opts.audioSource || 'wasapi';
  if ($('host-allow-loopback')) $('host-allow-loopback').checked = Boolean(opts.allowLoopback);
  if ($('host-nic') && opts.nic) $('host-nic').value = opts.nic;
}

function renderElevation() {
  const el = state.elevation || {};
  const pill = $('elevation-pill');
  const btnRestart = $('btn-restart-admin');
  if (!pill) return;
  if (el.elevated === true) {
    pill.textContent = '管理员高权限';
    pill.className = 'badge-pill ok';
    btnRestart?.classList.add('hidden');
  } else if (el.elevated === false) {
    pill.textContent = '普通用户权限';
    pill.className = 'badge-pill warn';
    btnRestart?.classList.remove('hidden');
  } else {
    pill.textContent = '权限未知';
    pill.className = 'badge-pill';
    btnRestart?.classList.add('hidden');
  }
}

function renderNics() {
  const valid = state.nics?.valid || [];
  const rejected = state.nics?.rejected || [];
  const hostSel = $('host-nic');
  const connSel = $('connect-nic');
  const prevHost = hostSel?.value || state.hostOptionsDraft?.nic || 'auto';
  const prevConn = connSel?.value || 'auto';

  const makeOptions = (firstLabel) => {
    const opts = [`<option value="auto">${firstLabel}</option>`];
    for (const nic of valid) {
      const label = nic.vpn ? `${nic.name} (${nic.ipv4} · VPN)` : `${nic.name} (${nic.ipv4})`;
      opts.push(`<option value="${escapeHtml(nic.name)}">${escapeHtml(label)}</option>`);
    }
    return opts.join('');
  };

  if (hostSel) {
    hostSel.innerHTML = makeOptions('自动优选校园物理网卡');
    hostSel.value = valid.some((n) => n.name === prevHost) ? prevHost : 'auto';
  }
  if (connSel) {
    connSel.innerHTML = makeOptions('自动选择校园物理网卡');
    connSel.value = valid.some((n) => n.name === prevConn) ? prevConn : 'auto';
  }

  const nicTable = $('nic-list-table');
  if (!nicTable) return;
  const rows = [];
  for (const n of valid) {
    rows.push(`
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">
            <span>${escapeHtml(n.name)}</span>
            <span class="badge-pill ok">${n.vpn ? '已授权校园 VPN' : '校园私网物理口'}</span>
          </div>
          <div class="list-item-sub mono">${escapeHtml(n.ipv4)} · ${escapeHtml(n.mac || '无 MAC')}</div>
        </div>
      </div>`);
  }
  for (const r of rejected) {
    const isMeta = String(r.ipv4 || '').startsWith('198.18.') || String(r.ipv4 || '').startsWith('198.19.');
    rows.push(`
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">
            <span>${escapeHtml(r.name)}</span>
            <span class="badge-pill ${isMeta ? 'danger' : 'warn'}">${isMeta ? '代理 TUN 已强拦截' : escapeHtml(r.reason || '已屏蔽')}</span>
          </div>
          <div class="list-item-sub mono">${escapeHtml(r.ipv4)}</div>
        </div>
      </div>`);
  }
  nicTable.innerHTML = rows.length ? rows.join('') : '<div class="empty-tip">未检测到可用局域网网卡。</div>';
}

function updatePairCountdownTick() {
  const st = state.hostState;
  const label = $('host-pair-countdown');
  if (!label) return;
  if (!st?.running || !st.pairCodeInfo?.expiresAtMs) {
    label.textContent = '--:--';
    return;
  }
  const remMs = Math.max(0, Number(st.pairCodeInfo.expiresAtMs) - Date.now());
  const totalSec = Math.floor(remMs / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  label.textContent = remMs > 0 ? `${mm}:${ss}` : '已过期，刷新中';
  if (remMs <= 0 && !state._pairRefreshInFlight) {
    state._pairRefreshInFlight = true;
    api.getHostState().then((fresh) => {
      applyHostState(fresh);
    }).catch(() => {}).finally(() => {
      state._pairRefreshInFlight = false;
    });
  }
}

function renderHostConfig() {
  const cfg = state.hostConfig;
  if (!cfg) return;
  if (!state.hostOptionsDraft) state.hostOptionsDraft = { ...(cfg.hostOptions || {}) };
  syncPresetCardsAndControls(state.hostOptionsDraft);

  if ($('cfg-auto-start-host')) $('cfg-auto-start-host').checked = Boolean(cfg.autoStartHost);
  if ($('cfg-launch-at-login')) $('cfg-launch-at-login').checked = Boolean(cfg.launchAtLogin);
  if ($('cfg-elevated-autostart')) $('cfg-elevated-autostart').checked = Boolean(cfg.elevatedAutostart);
  if ($('cfg-minimize-tray')) $('cfg-minimize-tray').checked = Boolean(cfg.minimizeToTray);
  if ($('cfg-allow-unattended-pin')) $('cfg-allow-unattended-pin').checked = Boolean(cfg.allowUnattendedFixedPin);
  if ($('fixed-pin-panel')) $('fixed-pin-panel').classList.toggle('hidden', !cfg.allowUnattendedFixedPin);
  if ($('host-unattended-badge')) $('host-unattended-badge').classList.toggle('hidden', !cfg.allowUnattendedFixedPin);
  if ($('host-pin-display')) $('host-pin-display').textContent = cfg.permanentPin || '******';
  if ($('cfg-shortcut-prefix')) $('cfg-shortcut-prefix').value = cfg.shortcutPrefix === 'alt_shift' ? 'alt_shift' : 'ctrl_alt_shift';
  if ($('cfg-allow-campus-vpn')) $('cfg-allow-campus-vpn').checked = Boolean(cfg.allowCampusVpn);

  const wizard = $('onboarding-wizard');
  if (wizard) wizard.classList.toggle('hidden', Boolean(cfg.onboarded));
}

function applyHostState(nextState) {
  state.hostState = nextState;
  const st = nextState || {};
  const running = Boolean(st.running);
  const starting = Boolean(st.starting);

  const badge = $('host-status-badge');
  const toggleBtn = $('btn-host-toggle');
  const sideDot = $('sidebar-host-dot');
  const sideText = $('sidebar-host-text');

  if (starting) {
    badge.textContent = '启动中';
    badge.className = 'badge warn';
    toggleBtn.disabled = true;
    toggleBtn.querySelector('span').textContent = '正在启动...';
    sideDot.className = 'dot warn';
    sideText.textContent = '共享启动中...';
  } else if (running) {
    badge.textContent = '共享中';
    badge.className = 'badge ok';
    toggleBtn.disabled = false;
    toggleBtn.querySelector('span').textContent = '停止本机共享';
    sideDot.className = 'dot ok';
    sideText.textContent = '共享已就绪';
  } else {
    badge.textContent = st.error ? '启动失败' : '未启动';
    badge.className = st.error ? 'badge danger' : 'badge';
    toggleBtn.disabled = false;
    toggleBtn.querySelector('span').textContent = '开启本机共享';
    sideDot.className = 'dot';
    sideText.textContent = '共享未启动';
  }

  const activeCount = Number(st.activeClients ?? 0);
  const clients = Array.isArray(st.clients) ? st.clients : [];
  const activeBanner = $('active-control-banner');
  if (activeBanner) {
    activeBanner.classList.toggle('hidden', !(running && activeCount > 0));
    if (running && activeCount > 0) {
      const names = clients.map((c) => c.clientName || c.remoteIp || '远程设备').slice(0, 3).join('、');
      $('active-control-title').textContent = `正在被 ${names || `${activeCount} 台设备`} 远程控制（共 ${activeCount} 台）`;
    }
  }
  if ($('host-clients-bar')) {
    $('host-clients-bar').textContent = running
      ? `当前活动连接：${activeCount} 台${clients.length ? ` (${clients.map((c) => c.remoteIp || c.clientName).join(', ')})` : ''}`
      : '当前活动连接：0 台';
  }

  const ca = st.caStatus || {};
  $('ca-upgrade-banner')?.classList.toggle('hidden', !ca.isLegacy);
  if ($('ca-sha-display')) $('ca-sha-display').textContent = ca.sha256 ? `${ca.sha256.slice(0, 20)}...` : '将在首次启动时自动生成';
  if ($('ca-legacy-display')) {
    $('ca-legacy-display').textContent = ca.exists
      ? (ca.isLegacy ? '旧版通用 CA（建议立即升级）' : '已启用 RFC 5280 私网限制 Root CA')
      : '尚未签发';
  }

  $('autostart-prompt-banner')?.classList.toggle('hidden', !st.shouldPromptAutoStart);

  const fw = st.firewall || {};
  const fwBadge = $('host-firewall-badge');
  const fwText = $('host-firewall-text');
  if (fwBadge && fwText) {
    if (fw.ok === true) {
      fwBadge.textContent = '防火墙已放行';
      fwBadge.className = 'badge-pill ok';
      fwText.textContent = 'TCP 48443 / UDP 48444 仅限私网放行规则正常';
    } else if (fw.ok === false) {
      fwBadge.textContent = '可能被防火墙拦截';
      fwBadge.className = 'badge-pill warn';
      fwText.textContent = fw.reason || '建议点击右侧“修复防火墙规则”放行校园私网端口';
    } else {
      fwBadge.textContent = '防火墙待检测';
      fwBadge.className = 'badge-pill';
      fwText.textContent = 'TCP 48443 / UDP 48444 校园私网规则';
    }
  }

  const pairCode = st.pairCodeInfo?.pairCode || st.info?.pairCode || '';
  if ($('host-pair-code')) $('host-pair-code').textContent = running && pairCode ? pairCode : '------';
  if ($('btn-rotate-paircode')) $('btn-rotate-paircode').disabled = !running;
  if ($('btn-copy-paircode')) $('btn-copy-paircode').disabled = !(running && pairCode);
  if ($('btn-copy-uri')) $('btn-copy-uri').disabled = !(running && st.info?.uri);

  const qrImg = $('host-qr-img');
  const qrPh = $('host-qr-placeholder');
  if (running && st.qrDataUrl) {
    qrImg.src = st.qrDataUrl;
    qrImg.classList.remove('hidden');
    qrPh.classList.add('hidden');
  } else {
    qrImg.classList.add('hidden');
    qrPh.classList.remove('hidden');
    qrPh.textContent = st.error ? `共享异常：${st.error}` : '开启共享后生成 v2 二维码';
  }

  const eps = st.info?.endpoints || [];
  const epList = $('host-endpoints-list');
  if (epList) {
    epList.innerHTML = eps.length
      ? eps.map((e) => `<li class="mono">${escapeHtml(e.ip)}:${e.httpsPort} (UDP ${e.udpPort})</li>`).join('')
      : '<li class="muted">共享服务未启动</li>';
  }
  const primaryEp = eps[0];
  const harmonyUrl = running && primaryEp?.ip
    ? `https://${primaryEp.ip}:${primaryEp.httpsPort || 48443}/harmony/`
    : '';
  const harmonyUrlEl = $('host-harmony-url');
  if (harmonyUrlEl) {
    harmonyUrlEl.textContent = harmonyUrl || 'https://<LAN-IP>:<port>/harmony/';
  }
  const copyHarmonyBtn = $('btn-copy-harmony-url');
  if (copyHarmonyBtn) {
    copyHarmonyBtn.disabled = !harmonyUrl;
    copyHarmonyBtn.dataset.copyUrl = harmonyUrl;
  }

  renderDisplayBar(st);
  renderLogs(st.logs || []);
  updatePairCountdownTick();
}

function renderDisplayBar(st) {
  const bar = $('host-display-bar');
  const cur = $('host-display-current');
  const btns = $('host-display-buttons');
  if (!bar || !cur || !btns) return;
  const disp = st?.status?.displays?.[0] || st?.status?.display || null;
  if (!st?.running || !disp) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  cur.textContent = `${disp.width || '-'}×${disp.height || '-'} @ ${disp.currentHz || disp.refreshRate || '-'}Hz`;
  const rates = Array.isArray(disp.supportedRates) ? disp.supportedRates : [60, 120, 144];
  btns.innerHTML = rates.slice(0, 4).map((hz) => `
    <button class="btn tiny ghost" type="button" data-hz="${Number(hz)}" data-display-id="${escapeHtml(disp.id || '')}">${Number(hz)}Hz</button>`).join('');
}

function renderLogs(logs) {
  const box = $('host-logs-box');
  if (!box) return;
  box.innerHTML = logs.map((l) => `<div class="log-line ${escapeHtml(l.level || 'info')}">[${escapeHtml(l.ts || '')}] ${escapeHtml(l.message || '')}</div>`).join('');
  box.scrollTop = box.scrollHeight;
}

function appendSingleLog(entry) {
  const box = $('host-logs-box');
  if (!box || !entry) return;
  const div = document.createElement('div');
  div.className = `log-line ${entry.level || 'info'}`;
  div.textContent = `[${entry.ts || ''}] ${entry.message || ''}`;
  box.appendChild(div);
  while (box.children.length > 160) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

async function refreshSharedFiles() {
  try {
    const [files, dir] = await Promise.all([api.listSharedFiles(), api.getReceiveDir()]);
    state.sharedFiles = Array.isArray(files) ? files : [];
    state.receiveDir = dir || '';
    if ($('receive-dir-path')) $('receive-dir-path').textContent = state.receiveDir || '-';
    renderSharedFiles();
  } catch {}
}

function renderSharedFiles() {
  const box = $('shared-files-list');
  if (!box) return;
  if (!state.sharedFiles.length) {
    box.innerHTML = '<div class="empty-tip">尚未添加共享文件；开启共享后可生成局域网下载链接。</div>';
    return;
  }
  const ep = state.hostState?.info?.endpoints?.[0];
  box.innerHTML = state.sharedFiles.map((f) => {
    const url = ep ? `https://${ep.ip}:${ep.httpsPort}/api/files/shared/${encodeURIComponent(f.id)}` : `/api/files/shared/${f.id}`;
    return `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">
            <span>${escapeHtml(f.name)}</span>
            <span class="badge-pill">${formatBytes(f.sizeBytes)}</span>
          </div>
          <div class="list-item-sub mono">ID: ${escapeHtml(f.id)} · ${escapeHtml(url)}</div>
        </div>
        <div class="inline-actions">
          <button class="btn tiny ghost" type="button" data-copy-file-url="${escapeHtml(url)}">复制下载链接</button>
          <button class="btn tiny danger" type="button" data-remove-shared="${escapeHtml(f.id)}">移除</button>
        </div>
      </div>`;
  }).join('');
}

async function refreshTrustedDevices() {
  try {
    const list = await api.listTrustedDevices();
    state.trustedDevices = Array.isArray(list) ? list : [];
    const box = $('trusted-devices-list');
    if (!box) return;
    if (!state.trustedDevices.length) {
      box.innerHTML = '<div class="empty-tip">暂无已信任的远控设备。</div>';
      return;
    }
    box.innerHTML = state.trustedDevices.map((d) => `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">
            <span>${escapeHtml(d.deviceName || '未命名设备')}</span>
            <span class="badge-pill">${escapeHtml(d.deviceType || 'client')}</span>
          </div>
          <div class="list-item-sub">最近 IP：<span class="mono">${escapeHtml(d.lastIp || '-')}</span> · 最近在线：${escapeHtml(formatTime(d.lastSeenAt || d.createdAt))}</div>
        </div>
        <button class="btn tiny danger" type="button" data-revoke-device="${escapeHtml(d.deviceId)}">吊销设备</button>
      </div>`).join('');
  } catch {}
}

async function refreshAuditLogs() {
  try {
    const list = await api.getAuditLog(100);
    state.auditLogs = Array.isArray(list) ? list : [];
    const box = $('audit-log-list');
    if (!box) return;
    if (!state.auditLogs.length) {
      box.innerHTML = '<div class="empty-tip">暂无安全审计事件。</div>';
      return;
    }
    box.innerHTML = state.auditLogs.map((ev) => `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">
            <span>${escapeHtml(AUDIT_LABELS[ev.event] || ev.event)}</span>
            <span class="muted mono">${escapeHtml(formatTime(ev.ts))}</span>
          </div>
          <div class="list-item-sub">${escapeHtml([
            ev.clientName ? `设备=${ev.clientName}` : '',
            ev.remoteIp ? `IP=${ev.remoteIp}` : '',
            ev.reason ? `详情=${ev.reason}` : '',
          ].filter(Boolean).join(' · ') || '系统事件')}</div>
        </div>
      </div>`).join('');
  } catch {}
}

function renderSavedDevices() {
  const box = $('saved-devices-list');
  if (!box) return;
  if (!state.savedDevices.length) {
    box.innerHTML = '<div class="empty-tip">暂无已保存主机，首次配对成功后自动加入。</div>';
    return;
  }
  box.innerHTML = state.savedDevices.map((d) => {
    const onlineMatch = state.mdnsHosts.find((m) => (d.hostId && m.hostId === d.hostId) || m.ip === d.host);
    const hasToken = Boolean(d.deviceToken);
    return `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">
            <span>${escapeHtml(d.name || d.host)}</span>
            ${hasToken ? '<span class="badge-pill ok">信任免密</span>' : ''}
            ${onlineMatch ? '<span class="badge-pill ok">在线</span>' : ''}
          </div>
          <div class="list-item-sub mono">${escapeHtml(d.host)}:${Number(d.port || 48443)}${d.mac ? ` · MAC ${escapeHtml(d.mac)}` : ''}</div>
        </div>
        <div class="inline-actions">
          <button class="btn tiny primary" type="button" data-connect-saved="${escapeHtml(d.id)}">直连</button>
          ${d.mac ? `<button class="btn tiny ghost" type="button" data-wol-saved="${escapeHtml(d.id)}">WoL 唤醒</button>` : ''}
          <button class="btn tiny danger" type="button" data-del-saved="${escapeHtml(d.id)}">删除</button>
        </div>
      </div>`;
  }).join('');
}

function renderMdnsHosts() {
  const box = $('mdns-list');
  const countBadge = $('mdns-count-badge');
  if (countBadge) countBadge.textContent = `${state.mdnsHosts.length} 台在线`;
  if (!box) return;
  if (!state.mdnsHosts.length) {
    box.innerHTML = '<div class="empty-tip">暂未发现同网段在线主机。可点击“扫描校园网主机”或直接输入 IP / 粘贴配对链接。</div>';
    return;
  }
  box.innerHTML = state.mdnsHosts.map((m, idx) => {
    const saved = state.savedDevices.find((d) => d.hostId && m.hostId === d.hostId && d.deviceToken);
    return `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">
            <span>${escapeHtml(m.hostName || m.name || m.ip)}</span>
            ${saved ? '<span class="badge-pill ok">已信任免密</span>' : '<span class="badge-pill">需输入配对码</span>'}
          </div>
          <div class="list-item-sub mono">${escapeHtml(m.ip)}:${Number(m.httpsPort || 48443)}</div>
        </div>
        <div class="inline-actions">
          <button class="btn tiny ghost" type="button" data-fill-mdns="${idx}">填入</button>
          ${saved ? `<button class="btn tiny primary" type="button" data-connect-mdns="${idx}">免密连接</button>` : ''}
        </div>
      </div>`;
  }).join('');
}

function renderClientState(st) {
  state.clientState = st || { connected: false, meta: null };
  const connected = Boolean(state.clientState.connected);
  const badge = $('client-status-badge');
  const discBtn = $('btn-client-disconnect');
  const sideDot = $('sidebar-client-dot');
  const sideText = $('sidebar-client-text');

  if (badge) {
    badge.textContent = connected ? `已连接 ${state.clientState.meta?.host || ''}` : '空闲';
    badge.className = connected ? 'badge ok' : 'badge';
  }
  discBtn?.classList.toggle('hidden', !connected);
  if (sideDot) sideDot.className = connected ? 'dot ok' : 'dot';
  if (sideText) sideText.textContent = connected ? `远控：${state.clientState.meta?.hostName || state.clientState.meta?.host || ''}` : '远控窗口空闲';
}

function openDiagModal(prefillIp = '') {
  const modal = $('diag-modal');
  if (!modal) return;
  if ($('diag-target-ip')) {
    $('diag-target-ip').value = prefillIp || $('connect-host')?.value?.trim() || state.hostState?.info?.endpoints?.[0]?.ip || '';
  }
  if ($('diag-target-port')) {
    $('diag-target-port').value = $('connect-port')?.value || '48443';
  }
  modal.classList.remove('hidden');
}

function renderConnectivityStages(res) {
  const box = $('diag-stages-container');
  const summary = $('diag-summary-box');
  if (!box) return;
  const stages = Array.isArray(res?.stages) ? res.stages : [];
  if (stages.length > 0) {
    box.innerHTML = stages.map((st, idx) => {
      const ok = st.ok === true;
      const status = st.status || (ok ? 'pass' : 'fail');
      const cls = status === 'pass' ? 'ok' : (status === 'warn' || status === 'skipped' ? 'warn' : 'fail');
      const badgeLabel = status === 'pass' ? '通过' : (status === 'warn' ? '注意' : (status === 'skipped' ? '已跳过' : '阻断'));
      return `
        <div class="stage-card ${cls}">
          <div class="list-item-title">
            <span>阶段 ${st.stage || (idx + 1)}：${escapeHtml(st.title || st.name || '检查项')}</span>
            <span class="badge-pill ${cls === 'ok' ? 'ok' : (cls === 'warn' ? 'warn' : 'danger')}">${badgeLabel}</span>
          </div>
          <div class="list-item-sub">${escapeHtml(st.message || st.detail || '')}</div>
          ${st.suggestion ? `<div class="muted">建议：${escapeHtml(st.suggestion)}</div>` : ''}
        </div>`;
    }).join('');
  } else {
    box.innerHTML = `<pre class="diag-output">${escapeHtml(JSON.stringify(res, null, 2))}</pre>`;
  }
  if (summary) {
    const card = res?.summaryCard;
    const summaryText = card
      ? `${card.title ? `${card.title}：` : ''}${card.message || ''}${card.suggestion ? ` (${card.suggestion})` : ''}`
      : (res?.summary || (res?.ok !== false ? '三阶段校园网诊断全部通过。' : '检测到阻断或注意事项，请按上方建议调整。'));
    const okTone = card ? card.severity === 'ok' : (res?.ok !== false && stages.every((s) => s.ok !== false));
    summary.textContent = summaryText;
    summary.className = `feedback ${okTone ? 'ok' : 'err'}`;
  }
}

async function handleQuickConnect(connectOpts, label) {
  setConnectFeedback(`正在连接 ${label || connectOpts.host || ''}...`);
  try {
    const res = await api.connectClient(connectOpts);
    setConnectFeedback(`已建立 ${String(res?.meta?.transport || '').toUpperCase()} 会话并打开远控窗口`, 'ok');
    state.savedDevices = await api.listDevices();
    renderSavedDevices();
  } catch (err) {
    setConnectFeedback(`连接失败：${err?.message || err}`, 'err');
  }
}

function wireEvents() {
  document.querySelectorAll('.nav-item[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));
  });
  document.querySelectorAll('.subtab-btn[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => activateSubtab(btn.dataset.subtab));
  });

  $('btn-jump-video-settings')?.addEventListener('click', () => {
    activateTab('settings');
    activateSubtab('video');
  });

  $('btn-wizard-host')?.addEventListener('click', async () => {
    state.hostConfig = await api.updateHostConfig({ onboarded: true, role: 'host' });
    renderHostConfig();
    activateTab('home');
  });
  $('btn-wizard-client')?.addEventListener('click', async () => {
    state.hostConfig = await api.updateHostConfig({ onboarded: true, role: 'client' });
    renderHostConfig();
    activateTab('connect');
  });
  $('btn-wizard-skip')?.addEventListener('click', async () => {
    state.hostConfig = await api.updateHostConfig({ onboarded: true });
    renderHostConfig();
  });
  $('btn-reopen-wizard')?.addEventListener('click', () => $('onboarding-wizard')?.classList.remove('hidden'));

  $('btn-restart-admin')?.addEventListener('click', () => api.restartAsAdmin().catch((e) => appendSingleLog({ ts: 'UI', level: 'error', message: e.message })));
  $('btn-upgrade-ca')?.addEventListener('click', async () => {
    if (!confirm('确认将 Root CA 升级为 365 天私有网段限制版？已信任设备的证书指纹将在重新连接时更新。')) return;
    await api.rotateCa().catch((e) => alert(`升级失败: ${e.message}`));
  });
  $('btn-disconnect-all-clients')?.addEventListener('click', () => api.disconnectAllClients().catch(() => {}));
  $('btn-enable-autostart-banner')?.addEventListener('click', async () => {
    state.hostConfig = await api.updateHostConfig({ autoStartHost: true, autoStartPrompted: true });
    renderHostConfig();
  });
  $('btn-dismiss-autostart-banner')?.addEventListener('click', async () => {
    state.hostConfig = await api.updateHostConfig({ autoStartPrompted: true });
    $('autostart-prompt-banner')?.classList.add('hidden');
  });
  $('btn-fix-fw')?.addEventListener('click', () => api.fixFirewall().catch((e) => alert(`修复防火墙失败: ${e.message}`)));

  $('btn-host-toggle')?.addEventListener('click', async () => {
    if (state.hostState?.running || state.hostState?.starting) {
      await api.stopHost().catch(() => {});
    } else {
      const opts = collectHostOptionsFromUi();
      state.hostOptionsDraft = opts;
      await api.startHost(opts).catch((e) => appendSingleLog({ ts: 'UI', level: 'error', message: e.message }));
    }
  });

  $('btn-rotate-paircode')?.addEventListener('click', async () => {
    try {
      await api.rotatePairCode();
      applyHostState(await api.getHostState());
    } catch (e) {
      alert(e.message || String(e));
    }
  });
  $('btn-copy-paircode')?.addEventListener('click', () => {
    const code = state.hostState?.pairCodeInfo?.pairCode || state.hostState?.info?.pairCode;
    if (code) api.copyText(code);
  });
  $('btn-copy-uri')?.addEventListener('click', () => {
    if (state.hostState?.info?.uri) api.copyText(state.hostState.info.uri);
  });
  let harmonyCopyTimer = null;
  $('btn-copy-harmony-url')?.addEventListener('click', async () => {
    const btn = $('btn-copy-harmony-url');
    const url = btn?.dataset?.copyUrl;
    if (!url) return;
    await api.copyText(url);
    btn.textContent = '已复制';
    if (harmonyCopyTimer) clearTimeout(harmonyCopyTimer);
    harmonyCopyTimer = setTimeout(() => {
      if ($('btn-copy-harmony-url')) $('btn-copy-harmony-url').textContent = '复制地址';
    }, 1200);
  });

  document.querySelectorAll('#quick-preset-cards [data-preset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = PRESET_MAP[btn.dataset.preset] || PRESET_MAP.balanced;
      state.hostOptionsDraft = { ...collectHostOptionsFromUi(), ...p };
      syncPresetCardsAndControls(state.hostOptionsDraft);
      state.hostConfig = await api.updateHostConfig({ hostOptions: state.hostOptionsDraft });
    });
  });

  const saveQuickHostFields = async () => {
    state.hostOptionsDraft = collectHostOptionsFromUi();
    state.hostConfig = await api.updateHostConfig({ hostOptions: state.hostOptionsDraft });
  };
  ['host-nic', 'host-audio-source', 'host-allow-loopback'].forEach((id) => {
    $(id)?.addEventListener('change', saveQuickHostFields);
  });

  $('host-display-buttons')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-hz]');
    if (!btn) return;
    await api.setDisplayRefreshRate({ displayId: btn.dataset.displayId || undefined, hz: Number(btn.dataset.hz) }).catch((e) => alert(e.message));
  });

  // File transfer UI
  $('btn-open-receive-dir')?.addEventListener('click', () => api.openReceiveDir().catch(() => {}));
  $('btn-add-shared-file')?.addEventListener('click', async () => {
    const res = await api.addSharedFile().catch((e) => ({ ok: false, error: e.message }));
    if (res?.sharedFiles) {
      state.sharedFiles = res.sharedFiles;
      renderSharedFiles();
    } else if (!res?.canceled) {
      await refreshSharedFiles();
    }
  });
  $('shared-files-list')?.addEventListener('click', async (ev) => {
    const cp = ev.target.closest('[data-copy-file-url]');
    if (cp) {
      await api.copyText(cp.dataset.copyFileUrl);
      cp.textContent = '已复制';
      setTimeout(() => { cp.textContent = '复制下载链接'; }, 1200);
      return;
    }
    const rm = ev.target.closest('[data-remove-shared]');
    if (rm) {
      const res = await api.removeSharedFile(rm.dataset.removeShared).catch(() => null);
      if (res?.sharedFiles) state.sharedFiles = res.sharedFiles;
      renderSharedFiles();
    }
  });

  // Connect tab
  $('btn-parse-uri')?.addEventListener('click', async () => {
    const raw = $('connect-uri-input')?.value?.trim();
    if (!raw) return setConnectFeedback('请先粘贴 campusrdp:// 配对链接', 'err');
    try {
      const parsed = await api.parsePairingUri(raw);
      state.parsedTarget = parsed;
      const ep = parsed.endpoints?.[0] || {};
      if (ep.ip && $('connect-host')) $('connect-host').value = ep.ip;
      if (ep.httpsPort && $('connect-port')) $('connect-port').value = String(ep.httpsPort);
      const code = parsed.pairCode || parsed.pin || '';
      if (code && $('connect-pin')) $('connect-pin').value = code;
      if (parsed.hostName && $('connect-save-name') && !$('connect-save-name').value) {
        $('connect-save-name').value = parsed.hostName;
      }
      setConnectFeedback(`解析成功：${parsed.hostName || ep.ip} (${parsed.pairCode ? '5分钟动态码' : '配对链接'})`, 'ok');
    } catch (e) {
      state.parsedTarget = null;
      setConnectFeedback(`链接无效：${e.message || e}`, 'err');
    }
  });

  $('btn-connect-now')?.addEventListener('click', async () => {
    const rawUri = $('connect-uri-input')?.value?.trim();
    const host = $('connect-host')?.value?.trim();
    const port = Number($('connect-port')?.value || 48443);
    const pinOrPair = $('connect-pin')?.value?.trim() || '';
    const transport = $('connect-transport')?.value || 'auto';
    const nic = $('connect-nic')?.value || 'auto';
    const save = Boolean($('connect-save-device')?.checked);
    const saveName = $('connect-save-name')?.value?.trim() || undefined;

    if (rawUri && !state.parsedTarget) {
      try { state.parsedTarget = await api.parsePairingUri(rawUri); } catch {}
    }

    const p = state.parsedTarget;
    if (p) {
      await handleQuickConnect({
        uri: rawUri,
        pin: !p.pairCode && pinOrPair ? pinOrPair : undefined,
        pairCode: p.pairCode || (/^\d{6}$/.test(pinOrPair) ? pinOrPair : undefined),
        certSha256: p.certSha256,
        hostId: p.hostId,
        mac: p.mac,
        transport,
        nic,
        save,
        saveName,
      }, host || rawUri);
      return;
    }

    if (!host) return setConnectFeedback('请填写目标主机 IP 或粘贴配对链接', 'err');
    const matchedSaved = state.savedDevices.find((d) => d.host === host && Number(d.port || 48443) === port);
    await handleQuickConnect({
      host,
      port,
      pairCode: !matchedSaved?.deviceToken && /^\d{6}$/.test(pinOrPair) ? pinOrPair : undefined,
      pin: pinOrPair || matchedSaved?.pin || undefined,
      deviceId: matchedSaved?.deviceId,
      deviceToken: !pinOrPair ? matchedSaved?.deviceToken : undefined,
      certSha256: matchedSaved?.certSha256,
      hostId: matchedSaved?.hostId,
      mac: matchedSaved?.mac,
      savedRecordId: matchedSaved?.id,
      transport,
      nic,
      save,
      saveName,
    }, host);
  });

  $('btn-mdns-scan')?.addEventListener('click', async () => {
    setConnectFeedback('正在扫描校园局域网 mDNS 主机...');
    try {
      const res = await api.discoverMdns();
      state.mdnsHosts = Array.isArray(res?.hosts) ? res.hosts : [];
      renderMdnsHosts();
      renderSavedDevices();
      setConnectFeedback(`扫描完成，发现 ${state.mdnsHosts.length} 台在线主机`, 'ok');
    } catch (e) {
      setConnectFeedback(`扫描失败：${e.message || e}`, 'err');
    }
  });

  $('mdns-list')?.addEventListener('click', async (ev) => {
    const fillBtn = ev.target.closest('[data-fill-mdns]');
    if (fillBtn) {
      const m = state.mdnsHosts[Number(fillBtn.dataset.fillMdns)];
      if (!m) return;
      state.parsedTarget = null;
      $('connect-uri-input').value = '';
      $('connect-host').value = m.ip || '';
      $('connect-port').value = String(m.httpsPort || 48443);
      if (m.hostName) $('connect-save-name').value = m.hostName;
      setConnectFeedback(`已填入 ${m.hostName || m.ip}，请输入配对码或点击免密连接`, 'ok');
      return;
    }
    const connBtn = ev.target.closest('[data-connect-mdns]');
    if (connBtn) {
      const m = state.mdnsHosts[Number(connBtn.dataset.connectMdns)];
      const saved = m ? state.savedDevices.find((d) => d.hostId && d.hostId === m.hostId && d.deviceToken) : null;
      if (!m || !saved) return;
      await handleQuickConnect({
        host: m.ip,
        port: Number(m.httpsPort || 48443),
        udpPort: Number(m.udpPort || 48444),
        hostId: m.hostId,
        deviceId: saved.deviceId,
        deviceToken: saved.deviceToken,
        certSha256: m.certSha256 || saved.certSha256,
        mac: m.mac || saved.mac,
        savedRecordId: saved.id,
        transport: $('connect-transport')?.value || 'auto',
        nic: $('connect-nic')?.value || 'auto',
      }, m.hostName || m.ip);
    }
  });

  $('saved-devices-list')?.addEventListener('click', async (ev) => {
    const connBtn = ev.target.closest('[data-connect-saved]');
    if (connBtn) {
      const d = state.savedDevices.find((x) => x.id === connBtn.dataset.connectSaved);
      if (!d) return;
      await handleQuickConnect({
        savedRecordId: d.id,
        hostId: d.hostId,
        host: d.host,
        port: Number(d.port || 48443),
        udpPort: Number(d.udpPort || 48444),
        pin: d.pin || undefined,
        deviceId: d.deviceId,
        deviceToken: d.deviceToken || undefined,
        certSha256: d.certSha256,
        mac: d.mac,
        transport: d.transport || $('connect-transport')?.value || 'auto',
        nic: d.nic || $('connect-nic')?.value || 'auto',
        saveName: d.name,
      }, d.name || d.host);
      return;
    }
    const wolBtn = ev.target.closest('[data-wol-saved]');
    if (wolBtn) {
      const d = state.savedDevices.find((x) => x.id === wolBtn.dataset.wolSaved);
      if (!d?.mac) return;
      try {
        await api.sendWol({ mac: d.mac });
        setConnectFeedback(`已向 ${d.name || d.host} (${d.mac}) 发送 WoL 魔术包，请等待约 15 秒后连接。`, 'ok');
      } catch (e) {
        setConnectFeedback(`WoL 唤醒失败：${e.message || e}`, 'err');
      }
      return;
    }
    const delBtn = ev.target.closest('[data-del-saved]');
    if (delBtn) {
      state.savedDevices = await api.deleteDevice(delBtn.dataset.delSaved);
      renderSavedDevices();
    }
  });

  $('btn-client-disconnect')?.addEventListener('click', () => api.disconnectClient().catch(() => {}));

  // Diagnostic modal
  $('btn-home-diag')?.addEventListener('click', () => openDiagModal(''));
  $('btn-open-diag-modal')?.addEventListener('click', () => openDiagModal());
  $('btn-settings-diag')?.addEventListener('click', () => openDiagModal(''));
  $('btn-close-diag')?.addEventListener('click', () => $('diag-modal')?.classList.add('hidden'));
  $('btn-run-diag')?.addEventListener('click', async () => {
    const box = $('diag-stages-container');
    const summary = $('diag-summary-box');
    if (box) box.innerHTML = '<div class="empty-tip">正在执行三阶段诊断，请稍候...</div>';
    if (summary) summary.textContent = '';
    try {
      const res = await api.runConnectivityCheck({
        targetIp: $('diag-target-ip')?.value?.trim() || undefined,
        httpsPort: Number($('diag-target-port')?.value || 48443),
        localNic: $('connect-nic')?.value || $('host-nic')?.value || 'auto',
        allowCampusVpn: Boolean($('cfg-allow-campus-vpn')?.checked),
      });
      renderConnectivityStages(res);
    } catch (e) {
      if (box) box.innerHTML = '';
      if (summary) {
        summary.textContent = `诊断异常：${e.message || e}`;
        summary.className = 'feedback err';
      }
    }
  });

  // Settings -> general & security
  $('cfg-auto-start-host')?.addEventListener('change', async (e) => {
    state.hostConfig = await api.updateHostConfig({ autoStartHost: Boolean(e.target.checked) });
  });
  $('cfg-minimize-tray')?.addEventListener('change', async (e) => {
    state.hostConfig = await api.updateHostConfig({ minimizeToTray: Boolean(e.target.checked) });
  });
  $('cfg-launch-at-login')?.addEventListener('change', async (e) => {
    try {
      await api.setAutostart({ enabled: Boolean(e.target.checked), elevated: Boolean($('cfg-elevated-autostart')?.checked) });
    } catch (err) {
      e.target.checked = !e.target.checked;
      alert(`设置开机自启失败: ${err.message}`);
    }
  });
  $('cfg-elevated-autostart')?.addEventListener('change', async (e) => {
    if (!$('cfg-launch-at-login')?.checked) return;
    try {
      await api.setAutostart({ enabled: true, elevated: Boolean(e.target.checked) });
    } catch (err) {
      e.target.checked = !e.target.checked;
      alert(`切换高权限计划任务失败: ${err.message}`);
    }
  });

  $('cfg-allow-unattended-pin')?.addEventListener('change', async (e) => {
    const enabled = Boolean(e.target.checked);
    state.hostConfig = await api.updateHostConfig({ allowUnattendedFixedPin: enabled });
    renderHostConfig();
  });
  $('btn-copy-pin')?.addEventListener('click', () => {
    if (state.hostConfig?.permanentPin) api.copyText(state.hostConfig.permanentPin);
  });
  $('btn-save-pin')?.addEventListener('click', async () => {
    const pin = $('cfg-custom-pin')?.value?.trim();
    try {
      await api.setPin(pin);
      $('cfg-custom-pin').value = '';
      state.hostConfig = await api.getHostConfig();
      renderHostConfig();
      alert('固定连接码 PIN 已更新。');
    } catch (err) {
      alert(err.message || String(err));
    }
  });
  $('btn-regen-pin')?.addEventListener('click', async () => {
    try {
      await api.regeneratePin();
      state.hostConfig = await api.getHostConfig();
      renderHostConfig();
    } catch (err) {
      alert(err.message || String(err));
    }
  });

  $('btn-refresh-trusted')?.addEventListener('click', refreshTrustedDevices);
  $('trusted-devices-list')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-revoke-device]');
    if (!btn) return;
    await api.revokeTrustedDevice(btn.dataset.revokeDevice).catch(() => {});
    await refreshTrustedDevices();
    await refreshAuditLogs();
  });
  $('btn-refresh-audit')?.addEventListener('click', refreshAuditLogs);

  // Settings -> video & input
  $('cfg-preset-id')?.addEventListener('change', (e) => {
    const p = PRESET_MAP[e.target.value];
    if (p) {
      state.hostOptionsDraft = { ...collectHostOptionsFromUi(), ...p };
      syncPresetCardsAndControls(state.hostOptionsDraft);
    }
  });
  $('cfg-shortcut-prefix')?.addEventListener('change', async (e) => {
    state.hostConfig = await api.updateHostConfig({ shortcutPrefix: e.target.value });
  });
  $('btn-save-video-only')?.addEventListener('click', async () => {
    state.hostOptionsDraft = collectHostOptionsFromUi();
    state.hostConfig = await api.updateHostConfig({
      hostOptions: state.hostOptionsDraft,
      shortcutPrefix: $('cfg-shortcut-prefix')?.value || 'ctrl_alt_shift',
    });
    syncPresetCardsAndControls(state.hostOptionsDraft);
  });
  $('btn-apply-video-restart')?.addEventListener('click', async () => {
    state.hostOptionsDraft = collectHostOptionsFromUi();
    state.hostConfig = await api.updateHostConfig({
      hostOptions: state.hostOptionsDraft,
      shortcutPrefix: $('cfg-shortcut-prefix')?.value || 'ctrl_alt_shift',
    });
    syncPresetCardsAndControls(state.hostOptionsDraft);
    if (state.hostState?.running) await api.startHost(state.hostOptionsDraft).catch((e) => alert(e.message));
  });

  // Settings -> advanced
  $('cfg-allow-campus-vpn')?.addEventListener('change', async (e) => {
    const allow = Boolean(e.target.checked);
    state.hostConfig = await api.updateHostConfig({ allowCampusVpn: allow });
    state.nics = await api.listNics({ allowCampusVpn: allow }).catch(() => state.nics);
    renderNics();
  });
  $('btn-refresh-nics')?.addEventListener('click', async () => {
    state.nics = await api.listNics({ allowCampusVpn: Boolean($('cfg-allow-campus-vpn')?.checked) });
    renderNics();
  });
  $('btn-check-firewall')?.addEventListener('click', async () => {
    const res = await api.checkFirewall().catch((e) => ({ ok: false, reason: e.message }));
    if ($('firewall-diag-box')) $('firewall-diag-box').textContent = JSON.stringify(res, null, 2);
  });
  $('btn-fix-firewall-adv')?.addEventListener('click', async () => {
    const res = await api.fixFirewall().catch((e) => ({ ok: false, error: e.message }));
    if ($('firewall-diag-box')) $('firewall-diag-box').textContent = JSON.stringify(res, null, 2);
  });
  $('btn-rotate-ca')?.addEventListener('click', async () => {
    if (!confirm('确认轮换本机 Root CA 证书？旧连接需重新配对或更新指纹。')) return;
    const res = await api.rotateCa().catch((e) => ({ ok: false, error: e.message }));
    if ($('firewall-diag-box')) $('firewall-diag-box').textContent = JSON.stringify(res, null, 2);
  });
  $('btn-clear-logs')?.addEventListener('click', () => {
    if ($('host-logs-box')) $('host-logs-box').innerHTML = '';
  });
}

async function init() {
  wireEvents();
  api.onHostStateChanged((st) => applyHostState(st));
  api.onHostConfigChanged((cfg) => {
    state.hostConfig = cfg;
    renderHostConfig();
  });
  api.onHostLog((entry) => appendSingleLog(entry));
  api.onClientStateChanged((st) => renderClientState(st));
  api.onElevationChanged((el) => {
    state.elevation = el;
    renderElevation();
  });

  const [info, cfg, hostSt, elevation, devices, clientSt] = await Promise.all([
    api.getAppInfo(),
    api.getHostConfig(),
    api.getHostState(),
    api.getElevationStatus(),
    api.listDevices(),
    api.getClientState(),
  ]);

  state.appInfo = info;
  state.hostConfig = cfg;
  state.elevation = elevation;
  state.savedDevices = Array.isArray(devices) ? devices : [];
  state.nics = await api.listNics({ allowCampusVpn: Boolean(cfg?.allowCampusVpn) }).catch(() => ({ valid: [], rejected: [] }));

  if ($('app-version') && info?.version) $('app-version').textContent = `v${info.version}`;
  renderElevation();
  renderNics();
  renderHostConfig();
  applyHostState(hostSt);
  renderSavedDevices();
  renderMdnsHosts();
  renderClientState(clientSt);

  if (cfg?.onboarded && cfg.role === 'client' && !hostSt?.running) {
    activateTab('connect');
  }

  refreshSharedFiles();
  refreshTrustedDevices();
  refreshAuditLogs();

  if (state.pairCountdownTimer) clearInterval(state.pairCountdownTimer);
  state.pairCountdownTimer = setInterval(updatePairCountdownTick, 1000);
}

init().catch((err) => {
  console.error('CampusStream renderer init error:', err);
});
