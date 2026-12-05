import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IP_UNICAST_IF,
  createMdnsService,
  createPairingBundle,
  createPairingBundleV2,
  createProxyAndRouteGuard,
  diagnosePublicFirewall,
  ensureLanCerts,
  generateBundleQr,
  registerHost,
  serializeBundleUri,
  unregisterHost,
} from '../network/index.js';
import { AuthManager, normalizeRemoteIp } from './auth.js';
import { TelemetryTracker } from './clock_sync.js';
import { FileTransferManager } from './file_transfer.js';
import {
  buildHostRedactedStatusPayload,
  buildHostStatusPayload,
  buildHostTelemetryPayload,
  closeHttpsServers,
  createHttpRequestHandler,
  createPairingAuthController,
  startHttpsServersForNics,
} from './http_routes.js';
import {
  DISCONNECT_REASONS,
  createStreamLifecycle,
  selectDaemonNics,
} from './stream_lifecycle.js';
import { TrustedDeviceStore } from './trusted_devices.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export { DISCONNECT_REASONS };

export function createHostDaemon(options = {}) {
  if (IP_UNICAST_IF !== 31) {
    throw new Error(`Invariant violation: IP_UNICAST_IF must be 31, got ${IP_UNICAST_IF}`);
  }

  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const hostId = String(options.hostId || `campus-${os.hostname()}-${crypto.randomBytes(3).toString('hex')}`);
  const hostName = String(options.hostName || os.hostname());
  const allowLoopback = Boolean(options.allowLoopback);
  const allowCgnat = Boolean(options.allowCgnat);
  const allowWan = Boolean(options.allowWan);
  const allowCampusVpn = Boolean(options.allowCampusVpn);
  const nicSelector = options.nic || 'auto';
  const requestedHttpsPort = options.httpsPort !== undefined ? Number(options.httpsPort) : 48443;
  const requestedUdpPort = options.udpPort !== undefined ? Number(options.udpPort) : 48444;
  const certDir = path.resolve(options.certDir || path.join(os.tmpdir(), 'campusstream-certs'));
  const ipcMode = options.ipcMode === 'tcp' ? 'tcp' : 'stdio';
  const enableMdns = options.enableMdns !== false;
  const rendezvousUrl = options.rendezvousUrl || null;
  const rendezvousTtlSec = Number(options.rendezvousTtlSec || 60);
  const roomCode = options.roomCode || undefined;
  const pairApprovalTimeoutMs =
    Number.isFinite(Number(options.pairApprovalTimeoutMs)) && Number(options.pairApprovalTimeoutMs) > 0
      ? Number(options.pairApprovalTimeoutMs)
      : 30_000;
  const preferV2Bundle =
    options.bundleVersion === 2 ||
    options.allowUnattendedFixedPin === false ||
    options.pairCode !== undefined ||
    typeof options.requestPairApproval === 'function' ||
    options.requirePairApproval === true ||
    options.pin === undefined;

  const daemonEvents = new EventEmitter();
  const proxyGuard = createProxyAndRouteGuard({ allowLoopback, allowCgnat, allowWan });

  function emitAudit(event, fields = {}) {
    const payload = {
      ts: fields.ts || new Date().toISOString(),
      event: String(event),
      remoteIp: normalizeRemoteIp(fields.remoteIp || ''),
      clientType: String(fields.clientType || ''),
      clientName: String(fields.clientName || ''),
      reason: String(fields.reason || ''),
    };
    if (fields.scope) payload.scope = String(fields.scope);
    if (fields.retryAfterMs !== undefined) payload.retryAfterMs = Number(fields.retryAfterMs);
    if (fields.remainingAttempts !== undefined) payload.remainingAttempts = Number(fields.remainingAttempts);
    if (fields.clientId) payload.clientId = String(fields.clientId);
    if (fields.deviceId) payload.deviceId = String(fields.deviceId);
    if (fields.mediaTransport) payload.mediaTransport = String(fields.mediaTransport);
    if (typeof options.onAuditEvent === 'function') {
      try {
        options.onAuditEvent(payload);
      } catch {
        // ignore
      }
    }
    daemonEvents.emit('audit_event', payload);
  }

  const trustedDeviceStore =
    options.trustedDeviceStore ||
    new TrustedDeviceStore({
      filePath: options.trustedDevicesPath || (options.certDir ? path.join(certDir, 'trusted_devices.json') : null),
    });

  const fileTransferManager =
    options.fileTransferManager ||
    options.fileTransfer ||
    new FileTransferManager({ receiveDir: options.receiveDir || null, maxFileBytes: options.maxFileBytes });

  const authManager = new AuthManager({
    pin: options.pin,
    pinTtlMs: options.pinTtlMs,
    pairCode: options.pairCode,
    pairCodeTtlMs: options.pairCodeTtlMs ?? 300_000,
    allowUnattendedFixedPin:
      options.allowUnattendedFixedPin !== undefined ? Boolean(options.allowUnattendedFixedPin) : true,
    trustedDeviceStore,
    sessionTtlMs: options.sessionTtlMs,
    onAuditEvent: (ev) => {
      if (typeof options.onAuditEvent === 'function') {
        try {
          options.onAuditEvent(ev);
        } catch {
          // ignore
        }
      }
      daemonEvents.emit('audit_event', ev);
    },
  });

  const telemetry = new TelemetryTracker();
  const startedAtMs = Date.now();
  let started = false;
  let stopped = false;

  let validNics = [];
  let rejectedNics = [];
  let nicDiagnostics = null;
  let primaryMac = null;
  let proxyState = null;
  let certs = null;
  let httpsServers = [];
  let boundHttpsEndpoints = [];
  let mdnsService = null;
  let mdnsAnnounceTimer = null;
  let rendezvousTimer = null;
  let rendezvousInfo = null;
  let firewallDiag = null;
  let pairingBundle = null;
  let pairingBundleV2 = null;
  let pairingUri = null;
  let pairingUriV2 = null;
  let pairingQr = null;
  let pairingQrSeq = 0;

  let streamLifecycle = null;

  function refreshPairingArtifacts({ withQr = true } = {}) {
    const udpServer = streamLifecycle?.getUdpServer();
    if (!certs || boundHttpsEndpoints.length === 0 || !udpServer) return null;
    const primaryHttpsPort = boundHttpsEndpoints[0].httpsPort;
    const primaryUdpPort = udpServer.primaryPort;
    const pairInfo = authManager.getPairCodeInfo({ autoRotateIfExpired: true });
    const baseBundleOpts = {
      hostId,
      hostName,
      nics: boundHttpsEndpoints,
      httpsPort: primaryHttpsPort,
      udpPort: primaryUdpPort,
      certSha256: certs.certSha256,
      allowLoopback,
      allowCgnat,
      allowWan,
      allowCampusVpn,
    };

    pairingBundleV2 = createPairingBundleV2({
      ...baseBundleOpts,
      pairCode: pairInfo.pairCode,
      expiresAt: pairInfo.expiresAtMs,
      mac: primaryMac,
    });
    pairingUriV2 = serializeBundleUri(pairingBundleV2);

    if (preferV2Bundle && options.bundleVersion !== 1) {
      pairingBundle = pairingBundleV2;
      pairingUri = pairingUriV2;
    } else {
      pairingBundle = createPairingBundle({ ...baseBundleOpts, v: 1, pin: authManager.getPin() });
      pairingUri = serializeBundleUri(pairingBundle);
    }

    const seq = ++pairingQrSeq;
    if (!withQr) return Promise.resolve({ bundle: pairingBundle, uri: pairingUri, qr: pairingQr });
    return generateBundleQr(pairingUri, { format: 'all', payloadType: 'uri' })
      .then((qr) => {
        if (seq === pairingQrSeq) pairingQr = qr;
        return { bundle: pairingBundle, uri: pairingUri, qr: pairingQr };
      })
      .catch(() => {
        if (seq === pairingQrSeq) pairingQr = { payload: pairingUri };
        return { bundle: pairingBundle, uri: pairingUri, qr: pairingQr };
      });
  }

  function getPairCodeInfo() {
    const prevCode = authManager.getPairCodeInfo({ autoRotateIfExpired: false }).pairCode;
    const info = authManager.getPairCodeInfo({ autoRotateIfExpired: true });
    if (info.pairCode !== prevCode || !pairingBundle) refreshPairingArtifacts({ withQr: true });
    return { ...info, uri: pairingUriV2 || pairingUri, bundle: pairingBundleV2 || pairingBundle, mac: primaryMac };
  }

  async function rotatePairCode() {
    const info = authManager.rotatePairCode();
    await refreshPairingArtifacts({ withQr: true });
    const payload = {
      ...info,
      bundle: pairingBundle,
      bundleV2: pairingBundleV2,
      uri: pairingUri,
      uriV2: pairingUriV2,
      qr: pairingQr,
      mac: primaryMac,
    };
    daemonEvents.emit('pairing_changed', payload);
    return payload;
  }

  const pairingAuth = createPairingAuthController({
    options,
    hostId,
    authManager,
    trustedDeviceStore,
    pairApprovalTimeoutMs,
    emitAudit,
    daemonEvents,
    onPairCodeConsumed: () => {
      refreshPairingArtifacts({ withQr: true });
      daemonEvents.emit('pairing_changed', getPairCodeInfo());
    },
  });

  function getConnectedClientsSnapshot() {
    const wssHub = streamLifecycle?.getWssHub();
    const active = wssHub ? wssHub.authenticatedClients : [];
    const clients = active.map((c) => ({
      clientId: c.session?.clientId || null,
      deviceId: c.session?.deviceId || null,
      remoteIp: normalizeRemoteIp(c.remoteIp || c.session?.remoteIp || ''),
      clientType: String(c.session?.clientType || 'unknown'),
      clientName: String(c.session?.clientName || ''),
      mediaTransport: String(c.mediaTransport || 'wss'),
      connectedAtMs: c.session?.createdAtMs ?? null,
    }));
    return { activeClients: clients.length, clients };
  }

  function emitClientsChanged() {
    const payload = getConnectedClientsSnapshot();
    if (typeof options.onClientsChanged === 'function') {
      try {
        options.onClientsChanged(payload);
      } catch {
        // ignore
      }
    }
    daemonEvents.emit('clients_changed', payload);
  }

  async function authenticateWsMessage(msg, client) {
    const authRes = await pairingAuth.authenticateCredential({
      msg,
      remoteIp: client.remoteIp,
      defaultClientType: 'ws',
      wsClient: client,
    });
    if (!authRes) return null;
    if (!authRes.ok) {
      client.sendJson({
        type: 'auth_error',
        code: authRes.error,
        ...(authRes.reason ? { reason: authRes.reason } : {}),
        ...(authRes.scope ? { scope: authRes.scope } : {}),
        ...(authRes.message ? { message: authRes.message } : {}),
        remainingAttempts: authRes.remainingAttempts,
        retryAfterMs: authRes.retryAfterMs,
      });
      return null;
    }
    return { session: authRes.session, issuedDeviceCreds: authRes.issuedDeviceCreds };
  }

  streamLifecycle = createStreamLifecycle({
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
    getPairingEndpoints: () => pairingBundle?.endpoints || [],
    getPrimaryMac: () => primaryMac,
    emitAudit,
    emitClientsChanged,
    isStopped: () => stopped,
  });

  const getStatus = () =>
    buildHostStatusPayload({
      hostId,
      hostName,
      primaryMac,
      startedAtMs,
      certs,
      boundHttpsEndpoints,
      pairingBundle,
      authManager,
      trustedDeviceStore,
      fileTransferManager,
      streamLifecycle,
      validNics,
      rejectedNics,
      nicDiagnostics,
      allowCampusVpn,
      proxyState,
      firewallDiag,
      mdnsService,
      rendezvousUrl,
      rendezvousInfo,
      roomCode,
    });

  const getTelemetry = () => buildHostTelemetryPayload({ telemetry, streamLifecycle });

  async function disconnectAllClients(reason = DISCONNECT_REASONS.KICKED_BY_HOST) {
    const wssHub = streamLifecycle.getWssHub();
    const cleanReason = String(reason || DISCONNECT_REASONS.KICKED_BY_HOST);
    return streamLifecycle.kickTargets(wssHub ? [...wssHub.authenticatedClients] : [], cleanReason, { revokeAll: true });
  }

  async function disconnectClientByDeviceId(deviceId, reason = DISCONNECT_REASONS.DEVICE_REVOKED) {
    const wssHub = streamLifecycle.getWssHub();
    const targetId = String(deviceId || '').trim();
    const cleanReason = String(reason || DISCONNECT_REASONS.DEVICE_REVOKED);
    const targets = wssHub ? wssHub.authenticatedClients.filter((c) => targetId && c.session?.deviceId === targetId) : [];
    const res = await streamLifecycle.kickTargets(targets, cleanReason, { deviceId: targetId });
    return { ...res, deviceId: targetId };
  }

  const handleHttpRequest = createHttpRequestHandler({
    options,
    repoRoot,
    hostId,
    hostName,
    startedAtMs,
    authManager,
    telemetry,
    fileTransferManager,
    trustedDeviceStore,
    pairingAuth,
    getCerts: () => certs,
    getUdpServer: () => streamLifecycle.getUdpServer(),
    getPairingSnapshot: () => ({
      bundle: pairingBundle,
      bundleV2: pairingBundleV2,
      uri: pairingUri,
      uriV2: pairingUriV2,
      qr: pairingQr,
      mac: primaryMac,
      pairCodeInfo: authManager.getPairCodeInfo({ autoRotateIfExpired: true }),
    }),
    rotatePairCode,
    buildStatusPayload: getStatus,
    buildRedactedStatusPayload: (req) => buildHostRedactedStatusPayload(req, { boundHttpsEndpoints, certs }),
    buildTelemetryPayload: getTelemetry,
    disconnectClientByDeviceId,
    emitAudit,
    emitFileReceived: (info) => {
      if (typeof options.onFileReceived === 'function') {
        try {
          options.onFileReceived(info);
        } catch {
          // ignore
        }
      }
      daemonEvents.emit('file_received', info);
    },
  });

  async function start() {
    if (started) return getConnectionInfo();
    started = true;

    proxyState = proxyGuard.inspectLocalProxyState();
    const nicResult = selectDaemonNics({
      nicSelector,
      allowLoopback,
      allowCgnat,
      allowWan,
      allowCampusVpn,
      sortMode: options.sortMode || 'balanced',
    });
    validNics = nicResult.valid;
    rejectedNics = nicResult.rejected;
    nicDiagnostics = nicResult.diagnostics;
    primaryMac =
      validNics.find((n) => n.kind === 'ethernet' && n.mac)?.mac ||
      validNics.find((n) => n.mac && !n.isLoopback && !n.isCampusVpn)?.mac ||
      null;

    const bindIps = validNics.map((n) => n.ipv4);
    certs = ensureLanCerts(bindIps, certDir, {
      includeLoopback: allowLoopback,
      dnsNames: ['localhost', 'campusstream.local'],
    });
    if (certs.caReplaced) emitAudit('ca_rotated', { reason: certs.caReplaceReason || 'CA_ROTATED' });

    const { udpServer, wssHub } = await streamLifecycle.initTransport(validNics);
    const srvRes = await startHttpsServersForNics({
      validNics,
      certs,
      requestedHttpsPort,
      wssHub,
      udpServer,
      handleHttpRequest,
      onListenFailureCleanup: async (partialServers) => {
        httpsServers = partialServers;
        await stop();
      },
    });
    httpsServers = srvRes.httpsServers;
    boundHttpsEndpoints = srvRes.boundHttpsEndpoints;

    const sanitizedEnv = proxyGuard.buildSanitizedProxyEnv(process.env, bindIps);
    await streamLifecycle.initAgent(sanitizedEnv);
    await refreshPairingArtifacts({ withQr: true });

    const primaryHttpsPort = boundHttpsEndpoints[0].httpsPort;
    const primaryUdpPort = udpServer.primaryPort;
    firewallDiag = diagnosePublicFirewall({ ports: [primaryHttpsPort, primaryUdpPort] });

    const physicalNonLoopback = validNics.filter((n) => !n.isLoopback && !n.isCampusVpn);
    if (enableMdns && physicalNonLoopback.length > 0) {
      try {
        mdnsService = createMdnsService({
          nics: physicalNonLoopback,
          allowLoopback: false,
          allowCgnat,
          allowWan,
          allowCampusVpn,
          port: options.mdnsPort ?? 5353,
        });
        await mdnsService.start();
        const announcePayload = {
          hostId,
          hostName,
          httpsPort: primaryHttpsPort,
          udpPort: primaryUdpPort,
          certSha256: certs.certSha256,
          mac: primaryMac || '',
        };
        mdnsService.announce(announcePayload);
        mdnsService.on('query', () => mdnsService.announce(announcePayload));
        mdnsAnnounceTimer = setInterval(() => mdnsService?.announce(announcePayload), 15_000);
        mdnsAnnounceTimer.unref?.();
      } catch {
        mdnsService = null;
      }
    }

    if (rendezvousUrl) {
      const doRegister = async () => {
        try {
          rendezvousInfo = await registerHost(
            rendezvousUrl,
            { hostId, hostName, endpoints: pairingBundle.endpoints, certSha256: certs.certSha256, ttlSec: rendezvousTtlSec, roomCode },
            { allowLoopback, caPem: options.rendezvousCaPem }
          );
        } catch {
          // non-fatal
        }
      };
      await doRegister();
      const renewMs = Math.max(10_000, rendezvousTtlSec * 500);
      rendezvousTimer = setInterval(doRegister, renewMs);
      rendezvousTimer.unref?.();
    }

    return getConnectionInfo();
  }

  function getConnectionInfo() {
    const st = streamLifecycle.getState();
    const udpServer = streamLifecycle.getUdpServer();
    const pairInfo = authManager.getPairCodeInfo({ autoRotateIfExpired: true });
    return {
      ready: started && !stopped,
      pid: process.pid,
      agentPid: st.agentPid,
      hostAgentLaunchMode: st.launchMode,
      hostId,
      hostName,
      mac: primaryMac,
      isAdminElevated: st.isAdminElevated,
      httpsPort: boundHttpsEndpoints[0]?.httpsPort || 0,
      udpPort: udpServer?.primaryPort || 0,
      endpoints: pairingBundle?.endpoints || boundHttpsEndpoints,
      certSha256: certs?.certSha256 || '',
      caCertPem: certs?.caCertPem || '',
      pin: authManager.getPin(),
      pairCode: pairInfo.pairCode,
      pairCodeExpiresAtMs: pairInfo.expiresAtMs,
      uri: pairingUri,
      uriV2: pairingUriV2,
      validNics,
      rejectedNics,
    };
  }

  async function stop({ reason = DISCONNECT_REASONS.HOST_STOPPED } = {}) {
    if (stopped) return;
    const stopReason = String(reason || DISCONNECT_REASONS.HOST_STOPPED);
    const wssHub = streamLifecycle.getWssHub();
    const hadActiveClients = wssHub ? wssHub.authenticatedClients.length > 0 : false;
    stopped = true;
    pairingAuth.cancelAllPendingApprovals(stopReason);

    if (mdnsAnnounceTimer) {
      clearInterval(mdnsAnnounceTimer);
      mdnsAnnounceTimer = null;
    }
    if (rendezvousTimer) {
      clearInterval(rendezvousTimer);
      rendezvousTimer = null;
    }
    if (mdnsService) {
      await mdnsService.stop().catch(() => {});
      mdnsService = null;
    }
    if (rendezvousUrl) {
      await Promise.race([
        unregisterHost(rendezvousUrl, hostId, { allowLoopback, caPem: options.rendezvousCaPem }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    }

    await streamLifecycle.closeTransportAndAgent(stopReason);
    if (hadActiveClients) emitClientsChanged();
    await closeHttpsServers(httpsServers);
    httpsServers = [];
  }

  return {
    start,
    stop,
    ensureStreaming: streamLifecycle.ensureStreaming,
    setDisplayRefreshRate: streamLifecycle.setDisplayRefreshRate,
    disconnectAllClients,
    disconnectClientByDeviceId,
    notifyHostSleep: () => disconnectAllClients(DISCONNECT_REASONS.HOST_SLEEP),
    getClients: getConnectedClientsSnapshot,
    getConnectionInfo,
    getPairingInfo: () => ({
      bundle: pairingBundle,
      bundleV2: pairingBundleV2,
      uri: pairingUri,
      uriV2: pairingUriV2,
      qr: pairingQr,
      pairCodeInfo: getPairCodeInfo(),
    }),
    getPairCodeInfo,
    rotatePairCode,
    resolvePairApproval: pairingAuth.resolvePairApproval,
    listPendingPairApprovals: pairingAuth.listPendingPairApprovals,
    setAllowUnattendedFixedPin: (enabled) => authManager.setAllowUnattendedFixedPin(Boolean(enabled)),
    trustedDevices: {
      list: (opts) => trustedDeviceStore.listDevices(opts),
      get: (deviceId) => trustedDeviceStore.getDevice(deviceId),
      revoke: async (deviceId) => {
        const res = trustedDeviceStore.revokeDevice(deviceId);
        const kickRes = res.ok
          ? await disconnectClientByDeviceId(deviceId, DISCONNECT_REASONS.DEVICE_REVOKED)
          : { disconnectedCount: 0 };
        return { ...res, disconnectedCount: kickRes.disconnectedCount };
      },
      revokeAll: async () => {
        const res = trustedDeviceStore.revokeAll();
        const kickRes = await disconnectAllClients(DISCONNECT_REASONS.DEVICE_REVOKED);
        return { ...res, disconnectedCount: kickRes.disconnectedCount };
      },
      store: trustedDeviceStore,
    },
    fileTransfer: {
      shareFile: (filePath) => fileTransferManager.shareFile(filePath),
      unshareFile: (id) => fileTransferManager.unshareFile(id),
      listSharedFiles: () => fileTransferManager.listSharedFiles(),
      getSharedFile: (id) => fileTransferManager.getSharedFile(id),
      listReceivedFiles: () => fileTransferManager.listReceivedFiles(),
      getReceiveDir: () => fileTransferManager.getReceiveDir(),
      manager: fileTransferManager,
    },
    getStatus,
    getTelemetry,
    getAuthManager: () => authManager,
    on: (...args) => daemonEvents.on(...args),
    off: (...args) => daemonEvents.off(...args),
    once: (...args) => daemonEvents.once(...args),
    removeListener: (...args) => daemonEvents.removeListener(...args),
    removeAllListeners: (...args) => daemonEvents.removeAllListeners(...args),
  };
}

function parseCliArgs(argv) {
  const opts = {};
  const boolFlags = {
    '--allow-loopback': 'allowLoopback', '--allow-cgnat': 'allowCgnat',
    '--allow-wan': 'allowWan', '--allow-campus-vpn': 'allowCampusVpn', '--json-ready': 'jsonReady',
  };
  const intSpecs = {
    '--https-port': ['httpsPort', 0, 65535], '--udp-port': ['udpPort', 0, 65535],
    '--pin-ttl-ms': ['pinTtlMs', 0, Number.MAX_SAFE_INTEGER], '--session-ttl-ms': ['sessionTtlMs', 1000, Number.MAX_SAFE_INTEGER],
    '--width': ['width', 128, 7680], '--height': ['height', 128, 4320], '--fps': ['fps', 10, 240],
    '--bitrate-kbps': ['bitrateKbps', 500, 250000], '--gop-seconds': ['gopSeconds', 1, 5], '--fec-percent': ['fecPercent', 0, 30],
  };
  const enumSpecs = {
    '--source': ['source', ['ddagrab', 'testpattern']], '--encoder-mode': ['encoderMode', ['auto', 'nvenc', 'cpu']],
    '--audio-source': ['audioSource', ['wasapi', 'synthetic', 'off', 'none']],
    '--codec': ['codec', ['h264', 'hevc', 'h264_nvenc', 'hevc_nvenc', 'libx264']],
    '--preset': ['presetId', ['smooth', 'balanced', 'ultra', 'max', 'custom']],
    '--rc': ['rc', ['vbr', 'cbr']], '--nvenc-preset': ['nvencPreset', ['p1', 'p2', 'p3', 'p4']],
    '--ipc-mode': ['ipcMode', ['stdio', 'tcp']],
  };
  const strSpecs = { '--nic': 'nic', '--cert-dir': 'certDir', '--rendezvous-url': 'rendezvousUrl' };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw Object.assign(new Error(`Missing value for CLI option: ${arg}`), { code: 'ERR_INVALID_ARG' });
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--no-mdns') opts.enableMdns = false;
    else if (boolFlags[arg]) opts[boolFlags[arg]] = true;
    else if (strSpecs[arg]) opts[strSpecs[arg]] = next();
    else if (arg === '--pin' || arg === '--room-code') {
      const val = String(next()).trim();
      if (val.length < 4) throw Object.assign(new Error(`${arg} must be at least 4 characters`), { code: 'ERR_INVALID_ARG' });
      opts[arg === '--pin' ? 'pin' : 'roomCode'] = val;
    } else if (intSpecs[arg]) {
      const [key, min, max] = intSpecs[arg];
      const raw = next();
      const val = /^[+-]?\d+$/.test(String(raw).trim()) ? Number(String(raw).trim()) : Number.NaN;
      if (!Number.isInteger(val) || val < min || val > max) {
        throw Object.assign(new Error(`Invalid integer value for ${arg}: ${raw} (expected ${min}..${max})`), { code: 'ERR_INVALID_ARG' });
      }
      opts[key] = val;
    } else if (enumSpecs[arg]) {
      const [key, allowed] = enumSpecs[arg];
      const val = String(next()).trim();
      if (!allowed.includes(val)) throw Object.assign(new Error(`Invalid ${arg} value '${val}'`), { code: 'ERR_INVALID_ARG' });
      opts[key] = val;
    } else {
      throw Object.assign(new Error(`Unknown CLI option: ${arg}`), { code: 'ERR_UNKNOWN_ARG' });
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let cliOpts;
  try {
    cliOpts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }
  if (cliOpts.help) {
    console.log('Usage: node transport/host_daemon.js [--nic <ifIndex|ip|auto>] [--allow-loopback] [--allow-campus-vpn] [--https-port 48443] [--udp-port 48444] [--pin <pin>] [--source ddagrab|testpattern] [--json-ready]');
    process.exit(0);
  }
  let daemon;
  try {
    daemon = createHostDaemon(cliOpts);
  } catch (err) {
    console.error(`[CampusStream] Invalid configuration: ${err.message}`);
    process.exit(1);
  }
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (process.stdin && typeof process.stdin.on === 'function') {
    let stdinBuf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      stdinBuf += chunk;
      const lines = stdinBuf.split(/\r?\n/);
      stdinBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === 'shutdown' || trimmed === '{"cmd":"shutdown"}') shutdown();
      }
    });
    process.stdin.on('error', () => {});
    process.stdin.unref?.();
  }

  daemon
    .start()
    .then((info) => {
      if (cliOpts.jsonReady) {
        console.log(JSON.stringify({
          ready: true, httpsPort: info.httpsPort, udpPort: info.udpPort, endpoints: info.endpoints,
          certSha256: info.certSha256, pin: info.pin, pairCode: info.pairCode, pid: info.pid, agentPid: info.agentPid,
        }));
      } else {
        console.log(`[CampusStream] Host Daemon ready on HTTPS:${info.httpsPort} UDP:${info.udpPort}`);
        console.log(`[CampusStream] PairCode: ${info.pairCode}`);
        console.log(`[CampusStream] URI: ${info.uri}`);
      }
    })
    .catch(async (err) => {
      console.error(`[CampusStream] Failed to start host daemon: ${err.message}`);
      await daemon.stop();
      process.exit(1);
    });
}
