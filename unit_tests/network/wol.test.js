import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {
  buildWolMagicPacket,
  computeSubnetBroadcastIp,
  sendWolMagicPacket,
  WOL_MAGIC_PACKET_BYTES,
} from '../../network/wol.js';

describe('network/wol', () => {
  it('validates MAC and builds exact 102-byte magic packet (6xFF + 16xMAC)', () => {
    const pkt = buildWolMagicPacket('40-C2-BA-56-6C-B2');
    assert.equal(pkt.length, WOL_MAGIC_PACKET_BYTES);
    assert.equal(pkt.subarray(0, 6).equals(Buffer.alloc(6, 0xff)), true);

    const expectedMac = Buffer.from([0x40, 0xc2, 0xba, 0x56, 0x6c, 0xb2]);
    for (let i = 0; i < 16; i += 1) {
      const slice = pkt.subarray(6 + i * 6, 12 + i * 6);
      assert.equal(slice.equals(expectedMac), true, `Mismatch at MAC repeat ${i}`);
    }

    for (const bad of ['', 'invalid', '00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '40:c2:ba:56:6c']) {
      assert.throws(() => buildWolMagicPacket(bad), (err) => err.code === 'ERR_INVALID_MAC');
    }
  });

  it('computes subnet broadcast IPv4 cleanly', () => {
    assert.equal(computeSubnetBroadcastIp('10.21.35.181', 24), '10.21.35.255');
    assert.equal(computeSubnetBroadcastIp('10.21.161.63', 21), '10.21.167.255');
  });

  it('binds UDP broadcast to selected NIC and delivers 102-byte magic packet over loopback', async () => {
    const rx = dgram.createSocket('udp4');
    await new Promise((resolve) => rx.bind(0, '127.0.0.1', resolve));
    const port = rx.address().port;

    const receivedPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WoL magic packet')), 2000);
      rx.once('message', (msg, rinfo) => {
        clearTimeout(timer);
        resolve({ msg, rinfo });
      });
    });

    try {
      const res = await sendWolMagicPacket({
        mac: 'aa:bb:cc:dd:ee:ff',
        nic: { ifIndex: 1, ipv4: '127.0.0.1', name: 'Loopback', prefixLen: 8 },
        broadcastIp: '127.0.0.1',
        port,
        allowLoopback: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.mac, 'aa:bb:cc:dd:ee:ff');
      assert.equal(res.packetBytes, 102);
      assert.equal(res.port, port);
      assert.equal(res.localIp, '127.0.0.1');
      assert.deepEqual(res.targets, ['127.0.0.1']);

      const rxData = await receivedPromise;
      assert.equal(rxData.msg.length, 102);
      assert.equal(rxData.msg.equals(buildWolMagicPacket('aa:bb:cc:dd:ee:ff')), true);
      assert.equal(rxData.rinfo.address, '127.0.0.1');
    } finally {
      await new Promise((resolve) => rx.close(resolve));
    }
  });

  it('rejects Meta TUN / APIPA broadcast targets and invalid ports', async () => {
    await assert.rejects(
      () =>
        sendWolMagicPacket({
          mac: 'aa:bb:cc:dd:ee:ff',
          nic: { ifIndex: 8, ipv4: '10.21.35.181', hardwareInterface: true, connectorPresent: true },
          broadcastIp: '198.18.0.255',
        }),
      (err) => err.code === 'ERR_DISALLOWED_IP'
    );

    await assert.rejects(
      () =>
        sendWolMagicPacket({
          mac: 'aa:bb:cc:dd:ee:ff',
          nic: { ifIndex: 1, ipv4: '127.0.0.1' },
          port: 70000,
          allowLoopback: true,
        }),
      (err) => err.code === 'ERR_INVALID_PORT'
    );
  });
});
