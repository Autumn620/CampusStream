import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';
import {
  buildUdpProbePacket,
  parseUdpProbePacket,
  UDP_PROBE_REQ_TYPE,
  UDP_PROBE_RES_TYPE,
} from './endpoint_racer.js';
import {
  classifyIpv4Address,
  classifyNics,
  ipInCidr,
} from './nic_classifier.js';
import { inspectLocalProxyState } from './proxy_guard.js';
import {
  connectPinnedTcp,
  createPinnedUdpSocket,
  getBestRoute,
} from './unicast_pin.js';

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function resolveLocalNicChoice(validNics, localNic) {
  if (!Array.isArray(validNics) || validNics.length === 0) return null;
  if (!localNic || localNic === 'auto') return validNics[0];
  if (typeof localNic === 'object') {
    const targetIp = String(localNic.ipv4 ?? localNic.ip ?? '').trim();
    const matched = validNics.find(
      (n) => (targetIp && n.ipv4 === targetIp) || (localNic.ifIndex && n.ifIndex === Number(localNic.ifIndex))
    );
    return matched || null;
  }
  const sel = String(localNic).trim().toLowerCase();
  return (
    validNics.find(
      (n) =>
        n.ipv4 === sel ||
        String(n.ifIndex) === sel ||
        String(n.name || '').toLowerCase() === sel
    ) || null
  );
}

async function defaultTcpTlsProbe({
  targetIp,
  port,
  localNic,
  expectedCertSha256 = null,
  timeoutMs = 1500,
  pinByIfIndex = true,
}) {
  if (!isValidPort(port)) {
    return { ok: false, rttMs: null, errorCode: 'INVALID_PORT', certMismatch: false };
  }
  const expectedSha = expectedCertSha256
    ? String(expectedCertSha256).replace(/:/g, '').trim().toLowerCase()
    : null;

  return new Promise((resolve) => {
    const start = performance.now();
    let done = false;
    let sock = null;
    let timer = null;

    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (sock) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    timer = setTimeout(() => {
      finish({ ok: false, rttMs: null, errorCode: 'TIMEOUT', certMismatch: false });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const startTls = (tcpSock) => {
      const tlsSock = tls.connect(
        {
          socket: tcpSock,
          servername: 'localhost',
          rejectUnauthorized: false,
        },
        () => {
          const rttMs = Number((performance.now() - start).toFixed(2));
          if (expectedSha) {
            const peerCert = tlsSock.getPeerCertificate(true);
            const raw = peerCert?.raw;
            const actualSha = raw
              ? crypto.createHash('sha256').update(raw).digest('hex').toLowerCase()
              : '';
            if (actualSha !== expectedSha) {
              return finish({
                ok: false,
                rttMs,
                errorCode: 'CERT_MISMATCH',
                certMismatch: true,
                actualCertSha256: actualSha,
              });
            }
          }
          finish({ ok: true, rttMs, errorCode: null, certMismatch: false });
        }
      );
      sock = tlsSock;
      tlsSock.on('error', (err) => {
        finish({ ok: false, rttMs: null, errorCode: err.code || 'TLS_ERROR', certMismatch: false });
      });
    };

    const useNativePin =
      pinByIfIndex &&
      process.platform === 'win32' &&
      localNic?.ifIndex > 0 &&
      localNic?.ipv4 &&
      !localNic?.isLoopback;

    if (useNativePin) {
      connectPinnedTcp({
        ifIndex: localNic.ifIndex,
        localIpv4: localNic.ipv4,
        host: targetIp,
        port,
        timeoutMs,
      })
        .then((pinnedStream) => {
          if (done) {
            pinnedStream.destroy();
            return;
          }
          sock = pinnedStream;
          startTls(pinnedStream);
        })
        .catch((err) => {
          finish({ ok: false, rttMs: null, errorCode: err.code || 'TCP_ERROR', certMismatch: false });
        });
      return;
    }

    const netOpts = { host: targetIp, port };
    if (localNic?.ipv4) netOpts.localAddress = localNic.ipv4;

    let tcpSock;
    try {
      tcpSock = net.connect(netOpts, () => startTls(tcpSock));
    } catch (err) {
      finish({ ok: false, rttMs: null, errorCode: err.code || 'TCP_ERROR', certMismatch: false });
      return;
    }
    sock = tcpSock;
    tcpSock.on('error', (err) => {
      finish({ ok: false, rttMs: null, errorCode: err.code || 'TCP_ERROR', certMismatch: false });
    });
  });
}

async function sendSingleUdpEcho({
  targetIp,
  port,
  localNic,
  timeoutMs = 500,
  pinByIfIndex = true,
}) {
  if (!isValidPort(port)) {
    return { ok: false, rttMs: null, errorCode: 'INVALID_PORT' };
  }

  return new Promise((resolve) => {
    let done = false;
    let sock = null;
    let timer = null;
    const nonce = crypto.randomBytes(11);
    const reqPkt = buildUdpProbePacket(nonce, UDP_PROBE_REQ_TYPE);
    let start = 0;

    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (sock) {
        try {
          sock.close();
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    timer = setTimeout(() => {
      finish({ ok: false, rttMs: null, errorCode: 'UDP_TIMEOUT' });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const attachAndSend = (s) => {
      if (done) return;
      s.on('message', (msg) => {
        const parsed = parseUdpProbePacket(msg);
        if (parsed && parsed.type === UDP_PROBE_RES_TYPE && parsed.nonce.equals(nonce)) {
          finish({
            ok: true,
            rttMs: Number((performance.now() - start).toFixed(2)),
            errorCode: null,
          });
        }
      });
      start = performance.now();
      try {
        s.send(reqPkt, port, targetIp, (err) => {
          if (err) {
            finish({ ok: false, rttMs: null, errorCode: err.code || 'UDP_SEND_ERROR' });
          }
        });
      } catch (err) {
        finish({ ok: false, rttMs: null, errorCode: err.code || 'UDP_SEND_ERROR' });
      }
    };

    const onSocketError = (err) => {
      finish({ ok: false, rttMs: null, errorCode: err.code || 'UDP_ERROR' });
    };

    const useNativePin =
      pinByIfIndex &&
      process.platform === 'win32' &&
      localNic?.ifIndex > 0 &&
      localNic?.ipv4 &&
      !localNic?.isLoopback;

    try {
      if (useNativePin) {
        sock = createPinnedUdpSocket({
          ifIndex: localNic.ifIndex,
          localIpv4: localNic.ipv4,
          port: 0,
        });
        sock.on('error', onSocketError);
        attachAndSend(sock);
      } else {
        sock = dgram.createSocket('udp4');
        sock.on('error', onSocketError);
        sock.bind(0, localNic?.ipv4 || undefined, () => {
          if (done) return;
          attachAndSend(sock);
        });
      }
    } catch (err) {
      finish({ ok: false, rttMs: null, errorCode: err.code || 'UDP_INIT_ERROR' });
    }
  });
}

async function defaultUdpProbe({
  targetIp,
  port,
  localNic,
  timeoutMs = 500,
  count = 3,
  pinByIfIndex = true,
}) {
  if (!isValidPort(port)) {
    return {
      ok: false,
      sentCount: 0,
      receivedCount: 0,
      lossPercent: 100,
      avgRttMs: null,
      minRttMs: null,
      maxRttMs: null,
      errorCode: 'INVALID_PORT',
    };
  }
  const attempts = Math.max(1, Math.min(5, Number(count) || 3));
  const rtts = [];
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    const res = await sendSingleUdpEcho({ targetIp, port, localNic, timeoutMs, pinByIfIndex });
    if (res.ok && Number.isFinite(res.rttMs)) {
      rtts.push(res.rttMs);
    } else if (res.errorCode) {
      lastError = res.errorCode;
    }
  }
  const receivedCount = rtts.length;
  const lossPercent = Math.round(((attempts - receivedCount) / attempts) * 100);
  const avgRttMs =
    receivedCount > 0 ? Number((rtts.reduce((a, b) => a + b, 0) / receivedCount).toFixed(2)) : null;
  const minRttMs = receivedCount > 0 ? Math.min(...rtts) : null;
  const maxRttMs = receivedCount > 0 ? Math.max(...rtts) : null;

  return {
    ok: receivedCount > 0,
    sentCount: attempts,
    receivedCount,
    lossPercent,
    avgRttMs,
    minRttMs,
    maxRttMs,
    errorCode: receivedCount > 0 ? null : lastError || 'UDP_TIMEOUT',
  };
}

function makeStage1LocalNic({
  targetIp,
  localNic,
  allowLoopback,
  allowCampusVpn,
  allowCgnat,
  allowWan,
  adapters,
  adapterProvider,
  bestRouteFn,
  proxyStateFn,
}) {
  const nicReport = classifyNics({
    adapters,
    adapterProvider,
    allowLoopback,
    allowCampusVpn,
    allowCgnat,
    allowWan,
  });
  const selectedNic = resolveLocalNicChoice(nicReport.valid, localNic);
  const proxyState = typeof proxyStateFn === 'function' ? proxyStateFn() : inspectLocalProxyState();

  const detail = {
    validNicCount: nicReport.valid.length,
    rejectedNicCount: nicReport.rejected.length,
    hasMetaTun: nicReport.diagnostics.hasMetaTun,
    allowCampusVpn: Boolean(allowCampusVpn),
    selectedNic: selectedNic
      ? {
          ifIndex: selectedNic.ifIndex,
          name: selectedNic.name,
          ipv4: selectedNic.ipv4,
          kind: selectedNic.kind,
          subnet: selectedNic.subnet,
        }
      : null,
    proxyWarnings: proxyState?.warnings || [],
    routeCheck: null,
  };

  if (targetIp !== null && targetIp !== undefined && String(targetIp).trim() !== '') {
    const cleanTarget = String(targetIp).trim();
    const targetCls = classifyIpv4Address(cleanTarget, { allowLoopback, allowCgnat, allowWan });
    if (!targetCls.allowed) {
      const isMetaTun = targetCls.reason === 'META_TUN_CIDR';
      const isApipa = targetCls.reason === 'APIPA_CIDR';
      return {
        selectedNic,
        nicReport,
        proxyState,
        stage: {
          stage: 1,
          id: 'local_nic_and_route',
          title: '本机网卡与代理路由隔离检查',
          ok: false,
          status: 'fail',
          code: targetCls.reason,
          message: isMetaTun
            ? `目标 IP (${cleanTarget}) 属于 Clash/Mihomo Fake-IP 虚拟网段 (198.18.0.0/15)，严禁用于直连。`
            : isApipa
              ? `目标 IP (${cleanTarget}) 为链路本地地址 (169.254.0.0/16)，说明设备尚未正确获取校园网 IP。`
              : `目标 IP (${cleanTarget}) 不符合校园内网访问策略 (${targetCls.reason})。`,
          suggestion: isMetaTun
            ? '请在对方电脑查看真实校园网有线/Wi-Fi IP（10.x / 172.16-31.x / 192.168.x），不要使用代理虚拟 IP。'
            : '请确认双方连接到校园有线网、宿舍路由器或校园 VPN，并重新扫码配对。',
          detail,
        },
      };
    }
  }

  if (!selectedNic) {
    const blockedByTun = nicReport.diagnostics.hasMetaTun;
    return {
      selectedNic: null,
      nicReport,
      proxyState,
      stage: {
        stage: 1,
        id: 'local_nic_and_route',
        title: '本机网卡与代理路由隔离检查',
        ok: false,
        status: 'fail',
        code: blockedByTun ? 'NO_CAMPUS_NIC_META_TUN' : 'NO_CAMPUS_NIC',
        message: blockedByTun
          ? '未检测到可用的物理校园网卡，仅发现 Clash/Mihomo 等代理虚拟网卡。'
          : '未检测到可用的校园网网卡（所有候选网卡均未连接或属于虚拟适配器）。',
        suggestion: allowCampusVpn
          ? '请检查网线、Wi-Fi 或校园 VPN（如 aTrust/EasyConnect）是否已连接并获取到内网 IP。'
          : '请连接校园有线网或 Wi-Fi；若使用 aTrust / EasyConnect 等校园 VPN，请在高级设置中开启「允许校园 VPN 网卡」。',
        detail,
      },
    };
  }

  const cleanTarget = targetIp ? String(targetIp).trim() : '';
  const shouldCheckRoute =
    Boolean(cleanTarget) &&
    !ipInCidr(cleanTarget, '127.0.0.0/8') &&
    (typeof bestRouteFn === 'function' || (process.platform === 'win32' && selectedNic.ifIndex > 0));

  if (shouldCheckRoute) {
    const routeFn = typeof bestRouteFn === 'function' ? bestRouteFn : getBestRoute;
    try {
      const unpinned = routeFn(cleanTarget, 0);
      const pinned = selectedNic.ifIndex > 0 ? routeFn(cleanTarget, selectedNic.ifIndex) : unpinned;
      const unpinnedHijackedByMeta =
        ipInCidr(unpinned?.srcIp, '198.18.0.0/15') || ipInCidr(unpinned?.nextHop, '198.18.0.0/15');
      const pinnedBypassesMeta =
        pinned?.status === 0 &&
        !ipInCidr(pinned?.srcIp, '198.18.0.0/15') &&
        !ipInCidr(pinned?.nextHop, '198.18.0.0/15');
      detail.routeCheck = {
        unpinned,
        pinned,
        unpinnedHijackedByMeta,
        pinnedBypassesMeta,
      };
      if (unpinnedHijackedByMeta && !pinnedBypassesMeta) {
        return {
          selectedNic,
          nicReport,
          proxyState,
          stage: {
            stage: 1,
            id: 'local_nic_and_route',
            title: '本机网卡与代理路由隔离检查',
            ok: false,
            status: 'fail',
            code: 'ROUTE_HIJACKED_BY_TUN',
            message: `前往 ${cleanTarget} 的流量被代理 TUN 虚拟网卡 (198.18.0.0/15) 劫持，且固定物理网卡绕过失败。`,
            suggestion: '请在 Clash/Mihomo TUN 设置中添加校园网段 Bypass（10.0.0.0/8、172.16.0.0/12、192.168.0.0/16），或暂时关闭系统 TUN 模式后重试。',
            detail,
          },
        };
      }
    } catch (err) {
      detail.routeCheck = { error: err.message };
    }
  }

  const hasSoftWarn =
    Boolean(detail.routeCheck?.unpinnedHijackedByMeta) ||
    nicReport.diagnostics.hasMetaTun ||
    (proxyState?.warnings?.length ?? 0) > 0;

  return {
    selectedNic,
    nicReport,
    proxyState,
    stage: {
      stage: 1,
      id: 'local_nic_and_route',
      title: '本机网卡与代理路由隔离检查',
      ok: true,
      status: hasSoftWarn ? 'warn' : 'pass',
      code: hasSoftWarn ? 'ISOLATED_WITH_PROXY_PRESENT' : 'OK',
      message: hasSoftWarn
        ? `已锁定校园网卡 ${selectedNic.name} (${selectedNic.ipv4}) 并启用代理隔离绕过（检测到本机存在代理/TUN 环境）。`
        : `本机校园网卡 ${selectedNic.name} (${selectedNic.ipv4}) 正常，未检测到代理路由劫持。`,
      suggestion: hasSoftWarn
        ? 'CampusStream 已自动绕过系统代理与 Meta TUN；若仍不稳定，建议在代理软件中将校园内网段加入直连白名单。'
        : '',
      detail,
    },
  };
}

function diagnoseStage2Failure({
  tcpRes,
  targetIp,
  httpsPort,
  selectedNic,
  mdnsDiscovered,
  arpReachable,
}) {
  if (tcpRes.certMismatch) {
    return {
      code: 'CERT_MISMATCH',
      title: 'TLS 证书指纹不匹配',
      message: `已连接 ${targetIp}:${httpsPort}，但主机证书 SHA-256 指纹与记录不一致（对方可能重新生成了证书或连接到了另一台主机）。`,
      suggestion: '请在手机或控制端删除旧记录，重新扫描被控端二维码配对。',
    };
  }
  const errCode = String(tcpRes.errorCode || 'TIMEOUT');
  if (errCode === 'ECONNREFUSED') {
    return {
      code: 'HOST_SERVICE_NOT_LISTENING',
      title: '被控端共享服务未启动',
      message: `能够到达 ${targetIp}，但 TCP ${httpsPort} 端口拒绝连接（对方未开启 CampusStream 共享或端口配置不一致）。`,
      suggestion: '请确认被控端电脑已开启「开始共享」，且 HTTPS 端口设置一致。',
    };
  }
  if (mdnsDiscovered) {
    return {
      code: 'HOST_FIREWALL_BLOCKED',
      title: '疑似被控端防火墙拦截',
      message: `已收到 ${targetIp} 的局域网 mDNS 广播，但 TCP ${httpsPort} 握手超时（${errCode}），高度疑似被控端 Windows 防火墙拦截了入站连接。`,
      suggestion: '请在被控端桌面首页点击「一键修复防火墙」，或检查是否处于“公用网络”且拦截了入站规则。',
    };
  }
  const sameSubnet = Boolean(selectedNic?.subnet && ipInCidr(targetIp, selectedNic.subnet));
  if (sameSubnet && (arpReachable === false || errCode === 'TIMEOUT' || errCode === 'ETIMEDOUT')) {
    return {
      code: 'POSSIBLE_AP_ISOLATION',
      title: '疑似校园 Wi-Fi AP 隔离',
      message: `本机 (${selectedNic.ipv4}) 与目标 (${targetIp}) 处于同一网段 (${selectedNic.subnet})，但 TCP ${httpsPort} 超时不可达（${errCode}），疑似宿舍/教学楼 Wi-Fi 开启了无线终端 AP 隔离。`,
      suggestion: '建议两台设备改接寝室有线网口、使用同一自建路由器热点，或在被控端/控制端开启校园 VPN（aTrust / EasyConnect）。',
    };
  }
  return {
    code: 'HOST_UNREACHABLE_OR_OFFLINE',
    title: '目标主机不可达或已关机休眠',
    message: `无法连接 ${targetIp}:${httpsPort}（${errCode}），目标主机可能已关机/休眠、更换了 DHCP IP，或处于不同隔离网段。`,
    suggestion: '请确认被控端处于开机共享状态；若主机支持有线网卡远程开机，可点击「WoL 唤醒电脑」，或通过 mDNS 自动重新发现新 IP。',
  };
}

/**
 * Runs the 3-stage local campus connectivity diagnostic with ZERO external public-IP probes:
 * 1. Local campus NIC & Clash/Mihomo TUN route isolation check
 * 2. TCP/HTTPS + pinned TLS check (diagnosing firewall vs AP isolation vs host offline vs cert mismatch)
 * 3. UDP media echo/probe check (diagnosing UDP blocked -> WSS fallback)
 */
export async function runConnectivityCheck({
  targetIp = null,
  httpsPort = 48443,
  udpPort = 48444,
  expectedCertSha256 = null,
  localNic = null,
  allowLoopback = false,
  allowCampusVpn = false,
  allowCgnat = false,
  allowWan = false,
  timeoutMs = 1500,
  udpTimeoutMs = 500,
  udpProbeCount = 3,
  pinByIfIndex = true,
  mdnsDiscovered = false,
  arpReachable = null,
  adapters = undefined,
  adapterProvider = undefined,
  bestRouteFn = undefined,
  proxyStateFn = undefined,
  tcpProbeFn = undefined,
  udpProbeFn = undefined,
} = {}) {
  const cleanTarget = targetIp !== null && targetIp !== undefined ? String(targetIp).trim() : '';

  // Stage 1: Local NIC & Route isolation
  const { selectedNic, nicReport, proxyState, stage: stage1 } = makeStage1LocalNic({
    targetIp: cleanTarget,
    localNic,
    allowLoopback,
    allowCampusVpn,
    allowCgnat,
    allowWan,
    adapters,
    adapterProvider,
    bestRouteFn,
    proxyStateFn,
  });

  if (!stage1.ok) {
    const stage2 = {
      stage: 2,
      id: 'tcp_tls_reachability',
      title: 'TCP 控制通道与 TLS 指纹校验',
      ok: null,
      status: 'skipped',
      code: 'SKIPPED_STAGE1_FAILED',
      message: '由于本机网卡或路由检查未通过，已跳过远端 TCP/TLS 探测。',
      suggestion: stage1.suggestion,
      detail: null,
    };
    const stage3 = {
      stage: 3,
      id: 'udp_media_probe',
      title: 'UDP 媒体通道双向探测',
      ok: null,
      status: 'skipped',
      code: 'SKIPPED_STAGE1_FAILED',
      message: '由于本机网卡或路由检查未通过，已跳过 UDP 媒体探测。',
      suggestion: stage1.suggestion,
      detail: null,
    };
    return {
      ok: false,
      canConnect: false,
      recommendedTransport: 'none',
      targetIp: cleanTarget || null,
      httpsPort,
      udpPort,
      localNic: selectedNic,
      stages: [stage1, stage2, stage3],
      summaryCard: {
        code: stage1.code,
        severity: 'error',
        title: stage1.title,
        message: stage1.message,
        suggestion: stage1.suggestion,
      },
      diagnostics: {
        hasMetaTun: nicReport.diagnostics.hasMetaTun,
        proxyWarnings: proxyState?.warnings || [],
      },
    };
  }

  if (!cleanTarget) {
    const stage2 = {
      stage: 2,
      id: 'tcp_tls_reachability',
      title: 'TCP 控制通道与 TLS 指纹校验',
      ok: null,
      status: 'skipped',
      code: 'NO_TARGET_IP',
      message: '未指定目标主机 IP，仅完成本机网卡与代理环境检查。',
      suggestion: '请在连接页选择一台主机或输入目标 IP 后执行完整连通性自检。',
      detail: null,
    };
    const stage3 = {
      stage: 3,
      id: 'udp_media_probe',
      title: 'UDP 媒体通道双向探测',
      ok: null,
      status: 'skipped',
      code: 'NO_TARGET_IP',
      message: '未指定目标主机 IP，已跳过 UDP 探测。',
      suggestion: '',
      detail: null,
    };
    return {
      ok: true,
      canConnect: false,
      recommendedTransport: 'none',
      targetIp: null,
      httpsPort,
      udpPort,
      localNic: selectedNic,
      stages: [stage1, stage2, stage3],
      summaryCard: {
        code: stage1.code,
        severity: stage1.status === 'warn' ? 'warn' : 'ok',
        title: stage1.status === 'warn' ? '本机网卡可用（存在代理提示）' : '本机校园网环境正常',
        message: stage1.message,
        suggestion: stage1.suggestion,
      },
      diagnostics: {
        hasMetaTun: nicReport.diagnostics.hasMetaTun,
        proxyWarnings: proxyState?.warnings || [],
      },
    };
  }

  // Stage 2 & Stage 3 probes (local LAN / pinned NIC only)
  const runTcp = typeof tcpProbeFn === 'function' ? tcpProbeFn : defaultTcpTlsProbe;
  const runUdp = typeof udpProbeFn === 'function' ? udpProbeFn : defaultUdpProbe;

  const [tcpRes, udpRes] = await Promise.all([
    runTcp({
      targetIp: cleanTarget,
      port: Number(httpsPort),
      localNic: selectedNic,
      expectedCertSha256,
      timeoutMs,
      pinByIfIndex,
    }),
    runUdp({
      targetIp: cleanTarget,
      port: Number(udpPort),
      localNic: selectedNic,
      timeoutMs: udpTimeoutMs,
      count: udpProbeCount,
      pinByIfIndex,
    }),
  ]);

  let stage2;
  if (tcpRes.ok) {
    stage2 = {
      stage: 2,
      id: 'tcp_tls_reachability',
      title: 'TCP 控制通道与 TLS 指纹校验',
      ok: true,
      status: 'pass',
      code: 'OK',
      message: `控制通道 ${cleanTarget}:${httpsPort} TCP 与 TLS 验证通过（RTT ${tcpRes.rttMs} ms）。`,
      suggestion: '',
      detail: tcpRes,
    };
  } else {
    const diag2 = diagnoseStage2Failure({
      tcpRes,
      targetIp: cleanTarget,
      httpsPort,
      selectedNic,
      mdnsDiscovered,
      arpReachable,
    });
    stage2 = {
      stage: 2,
      id: 'tcp_tls_reachability',
      title: diag2.title,
      ok: false,
      status: 'fail',
      code: diag2.code,
      message: diag2.message,
      suggestion: diag2.suggestion,
      detail: tcpRes,
    };
  }

  let stage3;
  if (udpRes.ok) {
    const hasLoss = udpRes.lossPercent > 0;
    stage3 = {
      stage: 3,
      id: 'udp_media_probe',
      title: 'UDP 媒体通道双向探测',
      ok: true,
      status: hasLoss ? 'warn' : 'pass',
      code: hasLoss ? 'UDP_PARTIAL_LOSS' : 'OK',
      message: hasLoss
        ? `UDP ${udpPort} 可达但存在 ${udpRes.lossPercent}% 丢包（平均 RTT ${udpRes.avgRttMs} ms）。`
        : `UDP ${udpPort} 双向探测正常（0% 丢包，平均 RTT ${udpRes.avgRttMs} ms）。`,
      suggestion: hasLoss ? '建议靠近无线路由器、切换 5GHz Wi-Fi 或在画质设置中保持 FEC 防卡顿保护开启。' : '',
      detail: udpRes,
    };
  } else {
    const udpBlockedWithTcpOk = Boolean(tcpRes.ok);
    stage3 = {
      stage: 3,
      id: 'udp_media_probe',
      title: udpBlockedWithTcpOk ? '校园网阻断 UDP 媒体端口' : 'UDP 媒体通道不可达',
      ok: false,
      status: 'fail',
      code: udpBlockedWithTcpOk ? 'UDP_BLOCKED' : (udpRes.errorCode || 'UDP_UNREACHABLE'),
      message: udpBlockedWithTcpOk
        ? `TCP ${httpsPort} 正常，但 UDP ${udpPort} 双向探针 100% 丢包，当前校园网或防火墙可能拦截了 UDP 端口。`
        : `UDP ${udpPort} 双向探测全部超时（${udpRes.errorCode || 'UDP_TIMEOUT'}）。`,
      suggestion: udpBlockedWithTcpOk
        ? '已支持自动回退至「WSS 控制+媒体模式」（走 TCP TLS 48443，可稳定连接但延迟略高于 UDP）。'
        : '请先排查 TCP 连通性与被控端防火墙设置。',
      detail: udpRes,
    };
  }

  const canConnect = Boolean(stage1.ok && stage2.ok);
  const recommendedTransport = !canConnect ? 'none' : stage3.ok ? 'udp' : 'wss';
  const overallOk = Boolean(stage1.ok && stage2.ok && stage3.ok);

  let summaryCard;
  if (!stage2.ok) {
    summaryCard = {
      code: stage2.code,
      severity: 'error',
      title: stage2.title,
      message: stage2.message,
      suggestion: stage2.suggestion,
    };
  } else if (!stage3.ok) {
    summaryCard = {
      code: 'UDP_BLOCKED',
      severity: 'warn',
      title: 'UDP 受阻，建议切换 WSS 模式',
      message: stage3.message,
      suggestion: stage3.suggestion,
    };
  } else if (stage1.status === 'warn' || stage3.status === 'warn') {
    summaryCard = {
      code: stage3.status === 'warn' ? stage3.code : stage1.code,
      severity: 'warn',
      title: '校园网可正常直连（含优化建议）',
      message: stage3.status === 'warn' ? stage3.message : stage1.message,
      suggestion: stage3.status === 'warn' ? stage3.suggestion : stage1.suggestion,
    };
  } else {
    summaryCard = {
      code: 'OK',
      severity: 'ok',
      title: '校园网直连完全就绪（UDP + TLS）',
      message: `TCP/TLS ${httpsPort}（${tcpRes.rttMs} ms）与 UDP ${udpPort}（${udpRes.avgRttMs} ms，0% 丢包）均已畅通。`,
      suggestion: '',
    };
  }

  return {
    ok: overallOk,
    canConnect,
    recommendedTransport,
    targetIp: cleanTarget,
    httpsPort: Number(httpsPort),
    udpPort: Number(udpPort),
    localNic: selectedNic,
    stages: [stage1, stage2, stage3],
    summaryCard,
    diagnostics: {
      hasMetaTun: nicReport.diagnostics.hasMetaTun,
      proxyWarnings: proxyState?.warnings || [],
      tcpRttMs: tcpRes.rttMs,
      udpAvgRttMs: udpRes.avgRttMs,
      udpLossPercent: udpRes.lossPercent,
    },
  };
}
