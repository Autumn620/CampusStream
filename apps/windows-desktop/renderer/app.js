const api = window.campusDesktop;

const navItems = document.querySelectorAll('.nav-item[data-tab]');
const panels = document.querySelectorAll('.tab-panel');

const sidebarHostDot = document.getElementById('sidebar-host-dot');
const sidebarHostText = document.getElementById('sidebar-host-text');
const sidebarClientDot = document.getElementById('sidebar-client-dot');
const sidebarClientText = document.getElementById('sidebar-client-text');

const btnHostToggle = document.getElementById('btn-host-toggle');
const hostIdleBox = document.getElementById('host-idle-box');
const hostActiveBox = document.getElementById('host-active-box');
const hostPinEl = document.getElementById('host-pin');
const hostEndpointsEl = document.getElementById('host-endpoints');
const hostUriEl = document.getElementById('host-uri');
const hostFirewallTip = document.getElementById('host-firewall-tip');
const hostQrPlaceholder = document.getElementById('host-qr-placeholder');
const hostQrImg = document.getElementById('host-qr-img');
const hostNicSel = document.getElementById('host-nic');
const hostPresetSel = document.getElementById('host-preset');
const hostAudioSel = document.getElementById('host-audio');
const hostLoopbackChk = document.getElementById('host-loopback');
const hostLogsEl = document.getElementById('host-logs');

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

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2400);
}

for (const btn of navItems) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    navItems.forEach((b) => b.classList.toggle('active', b === btn));
    panels.forEach((p) => p.classList.toggle('active', p.id === `panel-${target}`));
  });
}

function renderNicOptions(selectEl, validNics) {
  const prev = selectEl.value || 'auto';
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
  renderNicOptions(hostNicSel, valid);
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

function renderHostState(state) {
  currentHostState = state || { running: false, starting: false };
  const running = Boolean(currentHostState.running);
  const starting = Boolean(currentHostState.starting);

  sidebarHostDot.classList.toggle('on', running);
  sidebarHostText.textContent = starting
    ? '本机共享启动中...'
    : running
      ? `共享中 · PIN ${currentHostState.info?.pin || ''}`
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

  if (running && currentHostState.info) {
    const info = currentHostState.info;
    hostPinEl.textContent = info.pin || '------';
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

    const fw = currentHostState.status?.network?.firewall;
    if (fw && fw.publicProfileBlockingLikely) {
      hostFirewallTip.hidden = false;
      hostFirewallTip.textContent = `提示：当前校园网可能处于 Windows“公用网络”防火墙，若其他设备连不上，请放行 TCP ${info.httpsPort} 与 UDP ${info.udpPort}。`;
    } else {
      hostFirewallTip.hidden = true;
    }
  } else {
    hostQrImg.hidden = true;
    hostQrPlaceholder.hidden = false;
  }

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

btnHostToggle.addEventListener('click', async () => {
  try {
    if (currentHostState.running) {
      await api.stopHost();
      showToast('已停止远程共享');
    } else {
      await api.startHost({
        nic: hostNicSel.value,
        presetId: hostPresetSel.value,
        audioSource: hostAudioSel.value,
        allowLoopback: hostLoopbackChk.checked,
      });
      showToast('本机共享已开启');
    }
  } catch (err) {
    showToast(`操作失败: ${err.message}`);
  }
});

document.getElementById('btn-copy-pin').addEventListener('click', async () => {
  await api.copyText(hostPinEl.textContent);
  showToast('已复制 6 位连接码');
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
  await refreshNics();
  const [hostState, clientState] = await Promise.all([api.getHostState(), api.getClientState()]);
  renderHostState(hostState);
  renderClientState(clientState);
  await refreshDevices();
})();
