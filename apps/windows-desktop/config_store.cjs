const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_HOST_OPTIONS = Object.freeze({
  nic: 'auto',
  presetId: 'balanced',
  fps: 60,
  bitrateMbps: 12,
  codec: 'h264',
  rc: 'vbr',
  gopSeconds: 3,
  fecPercent: 15,
  audioSource: 'wasapi',
  allowLoopback: false,
});

const FALLBACK_COMMON_WEAK_PINS = new Set([
  '112233', '121212', '123123', '666888', '888888', '520131',
  '520520', '131420', '131452', '123321', '258025', '147258', '000111',
]);

const AUDIT_MAX_BYTES = 512 * 1024;
const AUDIT_ROTATE_KEEP_LINES = 500;
const AUDIT_SENSITIVE_KEY_RE = /(pin|token|secret|password|priv|keypem|uri)/i;

function createConfigStore({ app, isSmokeTest, getCoreCache }) {
  let hostConfig = null;

  const userDataDir = () => app.getPath('userData');
  const hostConfigFilePath = () => path.join(userDataDir(), 'host-config.json');
  const hostCertsDirPath = () => path.join(userDataDir(), 'host-certs');
  const auditLogFilePath = () => path.join(userDataDir(), 'audit.log');
  const devicesFilePath = () => path.join(userDataDir(), 'devices.json');
  const trustedDevicesFilePath = () => path.join(userDataDir(), 'trusted_devices.json');
  const defaultReceiveDirPath = () => path.join(os.homedir(), 'Downloads', 'CampusStream-Received');

  function atomicWriteJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  function isPinWeak(pin) {
    const s = String(pin ?? '').trim();
    const core = getCoreCache?.();
    if (core?.authMod?.isWeakPin) return Boolean(core.authMod.isWeakPin(s));
    if (s.length < 6 || /^(\d)\1+$/.test(s)) return true;
    let asc = true;
    let desc = true;
    for (let i = 1; i < s.length; i += 1) {
      const diff = s.charCodeAt(i) - s.charCodeAt(i - 1);
      if (diff !== 1) asc = false;
      if (diff !== -1) desc = false;
    }
    return asc || desc || FALLBACK_COMMON_WEAK_PINS.has(s);
  }

  function generateRandomPin() {
    const core = getCoreCache?.();
    if (core?.authMod?.generateStrongPin) return core.authMod.generateStrongPin(6);
    for (let i = 0; i < 256; i += 1) {
      const cand = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      if (!isPinWeak(cand)) return cand;
    }
    return '482917';
  }

  function isValidPin(pin) {
    return typeof pin === 'string' && /^\d{6,12}$/.test(pin);
  }

  function assertCustomPinValid(pin) {
    const cleanPin = String(pin ?? '').trim();
    if (!isValidPin(cleanPin)) {
      throw new Error('固定连接码 PIN 必须为至少 6 位纯数字（6–12 位）');
    }
    if (isPinWeak(cleanPin)) {
      throw new Error('固定连接码过于简单（禁止全同数字、顺倒序连号或常见弱密码），请换用更复杂的组合');
    }
    return cleanPin;
  }

  function normalizeHostOptions(raw = {}) {
    const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const resolvedMbps = Number.isFinite(Number(p.bitrateMbps))
      ? Number(p.bitrateMbps)
      : Number.isFinite(Number(p.bitrateKbps))
        ? Math.round(Number(p.bitrateKbps) / 1000)
        : DEFAULT_HOST_OPTIONS.bitrateMbps;
    const presetId = ['smooth', 'balanced', 'ultra', 'max', 'native'].includes(p.presetId)
      ? p.presetId
      : DEFAULT_HOST_OPTIONS.presetId;
    return {
      nic: String(p.nic || DEFAULT_HOST_OPTIONS.nic),
      presetId,
      fps: [30, 60, 90, 120].includes(Number(p.fps)) ? Number(p.fps) : DEFAULT_HOST_OPTIONS.fps,
      bitrateMbps: Math.max(4, Math.min(150, Math.round(resolvedMbps || DEFAULT_HOST_OPTIONS.bitrateMbps))),
      codec: ['h264', 'hevc'].includes(p.codec) ? p.codec : DEFAULT_HOST_OPTIONS.codec,
      rc: ['vbr', 'cbr'].includes(p.rc) ? p.rc : DEFAULT_HOST_OPTIONS.rc,
      gopSeconds: [1, 3, 5].includes(Number(p.gopSeconds)) ? Number(p.gopSeconds) : DEFAULT_HOST_OPTIONS.gopSeconds,
      fecPercent: [0, 15, 25].includes(Number(p.fecPercent)) ? Number(p.fecPercent) : DEFAULT_HOST_OPTIONS.fecPercent,
      audioSource: ['wasapi', 'off'].includes(p.audioSource) ? p.audioSource : DEFAULT_HOST_OPTIONS.audioSource,
      allowLoopback: Boolean(p.allowLoopback),
    };
  }

  function createIsolatedSmokeConfig() {
    return {
      permanentPin: '000000',
      allowUnattendedFixedPin: true,
      allowCampusVpn: false,
      onboarded: true,
      role: 'host',
      shortcutPrefix: 'ctrl_alt_shift',
      hostId: 'smoke-host-id',
      clientDeviceId: 'smoke-client-id',
      autoStartHost: false,
      autoStartPrompted: true,
      minimizeToTray: false,
      launchAtLogin: false,
      elevatedAutostart: false,
      hostOptions: { ...DEFAULT_HOST_OPTIONS },
    };
  }

  function writeHostConfigToDisk(cfg) {
    if (isSmokeTest) return;
    atomicWriteJson(hostConfigFilePath(), cfg);
  }

  function loadHostConfig() {
    if (isSmokeTest) {
      hostConfig = createIsolatedSmokeConfig();
      return hostConfig;
    }
    const file = hostConfigFilePath();
    const fileExisted = fs.existsSync(file);
    let parsed = null;
    let needsWrite = false;
    try {
      if (fileExisted) parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      else needsWrite = true;
    } catch {
      parsed = null;
      needsWrite = true;
    }

    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    let pin = typeof obj.permanentPin === 'string' ? obj.permanentPin.trim() : '';
    if (!isValidPin(pin)) {
      pin = generateRandomPin();
      needsWrite = true;
    }
    let hostId = typeof obj.hostId === 'string' && obj.hostId.trim() ? obj.hostId.trim() : '';
    if (!hostId) {
      hostId = crypto.randomUUID();
      needsWrite = true;
    }
    let clientDeviceId = typeof obj.clientDeviceId === 'string' && obj.clientDeviceId.trim() ? obj.clientDeviceId.trim() : '';
    if (!clientDeviceId) {
      clientDeviceId = crypto.randomUUID();
      needsWrite = true;
    }

    const defaultAutoStart = fileExisted && parsed !== null;
    hostConfig = {
      permanentPin: pin,
      allowUnattendedFixedPin: obj.allowUnattendedFixedPin !== undefined ? Boolean(obj.allowUnattendedFixedPin) : false,
      allowCampusVpn: obj.allowCampusVpn !== undefined ? Boolean(obj.allowCampusVpn) : false,
      onboarded: obj.onboarded !== undefined ? Boolean(obj.onboarded) : (fileExisted && parsed !== null),
      role: ['host', 'client'].includes(obj.role) ? obj.role : null,
      shortcutPrefix: obj.shortcutPrefix === 'alt_shift' ? 'alt_shift' : 'ctrl_alt_shift',
      hostId,
      clientDeviceId,
      autoStartHost: obj.autoStartHost !== undefined ? Boolean(obj.autoStartHost) : defaultAutoStart,
      autoStartPrompted: Boolean(obj.autoStartPrompted),
      minimizeToTray: obj.minimizeToTray !== undefined ? Boolean(obj.minimizeToTray) : true,
      launchAtLogin: Boolean(obj.launchAtLogin),
      elevatedAutostart: Boolean(obj.elevatedAutostart),
      hostOptions: normalizeHostOptions(obj.hostOptions),
    };

    if (needsWrite) writeHostConfigToDisk(hostConfig);
    return hostConfig;
  }

  function getHostConfig() {
    if (!hostConfig) loadHostConfig();
    return hostConfig;
  }

  function updateHostConfig(partial = {}, hooks = {}) {
    const cfg = getHostConfig();
    if (partial.permanentPin !== undefined) cfg.permanentPin = assertCustomPinValid(partial.permanentPin);
    if (partial.allowUnattendedFixedPin !== undefined) cfg.allowUnattendedFixedPin = Boolean(partial.allowUnattendedFixedPin);
    if (partial.allowCampusVpn !== undefined) cfg.allowCampusVpn = Boolean(partial.allowCampusVpn);
    if (partial.onboarded !== undefined) cfg.onboarded = Boolean(partial.onboarded);
    if (partial.role !== undefined && ['host', 'client', null].includes(partial.role)) cfg.role = partial.role;
    if (partial.shortcutPrefix !== undefined) cfg.shortcutPrefix = partial.shortcutPrefix === 'alt_shift' ? 'alt_shift' : 'ctrl_alt_shift';
    if (partial.autoStartHost !== undefined) {
      cfg.autoStartHost = Boolean(partial.autoStartHost);
      if (cfg.autoStartHost) {
        cfg.autoStartPrompted = true;
        hooks.onAutoStartEnabled?.();
      } else {
        hooks.onAutoStartDisabled?.();
      }
    }
    if (partial.autoStartPrompted !== undefined) {
      cfg.autoStartPrompted = Boolean(partial.autoStartPrompted);
      if (cfg.autoStartPrompted) hooks.onPromptDismissed?.();
    }
    if (partial.minimizeToTray !== undefined) cfg.minimizeToTray = Boolean(partial.minimizeToTray);
    if (partial.launchAtLogin !== undefined) cfg.launchAtLogin = Boolean(partial.launchAtLogin);
    if (partial.elevatedAutostart !== undefined) cfg.elevatedAutostart = Boolean(partial.elevatedAutostart);
    if (partial.hostOptions && typeof partial.hostOptions === 'object') {
      cfg.hostOptions = normalizeHostOptions({ ...cfg.hostOptions, ...partial.hostOptions });
    }
    writeHostConfigToDisk(cfg);
    return cfg;
  }

  function sanitizeAuditEvent(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const savedPin = hostConfig?.permanentPin && hostConfig.permanentPin !== '000000' ? String(hostConfig.permanentPin) : null;
    const redactText = (val) => (savedPin ? String(val).split(savedPin).join('[REDACTED]') : String(val));
    const out = {
      ts: typeof src.ts === 'string' && src.ts ? src.ts : new Date().toISOString(),
      event: String(src.event || src.type || 'unknown'),
    };
    const safeFields = [
      'remoteIp', 'clientType', 'clientName', 'clientId', 'deviceId',
      'scope', 'reason', 'mediaTransport', 'oldSha256', 'newSha256',
      'disconnectedCount', 'retryAfterMs', 'remainingAttempts',
    ];
    for (const field of safeFields) {
      if (src[field] !== undefined && src[field] !== null && src[field] !== '') {
        out[field] = (typeof src[field] === 'number' || typeof src[field] === 'boolean') ? src[field] : redactText(src[field]);
      }
    }
    for (const [k, v] of Object.entries(src)) {
      if (k === 'ts' || k === 'event' || k === 'type' || safeFields.includes(k)) continue;
      if (AUDIT_SENSITIVE_KEY_RE.test(k)) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        out[k] = typeof v === 'string' ? redactText(v) : v;
      }
    }
    return out;
  }

  function appendAuditEvent(rawEvent) {
    if (isSmokeTest) return;
    try {
      const file = auditLogFilePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(sanitizeAuditEvent(rawEvent))}\n`, 'utf8');
      if (fs.statSync(file).size > AUDIT_MAX_BYTES) {
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
        const kept = lines.slice(-AUDIT_ROTATE_KEEP_LINES);
        const tmpFile = `${file}.tmp`;
        fs.writeFileSync(tmpFile, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8');
        fs.renameSync(tmpFile, file);
      }
    } catch { /* never interrupt host */ }
  }

  function readRecentAuditEvents(limit = 100) {
    if (isSmokeTest) return [];
    try {
      const file = auditLogFilePath();
      if (!fs.existsSync(file)) return [];
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
      const maxCount = Math.max(1, Math.min(300, Number(limit) || 100));
      const slice = lines.slice(-maxCount).reverse();
      return slice.map((line) => {
        try { return sanitizeAuditEvent(JSON.parse(line)); } catch { return { ts: '', event: 'raw', reason: line }; }
      });
    } catch {
      return [];
    }
  }

  function readDevices() {
    try {
      const file = devicesFilePath();
      if (!fs.existsSync(file)) return [];
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeDevices(list) {
    atomicWriteJson(devicesFilePath(), list);
    return list;
  }

  function upsertDevice(device) {
    const list = readDevices();
    const host = String(device.host || '').trim();
    const port = Number(device.port || 48443);
    const hostId = String(device.hostId || '').trim();
    const key = `${host}:${port}`;
    const existingIdx = list.findIndex((d) =>
      (hostId && d.hostId === hostId) ||
      (device.id && d.id === device.id) ||
      `${d.host}:${d.port}` === key
    );
    const prev = existingIdx >= 0 ? list[existingIdx] : {};
    const nextToken = device.deviceToken !== undefined ? String(device.deviceToken || '') : String(prev.deviceToken || '');
    const record = {
      id: device.id || prev.id || crypto.randomUUID(),
      hostId: hostId || prev.hostId || '',
      name: String(device.name || prev.name || host || 'Campus Host'),
      host: host || prev.host || '',
      port: port || prev.port || 48443,
      udpPort: Number(device.udpPort || prev.udpPort || 48444),
      pin: String(device.pin !== undefined ? device.pin : (prev.pin || '')),
      deviceId: String(device.deviceId || prev.deviceId || ''),
      deviceToken: nextToken,
      trusted: Boolean(nextToken),
      mac: String(device.mac || prev.mac || ''),
      certSha256: String(device.certSha256 || prev.certSha256 || ''),
      transport: String(device.transport || prev.transport || 'auto'),
      nic: String(device.nic || prev.nic || 'auto'),
      lastConnectedAt: new Date().toISOString(),
    };
    if (existingIdx >= 0) list.splice(existingIdx, 1);
    list.unshift(record);
    writeDevices(list.slice(0, 30));
    return record;
  }

  function clearDeviceToken(identifier) {
    const list = readDevices();
    let changed = false;
    for (const d of list) {
      if (d.id === identifier || d.hostId === identifier || `${d.host}:${d.port}` === identifier) {
        if (d.deviceToken) {
          d.deviceToken = '';
          d.trusted = false;
          changed = true;
        }
      }
    }
    if (changed) writeDevices(list);
    return list;
  }

  return {
    DEFAULT_HOST_OPTIONS,
    hostConfigFilePath,
    hostCertsDirPath,
    auditLogFilePath,
    devicesFilePath,
    trustedDevicesFilePath,
    defaultReceiveDirPath,
    isPinWeak,
    generateRandomPin,
    isValidPin,
    assertCustomPinValid,
    normalizeHostOptions,
    loadHostConfig,
    writeHostConfigToDisk,
    getHostConfig,
    updateHostConfig,
    sanitizeAuditEvent,
    appendAuditEvent,
    readRecentAuditEvents,
    readDevices,
    writeDevices,
    upsertDevice,
    clearDeviceToken,
  };
}

module.exports = { createConfigStore, DEFAULT_HOST_OPTIONS };
