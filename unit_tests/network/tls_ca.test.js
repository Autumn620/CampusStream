import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import forge from 'node-forge';
import { WebSocket, WebSocketServer } from 'ws';
import {
  createRootCaDownloadHandler,
  ensureLanCerts,
  generateLanLeafCert,
  generateRootCa,
  getCaSummary,
  getCaTrustInstructions,
  getCertSha256,
  getRootCaDownloadPayload,
  hasPrivateNameConstraints,
  parseCertSanIps,
  rotateCa,
} from '../../network/tls_ca.js';

describe('tls_ca', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-tls-ca-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('generates valid Root CA and LAN leaf cert with matching AKI/SKI chain', () => {
    const ca = generateRootCa();
    const x509Ca = new crypto.X509Certificate(ca.caCertPem);
    assert.equal(x509Ca.ca, true);

    const leaf = generateLanLeafCert({
      caKeyPem: ca.caKeyPem,
      caCertPem: ca.caCertPem,
      ips: ['10.21.35.181', '10.21.161.63'],
    });
    const x509Leaf = new crypto.X509Certificate(leaf.certPem);
    assert.equal(x509Leaf.ca, false);
    assert.equal(x509Leaf.checkIssued(x509Ca), true);
    assert.equal(x509Leaf.verify(x509Ca.publicKey), true);

    assert.equal(x509Leaf.checkIP('10.21.35.181'), '10.21.35.181');
    assert.equal(x509Leaf.checkIP('10.21.161.63'), '10.21.161.63');
    assert.equal(x509Leaf.checkIP('127.0.0.1'), '127.0.0.1');
    assert.equal(x509Leaf.checkIP('198.18.0.1'), undefined);
    assert.equal(x509Leaf.checkHost('localhost'), 'localhost');

    assert.deepEqual(parseCertSanIps(leaf.certPem), ['10.21.161.63', '10.21.35.181', '127.0.0.1']);
    assert.equal(getCertSha256(leaf.certPem).lower, leaf.certSha256);

    assert.throws(
      () =>
        generateLanLeafCert({
          caKeyPem: ca.caKeyPem,
          caCertPem: ca.caCertPem,
          ips: ['198.18.0.1'],
        }),
      (err) => err.code === 'ERR_DISALLOWED_SAN_IP'
    );
  });

  it('completes real https + wss:// handshakes when trusted and rejects untrusted/SAN-mismatch', async () => {
    const ca = generateRootCa();
    const leaf = generateLanLeafCert({
      caKeyPem: ca.caKeyPem,
      caCertPem: ca.caCertPem,
      ips: ['10.21.35.181', '127.0.0.1'],
    });

    const server = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('HTTPS_TLS_OK');
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (msg) => ws.send(`ECHO:${msg}`));
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
      // Trusted HTTPS
      const body = await new Promise((resolve, reject) => {
        const req = https.get(
          `https://127.0.0.1:${port}/`,
          { ca: ca.caCertPem, servername: 'localhost', checkServerIdentity: (_s, cert) => tls.checkServerIdentity('127.0.0.1', cert), agent: false },
          (res) => {
            let out = '';
            res.on('data', (d) => (out += d));
            res.on('end', () => resolve({ status: res.statusCode, out }));
          }
        );
        req.on('error', reject);
      });
      assert.deepEqual(body, { status: 200, out: 'HTTPS_TLS_OK' });

      // Untrusted HTTPS (no CA)
      await assert.rejects(
        () =>
          new Promise((resolve, reject) => {
            const req = https.get(`https://127.0.0.1:${port}/`, { servername: 'localhost', agent: false }, resolve);
            req.on('error', reject);
          }),
        (err) => err.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || err.code === 'SELF_SIGNED_CERT_IN_CHAIN'
      );

      // SAN mismatch check
      const x509Leaf = new crypto.X509Certificate(leaf.certPem);
      const sanErr = tls.checkServerIdentity('198.18.0.1', {
        subject: { CN: 'CampusStream LAN Host' },
        subjectaltname: x509Leaf.subjectAltName,
      });
      assert.equal(sanErr.code, 'ERR_TLS_CERT_ALTNAME_INVALID');

      // Trusted wss://
      const wsMsg = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${port}/`, {
          ca: ca.caCertPem,
          servername: 'localhost',
          checkServerIdentity: (_s, cert) => tls.checkServerIdentity('127.0.0.1', cert),
        });
        ws.on('open', () => ws.send('ping'));
        ws.on('message', (data) => {
          ws.close();
          resolve(data.toString('utf8'));
        });
        ws.on('error', reject);
      });
      assert.equal(wsMsg, 'ECHO:ping');
    } finally {
      wss.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });

  it('ensureLanCerts is idempotent and selectively regenerates leaf when SAN IPs change', () => {
    const certDir = path.join(tmpDir, 'certs');
    const first = ensureLanCerts(['10.21.35.181', '10.21.161.63'], certDir);
    assert.equal(first.caRegenerated, true);
    assert.equal(first.leafRegenerated, true);

    const second = ensureLanCerts(['10.21.161.63', '10.21.35.181'], certDir);
    assert.equal(second.caRegenerated, false);
    assert.equal(second.leafRegenerated, false);
    assert.equal(second.caCertPem, first.caCertPem);
    assert.equal(second.certPem, first.certPem);

    const third = ensureLanCerts(['10.21.35.181', '10.21.161.63', '10.21.35.199'], certDir);
    assert.equal(third.caRegenerated, false);
    assert.equal(third.leafRegenerated, true);
    assert.equal(third.caCertPem, first.caCertPem);
    assert.notEqual(third.certPem, first.certPem);
    assert.deepEqual(third.sanIps, ['10.21.161.63', '10.21.35.181', '10.21.35.199', '127.0.0.1']);

    const fourth = ensureLanCerts(['10.21.35.181', '10.21.161.63', '10.21.35.199'], certDir, {
      dnsNames: ['localhost', 'campus-host.local'],
    });
    assert.equal(fourth.caRegenerated, false);
    assert.equal(fourth.leafRegenerated, true);
    assert.equal(fourth.caCertPem, first.caCertPem);
    assert.deepEqual(fourth.sanDns, ['campus-host.local', 'localhost']);
  });

  it('serves Root CA .crt download payload and provides Windows/Android/iOS instructions', async () => {
    const ca = generateRootCa();
    const pemPayload = getRootCaDownloadPayload(ca.caCertPem, { format: 'pem' });
    assert.equal(pemPayload.contentType, 'application/x-x509-ca-cert');
    assert.ok(pemPayload.body.toString('utf8').includes('BEGIN CERTIFICATE'));

    const derPayload = getRootCaDownloadPayload(ca.caCertPem, { format: 'der' });
    assert.equal(derPayload.body[0], 0x30); // ASN.1 SEQUENCE

    const srv = http.createServer(createRootCaDownloadHandler(() => ca.caCertPem));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const res = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${srv.address().port}/ca.crt`, resolve).on('error', reject);
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-type'], 'application/x-x509-ca-cert');
      res.resume();
    } finally {
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    }

    const guide = getCaTrustInstructions({ downloadUrl: 'https://10.21.35.181:48443/ca.crt', sha256: ca.fingerprint256Lower });
    assert.equal(guide.optionalForNativeApps, true);
    assert.equal(guide.scope, 'private-lan-365d');
    assert.match(guide.summary, /365/);
    assert.match(guide.summary, /SHA-256/i);
    assert.ok(guide.windows.some((s) => s.includes('certutil')));
    assert.ok(guide.android.length >= 2);
    assert.ok(guide.ios.some((s) => s.includes('Certificate Trust Settings')));
    assert.ok(Array.isArray(guide.harmonyos) && guide.harmonyos.length >= 3);
    assert.ok(guide.harmonyos.some((s) => s.includes('HarmonyOS 5/6')));
    assert.ok(
      guide.harmonyos.some((s) =>
        s.includes('设置 -> 安全与隐私 -> 更多安全设置 -> 加密和凭据 -> 安装证书 -> CA 证书')
      )
    );
    assert.ok(guide.harmonyos.some((s) => s.includes('/ca.crt')));
    assert.ok(guide.harmonyos.some((s) => /锁屏密码|PIN/i.test(s)));
  });

  it('defaults Root CA to 365 days with critical private nameConstraints and supports rotateCa', () => {
    const fixedNow = new Date('2026-01-01T00:00:00.000Z');
    const ca = generateRootCa({ now: fixedNow });
    const summary = getCaSummary(ca.caCertPem, fixedNow);
    assert.equal(summary.sha256, ca.fingerprint256Lower);
    assert.equal(summary.daysRemaining, 365);
    assert.equal(summary.hasPrivateNameConstraints, true);
    assert.equal(hasPrivateNameConstraints(ca.caCertPem), true);

    const legacyCa = generateRootCa({
      validityDays: 3650,
      includeNameConstraints: false,
      now: fixedNow,
    });
    const legacySummary = getCaSummary(legacyCa.caCertPem, fixedNow);
    assert.equal(legacySummary.daysRemaining, 3650);
    assert.equal(legacySummary.hasPrivateNameConstraints, false);
    assert.equal(hasPrivateNameConstraints(legacyCa.caCertPem), false);
    assert.equal(hasPrivateNameConstraints('not-a-cert'), false);

    // Ensure legacy CA on disk can be rotated cleanly via rotateCa()
    const rotDir = path.join(tmpDir, 'rotate-ca');
    fs.mkdirSync(rotDir, { recursive: true });
    fs.writeFileSync(path.join(rotDir, 'ca-key.pem'), legacyCa.caKeyPem, 'utf8');
    fs.writeFileSync(path.join(rotDir, 'ca-cert.pem'), legacyCa.caCertPem, 'utf8');

    const kept = ensureLanCerts(['192.168.1.20'], rotDir, { now: fixedNow });
    assert.equal(kept.caRegenerated, false);
    assert.equal(kept.hasPrivateNameConstraints, false);

    const rotated = rotateCa(['192.168.1.20'], rotDir, { now: fixedNow });
    assert.equal(rotated.caRegenerated, true);
    assert.equal(rotated.caReplaced, true);
    assert.equal(rotated.caReplaceReason, 'FORCED_ROTATION');
    assert.equal(rotated.hasPrivateNameConstraints, true);
    assert.equal(hasPrivateNameConstraints(rotated.caCertPem), true);
  });

  it('enforces RFC 5280 nameConstraints in real Node tls.connect (OpenSSL) and node-forge', async () => {
    const ca = generateRootCa();
    const caStore = forge.pki.createCaStore([ca.caCertPem]);

    const validLeaf = generateLanLeafCert({
      caKeyPem: ca.caKeyPem,
      caCertPem: ca.caCertPem,
      ips: ['127.0.0.1', '192.168.1.50', '10.21.35.181', '172.16.4.2'],
      dnsNames: ['localhost', 'campusstream.local'],
    });
    const forgedPublicIpLeaf = generateLanLeafCert({
      caKeyPem: ca.caKeyPem,
      caCertPem: ca.caCertPem,
      ips: ['8.8.8.8', '127.0.0.1'],
      dnsNames: ['localhost'],
    });
    const forgedPublicDnsLeaf = generateLanLeafCert({
      caKeyPem: ca.caKeyPem,
      caCertPem: ca.caCertPem,
      ips: ['127.0.0.1'],
      dnsNames: ['evil.com'],
    });

    // 1. node-forge verification checks
    assert.equal(
      forge.pki.verifyCertificateChain(caStore, [forge.pki.certificateFromPem(validLeaf.certPem)]),
      true
    );
    assert.throws(
      () =>
        forge.pki.verifyCertificateChain(caStore, [
          forge.pki.certificateFromPem(forgedPublicIpLeaf.certPem),
        ]),
      (err) => /name constraint/i.test(err?.message || '')
    );
    assert.throws(
      () =>
        forge.pki.verifyCertificateChain(caStore, [
          forge.pki.certificateFromPem(forgedPublicDnsLeaf.certPem),
        ]),
      (err) => /name constraint/i.test(err?.message || '')
    );

    // 2. Real Node tls.connect (OpenSSL) handshake checks
    async function attemptTlsConnect(leaf, servername, checkHost) {
      const srv = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;
      try {
        await new Promise((resolve, reject) => {
          const sock = tls.connect(
            {
              host: '127.0.0.1',
              port,
              ca: ca.caCertPem,
              servername,
              checkServerIdentity: checkHost
                ? (_host, cert) => tls.checkServerIdentity(checkHost, cert)
                : undefined,
            },
            () => {
              sock.end();
              resolve();
            }
          );
          sock.on('error', reject);
        });
      } finally {
        srv.closeAllConnections?.();
        await new Promise((r) => srv.close(r));
      }
    }

    // Valid private IPs and permitted DNS names succeed OpenSSL handshake
    await attemptTlsConnect(validLeaf, 'localhost', '127.0.0.1');
    await attemptTlsConnect(validLeaf, 'localhost', '192.168.1.50');
    await attemptTlsConnect(validLeaf, 'campusstream.local', 'campusstream.local');

    // Forged 8.8.8.8 and evil.com leaves MUST fail OpenSSL handshake
    await assert.rejects(
      () => attemptTlsConnect(forgedPublicIpLeaf, 'localhost', '127.0.0.1'),
      /permitted subtree violation/i
    );
    await assert.rejects(
      () => attemptTlsConnect(forgedPublicDnsLeaf, 'evil.com', 'evil.com'),
      /permitted subtree violation/i
    );
  });
});
