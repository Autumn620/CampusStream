import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALWAYS_BLOCKED_ADAPTER_REGEX,
  CAMPUS_VPN_ADAPTER_REGEX,
  classifyIpv4Address,
  classifyNics,
  ipInCidr,
  isCampusVpnAdapter,
  isVirtualAdapterMetadata,
  listRejectedNics,
  listValidCampusNics,
  normalizeMac,
  requireCampusNics,
} from '../../network/nic_classifier.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function makeFixtureAdapters() {
  return [
    {
      ifIndex: 8,
      name: '以太网',
      description: 'Realtek PCIe GbE Family Controller',
      ifType: 6,
      operStatus: 1,
      transmitLinkSpeedBps: 100_000_000,
      ipv4Metric: 35,
      physicalMediumType: 14,
      hardwareInterface: true,
      connectorPresent: true,
      unicastAddresses: [{ ip: '10.21.35.181', prefixLen: 24, dadState: 4, skipAsSource: false }],
      gateways: ['10.21.35.254'],
    },
    {
      ifIndex: 9,
      name: 'WLAN 4',
      description: 'Intel(R) Wi-Fi 6E AX211 160MHz',
      ifType: 71,
      operStatus: 1,
      transmitLinkSpeedBps: 258_000_000,
      ipv4Metric: 45,
      physicalMediumType: 9,
      hardwareInterface: true,
      connectorPresent: true,
      unicastAddresses: [{ ip: '10.21.161.63', prefixLen: 21, dadState: 4, skipAsSource: false }],
      gateways: ['10.21.167.254'],
    },
    {
      ifIndex: 63,
      name: 'Meta',
      description: 'Meta Tunnel',
      ifType: 53,
      operStatus: 1,
      transmitLinkSpeedBps: 100_000_000_000,
      ipv4Metric: 0,
      physicalMediumType: 0,
      hardwareInterface: false,
      connectorPresent: false,
      unicastAddresses: [{ ip: '198.18.0.1', prefixLen: 30, dadState: 4, skipAsSource: false }],
      gateways: ['198.18.0.2'],
    },
    {
      ifIndex: 26,
      name: '本地连接',
      description: 'Sangfor aTrust VNIC',
      ifType: 53,
      operStatus: 1,
      transmitLinkSpeedBps: 1_000_000_000,
      ipv4Metric: 25,
      physicalMediumType: 0,
      hardwareInterface: false,
      connectorPresent: false,
      unicastAddresses: [{ ip: '10.99.1.5', prefixLen: 24, dadState: 4, skipAsSource: false }],
      gateways: [],
    },
    {
      ifIndex: 11,
      name: '本地连接* 1',
      description: 'Microsoft Wi-Fi Direct Virtual Adapter',
      ifType: 71,
      operStatus: 2,
      transmitLinkSpeedBps: 0,
      ipv4Metric: 25,
      hardwareInterface: false,
      connectorPresent: false,
      unicastAddresses: [{ ip: '169.254.154.60', prefixLen: 16, dadState: 1, skipAsSource: false }],
      gateways: [],
    },
    {
      ifIndex: 1,
      name: 'Loopback Pseudo-Interface 1',
      description: 'Software Loopback Interface 1',
      ifType: 24,
      operStatus: 1,
      transmitLinkSpeedBps: 1_073_741_824,
      ipv4Metric: 75,
      hardwareInterface: false,
      connectorPresent: false,
      unicastAddresses: [{ ip: '127.0.0.1', prefixLen: 8, dadState: 4, skipAsSource: false }],
      gateways: [],
    },
  ];
}

describe('nic_classifier', () => {
  it('ipInCidr and classifyIpv4Address handle special campus and disallowed CIDRs', () => {
    assert.equal(ipInCidr('198.18.0.1', '198.18.0.0/15'), true);
    assert.equal(ipInCidr('198.19.255.254', '198.18.0.0/15'), true);
    assert.equal(ipInCidr('198.20.0.1', '198.18.0.0/15'), false);

    assert.equal(classifyIpv4Address('198.18.0.1').reason, 'META_TUN_CIDR');
    assert.equal(classifyIpv4Address('169.254.72.2').reason, 'APIPA_CIDR');
    assert.equal(classifyIpv4Address('100.64.1.2').reason, 'CGNAT');
    assert.equal(classifyIpv4Address('100.64.1.2', { allowCgnat: true }).allowed, true);
    assert.equal(classifyIpv4Address('127.0.0.1').reason, 'LOOPBACK');
    assert.equal(classifyIpv4Address('127.0.0.1', { allowLoopback: true }).allowed, true);
    assert.equal(classifyIpv4Address('224.0.0.251').reason, 'RESERVED_CIDR');
    assert.equal(classifyIpv4Address('10.21.35.181').allowed, true);
    assert.equal(classifyIpv4Address('203.0.113.10').reason, 'NON_PRIVATE_CIDR');
  });

  it('Stage 1 rejects OperStatus!=1 and DadState!=4 even with campus 10.x IP', () => {
    const adapters = [
      {
        ifIndex: 8,
        name: '以太网',
        description: 'Realtek PCIe GbE Family Controller',
        ifType: 6,
        operStatus: 2,
        hardwareInterface: true,
        connectorPresent: true,
        unicastAddresses: [{ ip: '10.21.35.181', prefixLen: 24, dadState: 4, skipAsSource: false }],
      },
      {
        ifIndex: 9,
        name: 'WLAN 4',
        description: 'Intel(R) Wi-Fi 6E AX211 160MHz',
        ifType: 71,
        operStatus: 1,
        hardwareInterface: true,
        connectorPresent: true,
        unicastAddresses: [{ ip: '10.21.161.63', prefixLen: 21, dadState: 1, skipAsSource: false }],
      },
    ];
    const res = classifyNics({ adapters });
    assert.equal(res.valid.length, 0);
    assert.equal(res.rejected.length, 2);
    assert.deepEqual(
      res.rejected.map((r) => r.reason),
      ['DISCONNECTED', 'DISCONNECTED']
    );
  });

  it('Stage 2 & 3 reject Meta TUN, APIPA, CGNAT, and connected Sangfor aTrust under alias 本地连接', () => {
    const adapters = [
      ...makeFixtureAdapters(),
      {
        ifIndex: 30,
        name: 'Tailscale',
        description: 'Tailscale Tunnel',
        ifType: 53,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '100.64.1.2', prefixLen: 10, dadState: 4, skipAsSource: false }],
      },
      {
        ifIndex: 31,
        name: 'vEthernet (Default Switch)',
        description: 'Hyper-V Virtual Ethernet Adapter',
        ifType: 6,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '172.20.10.1', prefixLen: 28, dadState: 4, skipAsSource: false }],
      },
      {
        ifIndex: 32,
        name: 'APIPA-Up',
        description: 'Some Physical NIC',
        ifType: 6,
        operStatus: 1,
        hardwareInterface: true,
        connectorPresent: true,
        unicastAddresses: [{ ip: '169.254.72.2', prefixLen: 16, dadState: 4, skipAsSource: false }],
      },
    ];

    const res = classifyNics({ adapters });
    assert.equal(res.valid.length, 2);
    const byName = new Map(res.rejected.map((r) => [r.ifIndex, r.reason]));
    assert.equal(byName.get(63), 'META_TUN_CIDR');
    assert.equal(byName.get(26), 'VIRTUAL_ADAPTER'); // Connected Sangfor aTrust with 10.99.1.5 under 本地连接!
    assert.equal(byName.get(30), 'CGNAT');
    assert.equal(byName.get(31), 'VIRTUAL_ADAPTER');
    assert.equal(byName.get(32), 'APIPA_CIDR');
    assert.equal(byName.get(1), 'LOOPBACK');
  });

  it('Stage 5 supports balanced vs throughput dual-NIC ranking and allowLoopback', () => {
    const adapters = makeFixtureAdapters();
    const balanced = listValidCampusNics({ adapters, sortMode: 'balanced' });
    assert.equal(balanced.length, 2);
    assert.equal(balanced[0].name, '以太网');
    assert.equal(balanced[1].name, 'WLAN 4');

    const throughput = listValidCampusNics({ adapters, sortMode: 'throughput' });
    assert.equal(throughput.length, 2);
    assert.equal(throughput[0].name, 'WLAN 4');
    assert.equal(throughput[1].name, '以太网');

    const withLoopback = listValidCampusNics({ adapters, allowLoopback: true });
    assert.equal(withLoopback.length, 3);
    assert.equal(withLoopback[2].ipv4, '127.0.0.1');
    assert.equal(withLoopback[2].kind, 'loopback');
  });

  it('requireCampusNics throws ERR_NO_CAMPUS_NIC with rejected list when none valid', () => {
    assert.throws(
      () =>
        requireCampusNics({
          adapters: makeFixtureAdapters().filter((a) => a.ifIndex === 63 || a.ifIndex === 26),
        }),
      (err) => {
        assert.equal(err.code, 'ERR_NO_CAMPUS_NIC');
        assert.ok(Array.isArray(err.rejected) && err.rejected.length === 2);
        return true;
      }
    );
  });

  it('Live host read-only sanity check and --json CLI succeed without external probes', () => {
    const valid = listValidCampusNics();
    const rejected = listRejectedNics();
    assert.ok(Array.isArray(valid));
    assert.ok(Array.isArray(rejected));
    for (const nic of valid) {
      assert.equal(ipInCidr(nic.ipv4, '198.18.0.0/15'), false);
      assert.equal(ipInCidr(nic.ipv4, '169.254.0.0/16'), false);
    }

    const cliOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'network/nic_classifier.js'), '--json', '--include-rejected'],
      { encoding: 'utf8', timeout: 3000 }
    );
    const parsed = JSON.parse(cliOut);
    assert.ok(Array.isArray(parsed.valid));
    assert.ok(Array.isArray(parsed.rejected));
    assert.equal(typeof parsed.diagnostics.validCount, 'number');
  });

  it('guards MAXULONG64 (~0ULL) and non-finite/huge transmitLinkSpeedBps to 0 Mbps', () => {
    const adapters = [
      ...makeFixtureAdapters(),
      {
        ifIndex: 909,
        name: 'UnknownSpeedNic',
        description: 'Realtek USB GbE',
        ifType: 6,
        operStatus: 1,
        transmitLinkSpeedBps: 18446744073709551615,
        ipv4Metric: 35,
        hardwareInterface: true,
        connectorPresent: true,
        unicastAddresses: [{ ip: '10.21.77.77', prefixLen: 24, dadState: 4, skipAsSource: false }],
        gateways: ['10.21.77.254'],
      },
    ];
    const ranked = listValidCampusNics({ adapters, sortMode: 'throughput' });
    const unknown = ranked.find((n) => n.ifIndex === 909);
    assert.ok(unknown);
    assert.equal(unknown.linkSpeedMbps, 0);
    assert.equal(ranked[0].name, 'WLAN 4');
  });

  it('supports allowCampusVpn opt-in while unconditionally rejecting Clash/Meta/WireGuard and 198.18.0.0/15', () => {
    const vpnFixtures = [
      ...makeFixtureAdapters(),
      {
        ifIndex: 41,
        name: 'EasyConnect',
        description: 'Sangfor EasyConnect Virtual NIC',
        ifType: 53,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '172.22.10.8', prefixLen: 24, dadState: 4, skipAsSource: false }],
      },
      {
        ifIndex: 42,
        name: 'Cisco AnyConnect',
        description: 'Cisco AnyConnect Secure Mobility Client',
        ifType: 53,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '10.88.2.14', prefixLen: 24, dadState: 4, skipAsSource: false }],
      },
      {
        ifIndex: 43,
        name: 'Clash',
        description: 'Clash Verge Wintun',
        ifType: 53,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '10.77.0.1', prefixLen: 24, dadState: 4, skipAsSource: false }],
      },
      {
        ifIndex: 44,
        name: 'WireGuard',
        description: 'WireGuard Tunnel',
        ifType: 53,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '10.66.0.2', prefixLen: 24, dadState: 4, skipAsSource: false }],
      },
      {
        ifIndex: 45,
        name: 'aTrust-FakeIp',
        description: 'Sangfor aTrust VNIC',
        ifType: 53,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '198.18.0.55', prefixLen: 24, dadState: 4, skipAsSource: false }],
      },
      {
        ifIndex: 46,
        name: 'Hillstone',
        description: 'Hillstone SSL VPN',
        ifType: 131,
        operStatus: 1,
        hardwareInterface: false,
        connectorPresent: false,
        unicastAddresses: [{ ip: '169.254.12.34', prefixLen: 16, dadState: 4, skipAsSource: false }],
      },
    ];

    // Default allowCampusVpn=false rejects all VPNs
    const defaultRes = classifyNics({ adapters: vpnFixtures });
    assert.equal(defaultRes.valid.length, 2);
    assert.equal(defaultRes.diagnostics.hasCampusVpn, false);

    // allowCampusVpn=true admits aTrust/EasyConnect/AnyConnect ONLY with safe LAN IPs,
    // while ALWAYS rejecting Clash/Meta/WireGuard and 198.18.0.0/15 / 169.254.0.0/16
    const vpnRes = classifyNics({ adapters: vpnFixtures, allowCampusVpn: true });
    assert.equal(vpnRes.diagnostics.hasCampusVpn, true);
    const validIps = vpnRes.valid.map((n) => n.ipv4);
    assert.ok(validIps.includes('10.99.1.5'));
    assert.ok(validIps.includes('172.22.10.8'));
    assert.ok(validIps.includes('10.88.2.14'));
    assert.equal(validIps.includes('198.18.0.1'), false);
    assert.equal(validIps.includes('10.77.0.1'), false);
    assert.equal(validIps.includes('10.66.0.2'), false);
    assert.equal(validIps.includes('198.18.0.55'), false);
    assert.equal(validIps.includes('169.254.12.34'), false);

    // Physical Ethernet still outranks campus VPN
    assert.equal(vpnRes.valid[0].kind, 'ethernet');
    const aTrustNic = vpnRes.valid.find((n) => n.ipv4 === '10.99.1.5');
    assert.equal(aTrustNic.kind, 'campus_vpn');
    assert.equal(aTrustNic.isCampusVpn, true);

    assert.equal(ALWAYS_BLOCKED_ADAPTER_REGEX.test('Mihomo Sing-Box'), true);
    assert.equal(CAMPUS_VPN_ADAPTER_REGEX.test('FortiClient GlobalProtect'), true);
    assert.equal(isCampusVpnAdapter({ name: 'aTrust', description: 'Clash' }), false);
    assert.equal(isVirtualAdapterMetadata({ name: 'Clash', ifType: 53 }, { allowCampusVpn: true }), true);
  });

  it('normalizes and attaches physical MAC address on NIC objects for WoL bundles', () => {
    assert.equal(normalizeMac('40-C2-BA-56-6C-B2'), '40:c2:ba:56:6c:b2');
    assert.equal(normalizeMac('00:00:00:00:00:00'), null);
    assert.equal(normalizeMac('ff:ff:ff:ff:ff:ff'), null);

    const adapters = [
      {
        ifIndex: 8,
        name: '以太网',
        description: 'Realtek PCIe GbE Family Controller',
        ifType: 6,
        operStatus: 1,
        hardwareInterface: true,
        connectorPresent: true,
        mac: '40-C2-BA-56-6C-B2',
        unicastAddresses: [{ ip: '10.21.35.181', prefixLen: 24, dadState: 4, skipAsSource: false }],
      },
    ];
    const valid = listValidCampusNics({ adapters });
    assert.equal(valid[0].mac, '40:c2:ba:56:6c:b2');
  });
});
