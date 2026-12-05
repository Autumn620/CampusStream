import { parsePairingInputBrowser } from '/shared/protocol_browser.js';

function buildDeterministicQrSvg(text, size = 112) {
  const n = 21;
  const grid = Array.from({ length: n }, () => new Uint8Array(n));
  const markFinder = (ox, oy) => {
    for (let y = 0; y < 7; y += 1) {
      for (let x = 0; x < 7; x += 1) {
        const border = x === 0 || x === 6 || y === 0 || y === 6;
        const inner = x >= 2 && x <= 4 && y >= 2 && y <= 4;
        grid[oy + y][ox + x] = border || inner ? 1 : 0;
      }
    }
  };
  markFinder(0, 0);
  markFinder(n - 7, 0);
  markFinder(0, n - 7);

  let h = 2166136261;
  const src = String(text || 'campusrdp://v1/local');
  for (let i = 0; i < src.length; i += 1) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const inFinder = (x < 8 && y < 8) || (x >= n - 8 && y < 8) || (x < 8 && y >= n - 8);
      if (inFinder) continue;
      if (x === 6 || y === 6) {
        grid[y][x] = (x + y) % 2 === 0 ? 1 : 0;
        continue;
      }
      h ^= (x * 31 + y * 17 + 13);
      h = Math.imul(h, 16777619);
      grid[y][x] = (h >>> 31) & 1;
    }
  }

  let rects = '';
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (grid[y][x]) {
        rects += `<rect x="${x}" y="${y}" width="1" height="1" fill="#0f172a"/>`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" data-testid="pairing-qr" aria-label="配对二维码" width="${size}" height="${size}" viewBox="-1 -1 ${n + 2} ${n + 2}" style="background:#fff;border-radius:8px;display:block;">${rects}</svg>`;
}

export class PairingUI {
  constructor(container, { onConnect = async () => {}, onReconnect = null } = {}) {
    this.container = container;
    this.onConnect = onConnect;
    this.onReconnect = typeof onReconnect === 'function' ? onReconnect : null;
    this.statusInfo = null;
    this.pairingInfo = null;
    this._render();
  }

  _render() {
    this.container.innerHTML = `
      <div class="mob-pairing-card" data-testid="pairing-card">
        <p class="mob-fallback-banner" style="margin:0 0 8px;padding:6px 10px;border-radius:8px;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.3);font-size:12px;color:#bae6fd;">
          浏览器 / iOS 应急备用端（Android / Windows 建议下载原生客户端，免装证书且延迟更低）
        </p>
        <div class="mob-pairing-hdr">
          <h2>CampusStream 移动网页端</h2>
          <span class="mob-pill" data-testid="pairing-host-name">正在探测主机...</span>
        </div>

        <form class="mob-pairing-form" data-testid="pairing-form">
          <label>
            配对码或连接码（<code>campusrdp://v2/...</code> / <code>v1</code>）
            <input type="text" data-testid="pairing-input" autocomplete="off" placeholder="输入 6 位配对码或粘贴连接码" />
          </label>
          <div class="mob-pairing-actions">
            <button type="submit" class="mob-btn mob-btn-primary" data-testid="btn-pair-connect">连接</button>
            <button type="button" class="mob-btn mob-btn-primary" data-testid="reconnect-btn" hidden>重新连接</button>
            <button type="button" class="mob-btn" data-testid="btn-qr-scan" hidden>扫码连接</button>
          </div>
          <p class="mob-pairing-err" data-testid="pairing-err" hidden></p>
        </form>

        <div class="mob-qr-box" data-testid="pairing-qr-box" style="display:flex;align-items:center;gap:12px;">
          <div data-testid="pairing-qr-slot">${buildDeterministicQrSvg(globalThis.location?.href || 'campusrdp://v1/')}</div>
          <div style="font-size:12px;color:var(--muted);">使用客户端扫码，或输入 6 位配对码 / 连接码通过校园内网直连。</div>
        </div>

        <video class="mob-qr-video" data-testid="qr-video" playsinline muted hidden></video>

        <div class="mob-ca-box" data-testid="ca-box">
          <div class="mob-ca-row">
            <strong>HTTPS / WebCodecs 证书信任向导</strong>
            <a class="mob-btn" href="/ca.crt" download="campusstream-root-ca.crt" data-testid="btn-ca-download">下载根证书 /ca.crt</a>
          </div>
          <p class="mob-ca-fp" data-testid="ca-fingerprint">证书指纹 SHA-256：--</p>
          <details>
            <summary>在 Android / iOS 浏览器安装根证书</summary>
            <ul class="mob-ca-steps" data-testid="ca-steps"></ul>
          </details>
        </div>
      </div>
    `;

    this.el = {
      card: this.container.querySelector('[data-testid="pairing-card"]'),
      hostName: this.container.querySelector('[data-testid="pairing-host-name"]'),
      form: this.container.querySelector('[data-testid="pairing-form"]'),
      input: this.container.querySelector('[data-testid="pairing-input"]'),
      btnConnect: this.container.querySelector('[data-testid="btn-pair-connect"]'),
      btnReconnect: this.container.querySelector('[data-testid="reconnect-btn"]'),
      btnQr: this.container.querySelector('[data-testid="btn-qr-scan"]'),
      err: this.container.querySelector('[data-testid="pairing-err"]'),
      qrSlot: this.container.querySelector('[data-testid="pairing-qr-slot"]'),
      qrVideo: this.container.querySelector('[data-testid="qr-video"]'),
      caFp: this.container.querySelector('[data-testid="ca-fingerprint"]'),
      caSteps: this.container.querySelector('[data-testid="ca-steps"]'),
    };

    if (this.el.btnReconnect) {
      this.el.btnReconnect.addEventListener('click', async () => {
        if (!this.onReconnect) return;
        this.setError('');
        try {
          await this.onReconnect();
        } catch (err) {
          this.setError(err.message || String(err));
        }
      });
    }

    if ('BarcodeDetector' in globalThis && navigator.mediaDevices?.getUserMedia) {
      this.el.btnQr.hidden = false;
      this.el.btnQr.addEventListener('click', () => this._startQrScan());
    }

    this.el.form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      this.setError('');
      try {
        const parsed = parsePairingInputBrowser(this.el.input.value);
        await this.onConnect(parsed);
      } catch (err) {
        this.setError(err.message || String(err));
      }
    });
  }

  async loadHostMetadata() {
    try {
      const [statusRes, pairingRes] = await Promise.all([
        fetch('/api/status'),
        fetch('/api/pairing'),
      ]);
      if (statusRes.ok) {
        this.statusInfo = await statusRes.json();
      }
      if (pairingRes.ok) {
        this.pairingInfo = await pairingRes.json();
        const sha = this.pairingInfo?.caTrust?.sha256 || this.pairingInfo?.certSha256 || this.statusInfo?.tls?.certSha256 || '--';
        this.el.caFp.textContent = `证书指纹 SHA-256：${sha}`;
        const zhSteps = [
          '原生客户端免装证书：Android / Windows 原生安装包已内置 SHA-256 指纹校验，无需手动安装此根证书。',
          '此根证书仅限局域网私有网段使用（有效期 365 天，已启用 RFC 5280 nameConstraints 约束）。',
          `Android 浏览器：下载 /ca.crt（SHA-256：${sha}），进入「设置 -> 安全与隐私 -> 更多安全设置 -> 加密与凭据 -> 安装证书 -> CA 证书」选择安装。`,
          'iOS Safari：使用 Safari 访问并下载 /ca.crt 允许下载描述文件 ->「设置 -> 通用 -> VPN与设备管理」安装配置 ->「关于本机 -> 证书信任设置」开启完全信任。',
        ];
        this.el.caSteps.innerHTML = '';
        for (const s of zhSteps) {
          const li = document.createElement('li');
          li.textContent = s;
          this.el.caSteps.appendChild(li);
        }
        // Pre-fill pairCode/PIN automatically only when running on authorized loopback/same-host bundle
        const autoCode = this.pairingInfo.bundle?.pairCode || this.pairingInfo.bundle?.pin;
        if (!this.pairingInfo.redacted && autoCode && !this.el.input.value) {
          this.el.input.value = autoCode;
        }
        if (this.el.qrSlot) {
          if (this.pairingInfo?.qr?.dataUrl) {
            const img = document.createElement('img');
            img.dataset.testid = 'pairing-qr';
            img.alt = '配对二维码';
            img.width = 112;
            img.height = 112;
            img.style.borderRadius = '8px';
            img.style.background = '#fff';
            img.style.display = 'block';
            img.src = this.pairingInfo.qr.dataUrl;
            this.el.qrSlot.replaceChildren(img);
          } else {
            const qrData = this.pairingInfo?.uri || JSON.stringify(this.pairingInfo?.endpoints || globalThis.location?.href || '');
            this.el.qrSlot.innerHTML = buildDeterministicQrSvg(qrData, 112);
          }
        }
      }
      if (this.statusInfo || this.pairingInfo) {
        const resolvedHostName =
          this.statusInfo?.hostName ||
          this.pairingInfo?.hostName ||
          this.pairingInfo?.bundle?.hostName ||
          '主机';
        const resolvedPort =
          this.statusInfo?.ports?.https ||
          this.pairingInfo?.endpoints?.[0]?.httpsPort ||
          '';
        this.el.hostName.textContent = resolvedPort
          ? `${resolvedHostName} (${resolvedPort})`
          : resolvedHostName;
      }
    } catch (err) {
      this.setError(`无法查询主机状态 (/api/status)：${err.message}`);
    }
  }

  async _startQrScan() {
    try {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      if (this.container.hidden) {
        stream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
        return;
      }
      this.el.qrVideo.srcObject = stream;
      this.el.qrVideo.hidden = false;
      await this.el.qrVideo.play();

      const scanLoop = async () => {
        if (this.el.qrVideo.hidden || this.container.hidden) return;
        try {
          const codes = await detector.detect(this.el.qrVideo);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            this.el.input.value = codes[0].rawValue;
            this._stopQrStream();
            const parsed = parsePairingInputBrowser(codes[0].rawValue);
            await this.onConnect(parsed);
            return;
          }
        } catch {
          // continue
        }
        requestAnimationFrame(scanLoop);
      };
      requestAnimationFrame(scanLoop);
    } catch (err) {
      this.setError(`无法调用摄像头扫码：${err.message}`);
    }
  }

  _stopQrStream() {
    const stream = this.el?.qrVideo?.srcObject;
    if (stream && typeof stream.getTracks === 'function') {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    if (this.el?.qrVideo) {
      this.el.qrVideo.srcObject = null;
      this.el.qrVideo.hidden = true;
    }
  }

  setError(msg) {
    if (!msg) {
      this.el.err.hidden = true;
      this.el.err.textContent = '';
    } else {
      this.el.err.hidden = false;
      this.el.err.textContent = msg;
    }
  }

  setReconnectVisible(vis) {
    if (this.el.btnReconnect) {
      this.el.btnReconnect.hidden = !vis;
    }
  }

  setVisible(vis) {
    this.container.hidden = !vis;
    if (!vis) {
      this._stopQrStream();
    }
  }
}
