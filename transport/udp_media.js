import { EventEmitter } from 'node:events';
import {
  classifyIpv4Address,
  createPinnedUdpSocket,
  createUdpProbeEchoHandler,
  getBestRoute,
} from '../network/index.js';
import {
  decodeUdpHello,
  decodeUdpKeepalive,
  decodeUdpInput,
  encodeUdpAck,
  fragmentCrPacketForUdp,
  MAX_UDP_DATAGRAM_BYTES,
} from './protocol.js';

const CRDP_PREFIX = Buffer.from('CRDP', 'ascii');

export class UdpMediaServer extends EventEmitter {
  constructor({
    nics = [],
    port = 48444,
    authManager,
    proxyGuard = null,
    allowLoopback = false,
    udpTimeoutMs = 15_000,
    paceEveryDatagrams = 12,
  } = {}) {
    super();
    this.nics = nics;
    this.requestedPort = Number.isInteger(port) ? port : 48444;
    this.authManager = authManager;
    this.proxyGuard = proxyGuard;
    this.allowLoopback = Boolean(allowLoopback);
    this.udpTimeoutMs = Math.max(1000, Number(udpTimeoutMs) || 15_000);
    this.paceEveryDatagrams = Math.max(1, Number(paceEveryDatagrams) || 12);

    this._sockets = [];
    this._unsubProbes = [];
    this._peers = new Map();
    this._nextFrameId = 1;
    this._closed = false;
    this.stats = {
      packetsSent: 0,
      datagramsSent: 0,
      udpSendErrors: 0,
      helloReceived: 0,
      keepaliveReceived: 0,
      inputReceived: 0,
    };
  }

  get sockets() {
    return [...this._sockets];
  }

  get primaryPort() {
    return this._sockets.length > 0 ? this._sockets[0].sock.localPort : 0;
  }

  _isPeerActive(peer, now = Date.now()) {
    if (!peer) return false;
    if (now - peer.lastSeenMs > this.udpTimeoutMs) return false;
    if (this.authManager && typeof this.authManager.validateToken === 'function') {
      return Boolean(this.authManager.validateToken(peer.sessionToken));
    }
    return true;
  }

  getPeers() {
    const now = Date.now();
    const active = [];
    for (const [token, peer] of this._peers.entries()) {
      if (this._isPeerActive(peer, now)) {
        active.push(peer);
      } else {
        this._peers.delete(token);
      }
    }
    return active;
  }

  async start() {
    if (this._sockets.length > 0) return this.getBoundEndpoints();
    if (!Array.isArray(this.nics) || this.nics.length === 0) {
      throw new Error('UdpMediaServer requires at least one valid NIC');
    }

    let resolvedPort = this.requestedPort;
    for (let i = 0; i < this.nics.length; i += 1) {
      const nic = this.nics[i];
      let sock;
      try {
        sock = createPinnedUdpSocket({
          ifIndex: nic.ifIndex,
          localIpv4: nic.ipv4,
          port: resolvedPort,
          reuseAddr: false,
        });
      } catch (err) {
        if (i > 0 && this.requestedPort === 0) {
          try {
            sock = createPinnedUdpSocket({
              ifIndex: nic.ifIndex,
              localIpv4: nic.ipv4,
              port: 0,
              reuseAddr: false,
            });
          } catch (fallbackErr) {
            await this.close();
            throw fallbackErr;
          }
        } else {
          await this.close();
          throw err;
        }
      }

      if (i === 0 && resolvedPort === 0) {
        resolvedPort = sock.localPort;
      }

      const verifiedIf = sock.getPinnedIfIndex();
      if (verifiedIf !== nic.ifIndex) {
        sock.close();
        await this.close();
        const err = new Error(
          `Pinned ifIndex mismatch on ${nic.ipv4}: expected ${nic.ifIndex}, got ${verifiedIf}`
        );
        err.code = 'ERR_IP_UNICAST_IF';
        throw err;
      }

      const unsubProbe = createUdpProbeEchoHandler(sock);
      this._unsubProbes.push(unsubProbe);

      const entry = { nic, sock, localIp: sock.localIp, localPort: sock.localPort, ifIndex: verifiedIf };
      sock.on('message', (buf, rinfo) => this._onDatagram(entry, buf, rinfo));
      sock.on('error', (err) => this.emit('socketError', { nic, err }));
      this._sockets.push(entry);
    }

    return this.getBoundEndpoints();
  }

  getBoundEndpoints() {
    return this._sockets.map((s) => ({
      ip: s.localIp,
      udpPort: s.localPort,
      ifIndex: s.ifIndex,
      kind: s.nic.kind,
      linkSpeedMbps: s.nic.linkSpeedMbps,
    }));
  }

  _checkPeerAddressAllowed(remoteIp) {
    const cls = classifyIpv4Address(remoteIp, { allowLoopback: this.allowLoopback });
    if (!cls.allowed) {
      return {
        targetIp: remoteIp,
        safe: false,
        blocked: true,
        mode: 'DISALLOWED_IP',
        reason: 'DISALLOWED_TARGET_IP',
        ipReason: cls.reason,
        requiresUnicastPin: false,
      };
    }
    if (this.proxyGuard) {
      return this.proxyGuard.checkRouteSafety(remoteIp, {
        validNics: this.nics,
        bestRouteFn: getBestRoute,
        allowLoopback: this.allowLoopback,
      });
    }
    return null;
  }

  _onDatagram(entry, buf, rinfo) {
    if (this._closed || !Buffer.isBuffer(buf) || buf.length < 4) return;
    if (buf.subarray(0, 4).equals(CRDP_PREFIX)) {
      return; // handled by createUdpProbeEchoHandler
    }

    const hello = decodeUdpHello(buf);
    if (hello) {
      this.stats.helloReceived += 1;
      const session = this.authManager?.validateToken(hello.sessionToken);
      if (!session) return;

      const routeSafety = this._checkPeerAddressAllowed(rinfo.address);
      if (routeSafety?.blocked) {
        this.emit('peerRejected', {
          sessionToken: hello.sessionToken,
          clientId: session.clientId,
          remoteIp: rinfo.address,
          remotePort: rinfo.port,
          hostNicIp: entry.localIp,
          hostIfIndex: entry.ifIndex,
          routeSafety,
        });
        return;
      }

      let peer = this._peers.get(hello.sessionToken);
      if (!peer) {
        peer = {
          sessionToken: hello.sessionToken,
          clientId: session.clientId,
          ip: rinfo.address,
          port: rinfo.port,
          sock: entry.sock,
          hostNicIp: entry.localIp,
          hostIfIndex: entry.ifIndex,
          lastSeenMs: Date.now(),
          routeSafety,
          _sendChain: Promise.resolve(),
        };
        this._peers.set(hello.sessionToken, peer);
      } else {
        peer.ip = rinfo.address;
        peer.port = rinfo.port;
        peer.sock = entry.sock;
        peer.hostNicIp = entry.localIp;
        peer.hostIfIndex = entry.ifIndex;
        peer.lastSeenMs = Date.now();
        peer.routeSafety = routeSafety;
      }

      const ack = encodeUdpAck({
        clientNonce: hello.clientNonce,
        hostIfIndex: entry.ifIndex,
      });
      try {
        entry.sock.send(ack, rinfo.port, rinfo.address);
      } catch {
        this.stats.udpSendErrors += 1;
      }

      this.emit('peerRegistered', {
        sessionToken: hello.sessionToken,
        clientId: session.clientId,
        remoteIp: rinfo.address,
        remotePort: rinfo.port,
        hostNicIp: entry.localIp,
        hostIfIndex: entry.ifIndex,
        routeSafety,
      });
      return;
    }

    const keepalive = decodeUdpKeepalive(buf);
    if (keepalive) {
      this.stats.keepaliveReceived += 1;
      const session = this.authManager?.validateToken(keepalive.sessionToken);
      if (!session) return;
      const routeSafety = this._checkPeerAddressAllowed(rinfo.address);
      if (routeSafety?.blocked) {
        this.emit('peerRejected', {
          sessionToken: keepalive.sessionToken,
          clientId: session.clientId,
          remoteIp: rinfo.address,
          remotePort: rinfo.port,
          hostNicIp: entry.localIp,
          hostIfIndex: entry.ifIndex,
          routeSafety,
        });
        return;
      }
      const peer = this._peers.get(keepalive.sessionToken);
      if (peer) {
        peer.ip = rinfo.address;
        peer.port = rinfo.port;
        peer.sock = entry.sock;
        peer.hostNicIp = entry.localIp;
        peer.hostIfIndex = entry.ifIndex;
        peer.routeSafety = routeSafety;
        peer.lastSeenMs = Date.now();
      }
      const ack = encodeUdpAck({
        clientNonce: Buffer.alloc(8),
        hostIfIndex: entry.ifIndex,
      });
      try {
        entry.sock.send(ack, rinfo.port, rinfo.address);
      } catch {
        this.stats.udpSendErrors += 1;
      }
      return;
    }

    const udpInput = decodeUdpInput(buf);
    if (udpInput) {
      this.stats.inputReceived += 1;
      const session = this.authManager?.validateToken(udpInput.sessionToken);
      if (!session) return;
      const routeSafety = this._checkPeerAddressAllowed(rinfo.address);
      if (routeSafety?.blocked) {
        this.emit('peerRejected', {
          sessionToken: udpInput.sessionToken,
          clientId: session.clientId,
          remoteIp: rinfo.address,
          remotePort: rinfo.port,
          hostNicIp: entry.localIp,
          hostIfIndex: entry.ifIndex,
          routeSafety,
        });
        return;
      }
      this.emit('udpInput', { session, input: udpInput.input, rinfo });
    }
  }

  removePeerByToken(token) {
    if (!token) return false;
    return this._peers.delete(token);
  }

  _sendDatagramSafe(sock, datagram, port, ip) {
    try {
      sock.send(datagram, port, ip);
      this.stats.datagramsSent += 1;
      return true;
    } catch {
      this.stats.udpSendErrors += 1;
      return false;
    }
  }

  sendCrPacketToPeer(peer, crPacket, { isKeyframe = false, isAudio = false } = {}) {
    if (this._closed || !peer || !peer.sock || !this._isPeerActive(peer)) {
      if (peer?.sessionToken && !this._isPeerActive(peer)) {
        this._peers.delete(peer.sessionToken);
      }
      return Promise.resolve(0);
    }

    const frameId = (this._nextFrameId++) >>> 0;
    const chunks = fragmentCrPacketForUdp(crPacket, frameId, {
      isKeyframe,
      isAudio,
      maxDatagramBytes: MAX_UDP_DATAGRAM_BYTES,
    });
    this.stats.packetsSent += 1;

    // Fast path for small frames / audio: zero async scheduling overhead
    if (chunks.length <= this.paceEveryDatagrams) {
      const sendBatch = () => {
        if (this._closed) return 0;
        let sentCount = 0;
        for (let i = 0; i < chunks.length; i += 1) {
          if (this._sendDatagramSafe(peer.sock, chunks[i], peer.port, peer.ip)) {
            sentCount += 1;
          }
        }
        return sentCount;
      };
      peer._sendChain = peer._sendChain.then(sendBatch, sendBatch);
      return peer._sendChain;
    }

    // Burst path for large keyframes (>44KB): micro-pace every 32 datagrams via setImmediate
    const sendPaced = async () => {
      if (this._closed) return 0;
      let sentCount = 0;
      for (let i = 0; i < chunks.length; i += 1) {
        if (this._closed) break;
        if (this._sendDatagramSafe(peer.sock, chunks[i], peer.port, peer.ip)) {
          sentCount += 1;
        }
        if ((i + 1) % this.paceEveryDatagrams === 0 && i + 1 < chunks.length) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      return sentCount;
    };

    peer._sendChain = peer._sendChain.then(sendPaced, sendPaced);
    return peer._sendChain;
  }

  broadcastCrPacket(crPacket, { isKeyframe = false, isAudio = false } = {}) {
    const activePeers = this.getPeers();
    if (activePeers.length === 0) return [];
    return activePeers.map((peer) =>
      this.sendCrPacketToPeer(peer, crPacket, { isKeyframe, isAudio })
    );
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    this._peers.clear();

    for (const unsub of this._unsubProbes) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this._unsubProbes = [];

    const closing = this._sockets.map(
      ({ sock }) =>
        new Promise((resolve) => {
          try {
            sock.close(resolve);
          } catch {
            resolve();
          }
        })
    );
    this._sockets = [];
    await Promise.all(closing);
  }
}
