import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createUdpProbeEchoHandler,
  ensureLanCerts,
  runConnectivityCheck,
} from '../../network/index.js';

const PHYSICAL_ADAPTERS = [
  {
    ifIndex: 8,
    name: '以太网',
    description: 'Realtek PCIe GbE Family Controller',
    ifType: 6,
    operStatus: 1,
    hardwareInterface: true,
    connectorPresent: true,
    mac: '40:c2:ba:56:6c:b2',
    unicastAddresses: [{ ip: '10.21.35.181', prefixLen: 24, dadState: 4, skipAsSource: false }],
    gateways: ['10.21.35.254'],
  },
];

describe('network/connectivity_check', () => {
  it('passes all 3 local stages against a real loopback TLS + UDP echo server', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-conn-check-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir, { includeLoopback: true });
    const httpsSrv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const udpSock = dgram.createSocket('udp4');
    const unsubEcho = createUdpProbeEchoHandler(udpSock);

    await new Promise((resolve) => httpsSrv.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => udpSock.bind(0, '127.0.0.1', resolve));

    try {
      const httpsPort = httpsSrv.address().port;
      const udpPort = udpSock.address().port;

      const res = await runConnectivityCheck({
        targetIp: '127.0.0.1',
        httpsPort,
        udpPort,
        expectedCertSha256: certs.certSha256,
        localNic: '127.0.0.1',
        allowLoopback: true,
        udpProbeCount: 2,
        proxyStateFn: () => ({ warnings: [] }),
        adapters: [
          {
            ifIndex: 1,
            name: 'Loopback',
            description: 'Loopback Pseudo-Interface 1',
            ifType: 24,
            operStatus: 1,
            unicastAddresses: [{ ip: '127.0.0.1', prefixLen: 8, dadState: 4, skipAsSource: false }],
          },
        ],
      });

      assert.equal(res.ok, true);
      assert.equal(res.canConnect, true);
      assert.equal(res.recommendedTransport, 'udp');
      assert.equal(res.stages.length, 3);
      assert.equal(res.stages[0].ok, true);
      assert.equal(res.stages[1].ok, true);
      assert.equal(res.stages[2].ok, true);
      assert.equal(res.stages[2].detail.receivedCount, 2);
      assert.equal(res.summaryCard.severity, 'ok');
      assert.equal(res.summaryCard.code, 'OK');
    } finally {
      unsubEcho();
      await new Promise((r) => udpSock.close(r));
      await new Promise((r) => httpsSrv.close(r));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('rejects 198.18.0.0/15 Clash/Meta Fake-IP targets immediately at Stage 1', async () => {
    const res = await runConnectivityCheck({
      targetIp: '198.18.0.42',
      adapters: PHYSICAL_ADAPTERS,
      proxyStateFn: () => ({ warnings: [] }),
    });

    assert.equal(res.ok, false);
    assert.equal(res.canConnect, false);
    assert.equal(res.recommendedTransport, 'none');
    assert.equal(res.stages[0].ok, false);
    assert.equal(res.stages[0].code, 'META_TUN_CIDR');
    assert.equal(res.stages[1].status, 'skipped');
    assert.equal(res.stages[2].status, 'skipped');
    assert.match(res.summaryCard.message, /198\.18\.0\.0\/15/);
  });

  it('diagnoses UDP_BLOCKED -> WSS fallback when TCP/TLS passes and UDP drops 100%', async () => {
    const res = await runConnectivityCheck({
      targetIp: '10.21.35.200',
      httpsPort: 48443,
      udpPort: 48444,
      adapters: PHYSICAL_ADAPTERS,
      proxyStateFn: () => ({ warnings: [] }),
      bestRouteFn: () => ({ status: 0, ifIndex: 8, srcIp: '10.21.35.181', nextHop: '0.0.0.0' }),
      tcpProbeFn: async () => ({ ok: true, rttMs: 2.4, errorCode: null, certMismatch: false }),
      udpProbeFn: async () => ({
        ok: false,
        sentCount: 3,
        receivedCount: 0,
        lossPercent: 100,
        avgRttMs: null,
        errorCode: 'UDP_TIMEOUT',
      }),
    });

    assert.equal(res.ok, false);
    assert.equal(res.canConnect, true);
    assert.equal(res.recommendedTransport, 'wss');
    assert.equal(res.stages[2].code, 'UDP_BLOCKED');
    assert.equal(res.summaryCard.code, 'UDP_BLOCKED');
    assert.equal(res.summaryCard.severity, 'warn');
    assert.match(res.summaryCard.suggestion, /WSS/);
  });

  it('distinguishes host firewall (mDNS seen) vs Wi-Fi AP isolation vs cert mismatch', async () => {
    const baseOpts = {
      targetIp: '10.21.35.205',
      httpsPort: 48443,
      udpPort: 48444,
      adapters: PHYSICAL_ADAPTERS,
      proxyStateFn: () => ({ warnings: [] }),
      bestRouteFn: () => ({ status: 0, ifIndex: 8, srcIp: '10.21.35.181', nextHop: '0.0.0.0' }),
      udpProbeFn: async () => ({
        ok: false,
        sentCount: 3,
        receivedCount: 0,
        lossPercent: 100,
        avgRttMs: null,
        errorCode: 'UDP_TIMEOUT',
      }),
    };

    const fw = await runConnectivityCheck({
      ...baseOpts,
      mdnsDiscovered: true,
      tcpProbeFn: async () => ({ ok: false, rttMs: null, errorCode: 'TIMEOUT', certMismatch: false }),
    });
    assert.equal(fw.stages[1].code, 'HOST_FIREWALL_BLOCKED');
    assert.match(fw.summaryCard.suggestion, /防火墙/);

    const apIso = await runConnectivityCheck({
      ...baseOpts,
      mdnsDiscovered: false,
      arpReachable: false,
      tcpProbeFn: async () => ({ ok: false, rttMs: null, errorCode: 'TIMEOUT', certMismatch: false }),
    });
    assert.equal(apIso.stages[1].code, 'POSSIBLE_AP_ISOLATION');
    assert.match(apIso.summaryCard.title, /AP 隔离/);

    const certBad = await runConnectivityCheck({
      ...baseOpts,
      tcpProbeFn: async () => ({
        ok: false,
        rttMs: 1.5,
        errorCode: 'CERT_MISMATCH',
        certMismatch: true,
        actualCertSha256: crypto.randomBytes(32).toString('hex'),
      }),
    });
    assert.equal(certBad.stages[1].code, 'CERT_MISMATCH');
  });

  it('admits Campus VPN when allowCampusVpn=true and contains zero external IP probes', async () => {
    const vpnAdapters = [
      {
        ifIndex: 26,
        name: '本地连接',
        description: 'Sangfor aTrust VNIC',
        ifType: 53,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '10.99.1.5', prefixLen: 24, dadState: 4, skipAsSource: false }],
      },
    ];

    const blocked = await runConnectivityCheck({
      targetIp: '10.99.1.100',
      adapters: vpnAdapters,
      allowCampusVpn: false,
      proxyStateFn: () => ({ warnings: [] }),
    });
    assert.equal(blocked.stages[0].ok, false);
    assert.equal(blocked.stages[0].code, 'NO_CAMPUS_NIC');

    const admitted = await runConnectivityCheck({
      targetIp: '10.99.1.100',
      adapters: vpnAdapters,
      allowCampusVpn: true,
      proxyStateFn: () => ({ warnings: [] }),
      bestRouteFn: () => ({ status: 0, ifIndex: 26, srcIp: '10.99.1.5', nextHop: '0.0.0.0' }),
      tcpProbeFn: async () => ({ ok: true, rttMs: 12.1, errorCode: null, certMismatch: false }),
      udpProbeFn: async () => ({
        ok: true,
        sentCount: 3,
        receivedCount: 3,
        lossPercent: 0,
        avgRttMs: 11.4,
        errorCode: null,
      }),
    });
    assert.equal(admitted.ok, true);
    assert.equal(admitted.localNic.kind, 'campus_vpn');

    const src = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../network/connectivity_check.js'),
      'utf8'
    );
    assert.equal(/ipify|ifconfig\.me|ipinfo\.io|ip-api\.com|icanhazip|8\.8\.8\.8|curl/i.test(src), false);
  });
});
