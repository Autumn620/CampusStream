import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import {
  IP_UNICAST_IF,
  createRootCaDownloadHandler,
  getCaTrustInstructions,
} from '../network/index.js';
import { isLoopbackIp, normalizeRemoteIp } from './auth.js';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.crt': 'application/x-x509-ca-cert',
});

export function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.resume();
      fail(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
      return;
    }

    req.on('data', (chunk) => {
      total += chunk.length;
      if (settled) return;
      if (total > maxBytes) {
        chunks.length = 0;
        req.resume();
        fail(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        settled = true;
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        settled = true;
        resolve(parsed);
      } catch {
        fail(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

export function sendJson(res, statusCode, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  };
  if (statusCode === 413) {
    headers.Connection = 'close';
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

export function serveStaticFile(req, res, mount) {
  const rawPathname = String(req.url || '/').split('?')[0].split('#')[0];
  let decodedRawPath;
  try {
    decodedRawPath = decodeURIComponent(rawPathname);
  } catch {
    sendJson(res, 400, { error: 'ERR_BAD_URL' });
    return true;
  }

  if (rawPathname === mount.prefix || rawPathname.startsWith(`${mount.prefix}/`)) {
    const rawRel = decodedRawPath.slice(mount.prefix.length).replace(/^\/+/, '');
    if (rawRel.includes('\0') || rawRel.includes('\\') || rawRel.includes(':')) {
      sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
      return true;
    }
    const rawSegments = rawRel.replace(/\\/g, '/').split('/').filter(Boolean);
    if (rawSegments.some((s) => s === '.' || s === '..' || s.startsWith('.'))) {
      sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
      return true;
    }
  }

  let reqPath;
  try {
    const urlObj = new URL(req.url || '/', 'https://localhost');
    reqPath = decodeURIComponent(urlObj.pathname);
  } catch {
    sendJson(res, 400, { error: 'ERR_BAD_URL' });
    return true;
  }

  let rel = reqPath.slice(mount.prefix.length);
  if (rel.startsWith('/')) rel = rel.slice(1);
  if (!rel) rel = mount.indexFile || 'index.html';

  if (rel.includes('\0') || rel.includes('\\') || rel.includes(':')) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return true;
  }

  const normalizedRel = rel.replace(/\\/g, '/');
  const segments = normalizedRel.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..' || s.startsWith('.'))) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return true;
  }

  const rootDir = path.resolve(mount.dir);
  let targetPath = path.resolve(rootDir, normalizedRel);
  if (targetPath !== rootDir && !targetPath.startsWith(rootDir + path.sep)) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return true;
  }

  if (!fs.existsSync(targetPath)) {
    sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
    return true;
  }
  const stat = fs.statSync(targetPath);
  if (stat.isDirectory()) {
    targetPath = path.join(targetPath, mount.indexFile || 'index.html');
    if (!fs.existsSync(targetPath)) {
      sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
      return true;
    }
  }

  let rootReal;
  let targetReal;
  try {
    rootReal = fs.realpathSync(rootDir);
    targetReal = fs.realpathSync(targetPath);
  } catch {
    sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
    return true;
  }
  const isWin = process.platform === 'win32';
  const rootCmp = isWin ? rootReal.toLowerCase() : rootReal;
  const targetCmp = isWin ? targetReal.toLowerCase() : targetReal;
  if (targetCmp !== rootCmp && !targetCmp.startsWith(rootCmp + path.sep)) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return true;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': mime,
    'Cache-Control': ext === '.html' || path.basename(targetPath) === 'sw.js' ? 'no-cache' : 'public, max-age=300',
    ...(mount.headers || {}),
  };
  if (path.basename(targetPath) === 'sw.js' && !headers['Service-Worker-Allowed']) {
    headers['Service-Worker-Allowed'] =
      mount.swScope || (mount.prefix === '/harmony' ? '/harmony/' : '/');
  }

  const data = fs.readFileSync(targetPath);
  headers['Content-Length'] = String(data.length);
  res.writeHead(200, headers);
  res.end(data);
  return true;
}

export function pickRootClientPrefix({ ua = '', clientParam = '', mounts } = {}) {
  const available =
    mounts === undefined || mounts === null
      ? new Set(['/mobile', '/win', '/harmony'])
      : new Set(
          Array.from(mounts, (m) => (typeof m === 'string' ? m : m?.prefix))
            .filter((p) => typeof p === 'string' && p.length > 0)
            .map((p) => p.replace(/\/+$/, ''))
        );
  const has = (prefix) => available.has(prefix);
  const param = String(clientParam || '').trim().toLowerCase();
  if (param === 'win' && has('/win')) return '/win';
  if (param === 'mobile' && has('/mobile')) return '/mobile';
  if (param === 'harmony' && has('/harmony')) return '/harmony';
  if (/OpenHarmony|HarmonyOS|ArkWeb/i.test(String(ua || '')) && has('/harmony')) {
    return '/harmony';
  }
  if (has('/mobile')) return '/mobile';
  if (has('/win')) return '/win';
  if (has('/harmony')) return '/harmony';
  return null;
}

export function buildStaticMounts(options, repoRoot) {
  const mounts = Array.isArray(options.staticMounts) ? [...options.staticMounts] : [];
  const staticRoot = path.resolve(options.defaultStaticRoot || repoRoot);
  const autoDirs = [
    { prefix: '/shared', dir: path.join(staticRoot, 'client-shared') },
    { prefix: '/mobile', dir: path.join(staticRoot, 'client-mobile') },
    { prefix: '/win', dir: path.join(staticRoot, 'client-win') },
    { prefix: '/harmony', dir: path.join(staticRoot, 'client-harmony'), swScope: '/harmony/' },
  ];
  for (const item of autoDirs) {
    if (fs.existsSync(item.dir) && fs.statSync(item.dir).isDirectory()) {
      if (!mounts.some((m) => m.prefix === item.prefix)) {
        mounts.push(item);
      }
    }
  }
  return mounts;
}

function decodeHeaderFilename(rawHeader, fallbackName) {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return fallbackName;
  const trimmed = rawHeader.trim();
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function extractUploadFilename(req, urlObj) {
  const queryName = urlObj.searchParams.get('name');
  if (queryName && queryName.trim()) return queryName;
  const headerName = req.headers['x-file-name'] ?? req.headers['x-filename'];
  if (headerName) return decodeHeaderFilename(String(headerName), 'upload.bin');
  const cd = req.headers['content-disposition'];
  if (typeof cd === 'string') {
    const utfMatch = cd.match(/filename\*=UTF-8''([^;]+)/i);
    if (utfMatch) return decodeHeaderFilename(utfMatch[1], 'upload.bin');
    const plainMatch = cd.match(/filename="?([^";]+)"?/i);
    if (plainMatch) return plainMatch[1];
  }
  return 'upload.bin';
}

export function createPairingAuthController({
  options,
  hostId,
  authManager,
  trustedDeviceStore,
  pairApprovalTimeoutMs,
  emitAudit,
  daemonEvents,
  onPairCodeConsumed,
}) {
  const pendingPairApprovals = new Map();
  const hasApprovalGate =
    typeof options.requestPairApproval === 'function' || options.requirePairApproval === true;

  function resolvePairApproval(requestId, decision) {
    const key = String(requestId || '').trim();
    const entry = pendingPairApprovals.get(key);
    if (!entry) return { ok: false, statusCode: 404, error: 'ERR_PAIR_REQUEST_NOT_FOUND' };
    const approved =
      typeof decision === 'boolean' ? decision : Boolean(decision?.approved ?? decision?.allow);
    const remember =
      typeof decision === 'object' && decision !== null && decision.remember !== undefined
        ? Boolean(decision.remember)
        : true;
    entry.finish({
      ok: approved,
      approved,
      remember,
      statusCode: approved ? 200 : 403,
      error: approved ? null : 'ERR_PAIR_REJECTED',
      reason: approved ? null : 'PAIR_REJECTED',
    });
    return { ok: true, requestId: key, approved, remember };
  }

  function listPendingPairApprovals() {
    return Array.from(pendingPairApprovals.values()).map((e) => ({ ...e.info }));
  }

  function cancelAllPendingApprovals(reason = 'HOST_STOPPED') {
    for (const entry of Array.from(pendingPairApprovals.values())) {
      entry.finish({
        ok: false,
        approved: false,
        statusCode: 503,
        error: 'ERR_PAIR_REJECTED',
        reason,
      });
    }
  }

  async function requestAndAwaitPairApproval({
    requestId = crypto.randomUUID(),
    deviceId,
    deviceName,
    clientType,
    remoteIp,
    pairCode,
    wsClient = null,
  }) {
    const resolvedDeviceId =
      typeof deviceId === 'string' && deviceId.trim() ? deviceId.trim() : crypto.randomUUID();
    const resolvedName = String(deviceName || 'Campus Device').trim() || 'Campus Device';
    const resolvedType = String(clientType || 'unknown').trim() || 'unknown';
    const cleanIp = normalizeRemoteIp(remoteIp || '');
    const now = Date.now();
    const info = {
      requestId,
      deviceId: resolvedDeviceId,
      deviceName: resolvedName,
      clientName: resolvedName,
      clientType: resolvedType,
      platform: resolvedType,
      remoteIp: cleanIp,
      createdAtMs: now,
      expiresAtMs: now + pairApprovalTimeoutMs,
    };

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const onClientClose = () =>
        finish({ ok: false, approved: false, statusCode: 499, error: 'ERR_CLIENT_CLOSED', reason: 'CLIENT_CLOSED' });

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        pendingPairApprovals.delete(requestId);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (wsClient) wsClient.off('close', onClientClose);
        resolve({ ...outcome, deviceId: resolvedDeviceId, deviceName: resolvedName, deviceType: resolvedType });
      };

      pendingPairApprovals.set(requestId, { info, finish });
      if (wsClient) wsClient.once('close', onClientClose);

      timer = setTimeout(() => {
        finish({ ok: false, approved: false, statusCode: 408, error: 'ERR_PAIR_TIMEOUT', reason: 'PAIR_TIMEOUT' });
      }, pairApprovalTimeoutMs);
      timer.unref?.();

      emitAudit('pair_requested', {
        remoteIp: cleanIp,
        clientType: resolvedType,
        clientName: resolvedName,
        deviceId: resolvedDeviceId,
      });
      daemonEvents.emit('pair_approval_requested', info);

      if (typeof options.requestPairApproval === 'function') {
        Promise.resolve(options.requestPairApproval({ ...info, pairCode: String(pairCode || '') }))
          .then((res) => {
            if (res === undefined || res === null) return;
            if (typeof res === 'boolean') resolvePairApproval(requestId, { approved: res, remember: true });
            else if (typeof res === 'object' && ('approved' in res || 'allow' in res)) {
              resolvePairApproval(requestId, res);
            }
          })
          .catch(() => resolvePairApproval(requestId, { approved: false, remember: false }));
      }
    });
  }

  function mapAuthError(authRes) {
    return {
      ok: false,
      statusCode: authRes.statusCode || 401,
      error: authRes.error,
      ...(authRes.error === 'ERR_DEVICE_REVOKED' ? { reason: 'DEVICE_REVOKED' } : {}),
      ...(authRes.error === 'ERR_AUTH_LOCKED' ? { reason: 'AUTH_LOCKED' } : {}),
      ...(authRes.scope ? { scope: authRes.scope } : {}),
      remainingAttempts: authRes.remainingAttempts,
      retryAfterMs: authRes.retryAfterMs,
    };
  }

  async function authenticateCredential({
    msg,
    remoteIp,
    defaultClientType = 'ws',
    wsClient = null,
  }) {
    const meta = {
      clientType: msg?.clientType || msg?.platform || defaultClientType,
      clientName: msg?.clientName || msg?.deviceName || '',
      deviceId: msg?.deviceId || null,
    };

    if (msg?.sessionToken) {
      const session = authManager.validateToken(String(msg.sessionToken));
      if (!session) {
        emitAudit('auth_fail', {
          remoteIp,
          clientType: meta.clientType,
          clientName: meta.clientName,
          reason: 'ERR_INVALID_TOKEN',
        });
        return { ok: false, statusCode: 401, error: 'ERR_INVALID_TOKEN', message: 'Invalid or expired token' };
      }
      if ((!session.clientType || session.clientType === 'unknown' || session.clientType === 'http') && msg.clientType) {
        session.clientType = String(msg.clientType);
      }
      if (!session.clientName && msg.clientName) session.clientName = String(msg.clientName);
      return { ok: true, session, issuedDeviceCreds: null };
    }

    if (msg?.deviceId && msg?.deviceToken) {
      const authRes = authManager.authenticateDeviceToken(msg.deviceId, msg.deviceToken, remoteIp, meta);
      if (!authRes.ok) return mapAuthError(authRes);
      return { ok: true, session: authRes.session, issuedDeviceCreds: null };
    }

    if (msg?.pairCode !== undefined && msg?.pairCode !== null && String(msg.pairCode).trim() !== '') {
      const checkRes = authManager.verifyPairCode(msg.pairCode, remoteIp, { ...meta, consume: false });
      if (!checkRes.ok) return mapAuthError(checkRes);

      const reqDeviceId =
        typeof msg.deviceId === 'string' && msg.deviceId.trim() ? msg.deviceId.trim() : crypto.randomUUID();
      let remember = msg.remember !== false;

      if (hasApprovalGate) {
        const requestId = crypto.randomUUID();
        wsClient?.sendJson({
          type: 'pair_pending',
          requestId,
          deviceId: reqDeviceId,
          timeoutMs: pairApprovalTimeoutMs,
          message: '等待电脑端点击允许...',
        });
        const approval = await requestAndAwaitPairApproval({
          requestId,
          deviceId: reqDeviceId,
          deviceName: meta.clientName || 'Campus Device',
          clientType: meta.clientType,
          remoteIp,
          pairCode: msg.pairCode,
          wsClient,
        });
        if (wsClient?._closed) return null;
        if (!approval.ok) {
          emitAudit('pair_denied', {
            remoteIp,
            clientType: meta.clientType,
            clientName: meta.clientName,
            deviceId: reqDeviceId,
            reason: approval.error,
          });
          return {
            ok: false,
            statusCode: approval.statusCode || 403,
            error: approval.error,
            reason: approval.reason || approval.error,
            message:
              approval.error === 'ERR_PAIR_TIMEOUT'
                ? 'Host pairing approval timed out'
                : 'Pairing request rejected by host',
          };
        }
        remember = approval.remember !== false;
      }

      const issued = remember
        ? trustedDeviceStore.issueDevice({
            deviceId: reqDeviceId,
            deviceName: meta.clientName || 'Campus Device',
            deviceType: meta.clientType,
            remoteIp,
            hostId,
          })
        : null;
      authManager.rotatePairCode();
      onPairCodeConsumed?.();

      const session = authManager.issueSession({
        remoteIp,
        clientType: meta.clientType,
        clientName: meta.clientName,
        deviceId: issued?.deviceId || reqDeviceId,
      });
      return {
        ok: true,
        session,
        issuedDeviceCreds: issued ? { deviceId: issued.deviceId, deviceToken: issued.deviceToken } : null,
      };
    }

    const authRes = authManager.authenticatePin(msg?.pin, remoteIp, meta);
    if (!authRes.ok) return mapAuthError(authRes);
    return { ok: true, session: authRes.session, issuedDeviceCreds: null };
  }

  return {
    resolvePairApproval,
    listPendingPairApprovals,
    cancelAllPendingApprovals,
    authenticateCredential,
  };
}

export function createHttpRequestHandler(ctx) {
  const {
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
    getCerts,
    getUdpServer,
    getPairingSnapshot,
    rotatePairCode,
    buildStatusPayload,
    buildRedactedStatusPayload,
    buildTelemetryPayload,
    disconnectClientByDeviceId,
    emitAudit,
    emitFileReceived,
  } = ctx;

  return async function handleHttpRequest(req, res) {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'https://localhost');
    } catch {
      sendJson(res, 400, { error: 'ERR_BAD_URL', message: 'Malformed request URL' });
      return;
    }
    const pathname = urlObj.pathname;

    if (typeof options.customHttpHandler === 'function') {
      const handled = await options.customHttpHandler(req, res, { authManager, telemetry });
      if (handled) return;
    }

    if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/api/health')) {
      sendJson(res, 200, { ok: true, uptimeMs: Date.now() - startedAtMs });
      return;
    }

    const certs = getCerts();
    const udpServer = getUdpServer();

    if (req.method === 'GET' && (pathname === '/ca.crt' || pathname === '/api/ca.crt')) {
      createRootCaDownloadHandler(() => certs.caCertPem)(req, res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const authRes = authManager.isRequestAuthorized(req, { allowLoopback: true });
      sendJson(res, 200, authRes.authorized ? buildStatusPayload() : buildRedactedStatusPayload(req));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/pairing') {
      const authRes = authManager.isRequestAuthorized(req, { allowLoopback: true });
      const pairing = getPairingSnapshot();
      const caTrust = getCaTrustInstructions({
        downloadUrl: '/ca.crt',
        sha256: certs?.certSha256 || '',
      });
      if (authRes.authorized) {
        sendJson(res, 200, {
          redacted: false,
          bundle: pairing.bundle,
          bundleV2: pairing.bundleV2,
          uri: pairing.uri,
          uriV2: pairing.uriV2,
          qr: pairing.qr,
          pairCodeInfo: pairing.pairCodeInfo,
          caTrust,
        });
      } else if (urlObj.searchParams.get('strict') === '1') {
        sendJson(res, 401, { error: 'ERR_UNAUTHORIZED' });
      } else {
        sendJson(res, 200, {
          redacted: true,
          hostId,
          hostName,
          endpoints: pairing.bundle?.endpoints || [],
          certSha256: certs?.certSha256 || '',
          mac: pairing.mac || null,
          caTrust,
          pinRequired: true,
          pairCodeRequired: true,
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const remoteIp = req.socket?.remoteAddress || '';
      const result = await pairingAuth.authenticateCredential({
        msg: body,
        remoteIp,
        defaultClientType: 'http',
      });
      if (!result || !result.ok) {
        sendJson(res, result?.statusCode || 401, {
          ok: false,
          error: result?.error || 'ERR_AUTH_FAILED',
          remainingAttempts: result?.remainingAttempts,
          retryAfterMs: result?.retryAfterMs,
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        sessionToken: result.session.token,
        expiresAtMs: result.session.expiresAtMs,
        ...(result.issuedDeviceCreds || {}),
        hostId,
        hostName,
        udpPort: udpServer?.primaryPort || 0,
      });
      return;
    }

    if (pathname === '/api/pair/pending' && req.method === 'GET') {
      if (!isLoopbackIp(req.socket?.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'ERR_LOOPBACK_ONLY' });
        return;
      }
      sendJson(res, 200, { ok: true, pending: pairingAuth.listPendingPairApprovals() });
      return;
    }

    if (pathname === '/api/pair/approve' && req.method === 'POST') {
      if (!isLoopbackIp(req.socket?.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'ERR_LOOPBACK_ONLY' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const approved = body?.approved !== undefined ? Boolean(body.approved) : Boolean(body?.allow);
      const remember = body?.remember !== undefined ? Boolean(body.remember) : true;
      const resolved = pairingAuth.resolvePairApproval(body?.requestId, { approved, remember });
      sendJson(res, resolved.ok ? 200 : resolved.statusCode || 404, resolved);
      return;
    }

    if (pathname === '/api/pair/rotate' && req.method === 'POST') {
      if (!isLoopbackIp(req.socket?.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'ERR_LOOPBACK_ONLY' });
        return;
      }
      sendJson(res, 200, { ok: true, ...(await rotatePairCode()) });
      return;
    }

    if (pathname === '/api/trusted-devices' && req.method === 'GET') {
      if (!isLoopbackIp(req.socket?.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'ERR_LOOPBACK_ONLY' });
        return;
      }
      sendJson(res, 200, { ok: true, devices: trustedDeviceStore.listDevices() });
      return;
    }

    if (pathname === '/api/trusted-devices/revoke' && req.method === 'POST') {
      if (!isLoopbackIp(req.socket?.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'ERR_LOOPBACK_ONLY' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const revRes = trustedDeviceStore.revokeDevice(body?.deviceId);
      if (!revRes.ok) {
        sendJson(res, 404, revRes);
        return;
      }
      const kickRes = await disconnectClientByDeviceId(body.deviceId, 'DEVICE_REVOKED');
      sendJson(res, 200, { ...revRes, disconnectedCount: kickRes.disconnectedCount });
      return;
    }

    if (pathname === '/api/files/upload' && req.method === 'POST') {
      const authRes = authManager.isRequestAuthorized(req, { allowLoopback: true });
      if (!authRes.authorized) {
        req.resume();
        sendJson(res, 401, { ok: false, error: 'ERR_UNAUTHORIZED' });
        return;
      }
      const rawName = extractUploadFilename(req, urlObj);
      const rawLen = req.headers['content-length'];
      const expectedBytes = rawLen !== undefined ? Number(rawLen) : null;
      const streamHandle = fileTransferManager.beginReceiveStream(rawName, expectedBytes);
      if (!streamHandle.ok) {
        req.resume();
        sendJson(res, streamHandle.statusCode || 400, streamHandle);
        return;
      }
      const saveRes = await streamHandle.pipeFrom(req);
      if (!saveRes.ok) {
        sendJson(res, saveRes.statusCode || 400, saveRes);
        return;
      }
      emitAudit('file_received', {
        remoteIp: req.socket?.remoteAddress || '',
        clientType: authRes.session?.clientType || authRes.via || '',
        clientName: authRes.session?.clientName || '',
        clientId: authRes.session?.clientId || '',
        reason: `${saveRes.savedName} (${saveRes.sizeBytes}B)`,
      });
      emitFileReceived(saveRes);
      sendJson(res, 200, saveRes);
      return;
    }

    if (pathname === '/api/files/shared' && req.method === 'GET') {
      const authRes = authManager.isRequestAuthorized(req, { allowLoopback: true });
      if (!authRes.authorized) {
        sendJson(res, 401, { ok: false, error: 'ERR_UNAUTHORIZED' });
        return;
      }
      sendJson(res, 200, { ok: true, files: fileTransferManager.listSharedFiles() });
      return;
    }

    if (pathname.startsWith('/api/files/shared/') && req.method === 'GET') {
      const authRes = authManager.isRequestAuthorized(req, { allowLoopback: true });
      if (!authRes.authorized) {
        sendJson(res, 401, { ok: false, error: 'ERR_UNAUTHORIZED' });
        return;
      }
      const shareId = decodeURIComponent(pathname.slice('/api/files/shared/'.length));
      if (!shareId || shareId.includes('/') || shareId.includes('..')) {
        sendJson(res, 400, { ok: false, error: 'ERR_INVALID_SHARE_ID' });
        return;
      }
      const shared = fileTransferManager.getSharedFile(shareId);
      if (!shared) {
        sendJson(res, 404, { ok: false, error: 'ERR_NOT_FOUND' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(shared.sizeBytes),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(shared.name)}`,
        'Cache-Control': 'no-store',
      });
      const rs = fs.createReadStream(shared.filePath);
      rs.on('error', () => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'ERR_READ_FAILED' });
        else res.destroy();
      });
      rs.pipe(res);
      return;
    }

    if (pathname === '/api/telemetry') {
      if (req.method === 'GET') {
        const authRes = authManager.isRequestAuthorized(req, { allowLoopback: true });
        if (!authRes.authorized) {
          sendJson(res, 401, { error: 'ERR_UNAUTHORIZED' });
          return;
        }
        sendJson(res, 200, buildTelemetryPayload());
        return;
      }
      if (req.method === 'POST') {
        const authRes = authManager.isRequestAuthorized(req, { allowLoopback: false });
        if (!authRes.authorized || authRes.via !== 'bearer') {
          sendJson(res, 401, { error: 'ERR_UNAUTHORIZED' });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const joined = telemetry.ingestClientReport(body);
          if (udpServer && (body?.fecRecoveredChunks !== undefined || body?.fecRecoveredFrames !== undefined)) {
            udpServer.recordClientFecRecovery({
              sessionToken: authRes.session?.token || 'http',
              fecRecoveredChunks: body.fecRecoveredChunks,
              fecRecoveredFrames: body.fecRecoveredFrames,
            });
          }
          sendJson(res, 200, { ok: true, joined });
        } catch (err) {
          sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
        return;
      }
    }

    if (req.method === 'GET') {
      const mounts = buildStaticMounts(options, repoRoot);
      const rawPathname = String(req.url || '/').split('?')[0].split('#')[0];
      for (const mount of mounts) {
        if (
          mount.prefix === '/harmony' &&
          pathname === '/harmony' &&
          rawPathname === '/harmony'
        ) {
          res.writeHead(302, {
            Location: `/harmony/${urlObj.search || ''}`,
            'Cache-Control': 'no-store',
            'Content-Length': '0',
          });
          res.end();
          return;
        }
        if (
          pathname === mount.prefix ||
          pathname.startsWith(mount.prefix + '/') ||
          rawPathname === mount.prefix ||
          rawPathname.startsWith(mount.prefix + '/')
        ) {
          serveStaticFile(req, res, mount);
          return;
        }
      }
      if (pathname === '/') {
        const chosenPrefix = pickRootClientPrefix({
          ua: req.headers['user-agent'] || '',
          clientParam: urlObj.searchParams.get('client') || '',
          mounts,
        });
        const chosen = chosenPrefix ? mounts.find((m) => m.prefix === chosenPrefix) : null;
        if (chosen) {
          if (chosen.prefix === '/harmony') {
            res.writeHead(302, {
              Location: '/harmony/',
              'Cache-Control': 'no-store',
              Vary: 'User-Agent',
              'Content-Length': '0',
            });
            res.end();
            return;
          }
          serveStaticFile({ ...req, url: `${chosen.prefix}/${chosen.indexFile || 'index.html'}` }, res, chosen);
          return;
        }
        sendJson(res, 200, {
          name: 'CampusStream Host Daemon',
          statusUrl: '/api/status',
          pairingUrl: '/api/pairing',
          caCertUrl: '/ca.crt',
          wsPath: '/ws',
          udpPort: udpServer?.primaryPort || 0,
        });
        return;
      }
    }

    sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
  };
}

export async function startHttpsServersForNics({
  validNics,
  certs,
  requestedHttpsPort,
  wssHub,
  udpServer,
  handleHttpRequest,
  onListenFailureCleanup,
}) {
  let resolvedHttpsPort = requestedHttpsPort;
  const httpsServers = [];
  const boundHttpsEndpoints = [];

  for (let i = 0; i < validNics.length; i += 1) {
    const nic = validNics[i];
    const server = https.createServer({ key: certs.keyPem, cert: certs.certPem });
    server.on('request', (req, res) => {
      handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: 'ERR_INTERNAL', message: err.message });
      });
    });
    wssHub.attachHttpServer(server);

    const listenPort = (portToBind) =>
      new Promise((resolve, reject) => {
        const onErr = (err) => {
          server.off('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          server.off('error', onErr);
          resolve(server.address().port);
        };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(portToBind, nic.ipv4);
      });

    let actualPort;
    try {
      actualPort = await listenPort(resolvedHttpsPort);
    } catch (err) {
      if (i > 0 && requestedHttpsPort === 0 && err.code === 'EADDRINUSE') {
        actualPort = await listenPort(0);
      } else {
        await onListenFailureCleanup?.(httpsServers);
        throw err;
      }
    }
    if (i === 0 && resolvedHttpsPort === 0) resolvedHttpsPort = actualPort;

    const udpEp = udpServer.getBoundEndpoints().find((u) => u.ip === nic.ipv4);
    httpsServers.push(server);
    boundHttpsEndpoints.push({
      ip: nic.ipv4,
      httpsPort: actualPort,
      udpPort: udpEp?.udpPort ?? udpServer.primaryPort,
      ifIndex: nic.ifIndex,
      linkSpeedMbps: nic.linkSpeedMbps,
      kind: nic.kind,
    });
  }

  return { httpsServers, boundHttpsEndpoints };
}

export async function closeHttpsServers(httpsServers) {
  if (!Array.isArray(httpsServers) || httpsServers.length === 0) return;
  await Promise.all(
    httpsServers.map(
      (srv) =>
        new Promise((resolve) => {
          try {
            srv.close(() => resolve());
            srv.closeAllConnections?.();
          } catch {
            resolve();
          }
        })
    )
  );
}

export function buildHostStatusPayload({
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
}) {
  const wssHub = streamLifecycle.getWssHub();
  const udpServer = streamLifecycle.getUdpServer();
  const wssStats = wssHub ? wssHub.getAggregateStats() : { authenticatedClients: 0, droppedWss: 0 };
  const st = streamLifecycle.getState();
  const pairInfo = authManager.getPairCodeInfo({ autoRotateIfExpired: true });
  return {
    ok: true,
    hostId,
    hostName,
    mac: primaryMac,
    protocolVersion: 2,
    authRequired: true,
    allowUnattendedFixedPin: authManager.isUnattendedFixedPinAllowed(),
    isAdminElevated: st.isAdminElevated,
    hostAgentLaunchMode: st.launchMode,
    uptimeMs: Date.now() - startedAtMs,
    tls: { certSha256: certs?.certSha256 || '', caTrustUrl: '/ca.crt' },
    ports: { https: boundHttpsEndpoints[0]?.httpsPort || 0, udp: udpServer?.primaryPort || 0 },
    endpoints: pairingBundle?.endpoints || [],
    pairing: { expiresAtMs: pairInfo.expiresAtMs, remainingMs: pairInfo.remainingMs },
    trustedDeviceCount: trustedDeviceStore.listDevices({ includeRevoked: false }).length,
    sharedFileCount: fileTransferManager.listSharedFiles().length,
    transport: {
      udpEnabled: true,
      wssEnabled: true,
      ipUnicastIf: IP_UNICAST_IF,
      activeClients: wssStats.authenticatedClients,
      streaming: st.streaming,
      activeDisplay: st.activeDisplayId,
      activePreset: st.activePreset,
      fecPercent: st.activePreset?.fecPercent ?? udpServer?.defaultFecPercent ?? 15,
      displays: st.displays,
      presets: st.presets,
    },
    network: {
      validNics,
      rejectedCount: rejectedNics.length,
      diagnostics: nicDiagnostics,
      allowCampusVpn,
      proxyWarnings: proxyState?.warnings || [],
      firewall: firewallDiag,
      mdnsDiagnostics: mdnsService ? mdnsService.getDiagnostics() : null,
      udpStats: udpServer ? { ...udpServer.stats } : {},
      rendezvous: { enabled: Boolean(rendezvousUrl), roomCode: rendezvousInfo?.roomCode || roomCode || null },
    },
  };
}

export function buildHostRedactedStatusPayload(req, { boundHttpsEndpoints, certs }) {
  const localIp = normalizeRemoteIp(req?.socket?.localAddress);
  const matchedEp = localIp ? boundHttpsEndpoints.find((ep) => ep.ip === localIp) : null;
  return {
    ok: true,
    redacted: true,
    protocolVersion: '1.7',
    ports: { https: matchedEp?.httpsPort ?? boundHttpsEndpoints[0]?.httpsPort ?? 0 },
    tls: { certSha256: certs?.certSha256 || '' },
  };
}

export function buildHostTelemetryPayload({ telemetry, streamLifecycle }) {
  const wssHub = streamLifecycle.getWssHub();
  const udpServer = streamLifecycle.getUdpServer();
  const summary = telemetry.getSummary();
  const wssStats = wssHub ? wssHub.getAggregateStats() : { droppedWss: 0 };
  const udpStats = udpServer ? { ...udpServer.stats } : {};
  summary.video.droppedWss = wssStats.droppedWss;
  summary.video.fecShardsSent = udpStats.fecShardsSent ?? 0;
  summary.video.fecFramesProtected = udpStats.fecFramesProtected ?? 0;
  summary.video.fecRecoveredChunks = udpStats.fecRecoveredChunks ?? 0;
  summary.video.fecRecoveredFrames = udpStats.fecRecoveredFrames ?? 0;
  summary.sessions = (wssHub ? wssHub.authenticatedClients : []).map((c) => ({
    clientId: c.session?.clientId || null,
    deviceId: c.session?.deviceId || null,
    remoteIp: c.remoteIp,
    mediaTransport: c.mediaTransport,
    mediaFecPercent: c.mediaFecPercent ?? udpServer?.defaultFecPercent ?? 15,
    stats: c.stats,
  }));
  summary.network = { pinnedSockets: udpServer?.getBoundEndpoints() || [], udpStats };
  return summary;
}
