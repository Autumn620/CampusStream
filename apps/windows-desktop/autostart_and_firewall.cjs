const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AUTOSTART_TASK_NAME = 'CampusStreamAutoStart';

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 6000, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err || null,
      });
    });
  });
}

function createAutostartAndFirewall({
  app,
  paths,
  appDir,
  isSmokeTest,
  configStore,
  loadCore,
  getCoreCache,
  getHostStateSnapshot,
  getHostDaemon,
  getLastFirewallDiag,
  setLastFirewallDiag,
  startHostDaemonInternal,
  stopHostDaemonInternal,
  disconnectClientInternal,
  getLauncherWindow,
  destroyTray,
  emitHostConfig,
  emitHostState,
  pushHostLog,
  setForceQuit,
}) {
  let cachedAdminElevated = null;
  let hostRetryTimer = null;
  let hostRetryAttempt = 0;
  let hostRetryCanceled = false;
  const RETRY_DELAYS_MS = [3000, 5000, 8000, 12000, 15000, 15000, 15000, 15000, 15000, 15000];

  function clearHostRetryTimer({ resetAttempt = true, cancel = false } = {}) {
    if (hostRetryTimer) { clearTimeout(hostRetryTimer); hostRetryTimer = null; }
    if (resetAttempt) hostRetryAttempt = 0;
    if (cancel) hostRetryCanceled = true;
  }

  function scheduleHostRetry(err, getIsQuitting) {
    if (isSmokeTest || getIsQuitting?.() || hostRetryCanceled) return;
    const cfg = getHostConfigSnapshot();
    const snap = getHostStateSnapshot();
    if (!cfg.autoStartHost || snap.running || snap.starting) return;
    if (hostRetryTimer) { clearTimeout(hostRetryTimer); hostRetryTimer = null; }
    if (hostRetryAttempt >= RETRY_DELAYS_MS.length) {
      pushHostLog('warn', `自动开启本机共享已重试 ${RETRY_DELAYS_MS.length} 次仍未就绪，请检查物理校园网卡连接后手动开启。`);
      return;
    }
    const delayMs = RETRY_DELAYS_MS[hostRetryAttempt++];
    pushHostLog('warn', `将在 ${(delayMs / 1000).toFixed(0)} 秒后进行第 ${hostRetryAttempt}/${RETRY_DELAYS_MS.length} 次后台重试 (${err?.message || err})`);
    hostRetryTimer = setTimeout(() => { hostRetryTimer = null; attemptAutoStartHost(`retry-${hostRetryAttempt}`, getIsQuitting); }, delayMs);
  }

  async function attemptAutoStartHost(trigger = 'auto', getIsQuitting = () => false) {
    if (isSmokeTest || getIsQuitting() || hostRetryCanceled) return;
    const cfg = getHostConfigSnapshot();
    const snap = getHostStateSnapshot();
    if (!cfg.autoStartHost || snap.running || snap.starting) return;
    try { await startHostDaemonInternal({ ...cfg.hostOptions }, { saveOptions: false }); }
    catch (err) {
      if (!isSmokeTest && !getIsQuitting() && !hostRetryCanceled && getHostConfigSnapshot().autoStartHost) {
        pushHostLog('error', `自动开启本机共享失败 (${trigger}): ${err?.message || err}`);
        scheduleHostRetry(err, getIsQuitting);
      }
    }
  }

  function getHostCaStatus() {
    if (isSmokeTest) {
      return { exists: false, hasPrivateNameConstraints: null, daysRemaining: null, notAfter: null, sha256: null };
    }
    const caCertPath = path.join(configStore.hostCertsDirPath(), 'ca-cert.pem');
    if (!fs.existsSync(caCertPath)) {
      return { exists: false, hasPrivateNameConstraints: null, daysRemaining: null, notAfter: null, sha256: null };
    }
    try {
      const caPem = fs.readFileSync(caCertPath, 'utf8');
      const coreCache = getCoreCache?.();
      if (coreCache?.network?.getCaSummary) {
        const s = coreCache.network.getCaSummary(caPem);
        return {
          exists: true,
          sha256: s.sha256 || null,
          notBefore: s.notBefore || null,
          notAfter: s.notAfter || null,
          daysRemaining: s.daysRemaining ?? null,
          hasPrivateNameConstraints:
            s.hasPrivateNameConstraints !== undefined
              ? Boolean(s.hasPrivateNameConstraints)
              : Boolean(coreCache.network.hasPrivateNameConstraints?.(caPem)),
        };
      }
      if (coreCache?.network?.hasPrivateNameConstraints) {
        return {
          exists: true,
          sha256: coreCache.network.getCertSha256?.(caPem)?.lower || null,
          notBefore: null,
          notAfter: null,
          daysRemaining: null,
          hasPrivateNameConstraints: Boolean(coreCache.network.hasPrivateNameConstraints(caPem)),
        };
      }
      const crypto = require('node:crypto');
      const x509 = new crypto.X509Certificate(caPem);
      const notAfterDate = new Date(x509.validTo);
      return {
        exists: true,
        sha256: x509.fingerprint256.replace(/:/g, '').toLowerCase(),
        notBefore: new Date(x509.validFrom).toISOString(),
        notAfter: notAfterDate.toISOString(),
        daysRemaining: Math.ceil((notAfterDate.getTime() - Date.now()) / (24 * 60 * 60 * 1000)),
        hasPrivateNameConstraints: null,
      };
    } catch {
      return { exists: true, hasPrivateNameConstraints: false, daysRemaining: null, notAfter: null, sha256: null };
    }
  }

  async function detectAdminElevation() {
    if (cachedAdminElevated !== null) return cachedAdminElevated;
    if (isSmokeTest || process.platform !== 'win32') {
      cachedAdminElevated = false;
      return cachedAdminElevated;
    }
    const whoamiRes = await execFileAsync('whoami.exe', ['/groups'], { timeout: 4000 });
    if (whoamiRes.ok && whoamiRes.stdout) {
      cachedAdminElevated = /S-1-16-(12288|16384)\b/.test(whoamiRes.stdout);
      return cachedAdminElevated;
    }
    const psRes = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-Command',
        '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
      ],
      { timeout: 5000 }
    );
    cachedAdminElevated = psRes.ok && /^true$/i.test(psRes.stdout.trim());
    return cachedAdminElevated;
  }

  async function queryElevatedTaskInstalled() {
    if (isSmokeTest || process.platform !== 'win32') return false;
    const res = await execFileAsync('schtasks.exe', ['/Query', '/TN', AUTOSTART_TASK_NAME], { timeout: 4000 });
    return res.ok;
  }

  const getAutostartLoginArgs = () =>
    (app.isPackaged || paths.isPackaged) ? ['--minimized'] : [path.resolve(appDir), '--minimized'];

  const getElevatedTaskTargetCommand = () => {
    const exe = `"${process.execPath}"`;
    return (app.isPackaged || paths.isPackaged) ? `${exe} --minimized` : `${exe} "${path.resolve(appDir)}" --minimized`;
  };

  function getHostConfigSnapshot() {
    const cfg = configStore.getHostConfig();
    return { ...cfg, hostOptions: { ...cfg.hostOptions }, caStatus: getHostCaStatus() };
  }

  async function getElevationStatus() {
    const cfg = getHostConfigSnapshot();
    if (isSmokeTest) {
      return { isAdminElevated: false, elevatedTaskInstalled: false, launchAtLogin: false, hostConfig: cfg };
    }
    const [isAdminElevated, elevatedTaskInstalled] = await Promise.all([
      detectAdminElevation(),
      queryElevatedTaskInstalled(),
    ]);
    let openAtLogin = false;
    try {
      const loginInfo = app.getLoginItemSettings({ path: process.execPath, args: getAutostartLoginArgs() });
      openAtLogin = Boolean(loginInfo?.openAtLogin);
    } catch { openAtLogin = false; }

    let changed = false;
    const rawCfg = configStore.getHostConfig();
    if (elevatedTaskInstalled && (!rawCfg.launchAtLogin || !rawCfg.elevatedAutostart)) {
      rawCfg.launchAtLogin = true;
      rawCfg.elevatedAutostart = true;
      changed = true;
    } else if (!elevatedTaskInstalled && openAtLogin && !rawCfg.launchAtLogin) {
      rawCfg.launchAtLogin = true;
      rawCfg.elevatedAutostart = false;
      changed = true;
    }
    if (changed) {
      configStore.writeHostConfigToDisk(rawCfg);
      emitHostConfig();
    }
    return {
      isAdminElevated,
      elevatedTaskInstalled,
      launchAtLogin: Boolean(elevatedTaskInstalled || openAtLogin || rawCfg.launchAtLogin),
      hostConfig: getHostConfigSnapshot(),
    };
  }

  async function setAutostartInternal({ enabled, elevated } = {}) {
    if (isSmokeTest) return { ok: false, error: 'Autostart is disabled in smoke test' };
    const wantEnabled = Boolean(enabled);
    const wantElevated = Boolean(elevated);
    const isAdmin = await detectAdminElevation();
    const taskInstalled = await queryElevatedTaskInstalled();

    if (!wantEnabled) {
      try { app.setLoginItemSettings({ openAtLogin: false, path: process.execPath, args: getAutostartLoginArgs() }); } catch { /* ignore */ }
      if (taskInstalled) {
        if (!isAdmin) throw new Error('当前为普通权限，无法删除高权限自启任务；请先以管理员权限重启后再关闭');
        const delRes = await execFileAsync('schtasks.exe', ['/Delete', '/TN', AUTOSTART_TASK_NAME, '/F'], { timeout: 5000 });
        if (!delRes.ok) throw new Error(delRes.stderr.trim() || '移除计划任务失败');
      }
      configStore.updateHostConfig({ launchAtLogin: false, elevatedAutostart: false });
      emitHostConfig();
      pushHostLog('info', '已关闭开机自动启动。');
      return { ok: true, ...(await getElevationStatus()) };
    }

    if (wantElevated) {
      if (!isAdmin) throw new Error('设置高权限免 UAC 开机自启需要当前处于管理员模式，请先点击「以管理员权限重启」');
      try { app.setLoginItemSettings({ openAtLogin: false, path: process.execPath, args: getAutostartLoginArgs() }); } catch { /* ignore */ }
      const createRes = await execFileAsync(
        'schtasks.exe',
        ['/Create', '/TN', AUTOSTART_TASK_NAME, '/SC', 'ONLOGON', '/RL', 'HIGHEST', '/TR', getElevatedTaskTargetCommand(), '/F'],
        { timeout: 6000 }
      );
      if (!createRes.ok) throw new Error(createRes.stderr.trim() || createRes.stdout.trim() || '创建管理员自启任务失败');
      configStore.updateHostConfig({ launchAtLogin: true, elevatedAutostart: true });
      emitHostConfig();
      pushHostLog('info', '已开启高权限免 UAC 开机自启（Task Scheduler /RL HIGHEST）。');
      return { ok: true, ...(await getElevationStatus()) };
    }

    if (taskInstalled && isAdmin) {
      await execFileAsync('schtasks.exe', ['/Delete', '/TN', AUTOSTART_TASK_NAME, '/F'], { timeout: 5000 });
    }
    app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: getAutostartLoginArgs() });
    configStore.updateHostConfig({ launchAtLogin: true, elevatedAutostart: false });
    emitHostConfig();
    pushHostLog('info', '已开启普通权限开机自启（后台静默启动至系统托盘）。');
    return { ok: true, ...(await getElevationStatus()) };
  }

  async function restartAsAdminInternal() {
    if (isSmokeTest) return { ok: false, error: 'Elevation restart disabled in smoke test' };
    if (await detectAdminElevation()) return { ok: true, alreadyElevated: true };

    const launchArgs = [];
    if (!(app.isPackaged || paths.isPackaged)) launchArgs.push(path.resolve(appDir));
    const win = getLauncherWindow?.();
    if (!win || win.isDestroyed() || !win.isVisible()) launchArgs.push('--minimized');
    launchArgs.push('--relaunch-wait-pid', String(process.pid));

    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      '$rawArgs = ConvertFrom-Json -InputObject $env:CS_ELEVATE_ARGS',
      "$quotedArgs = @($rawArgs | ForEach-Object { '\"' + (([string]$_) -replace '\"', '\\\"') + '\"' })",
      'Start-Process -FilePath $env:CS_ELEVATE_EXE -ArgumentList $quotedArgs -WorkingDirectory $env:CS_ELEVATE_CWD -Verb RunAs',
    ].join('; ');

    const psRes = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      timeout: 30000,
      env: { ...process.env, CS_ELEVATE_EXE: process.execPath, CS_ELEVATE_ARGS: JSON.stringify(launchArgs), CS_ELEVATE_CWD: process.cwd() },
    });
    if (!psRes.ok) {
      return { ok: false, canceled: true, error: psRes.stderr.trim() || '未完成 UAC 管理员授权，已保持当前普通权限实例运行' };
    }

    setForceQuit(true);
    await Promise.race([
      Promise.all([disconnectClientInternal().catch(() => {}), stopHostDaemonInternal().catch(() => {})]),
      new Promise((resolve) => setTimeout(resolve, 3500)),
    ]);
    try { app.releaseSingleInstanceLock(); } catch { /* ignore */ }
    destroyTray?.();
    app.exit(0);
    return { ok: true, relaunching: true };
  }

  async function checkFirewallInternal() {
    const { network } = await loadCore();
    const snap = getHostStateSnapshot();
    const ports = [snap.info?.httpsPort || 48443, snap.info?.udpPort || 48444];
    const diag = network.diagnosePublicFirewall({ ports, exePaths: [process.execPath] });
    setLastFirewallDiag(diag);
    return diag;
  }

  async function fixFirewallInternal() {
    if (isSmokeTest) return { ok: false, error: 'Smoke test mode skips firewall modifications' };
    if (process.platform !== 'win32') return { ok: false, error: '仅支持在 Windows 平台修复防火墙规则' };

    const snap = getHostStateSnapshot();
    const activeHttps = Number(snap.info?.httpsPort || 0);
    const activeUdp = Number(snap.info?.udpPort || 0);
    const tcpPorts = activeHttps > 0 && activeHttps !== 48443 ? `48443,${activeHttps}` : '48443';
    const udpPorts = activeUdp > 0 && activeUdp !== 48444 ? `48444,${activeUdp}` : '48444';

    const fwScript = [
      "$ErrorActionPreference = 'Stop'",
      "$remote = '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8'",
      '& netsh advfirewall firewall delete rule name="CampusStream HTTPS (Private LAN)" 2>&1 | Out-Null',
      '& netsh advfirewall firewall delete rule name="CampusStream Media UDP (Private LAN)" 2>&1 | Out-Null',
      `& netsh advfirewall firewall add rule name="CampusStream HTTPS (Private LAN)" dir=in action=allow protocol=TCP localport=${tcpPorts} profile=private,public remoteip=$remote | Out-Null`,
      'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
      `& netsh advfirewall firewall add rule name="CampusStream Media UDP (Private LAN)" dir=in action=allow protocol=UDP localport=${udpPorts} profile=private,public remoteip=$remote | Out-Null`,
      'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
      'exit 0',
    ].join('\n');
    const encodedScript = Buffer.from(fwScript, 'utf16le').toString('base64');
    const isElevated = await detectAdminElevation();
    const cmdRes = isElevated
      ? await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedScript], { timeout: 15000 })
      : await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'; $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',$env:CS_FW_ENC_CMD) -Verb RunAs -WindowStyle Hidden -Wait -PassThru; if ($null -eq $p) { exit 1 }; exit $p.ExitCode"],
          { timeout: 35000, env: { ...process.env, CS_FW_ENC_CMD: encodedScript } }
        );

    const firewall = await checkFirewallInternal().catch(() => null);
    if (!cmdRes.ok) {
      const errText = (cmdRes.stderr || cmdRes.stdout || '').trim();
      const canceled = !isElevated && /canceled|cancelled|拒绝|取消/i.test(errText || 'canceled');
      return {
        ok: false,
        canceled,
        error: canceled ? '未授予 UAC 管理员权限，已取消添加防火墙规则' : (errText || `netsh 执行失败 (code=${cmdRes.code})`),
        firewall,
      };
    }
    const daemon = getHostDaemon();
    if (daemon && snap.running) snap.status = daemon.getStatus();
    pushHostLog('info', '已添加校园私网段防火墙放行规则（TCP 48443 / UDP 48444，仅允许 RFC1918 + 回环）。');
    emitHostState();
    return { ok: true, firewall, elevatedUsed: !isElevated };
  }

  async function rotateHostCaInternal() {
    if (isSmokeTest) throw new Error('Cannot rotate persistent CA during smoke test');
    const { network } = await loadCore();
    const certDir = configStore.hostCertsDirPath();
    const caCertPath = path.join(certDir, 'ca-cert.pem');
    let oldSha256 = null;
    try {
      if (fs.existsSync(caCertPath)) oldSha256 = network.getCertSha256?.(fs.readFileSync(caCertPath, 'utf8'))?.lower || null;
    } catch { oldSha256 = null; }

    const snap = getHostStateSnapshot();
    const wasActive = Boolean(getHostDaemon() || snap.running || snap.starting);
    if (wasActive) await stopHostDaemonInternal({ preserveRetryState: true });

    fs.mkdirSync(certDir, { recursive: true });
    if (typeof network.rotateCa === 'function') {
      network.rotateCa([], certDir, { includeLoopback: true, dnsNames: ['localhost', 'campusstream.local'] });
    } else {
      for (const f of ['ca-key.pem', 'ca-cert.pem', 'campusstream-root-ca.crt', 'leaf-key.pem', 'leaf-cert.pem', 'metadata.json']) {
        fs.rmSync(path.join(certDir, f), { force: true });
      }
      network.ensureLanCerts([], certDir, { includeLoopback: true, dnsNames: ['localhost', 'campusstream.local'] });
    }
    if (wasActive) await startHostDaemonInternal({ ...getHostConfigSnapshot().hostOptions }, { saveOptions: false });

    const caStatus = getHostCaStatus();
    configStore.appendAuditEvent({
      ts: new Date().toISOString(), event: 'ca_rotated', remoteIp: '127.0.0.1',
      clientType: 'host-ui', clientName: os.hostname(), oldSha256, newSha256: caStatus.sha256, reason: 'USER_UPGRADED_LEGACY_CA',
    });
    pushHostLog('info', '已升级为 365 天私有网段限制 Root CA（RFC 5280 nameConstraints）。');
    emitHostConfig();
    emitHostState();
    return { ok: true, caStatus, restarted: wasActive };
  }

  return {
    getHostCaStatus,
    getHostConfigSnapshot,
    detectAdminElevation,
    getCachedAdminElevated: () => cachedAdminElevated,
    getElevationStatus,
    setAutostartInternal,
    restartAsAdminInternal,
    checkFirewallInternal,
    fixFirewallInternal,
    rotateHostCaInternal,
    clearHostRetryTimer,
    attemptAutoStartHost,
    hasHostRetryTimer: () => Boolean(hostRetryTimer),
    setHostRetryCanceled: (v) => { hostRetryCanceled = Boolean(v); },
  };
}

module.exports = { createAutostartAndFirewall };
