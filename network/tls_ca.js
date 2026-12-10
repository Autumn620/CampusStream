import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import forge from 'node-forge';
import { ipInCidr } from './nic_classifier.js';

function randomPositiveSerialHex() {
  const bytes = crypto.randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) | 0x01;
  return bytes.toString('hex');
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function formatFingerprintColonUpper(pem) {
  return new crypto.X509Certificate(pem).fingerprint256;
}

export function getCertSha256(certPem) {
  const colonUpper = formatFingerprintColonUpper(certPem);
  const upper = colonUpper.replace(/:/g, '').toUpperCase();
  const lower = upper.toLowerCase();
  return { lower, upper, colonUpper };
}

export function parseCertSanIps(certPem) {
  const x509 = new crypto.X509Certificate(certPem);
  const san = x509.subjectAltName || '';
  const ips = new Set();
  for (const part of san.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('IP Address:')) {
      const ip = trimmed.slice('IP Address:'.length).trim();
      if (net.isIPv4(ip)) ips.add(ip);
    }
  }
  return Array.from(ips).sort();
}

export function parseCertSanDns(certPem) {
  const x509 = new crypto.X509Certificate(certPem);
  const san = x509.subjectAltName || '';
  const dns = new Set();
  for (const part of san.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('DNS:')) {
      const name = trimmed.slice('DNS:'.length).trim();
      if (name) dns.add(name);
    }
  }
  return Array.from(dns).sort();
}

const PRIVATE_LAN_IPV4_CIDRS = Object.freeze([
  { network: '10.0.0.0', mask: '255.0.0.0', uintNet: 0x0a000000, uintMask: 0xff000000 },
  { network: '172.16.0.0', mask: '255.240.0.0', uintNet: 0xac100000, uintMask: 0xfff00000 },
  { network: '192.168.0.0', mask: '255.255.0.0', uintNet: 0xc0a80000, uintMask: 0xffff0000 },
  { network: '127.0.0.0', mask: '255.0.0.0', uintNet: 0x7f000000, uintMask: 0xff000000 },
]);
const PRIVATE_LAN_DNS_NAMES = Object.freeze(['localhost', '.local']);

function encodeIpv4ConstraintBytes(ipStr, maskStr) {
  const ipParts = ipStr.split('.').map(Number);
  const maskParts = maskStr.split('.').map(Number);
  return String.fromCharCode(...ipParts, ...maskParts);
}

function ipv4BytesToUint32(bytesStr, offset = 0) {
  return (
    (((bytesStr.charCodeAt(offset) & 0xff) << 24) |
      ((bytesStr.charCodeAt(offset + 1) & 0xff) << 16) |
      ((bytesStr.charCodeAt(offset + 2) & 0xff) << 8) |
      (bytesStr.charCodeAt(offset + 3) & 0xff)) >>>
    0
  );
}

function buildPrivateNameConstraintsAsn1() {
  const asn1 = forge.asn1;
  const subtrees = [
    ...PRIVATE_LAN_IPV4_CIDRS.map((cidr) =>
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
        asn1.create(
          asn1.Class.CONTEXT_SPECIFIC,
          7,
          false,
          encodeIpv4ConstraintBytes(cidr.network, cidr.mask)
        ),
      ])
    ),
    ...PRIVATE_LAN_DNS_NAMES.map((dns) =>
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
        asn1.create(asn1.Class.CONTEXT_SPECIFIC, 2, false, dns),
      ])
    ),
  ];

  return asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
    asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, subtrees),
  ]);
}

function isIpv4SubtreeWithinPrivateCidrs(ipUint32, maskUint32) {
  if (maskUint32 === 0) return false;
  const inv = (~maskUint32) >>> 0;
  if (((inv + 1) & inv) !== 0) return false;
  const maskedNet = (ipUint32 & maskUint32) >>> 0;
  return PRIVATE_LAN_IPV4_CIDRS.some(
    (cidr) =>
      ((maskUint32 & cidr.uintMask) >>> 0) === cidr.uintMask &&
      ((maskedNet & cidr.uintMask) >>> 0) === cidr.uintNet
  );
}

function isPrivateDnsSubtree(rawValue) {
  if (typeof rawValue !== 'string') return false;
  const val = rawValue.trim().toLowerCase();
  if (!val) return false;
  if (val === 'localhost' || val === '.local') return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(val);
}

export function hasPrivateNameConstraints(caPem) {
  if (!caPem || typeof caPem !== 'string') return false;
  try {
    const x509 = new crypto.X509Certificate(caPem);
    if (!x509.ca) return false;

    const cert = forge.pki.certificateFromPem(caPem);
    const ncExt =
      cert.extensions?.find((ext) => ext.id === '2.5.29.30') ||
      cert.getExtension({ id: '2.5.29.30' });
    if (!ncExt || ncExt.critical !== true || ncExt.unsupportedSubtreeRange) {
      return false;
    }
    const permitted = ncExt.permittedSubtrees;
    if (!Array.isArray(permitted) || permitted.length === 0) {
      return false;
    }

    let ipCount = 0;
    let dnsCount = 0;
    for (const st of permitted) {
      if (!st || typeof st !== 'object') return false;
      if (st.type === 7) {
        if (typeof st.value !== 'string' || st.value.length !== 8) return false;
        const ipUint32 = ipv4BytesToUint32(st.value, 0);
        const maskUint32 = ipv4BytesToUint32(st.value, 4);
        if (!isIpv4SubtreeWithinPrivateCidrs(ipUint32, maskUint32)) {
          return false;
        }
        ipCount += 1;
      } else if (st.type === 2) {
        if (!isPrivateDnsSubtree(st.value)) {
          return false;
        }
        dnsCount += 1;
      } else {
        return false;
      }
    }

    return ipCount > 0 && dnsCount > 0;
  } catch {
    return false;
  }
}

export function getCaSummary(caPem, now = new Date()) {
  const x509 = new crypto.X509Certificate(caPem);
  const notBeforeDate = new Date(x509.validFrom);
  const notAfterDate = new Date(x509.validTo);
  const msRemaining = notAfterDate.getTime() - now.getTime();
  const daysRemaining = Math.max(0, Math.ceil(msRemaining / (24 * 60 * 60 * 1000)));
  return {
    sha256: getCertSha256(caPem).lower,
    notBefore: notBeforeDate.toISOString(),
    notAfter: notAfterDate.toISOString(),
    daysRemaining,
    hasPrivateNameConstraints: hasPrivateNameConstraints(caPem),
  };
}

export function generateRootCa({
  commonName = 'CampusStream Local Root CA',
  organization = 'CampusStream',
  validityDays = 365,
  includeNameConstraints = true,
  now = new Date(),
} = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = randomPositiveSerialHex();
  const notBefore = new Date(now.getTime() - 60 * 1000);
  const notAfter = addDays(now, validityDays);
  cert.validity.notBefore = notBefore;
  cert.validity.notAfter = notAfter;

  const attrs = [
    { name: 'commonName', value: commonName },
    { name: 'organizationName', value: organization },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  const extensions = [
    { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ];
  if (includeNameConstraints) {
    extensions.push({
      id: '2.5.29.30',
      name: 'nameConstraints',
      critical: true,
      value: buildPrivateNameConstraintsAsn1(),
    });
  }
  cert.setExtensions(extensions);

  const forgePrivKey = forge.pki.privateKeyFromPem(privateKey);
  cert.sign(forgePrivKey, forge.md.sha256.create());

  const caCertPem = forge.pki.certificateToPem(cert);
  const fp = getCertSha256(caCertPem);

  return {
    caKeyPem: privateKey,
    caCertPem,
    fingerprint256Lower: fp.lower,
    fingerprint256Upper: fp.upper,
    serialNumber: cert.serialNumber,
    notBefore: notBefore.toISOString(),
    notAfter: notAfter.toISOString(),
  };
}

export function generateLanLeafCert({
  caKeyPem,
  caCertPem,
  ips = [],
  dnsNames = ['localhost', 'campusstream.local'],
  commonName = 'CampusStream LAN Host',
  organization = 'CampusStream',
  validityDays = 90,
  includeLoopback = true,
  allowDisallowedIps = false,
  now = new Date(),
} = {}) {
  if (!caKeyPem || !caCertPem) {
    throw new Error('caKeyPem and caCertPem are required');
  }

  const ipSet = new Set();
  for (const ip of ips) {
    if (!net.isIPv4(ip)) {
      throw new Error(`Invalid IPv4 SAN entry: ${ip}`);
    }
    if (!allowDisallowedIps && (ipInCidr(ip, '198.18.0.0/15') || ipInCidr(ip, '169.254.0.0/16'))) {
      const err = new Error(`Disallowed TUN/APIPA IP in SAN: ${ip}`);
      err.code = 'ERR_DISALLOWED_SAN_IP';
      throw err;
    }
    ipSet.add(ip);
  }
  if (includeLoopback) {
    ipSet.add('127.0.0.1');
  }
  const sanIps = Array.from(ipSet).sort();
  if (sanIps.length === 0) {
    throw new Error('At least one IPv4 SAN entry is required');
  }

  const sanDns = Array.from(
    new Set(
      (dnsNames || [])
        .filter((d) => typeof d === 'string' && d.trim().length > 0)
        .map((d) => d.trim())
    )
  ).sort();

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const caCert = forge.pki.certificateFromPem(caCertPem);
  const caPrivKey = forge.pki.privateKeyFromPem(caKeyPem);

  const leaf = forge.pki.createCertificate();
  leaf.publicKey = forge.pki.publicKeyFromPem(publicKey);
  leaf.serialNumber = randomPositiveSerialHex();
  const notBefore = new Date(now.getTime() - 60 * 1000);
  const notAfter = addDays(now, validityDays);
  leaf.validity.notBefore = notBefore;
  leaf.validity.notAfter = notAfter;

  leaf.setSubject([
    { name: 'commonName', value: commonName },
    { name: 'organizationName', value: organization },
  ]);
  leaf.setIssuer(caCert.subject.attributes);

  const altNames = [
    ...sanIps.map((ip) => ({ type: 7, ip })),
    ...sanDns.map((value) => ({ type: 2, value })),
  ];

  // CRITICAL: Pass exact CA SubjectKeyIdentifier raw bytes so Node/OpenSSL
  // X509Certificate.checkIssued() and TLS chains validate cleanly.
  const caSkiBytes = caCert.generateSubjectKeyIdentifier().getBytes();

  leaf.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: caSkiBytes },
  ]);

  leaf.sign(caPrivKey, forge.md.sha256.create());

  const certPem = forge.pki.certificateToPem(leaf);
  const fp = getCertSha256(certPem);

  return {
    keyPem: privateKey,
    certPem,
    caCertPem,
    sanIps,
    sanDns,
    certSha256: fp.lower,
    certSha256Upper: fp.upper,
    notBefore: notBefore.toISOString(),
    notAfter: notAfter.toISOString(),
  };
}

function isCertRemainingValid(certPem, renewBeforeDays, now) {
  try {
    const x509 = new crypto.X509Certificate(certPem);
    const validTo = new Date(x509.validTo);
    const threshold = addDays(now, renewBeforeDays);
    return validTo.getTime() > threshold.getTime();
  } catch {
    return false;
  }
}

export function ensureLanCerts(
  ips,
  outDir,
  {
    dnsNames = ['localhost', 'campusstream.local'],
    commonName = 'CampusStream LAN Host',
    caCommonName = 'CampusStream Local Root CA',
    organization = 'CampusStream',
    caValidityDays = 365,
    leafValidityDays = 90,
    caRenewBeforeDays = 30,
    leafRenewBeforeDays = 14,
    includeLoopback = true,
    allowDisallowedIps = false,
    forceRegenerateCa = false,
    now = new Date(),
  } = {}
) {
  fs.mkdirSync(outDir, { recursive: true });

  const paths = {
    caKey: path.join(outDir, 'ca-key.pem'),
    caCert: path.join(outDir, 'ca-cert.pem'),
    caCrt: path.join(outDir, 'campusstream-root-ca.crt'),
    leafKey: path.join(outDir, 'leaf-key.pem'),
    leafCert: path.join(outDir, 'leaf-cert.pem'),
    metadata: path.join(outDir, 'metadata.json'),
  };

  let caKeyPem = null;
  let caCertPem = null;
  let caRegenerated = false;
  let caReplaced = false;
  let caReplaceReason = null;
  const hadExistingCaFiles = fs.existsSync(paths.caKey) || fs.existsSync(paths.caCert);

  if (!forceRegenerateCa && fs.existsSync(paths.caKey) && fs.existsSync(paths.caCert)) {
    try {
      const existingCaKey = fs.readFileSync(paths.caKey, 'utf8');
      const existingCaCert = fs.readFileSync(paths.caCert, 'utf8');
      const x509Ca = new crypto.X509Certificate(existingCaCert);
      if (x509Ca.ca && isCertRemainingValid(existingCaCert, caRenewBeforeDays, now)) {
        caKeyPem = existingCaKey;
        caCertPem = existingCaCert;
      }
    } catch {
      caKeyPem = null;
      caCertPem = null;
    }
  }

  if (!caKeyPem || !caCertPem) {
    const ca = generateRootCa({
      commonName: caCommonName,
      organization,
      validityDays: caValidityDays,
      now,
    });
    caKeyPem = ca.caKeyPem;
    caCertPem = ca.caCertPem;
    fs.writeFileSync(paths.caKey, caKeyPem, 'utf8');
    fs.writeFileSync(paths.caCert, caCertPem, 'utf8');
    fs.writeFileSync(paths.caCrt, caCertPem, 'utf8');
    caRegenerated = true;
    if (hadExistingCaFiles) {
      caReplaced = true;
      caReplaceReason = forceRegenerateCa ? 'FORCED_ROTATION' : 'EXPIRED_OR_INVALID';
    }
  } else if (!fs.existsSync(paths.caCrt)) {
    fs.writeFileSync(paths.caCrt, caCertPem, 'utf8');
  }

  const desiredIpSet = new Set();
  for (const ip of ips || []) {
    if (!net.isIPv4(ip)) {
      throw new Error(`Invalid IPv4 SAN entry: ${ip}`);
    }
    if (!allowDisallowedIps && (ipInCidr(ip, '198.18.0.0/15') || ipInCidr(ip, '169.254.0.0/16'))) {
      const err = new Error(`Disallowed TUN/APIPA IP in SAN: ${ip}`);
      err.code = 'ERR_DISALLOWED_SAN_IP';
      throw err;
    }
    desiredIpSet.add(ip);
  }
  if (includeLoopback) desiredIpSet.add('127.0.0.1');
  const desiredIps = Array.from(desiredIpSet).sort();
  const desiredDns = Array.from(
    new Set(
      (dnsNames || [])
        .filter((d) => typeof d === 'string' && d.trim().length > 0)
        .map((d) => d.trim())
    )
  ).sort();

  let keyPem = null;
  let certPem = null;
  let leafRegenerated = false;

  if (!caRegenerated && fs.existsSync(paths.leafKey) && fs.existsSync(paths.leafCert)) {
    try {
      const existingLeafKey = fs.readFileSync(paths.leafKey, 'utf8');
      const existingLeafCert = fs.readFileSync(paths.leafCert, 'utf8');
      const x509Ca = new crypto.X509Certificate(caCertPem);
      const x509Leaf = new crypto.X509Certificate(existingLeafCert);
      const existingIps = parseCertSanIps(existingLeafCert);
      const existingDns = parseCertSanDns(existingLeafCert);
      const ipsMatch =
        existingIps.length === desiredIps.length &&
        existingIps.every((ip, idx) => ip === desiredIps[idx]);
      const dnsMatch =
        existingDns.length === desiredDns.length &&
        existingDns.every((d, idx) => d === desiredDns[idx]);

      if (
        ipsMatch &&
        dnsMatch &&
        x509Leaf.checkIssued(x509Ca) &&
        x509Leaf.verify(x509Ca.publicKey) &&
        isCertRemainingValid(existingLeafCert, leafRenewBeforeDays, now)
      ) {
        keyPem = existingLeafKey;
        certPem = existingLeafCert;
      }
    } catch {
      keyPem = null;
      certPem = null;
    }
  }

  if (!keyPem || !certPem) {
    const leaf = generateLanLeafCert({
      caKeyPem,
      caCertPem,
      ips: desiredIps,
      dnsNames: desiredDns,
      commonName,
      organization,
      validityDays: leafValidityDays,
      includeLoopback,
      allowDisallowedIps,
      now,
    });
    keyPem = leaf.keyPem;
    certPem = leaf.certPem;
    fs.writeFileSync(paths.leafKey, keyPem, 'utf8');
    fs.writeFileSync(paths.leafCert, certPem, 'utf8');
    leafRegenerated = true;
  }

  const fp = getCertSha256(certPem);
  const sanIps = parseCertSanIps(certPem);
  const sanDns = parseCertSanDns(certPem);
  const metadata = {
    updatedAt: now.toISOString(),
    sanIps,
    sanDns,
    certSha256: fp.lower,
    caSha256: getCertSha256(caCertPem).lower,
  };
  fs.writeFileSync(paths.metadata, JSON.stringify(metadata, null, 2), 'utf8');

  return {
    outDir,
    caKeyPem,
    caCertPem,
    keyPem,
    certPem,
    certSha256: fp.lower,
    certSha256Upper: fp.upper,
    sanIps,
    sanDns: metadata.sanDns,
    caRegenerated,
    caReplaced,
    caReplaceReason,
    leafRegenerated,
    hasPrivateNameConstraints: hasPrivateNameConstraints(caCertPem),
    paths,
  };
}

export function rotateCa(ips, outDir, options = {}) {
  return ensureLanCerts(ips, outDir, {
    ...options,
    forceRegenerateCa: true,
  });
}

export function getRootCaDownloadPayload(
  caCertPem,
  { format = 'pem', filename = 'campusstream-root-ca.crt' } = {}
) {
  const x509 = new crypto.X509Certificate(caCertPem);
  const body = format === 'der' ? Buffer.from(x509.raw) : Buffer.from(caCertPem, 'utf8');
  return {
    body,
    contentType: 'application/x-x509-ca-cert',
    contentDisposition: `attachment; filename="${filename}"`,
    sha256: getCertSha256(caCertPem).lower,
    filename,
  };
}

export function createRootCaDownloadHandler(getCaPemFn, options = {}) {
  return (req, res) => {
    try {
      const caPem = typeof getCaPemFn === 'function' ? getCaPemFn(req) : getCaPemFn;
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const format = reqUrl.searchParams.get('format') === 'der' ? 'der' : (options.format || 'pem');
      const payload = getRootCaDownloadPayload(caPem, { ...options, format });
      res.writeHead(200, {
        'Content-Type': payload.contentType,
        'Content-Disposition': payload.contentDisposition,
        'Content-Length': String(payload.body.length),
        'Cache-Control': 'no-store',
      });
      res.end(payload.body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  };
}

export function getCaTrustInstructions({ downloadUrl = '/ca.crt', sha256 = '' } = {}) {
  const fpNote = sha256 ? ` (SHA-256: ${sha256})` : '';
  const appNote =
    'Optional for native Windows/Android app users: native apps pin the host TLS certificate SHA-256 directly and do NOT require installing this Root CA.';
  const scopeNote =
    'For browser/PWA users only: this Root CA is valid for 365 days and strictly LAN-scoped via RFC 5280 nameConstraints (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 127.0.0.0/8, localhost, .local).';
  return {
    downloadUrl,
    sha256,
    optionalForNativeApps: true,
    scope: 'private-lan-365d',
    summary: `${appNote} ${scopeNote}`,
    windows: [
      `${appNote} ${scopeNote}`,
      `Download the Root CA certificate from ${downloadUrl}${fpNote}.`,
      'Run in elevated PowerShell/CMD: certutil -addstore -f Root campusstream-root-ca.crt',
      'Alternatively double-click campusstream-root-ca.crt -> Install Certificate -> Local Machine -> Trusted Root Certification Authorities.',
    ],
    android: [
      `${appNote} ${scopeNote}`,
      `Open Chrome on Android and download ${downloadUrl}${fpNote}.`,
      'Open Settings -> Security & privacy -> More security settings -> Encryption & credentials -> Install a certificate -> CA certificate.',
      'Select the downloaded campusstream-root-ca.crt file and confirm trust.',
    ],
    ios: [
      `${appNote} ${scopeNote}`,
      `Open Safari on iPhone/iPad and download ${downloadUrl}${fpNote}, then tap Allow to download the profile.`,
      'Open Settings -> General -> VPN & Device Management -> Install the CampusStream Local Root CA profile.',
      'Open Settings -> General -> About -> Certificate Trust Settings and toggle ON full trust for CampusStream Local Root CA.',
    ],
    harmonyos: [
      `${appNote} ${scopeNote}`,
      `在 HarmonyOS 5/6 平板「华为浏览器」点击一键下载 ${downloadUrl}${fpNote}（安装用户 CA 证书前须先设置平板锁屏密码/PIN，否则系统无法导入）。`,
      '打开平板「设置 -> 安全与隐私 -> 更多安全设置 -> 加密和凭据 -> 安装证书 -> CA 证书」，如弹出风险提示请点击「仍然安装」，选中刚下载的 campusstream-root-ca.crt 并确认信任。',
      '安装完成后彻底重启华为浏览器，再打开 https://<主机IP>:<端口>/harmony/（确认地址栏安全锁正常，并可添加到桌面以全屏 PWA 运行）。',
    ],
  };
}
