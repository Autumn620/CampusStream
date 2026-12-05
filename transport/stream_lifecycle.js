import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import { classifyNics, ipInCidr } from '../network/index.js';
import { hostNowUs } from './clock_sync.js';
import { HostAgentBridge } from './ipc_bridge.js';
import { encodeCrAudioPacket, encodeCrVideoPacket } from './protocol.js';
import { normalizeRemoteIp } from './auth.js';
import { normalizeFecPercent, UdpMediaServer } from './udp_media.js';
import { WssMediaHub } from './ws_media.js';

export function selectDaemonNics({
  nicSelector = 'auto',
  allowLoopback = false,
  allowCgnat = false,
  allowWan = false,
  allowCampusVpn = false,
  sortMode = 'balanced',
} = {}) {
  const report = classifyNics({ allowLoopback, allowCgnat, allowWan, allowCampusVpn, sortMode });
  let valid = [...report.valid];

  if (allowLoopback && !valid.some((n) => n.ipv4 === '127.0.0.1')) {
    valid.push({
      ifIndex: 1,
      name: 'Loopback',
      description: 'Loopback Pseudo-Interface 1',
      ipv4: '127.0.0.1',
      prefixLen: 8,
      gateway: '',
      subnet: '127.0.0.0/8',
      linkSpeedMbps: 10000,
      isWireless: false,
      isLoopback: true,
      isCampusVpn: false,
      kind: 'loopback',
      mac: null,
      metric: 0,
      priorityScore: -4000,
    });
  }

  valid = valid.filter((n) => !ipInCidr(n.ipv4, '198.18.0.0/15') && !ipInCidr(n.ipv4, '169.254.0.0/16'));

  if (nicSelector && nicSelector !== 'auto') {
    const sel = String(nicSelector).trim();
    const matched = valid.filter(
      (n) => n.ipv4 === sel || String(n.ifIndex) === sel || n.name.toLowerCase() === sel.toLowerCase()
    );
    if (matched.length === 0) {
      const err = new Error(`Requested --nic '${sel}' not found among valid campus NICs`);
      err.code = 'ERR_NO_CAMPUS_NIC';
      err.rejected = report.rejected;
      throw err;
    }
    if (allowLoopback) {
      const loopback = valid.find((n) => n.ipv4 === '127.0.0.1');
      if (loopback && !matched.some((n) => n.ipv4 === '127.0.0.1')) matched.push(loopback);
    }
    valid = matched;
  }

  if (valid.length === 0) {
    const err = new Error('No valid physical campus NIC found (and --allow-loopback not set)');
    err.code = 'ERR_NO_CAMPUS_NIC';
    err.rejected = report.rejected;
    err.diagnostics = report.diagnostics;
    throw err;
  }

  return { valid, rejected: report.rejected, diagnostics: report.diagnostics };
}

export const DISCONNECT_REASONS = Object.freeze({
  HOST_STOPPED: 'HOST_STOPPED',
  KICKED_BY_HOST: 'KICKED_BY_HOST',
  DEVICE_REVOKED: 'DEVICE_REVOKED',
  AUTH_LOCKED: 'AUTH_LOCKED',
  HOST_SLEEP: 'HOST_SLEEP',
  UDP_BLOCKED: 'UDP_BLOCKED',
});

export const ALLOWED_MOUSE_INPUT_KEYS = Object.freeze([
  'mode',
  'xNorm',
  'yNorm',
  'dx',
  'dy',
  'buttons',
  'wheelX',
  'wheelY',
  'seq',
  'ack',
]);

export const ALLOWED_KEY_INPUT_KEYS = Object.freeze([
  'scancode',
  'vk',
  'extended',
  'down',
  'textUtf8',
  'text',
  'seq',
  'ack',
]);

export function sanitizeInputPayload(raw, allowedKeys) {
  const clean = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
      clean[key] = raw[key];
    }
  }
  return clean;
}

const MAX_CAPTURE_RESTART_RETRIES = 24;
const DEFAULT_CAPTURE_RESTART_BACKOFF_MS = [1000, 2000, 3000, 5000];

export function createStreamLifecycle({
  options,
  repoRoot,
  ipcMode,
  hostId,
  hostName,
  allowLoopback,
  requestedUdpPort,
  authManager,
  proxyGuard,
  telemetry,
  authenticateWsMessage,
  getPairingEndpoints,
  getPrimaryMac,
  emitAudit,
  emitClientsChanged,
  isStopped,
}) {
  const source = options.source || 'ddagrab';
  const encoderMode = options.encoderMode || 'auto';
  const audioSource = options.audioSource || 'wasapi';
  const defaultPresetId = options.presetId || 'balanced';
  const defaultCodec = options.codec || undefined;
  const defaultWidth = options.width !== undefined ? Number(options.width) : undefined;
  const defaultHeight = options.height !== undefined ? Number(options.height) : undefined;
  const defaultFps = options.fps !== undefined ? Number(options.fps) : undefined;
  const defaultBitrateKbps = options.bitrateKbps !== undefined ? Number(options.bitrateKbps) : undefined;
  const defaultRc = options.rc || undefined;
  const defaultGopSeconds = options.gopSeconds !== undefined ? Number(options.gopSeconds) : undefined;
  const defaultNvencPreset = options.nvencPreset || undefined;
  const defaultFecPercent =
    options.fecPercent !== undefined ? normalizeFecPercent(options.fecPercent, 15) : undefined;
  const autoStartStream = options.autoStartStream !== false;
  const stopOnLastDisconnect = options.stopOnLastDisconnect !== false;

  const captureRestartBackoffMs =
    Array.isArray(options.captureRestartBackoffMs) &&
    options.captureRestartBackoffMs.length > 0 &&
    options.captureRestartBackoffMs.every((v) => Number.isFinite(Number(v)) && Number(v) > 0)
      ? options.captureRestartBackoffMs.map((v) => Number(v))
      : DEFAULT_CAPTURE_RESTART_BACKOFF_MS;
  const activityKickCooldownMs =
    Number.isFinite(Number(options.activityKickCooldownMs)) && Number(options.activityKickCooldownMs) >= 0
      ? Number(options.activityKickCooldownMs)
      : 1500;

  let agentBridge = null;
  let udpServer = null;
  let wssHub = null;
  let displays = [];
  let presets = [];
  let isAdminElevated = false;
  let activeDisplayId = options.displayId || null;
  let activePreset = {
    id: defaultPresetId,
    fps: defaultFps || 60,
    width: defaultWidth || 1920,
    height: defaultHeight || 1080,
    codec: defaultCodec || 'h264',
    rc: defaultRc || 'vbr',
    gopSeconds: defaultGopSeconds ?? 3,
    nvencPreset: defaultNvencPreset || 'p2',
    fecPercent: defaultFecPercent ?? 15,
  };
  let streaming = false;
  let streamControlChain = Promise.resolve();
  let streamControlDepth = 0;
  let stopRequestedWhileStarting = false;
  let currentFpsHint = Number(activePreset.fps || 60);
  const presetFpsMap = new Map([
    ['smooth', 30],
    ['balanced', 60],
    ['ultra', 60],
    ['max', 60],
  ]);
  if (activePreset.id && Number.isFinite(Number(activePreset.fps)) && Number(activePreset.fps) > 0) {
    presetFpsMap.set(String(activePreset.id), Number(activePreset.fps));
  }
  let captureRestartTimer = null;
  let captureRestartAttempts = 0;
  let lastActivityKickAtMs = 0;

  function updateActivePresetState(nextPreset) {
    if (!nextPreset || typeof nextPreset !== 'object') return;
    activePreset = nextPreset;
    const nextFps = Number(nextPreset.fps);
    if (Number.isFinite(nextFps) && nextFps > 0) {
      currentFpsHint = nextFps;
      if (nextPreset.id) presetFpsMap.set(String(nextPreset.id), nextFps);
    }
  }

  function clearCaptureRestartTimer({ resetAttempts = false } = {}) {
    if (captureRestartTimer) {
      clearTimeout(captureRestartTimer);
      captureRestartTimer = null;
    }
    if (resetAttempts) captureRestartAttempts = 0;
  }

  function enqueueStreamControl(taskFn) {
    streamControlDepth += 1;
    const run = streamControlChain.then(taskFn, taskFn);
    streamControlChain = run
      .catch(() => {})
      .finally(() => {
        streamControlDepth = Math.max(0, streamControlDepth - 1);
      });
    return run;
  }

  function scheduleCaptureRestart() {
    if (isStopped() || captureRestartTimer || streaming) return;
    if (!wssHub || wssHub.authenticatedClients.length === 0) return;
    if (captureRestartAttempts >= MAX_CAPTURE_RESTART_RETRIES) return;
    const attemptIdx = captureRestartAttempts;
    captureRestartAttempts += 1;
    const delayMs = captureRestartBackoffMs[Math.min(attemptIdx, captureRestartBackoffMs.length - 1)];
    captureRestartTimer = setTimeout(() => {
      captureRestartTimer = null;
      if (isStopped() || !agentBridge?.isRunning) return;
      if (!wssHub || wssHub.authenticatedClients.length === 0) {
        captureRestartAttempts = 0;
        return;
      }
      if (streaming) {
        captureRestartAttempts = 0;
        return;
      }
      ensureStreaming()
        .then((res) => {
          if (res && !res.stoppedOnIdle) captureRestartAttempts = 0;
        })
        .catch(() => {
          if (!isStopped() && wssHub && wssHub.authenticatedClients.length > 0) {
            scheduleCaptureRestart();
          }
        });
    }, delayMs);
    captureRestartTimer.unref?.();
  }

  function maybeKickStreamOnActivity() {
    if (isStopped() || streaming || !autoStartStream || !agentBridge?.isRunning) return false;
    if (!wssHub || wssHub.authenticatedClients.length === 0) return false;
    const now = Date.now();
    if (now - lastActivityKickAtMs < activityKickCooldownMs) return false;
    lastActivityKickAtMs = now;
    ensureStreaming().catch(() => {
      if (!isStopped() && wssHub && wssHub.authenticatedClients.length > 0) {
        scheduleCaptureRestart();
      }
    });
    return true;
  }

  async function ensureStreaming(overrideOpts = {}, { fromClientAuth = false } = {}) {
    if (!agentBridge || !agentBridge.isRunning) throw new Error('HostAgentBridge is not running');
    if (isStopped()) throw new Error('HostDaemon is stopped');
    return enqueueStreamControl(async () => {
      if (!agentBridge || !agentBridge.isRunning) throw new Error('HostAgentBridge is not running');
      if (isStopped()) throw new Error('HostDaemon is stopped');
      const hasOverrides = Object.keys(overrideOpts).length > 0;
      if (streaming && !hasOverrides) {
        return { alreadyStreaming: true, activeDisplay: activeDisplayId, activePreset };
      }
      if (fromClientAuth && stopOnLastDisconnect && wssHub && wssHub.authenticatedClients.length === 0) {
        return { stoppedOnIdle: true, activeDisplay: activeDisplayId, activePreset };
      }
      if (!Array.isArray(displays) || displays.length === 0) {
        const dispRes = await agentBridge.listDisplays(false).catch(() => null);
        if (Array.isArray(dispRes?.displays) && dispRes.displays.length > 0) {
          displays = dispRes.displays;
          if (!activeDisplayId) {
            const primary = displays.find((d) => d.isPrimary) || displays[0];
            activeDisplayId = primary.displayId ?? primary.id ?? null;
          }
        }
        if (Array.isArray(dispRes?.presets) && dispRes.presets.length > 0 && presets.length === 0) {
          presets = dispRes.presets;
        }
      }

      stopRequestedWhileStarting = false;
      const audioEnabled = audioSource !== 'off' && audioSource !== 'none';
      const streamOpts = {
        displayId: overrideOpts.displayId ?? activeDisplayId ?? undefined,
        presetId: overrideOpts.presetId ?? activePreset?.id ?? defaultPresetId,
        width: overrideOpts.width ?? defaultWidth,
        height: overrideOpts.height ?? defaultHeight,
        fps: overrideOpts.fps ?? defaultFps,
        bitrateKbps: overrideOpts.bitrateKbps ?? defaultBitrateKbps,
        codec: overrideOpts.codec ?? defaultCodec,
        rc: overrideOpts.rc ?? defaultRc,
        gopSeconds: overrideOpts.gopSeconds ?? defaultGopSeconds,
        nvencPreset: overrideOpts.nvencPreset ?? defaultNvencPreset,
        fecPercent: overrideOpts.fecPercent ?? defaultFecPercent,
        encoderMode,
        source,
        audioEnabled,
        audioSource: audioEnabled ? audioSource : 'synthetic',
      };

      const res = await agentBridge.startStream(streamOpts);
      const noActiveClients = !wssHub || wssHub.authenticatedClients.length === 0;
      const shouldStopIdle =
        stopOnLastDisconnect && (stopRequestedWhileStarting || fromClientAuth) && noActiveClients;
      if (isStopped() || shouldStopIdle) {
        streaming = false;
        agentBridge?.stopHeartbeat();
        await agentBridge.stopStream().catch(() => {});
        await agentBridge.releaseAllKeys().catch(() => {});
        return { ...(res && typeof res === 'object' ? res : {}), stoppedOnIdle: true };
      }
      streaming = true;
      clearCaptureRestartTimer({ resetAttempts: true });
      if (res?.video?.preset) {
        updateActivePresetState(res.video.preset);
        if (res.video.preset.fecPercent !== undefined && udpServer) {
          udpServer.setDefaultFecPercent(res.video.preset.fecPercent);
        }
      }
      if (res?.video?.displayId) activeDisplayId = res.video.displayId;
      if (!Array.isArray(displays) || displays.length === 0) {
        const dispRes = await agentBridge.listDisplays(false).catch(() => null);
        if (Array.isArray(dispRes?.displays) && dispRes.displays.length > 0) displays = dispRes.displays;
      }
      return res;
    });
  }

  async function maybeStopStreamIfIdle() {
    if (!stopOnLastDisconnect) return;
    if (streamControlDepth > 0) stopRequestedWhileStarting = true;
    return enqueueStreamControl(async () => {
      if (!stopOnLastDisconnect) return;
      if (wssHub && wssHub.authenticatedClients.length > 0) return;
      clearCaptureRestartTimer({ resetAttempts: true });
      agentBridge?.stopHeartbeat();
      if (streaming && agentBridge?.isRunning) {
        streaming = false;
        await agentBridge.stopStream().catch(() => {});
        await agentBridge.releaseAllKeys().catch(() => {});
      }
    });
  }

  async function setDisplayRefreshRate(displayId, hz, { reqId } = {}) {
    if (!agentBridge || !agentBridge.isRunning) throw new Error('HostAgentBridge is not running');
    if (isStopped()) throw new Error('HostDaemon is stopped');
    return enqueueStreamControl(async () => {
      if (!agentBridge || !agentBridge.isRunning) throw new Error('HostAgentBridge is not running');
      if (isStopped()) throw new Error('HostDaemon is stopped');
      const targetDisplayId = displayId ?? activeDisplayId ?? null;
      const res = await agentBridge.setDisplayRefreshRate(targetDisplayId, hz);
      if (Array.isArray(res?.displays)) {
        displays = res.displays;
      } else {
        const dispRes = await agentBridge.listDisplays(false).catch(() => null);
        if (Array.isArray(dispRes?.displays)) displays = dispRes.displays;
      }
      const payload = {
        type: 'display_refresh_changed',
        ...(reqId !== undefined ? { id: reqId } : {}),
        ok: Boolean(res?.ok !== false),
        displayId: res?.displayId ?? targetDisplayId,
        hz: res?.hz ?? Number(hz),
        previousHz: res?.previousHz ?? null,
        changed: Boolean(res?.changed),
        displays,
        result: res,
      };
      wssHub?.broadcastJson(payload);
      return payload;
    });
  }

  async function handleSetPreset(msg, client) {
    const ackPayload = await enqueueStreamControl(async () => {
      if (isStopped() || client._closed || !client.authenticated) return null;
      if (stopOnLastDisconnect && (!wssHub || wssHub.authenticatedClients.length === 0)) return null;
      const t0 = performance.now();
      const res = await agentBridge.setPreset({
        presetId: msg.presetId,
        width: msg.width,
        height: msg.height,
        fps: msg.fps,
        bitrateKbps: msg.bitrateKbps,
        codec: msg.codec,
        rc: msg.rc,
        gopSeconds: msg.gopSeconds,
        nvencPreset: msg.nvencPreset,
        fecPercent: msg.fecPercent,
      });
      if (isStopped()) return null;
      const swapLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
      if (msg.presetId && Number.isFinite(Number(msg.fps))) {
        presetFpsMap.set(String(msg.presetId), Number(msg.fps));
      } else if (msg.presetId) {
        const matchedPreset = presets.find((p) => p.id === msg.presetId);
        if (matchedPreset?.fps) presetFpsMap.set(String(msg.presetId), Number(matchedPreset.fps));
      }
      if (res?.preset) updateActivePresetState(res.preset);
      if (msg.fecPercent !== undefined) {
        const appliedFec = normalizeFecPercent(
          res?.preset?.fecPercent ?? msg.fecPercent,
          udpServer?.defaultFecPercent ?? 15
        );
        client.mediaFecPercent = appliedFec;
        if (udpServer) {
          udpServer.setDefaultFecPercent(appliedFec);
          if (client.sessionToken) udpServer.setPeerFecPercent(client.sessionToken, appliedFec);
        }
      } else if (res?.preset?.fecPercent !== undefined && udpServer) {
        udpServer.setDefaultFecPercent(res.preset.fecPercent);
      }
      if (stopOnLastDisconnect && (!wssHub || wssHub.authenticatedClients.length === 0)) return null;
      return {
        type: 'preset_changed',
        id: msg.id,
        ok: true,
        preset: activePreset,
        swapLatencyMs: res?.swapLatencyMs ?? swapLatencyMs,
        result: res,
      };
    });
    if (ackPayload) wssHub.broadcastJson(ackPayload);
  }

  async function handleSelectDisplay(msg, client) {
    const dispPayload = await enqueueStreamControl(async () => {
      if (isStopped() || client._closed || !client.authenticated) return null;
      if (stopOnLastDisconnect && (!wssHub || wssHub.authenticatedClients.length === 0)) return null;
      stopRequestedWhileStarting = false;
      const res = await agentBridge.selectDisplay(msg.displayId);
      const noActiveClients = !wssHub || wssHub.authenticatedClients.length === 0;
      if (isStopped() || (stopOnLastDisconnect && noActiveClients)) {
        streaming = false;
        agentBridge?.stopHeartbeat();
        await agentBridge.stopStream().catch(() => {});
        await agentBridge.releaseAllKeys().catch(() => {});
        return null;
      }
      streaming = true;
      clearCaptureRestartTimer({ resetAttempts: true });
      activeDisplayId = res?.video?.displayId || msg.displayId;
      if (res?.video?.preset) updateActivePresetState(res.video.preset);
      return {
        type: 'display_changed',
        id: msg.id,
        ok: true,
        displayId: activeDisplayId,
        preset: activePreset,
        result: res,
      };
    });
    if (dispPayload) wssHub.broadcastJson(dispPayload);
  }

  async function handleRequestIdr(msg, client) {
    if (!streaming) {
      maybeKickStreamOnActivity();
      if (autoStartStream) {
        client.sendJson({
          type: 'rpc_result',
          id: msg.id,
          cmd: 'request_idr',
          ok: true,
          result: { ok: false, streamRestartRequested: true },
        });
        return;
      }
    }
    const idrPayload = await enqueueStreamControl(async () => {
      if (isStopped() || client._closed || !client.authenticated) return null;
      if (stopOnLastDisconnect && (!wssHub || wssHub.authenticatedClients.length === 0)) return null;
      const res = await agentBridge.requestIdr();
      return { type: 'rpc_result', id: msg.id, cmd: 'request_idr', ok: true, result: res };
    });
    if (idrPayload) client.sendJson(idrPayload);
  }

  async function handleWsInput(type, msg, client) {
    if (!streaming) maybeKickStreamOnActivity();
    const res =
      type === 'input_mouse'
        ? await agentBridge.injectMouse(sanitizeInputPayload(msg, ALLOWED_MOUSE_INPUT_KEYS))
        : await agentBridge.injectKey(sanitizeInputPayload(msg, ALLOWED_KEY_INPUT_KEYS));
    if (msg.ack) {
      client.sendJson({
        type: 'input_ack',
        seq: msg.seq,
        clientTsUs: msg.clientTsUs,
        hostExecUs: Number(hostNowUs()),
        ok: Boolean(res?.ok !== false),
        result: res,
      });
    }
  }

  function handleUdpInput(input) {
    if (!agentBridge?.isRunning || !input || typeof input !== 'object' || Array.isArray(input)) return;
    if (input.type === 'input_mouse') {
      if (!streaming) maybeKickStreamOnActivity();
      agentBridge.injectMouse(sanitizeInputPayload(input, ALLOWED_MOUSE_INPUT_KEYS)).catch(() => {});
    } else if (input.type === 'input_key') {
      if (!streaming) maybeKickStreamOnActivity();
      agentBridge.injectKey(sanitizeInputPayload(input, ALLOWED_KEY_INPUT_KEYS)).catch(() => {});
    }
  }

  function resolveUdpPortForClient(client) {
    const localIp = normalizeRemoteIp(client?.req?.socket?.localAddress);
    if (localIp && udpServer) {
      const matched = udpServer.getBoundEndpoints().find((ep) => ep.ip === localIp);
      if (matched) return matched.udpPort;
    }
    return udpServer?.primaryPort || 0;
  }

  function wireWsClient(client) {
    let clientWasAuthenticated = false;
    client.on('error', () => {});
    client.on('controlMessage', async (msg) => {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      const type = String(msg.type || '');

      if (type === 'clock_ping') {
        if (client.authenticated && client.sessionToken && !wssHub._isSessionValid(client)) return;
        const hostRecvUs = Number(hostNowUs());
        const hostSendUs = Number(hostNowUs());
        client.sendJson({
          type: 'clock_pong',
          seq: msg.seq,
          clientSendUs: msg.clientSendUs,
          hostRecvUs,
          hostSendUs,
        });
        return;
      }

      if (type === 'auth') {
        const authResult = await authenticateWsMessage(msg, client);
        if (!authResult || client._closed) return;
        const { session, issuedDeviceCreds } = authResult;

        const isFirstAuth = !clientWasAuthenticated;
        clientWasAuthenticated = true;
        const requestedTransport = msg.mediaTransport === 'udp' ? 'udp' : 'wss';
        client.markAuthenticated(session, requestedTransport);

        const rawAuthFec = msg.mediaFecPercent !== undefined ? msg.mediaFecPercent : msg.fecPercent;
        if (rawAuthFec !== undefined && udpServer) {
          client.mediaFecPercent = udpServer.setPeerFecPercent(session.token, rawAuthFec);
        } else {
          client.mediaFecPercent = activePreset?.fecPercent ?? defaultFecPercent ?? 15;
          if (udpServer && defaultFecPercent !== undefined) {
            udpServer.setPeerFecPercent(session.token, client.mediaFecPercent);
          }
        }
        if (isFirstAuth) {
          emitAudit('client_connected', {
            remoteIp: client.remoteIp,
            clientType: session.clientType,
            clientName: session.clientName,
            clientId: session.clientId,
            deviceId: session.deviceId || '',
            mediaTransport: client.mediaTransport,
            reason: '',
          });
          emitClientsChanged();
        }
        agentBridge?.startHeartbeat();

        const wasStreaming = streaming;
        if (autoStartStream && !wasStreaming) {
          try {
            await ensureStreaming({}, { fromClientAuth: true });
          } catch (err) {
            client.sendJson({
              type: 'status',
              statusType: 'STREAM_START_ERROR',
              detail: { message: err.message },
            });
            if (!isStopped() && !client._closed && client.authenticated && wssHub?.authenticatedClients.length > 0) {
              scheduleCaptureRestart();
            }
          }
          if (client._closed || !client.authenticated) {
            await maybeStopStreamIfIdle().catch(() => {});
            return;
          }
        } else if (wasStreaming && client.mediaTransport === 'wss' && agentBridge?.isRunning) {
          agentBridge.requestIdr().catch(() => {});
        }

        const matchedUdpPort = resolveUdpPortForClient(client);
        client.sendJson({
          type: 'auth_ok',
          sessionToken: session.token,
          expiresAtMs: session.expiresAtMs,
          ...(issuedDeviceCreds
            ? { deviceId: issuedDeviceCreds.deviceId, deviceToken: issuedDeviceCreds.deviceToken }
            : session.deviceId
              ? { deviceId: session.deviceId }
              : {}),
          hostId,
          hostName,
          mac: getPrimaryMac(),
          isAdminElevated,
          hostClockUs: Number(hostNowUs()),
          udpPort: matchedUdpPort,
          hostUdpPort: matchedUdpPort,
          mediaTransport: client.mediaTransport,
          mediaFecPercent: client.mediaFecPercent,
          fecPercent: client.mediaFecPercent,
          displays,
          presets,
          activeDisplay: activeDisplayId,
          activePreset,
          endpoints: getPairingEndpoints(),
        });
        return;
      }

      if (!client.authenticated) {
        client.sendJson({
          type: 'error',
          code: 'ERR_UNAUTHENTICATED',
          message: 'Authenticate before sending control messages',
        });
        return;
      }
      if (!wssHub._isSessionValid(client)) return;

      try {
        if (type === 'udp_register') {
          client.mediaTransport = 'udp';
          client.udpInfo = { port: msg.udpPort || null, ip: msg.udpIp || client.remoteIp };
          const regFec = msg.mediaFecPercent !== undefined ? msg.mediaFecPercent : msg.fecPercent;
          if (regFec !== undefined && udpServer && client.sessionToken) {
            client.mediaFecPercent = udpServer.setPeerFecPercent(client.sessionToken, regFec);
          }
          client.sendJson({
            type: 'udp_register_ack',
            ok: true,
            hostUdpPort: resolveUdpPortForClient(client),
            mediaFecPercent: client.mediaFecPercent ?? udpServer?.defaultFecPercent ?? 15,
            endpoints: getPairingEndpoints(),
          });
          return;
        }
        if (type === 'set_preset') return await handleSetPreset(msg, client);
        if (type === 'select_display') return await handleSelectDisplay(msg, client);
        if (type === 'set_display_refresh_rate') {
          return await setDisplayRefreshRate(msg.displayId, msg.hz, { reqId: msg.id });
        }
        if (type === 'request_idr') return await handleRequestIdr(msg, client);
        if (type === 'input_mouse' || type === 'input_key') return await handleWsInput(type, msg, client);
        if (type === 'clipboard_get') {
          const res = await agentBridge.getClipboard();
          client.sendJson({ type: 'clipboard_data', id: msg.id, ...res });
          return;
        }
        if (type === 'clipboard_set') {
          const res = await agentBridge.setClipboard(msg.text ?? '');
          client.sendJson({ type: 'clipboard_ack', id: msg.id, ...res });
          return;
        }
        if (type === 'telemetry_report') {
          telemetry.ingestClientReport(msg);
          if (udpServer && (msg.fecRecoveredChunks !== undefined || msg.fecRecoveredFrames !== undefined)) {
            udpServer.recordClientFecRecovery({
              sessionToken: client.sessionToken,
              fecRecoveredChunks: msg.fecRecoveredChunks,
              fecRecoveredFrames: msg.fecRecoveredFrames,
            });
          }
          return;
        }

        client.sendJson({
          type: 'error',
          id: msg.id,
          code: 'ERR_UNKNOWN_MESSAGE',
          message: `Unknown WS message type '${type}'`,
        });
      } catch (err) {
        client.sendJson({
          type: 'error',
          id: msg.id,
          code: err.code || 'ERR_RPC_FAILED',
          message: err.message,
        });
      }
    });

    client.once('close', ({ code, reason } = {}) => {
      if (client.sessionToken) udpServer?.removePeerByToken(client.sessionToken);
      if (!wssHub || wssHub.authenticatedClients.length === 0) {
        clearCaptureRestartTimer({ resetAttempts: true });
      }
      if (agentBridge?.isRunning) agentBridge.releaseAllKeys().catch(() => {});
      if (clientWasAuthenticated && !client._kickedByHost) {
        emitAudit('client_disconnected', {
          remoteIp: client.remoteIp,
          clientType: client.session?.clientType || '',
          clientName: client.session?.clientName || '',
          clientId: client.session?.clientId || '',
          deviceId: client.session?.deviceId || '',
          reason: isStopped() ? DISCONNECT_REASONS.HOST_STOPPED : reason || (code ? `WS_CLOSE_${code}` : 'WS_CLOSED'),
        });
        emitClientsChanged();
      }
      maybeStopStreamIfIdle().catch(() => {});
    });
  }

  async function initTransport(validNics) {
    udpServer = new UdpMediaServer({
      nics: validNics,
      port: requestedUdpPort,
      authManager,
      proxyGuard,
      allowLoopback,
      defaultFecPercent: defaultFecPercent ?? 15,
    });
    await udpServer.start();

    let lastAutoIdrAtMs = 0;
    wssHub = new WssMediaHub({
      authManager,
      onNeedsIdr: () => {
        const now = Date.now();
        if (now - lastAutoIdrAtMs < 1500) return;
        if (streaming && agentBridge?.isRunning) {
          lastAutoIdrAtMs = now;
          agentBridge.requestIdr().catch(() => {});
        }
      },
    });
    wssHub.on('clientConnected', wireWsClient);

    udpServer.on('peerRegistered', (info) => {
      for (const client of wssHub.authenticatedClients) {
        if (client.sessionToken === info.sessionToken) {
          client.mediaTransport = 'udp';
          client.sendJson({
            type: 'udp_registered',
            remoteIp: info.remoteIp,
            remotePort: info.remotePort,
            hostNicIp: info.hostNicIp,
            hostIfIndex: info.hostIfIndex,
          });
        }
      }
      if (streaming && agentBridge?.isRunning) agentBridge.requestIdr().catch(() => {});
    });

    udpServer.on('peerRejected', (info) => {
      for (const client of wssHub.authenticatedClients) {
        if (client.sessionToken === info.sessionToken) {
          client.sendJson({
            type: 'status',
            statusType: 'UDP_BLOCKED',
            reason: DISCONNECT_REASONS.UDP_BLOCKED,
            detail: info.routeSafety,
          });
        }
      }
    });

    udpServer.on('udpInput', ({ input }) => handleUdpInput(input));
    return { udpServer, wssHub };
  }

  async function initAgent(sanitizedEnv) {
    agentBridge = new HostAgentBridge({ repoRoot, ipcMode, env: sanitizedEnv });

    agentBridge.on('error', (err) => {
      if (err && ['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'].includes(err.code)) {
        streaming = false;
      }
      if (typeof options.onAgentError === 'function') options.onAgentError(err);
      wssHub?.broadcastJson({
        type: 'status',
        statusType: 'HOST_AGENT_ERROR',
        detail: { code: err?.code || 'ERR_AGENT_IPC', message: err?.message || String(err) },
      });
    });

    agentBridge.on('exit', ({ code, signal }) => {
      streaming = false;
      if (!isStopped()) {
        wssHub?.broadcastJson({
          type: 'status',
          statusType: 'HOST_AGENT_EXITED',
          detail: { code, signal },
        });
      }
    });

    agentBridge.on('status', (ev) => {
      wssHub?.broadcastJson({ type: 'status', ...ev });
      if (ev?.statusType === 'CAPTURE_ERROR') {
        streaming = false;
        if (!isStopped() && wssHub && wssHub.authenticatedClients.length > 0) scheduleCaptureRestart();
      }
    });

    agentBridge.on('videoFrame', (meta, payload) => {
      const tSendUs = hostNowUs();
      const fpsVal = Number(
        meta.fps ??
          activePreset?.fps ??
          currentFpsHint ??
          (meta.presetId && presetFpsMap.get(String(meta.presetId))) ??
          60
      );
      const crBuf = encodeCrVideoPacket({
        seq: meta.seq,
        width: meta.width,
        height: meta.height,
        fps: fpsVal,
        presetId: meta.presetId,
        isKeyframe: meta.isKeyframe,
        codec: meta.codec,
        tCapUs: meta.tCapUs,
        tEncUs: meta.tEncEndUs ?? meta.tCapUs,
        tSendUs,
        payload,
      });
      telemetry.recordHostFrame({ ...meta, fps: fpsVal }, tSendUs, crBuf.length);
      udpServer?.broadcastCrPacket(crBuf, { isKeyframe: Boolean(meta.isKeyframe), isAudio: false });
      wssHub?.broadcastVideo(crBuf, { isKeyframe: Boolean(meta.isKeyframe), excludeUdpClients: true });
    });

    agentBridge.on('audioFrame', (meta, payload) => {
      const tSendUs = hostNowUs();
      const crBuf = encodeCrAudioPacket({
        seq: meta.seq,
        sampleRate: meta.sampleRate,
        channels: meta.channels,
        frameMs: meta.frameMs || 10,
        codec: meta.codec,
        tCapUs: meta.tCapUs,
        tEncUs: tSendUs,
        tSendUs,
        payload,
      });
      telemetry.recordAudioFrame(meta);
      udpServer?.broadcastCrPacket(crBuf, { isKeyframe: false, isAudio: true });
      wssHub?.broadcastAudio(crBuf, { excludeUdpClients: true });
    });

    const pingRes = await agentBridge.start();
    const dispRes = await agentBridge.listDisplays(false);
    isAdminElevated = Boolean(dispRes?.isAdminElevated ?? pingRes?.isAdminElevated ?? false);
    displays = dispRes?.displays || [];
    presets = dispRes?.presets || [];
    for (const p of presets) {
      if (p?.id && Number.isFinite(Number(p.fps)) && Number(p.fps) > 0) {
        presetFpsMap.set(String(p.id), Number(p.fps));
      }
    }
    if (!activeDisplayId && displays.length > 0) {
      const primary = displays.find((d) => d.isPrimary) || displays[0];
      activeDisplayId = primary.displayId ?? primary.id ?? null;
    }
    const foundPreset = presets.find((p) => p.id === defaultPresetId);
    if (foundPreset) {
      updateActivePresetState({
        ...foundPreset,
        ...(defaultWidth !== undefined ? { width: defaultWidth } : {}),
        ...(defaultHeight !== undefined ? { height: defaultHeight } : {}),
        ...(defaultFps !== undefined ? { fps: defaultFps } : {}),
        ...(defaultBitrateKbps !== undefined ? { bitrateKbps: defaultBitrateKbps } : {}),
        codec: defaultCodec || foundPreset.codec,
        rc: defaultRc || foundPreset.rc || 'vbr',
        gopSeconds: defaultGopSeconds ?? foundPreset.gopSeconds ?? 3,
        nvencPreset: defaultNvencPreset || foundPreset.nvencPreset || 'p2',
        fecPercent: defaultFecPercent ?? foundPreset.fecPercent ?? 15,
      });
      if (udpServer && activePreset.fecPercent !== undefined) {
        udpServer.setDefaultFecPercent(activePreset.fecPercent);
      }
    } else {
      updateActivePresetState(activePreset);
    }
  }

  async function kickTargets(targets, cleanReason, { closeCode = 4003, revokeAll = false, deviceId = null } = {}) {
    const kickedMeta = [];
    for (const client of targets) {
      client._kickedByHost = true;
      kickedMeta.push({
        remoteIp: client.remoteIp || client.session?.remoteIp || '',
        clientType: client.session?.clientType || '',
        clientName: client.session?.clientName || '',
        clientId: client.session?.clientId || '',
        deviceId: client.session?.deviceId || '',
      });
      try {
        client.sendJson({ type: 'disconnect', reason: cleanReason });
      } catch {
        // ignore
      }
      try {
        if (
          client.ws &&
          (client.ws.readyState === WebSocket.OPEN || client.ws.readyState === WebSocket.CONNECTING)
        ) {
          const closeReason = Buffer.from(cleanReason, 'utf8').subarray(0, 120).toString('utf8');
          client.ws.close(closeCode, closeReason);
        }
      } catch {
        // ignore
      }
      if (client.sessionToken) {
        authManager.revokeToken(client.sessionToken);
        udpServer?.removePeerByToken(client.sessionToken);
      }
      client.dispose();
    }

    if (revokeAll) {
      for (const leftoverToken of authManager.revokeAllSessions()) {
        udpServer?.removePeerByToken(leftoverToken);
      }
    } else if (deviceId) {
      for (const devToken of authManager.revokeDeviceSessions(deviceId)) {
        udpServer?.removePeerByToken(devToken);
      }
    }

    clearCaptureRestartTimer({ resetAttempts: true });
    await maybeStopStreamIfIdle().catch(() => {});
    if (agentBridge?.isRunning) await agentBridge.releaseAllKeys().catch(() => {});

    if (kickedMeta.length > 0) {
      for (const meta of kickedMeta) emitAudit('client_kicked', { ...meta, reason: cleanReason });
    } else if (revokeAll) {
      emitAudit('client_kicked', { reason: cleanReason });
    }
    if (targets.length > 0 || revokeAll) emitClientsChanged();
    return { ok: true, disconnectedCount: targets.length, reason: cleanReason };
  }

  async function closeTransportAndAgent(stopReason = DISCONNECT_REASONS.HOST_STOPPED) {
    clearCaptureRestartTimer({ resetAttempts: true });
    if (wssHub) {
      const active = [...wssHub.authenticatedClients];
      if (active.length > 0) {
        await kickTargets(active, stopReason, { closeCode: 4000, revokeAll: true });
      }
      await wssHub.close().catch(() => {});
    }
    if (udpServer) await udpServer.close().catch(() => {});
    if (agentBridge) await agentBridge.close().catch(() => {});
  }

  return {
    initTransport,
    initAgent,
    ensureStreaming,
    setDisplayRefreshRate,
    kickTargets,
    closeTransportAndAgent,
    getUdpServer: () => udpServer,
    getWssHub: () => wssHub,
    getState: () => ({
      displays,
      presets,
      activeDisplayId,
      activePreset,
      streaming,
      isAdminElevated,
      agentPid: agentBridge?.pid || null,
      launchMode: agentBridge?.launchMode || null,
    }),
  };
}
