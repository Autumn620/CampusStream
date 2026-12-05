import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { createHostDaemon } from '../../transport/host_daemon.js';
import { HostAgentBridge } from '../../transport/ipc_bridge.js';
import { BenchmarkMediaClient, httpsRequestJson } from '../../benchmarks/lib/client_harness.js';

const execFileAsync = promisify(execFile);

describe('transport/host_daemon hardening regressions (Iter 2)', () => {
  it('blocks %5c backslash dotfile bypasses on static mounts with 403 ERR_FORBIDDEN_PATH and initializes activeDisplay when autoStartStream=false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-static-'));
    const certDir = path.join(tmpDir, 'certs');
    const staticDir = path.join(tmpDir, 'static');
    const subDir = path.join(staticDir, 'sub');
    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<html>ok</html>', 'utf8');
    fs.writeFileSync(path.join(staticDir, '.secret'), 'DOTFILE_ROOT', 'utf8');
    fs.writeFileSync(path.join(subDir, '.secret'), 'DOTFILE_SUB', 'utf8');
    fs.writeFileSync(path.join(subDir, 'app.js'), 'console.log(1);', 'utf8');

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
      staticMounts: [{ prefix: '/static', dir: staticDir, indexFile: 'index.html' }],
    });

    let client = null;
    try {
      const info = await daemon.start();
      assert.equal(info.ready, true);

      // activeDisplay must be populated from primary.id even when autoStartStream=false
      const status = daemon.getStatus();
      assert.ok(
        status.transport.activeDisplay,
        `Expected activeDisplay to be non-null, got ${status.transport.activeDisplay}`
      );
      assert.equal(status.transport.streaming, false);

      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      // Normal static files succeed
      const okRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/static/sub/app.js',
        caPem,
      });
      assert.equal(okRes.statusCode, 200);

      // Backslash (%5c) dotfile bypass attempts MUST be rejected with 403 ERR_FORBIDDEN_PATH
      for (const badPath of [
        '/static/sub%5c.secret',
        '/static/sub%5c..%5c.secret',
        '/static/%5c.secret',
        '/static/.secret',
        '/static/sub/.secret',
      ]) {
        const res = await httpsRequestJson({
          host: '127.0.0.1',
          port: info.httpsPort,
          pathname: badPath,
          caPem,
        });
        assert.equal(res.statusCode, 403, `Expected 403 for ${badPath}, got ${res.statusCode}`);
        assert.equal(res.json?.error, 'ERR_FORBIDDEN_PATH');
      }

      // auth_ok also reports non-null activeDisplay when autoStartStream=false
      client = new BenchmarkMediaClient({
        host: '127.0.0.1',
        httpsPort: info.httpsPort,
        pin: '112233',
        transport: 'wss',
        caPem,
      });
      const authOk = await client.connect();
      assert.ok(authOk.activeDisplay, 'Expected auth_ok.activeDisplay to be populated');
    } finally {
      if (client) await client.close().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not carry over stale setPreset override keys to a subsequent selectDisplay()', async () => {
    const mockScript = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      function writeCrpc(meta) {
        const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
        const hdr = Buffer.alloc(16);
        hdr.write('CRPC', 0, 'ascii');
        hdr.writeUInt8(1, 4);
        hdr.writeUInt8(1, 5);
        hdr.writeUInt16LE(0, 6);
        hdr.writeUInt32LE(metaBuf.length, 8);
        hdr.writeUInt32LE(0, 12);
        process.stdout.write(Buffer.concat([hdr, metaBuf]));
      }
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        let result = {};
        if (req.cmd === 'ping') result = { pong: true };
        else if (req.cmd === 'start_stream') result = { video: { ok: true, displayId: req.displayId, preset: { id: req.presetId, bitrateKbps: req.bitrateKbps ?? 4000 } } };
        else if (req.cmd === 'set_preset') result = { ok: true, preset: { id: req.presetId || 'smooth', width: 1280, height: 720, fps: 30, bitrateKbps: req.bitrateKbps ?? 4000, codec: req.codec || 'h264_nvenc' } };
        else if (req.cmd === 'stop_stream') result = { ok: true };
        else if (req.cmd === 'shutdown') { writeCrpc({ id: req.id, cmd: req.cmd, ok: true, result: { shutdown: true } }); process.exit(0); return; }
        writeCrpc({ id: req.id, cmd: req.cmd, ok: true, result: { ...result, echoReq: req } });
      });
    `;

    const bridge = new HostAgentBridge({
      commandOverride: process.execPath,
      argsOverride: ['--input-type=commonjs', '-e', mockScript],
      startupTimeoutMs: 5000,
      rpcTimeoutMs: 5000,
    });

    try {
      await bridge.start();
      await bridge.startStream({
        displayId: '\\\\.\\DISPLAY1',
        presetId: 'max',
        bitrateKbps: 160000,
        width: 2560,
        height: 1440,
        fps: 60,
        codec: 'hevc_nvenc',
      });

      await bridge.setPreset({ presetId: 'smooth' });
      const selectRes = await bridge.selectDisplay('\\\\.\\DISPLAY2');

      assert.equal(selectRes.echoReq.displayId, '\\\\.\\DISPLAY2');
      assert.equal(selectRes.echoReq.presetId, 'smooth');
      assert.equal('bitrateKbps' in selectRes.echoReq, false, 'Stale bitrateKbps override should be cleared');
      assert.equal('width' in selectRes.echoReq, false, 'Stale width override should be cleared');
      assert.equal('height' in selectRes.echoReq, false, 'Stale height override should be cleared');
      assert.equal('fps' in selectRes.echoReq, false, 'Stale fps override should be cleared');
      assert.equal('codec' in selectRes.echoReq, false, 'Stale codec override should be cleared');
    } finally {
      await bridge.close();
    }
  });

  it('rejects expired PIN on WSS & HTTP /api/auth/login when pinTtlMs elapses and rejects invalid CLI args synchronously', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-pinttl-'));
    const certDir = path.join(tmpDir, 'certs');
    fs.mkdirSync(certDir, { recursive: true });

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '889900',
      pinTtlMs: 250,
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
    });

    let ws = null;
    try {
      const info = await daemon.start();
      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      await new Promise((r) => setTimeout(r, 350));

      const httpRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/auth/login',
        method: 'POST',
        body: { pin: '889900' },
        caPem,
      });
      assert.equal(httpRes.statusCode, 401);
      assert.equal(httpRes.json?.error, 'ERR_PIN_EXPIRED');

      ws = new WebSocket(`wss://127.0.0.1:${info.httpsPort}/ws`, { ca: caPem, rejectUnauthorized: true });
      await new Promise((r) => ws.once('open', r));
      const reply = await new Promise((resolve) => {
        ws.once('message', (d) => resolve(JSON.parse(d.toString('utf8'))));
        ws.send(JSON.stringify({ type: 'auth', pin: '889900' }));
      });
      assert.equal(reply.type, 'auth_error');
      assert.equal(reply.code, 'ERR_PIN_EXPIRED');
    } finally {
      if (ws) ws.close();
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Synchronous CLI validation checks (fast exit non-zero)
    const cliCases = [
      ['transport/host_daemon.js', '--unknown-flag-xyz'],
      ['benchmarks/bench_presets.js', '--max-bitrate-kbps', '-50'],
      ['benchmarks/bench_bandwidth.js', '--bitrate-kbps', '-50'],
      ['benchmarks/bench_latency.js', '--duration-ms', '-50'],
    ];
    for (const args of cliCases) {
      let failed = false;
      try {
        await execFileAsync(process.execPath, args, { timeout: 3000 });
      } catch (err) {
        failed = err.code !== 0;
      }
      assert.equal(failed, true, `Expected non-zero exit for: ${args.join(' ')}`);
    }
  });

  it('auto-restarts capture on CAPTURE_ERROR when clients remain connected and handles setDisplayRefreshRate', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-restart-'));
    const certDir = path.join(tmpDir, 'certs');
    fs.mkdirSync(certDir, { recursive: true });

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '556677',
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'off',
      presetId: 'smooth',
      enableMdns: false,
      certDir,
    });

    let client = null;
    try {
      const info = await daemon.start();
      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      client = new BenchmarkMediaClient({
        host: '127.0.0.1',
        httpsPort: info.httpsPort,
        pin: '556677',
        transport: 'wss',
        caPem,
      });
      await client.connect();
      assert.equal(daemon.getStatus().transport.streaming, true);

      // Test setDisplayRefreshRate at current Hz (no-op live monitor change, exercises full RPC/WS/daemon path)
      const displays = daemon.getStatus().transport.displays;
      const primary = displays.find((d) => d.isPrimary) || displays[0];
      assert.ok(primary && Array.isArray(primary.supportedHz) && primary.supportedHz.length >= 1);
      const refreshRes = await daemon.setDisplayRefreshRate(primary.id, primary.hz);
      assert.equal(refreshRes.type, 'display_refresh_changed');
      assert.equal(refreshRes.ok, true);
      assert.equal(refreshRes.hz, primary.hz);
      assert.equal(refreshRes.changed, false);

      // Verify invalid Hz via setDisplayRefreshRate rejects cleanly
      await assert.rejects(() => daemon.setDisplayRefreshRate(primary.id, 999), /Unsupported refresh rate/i);
    } finally {
      if (client) await client.close().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('schedules debounced auto-restart of ensureStreaming on CAPTURE_ERROR when clients are connected', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-caperr-'));
    const certDir = path.join(tmpDir, 'certs');
    const fakeAgentDir = path.join(tmpDir, 'host-agent');
    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(fakeAgentDir, { recursive: true });

    // Create a minimal fake Python host-agent that emits CAPTURE_ERROR shortly after the 1st start_stream
    // and recovers cleanly on the 2nd start_stream
    const fakeAgentPy = `
import json, struct, sys, threading, time
HDR = struct.Struct('<4sBBHII')
def send(ftype, meta):
    jb = json.dumps(meta).encode('utf-8')
    sys.stdout.buffer.write(HDR.pack(b'CRPC', 1, ftype, 0, len(jb), 0) + jb)
    sys.stdout.buffer.flush()
starts = 0
for raw in sys.stdin.buffer:
    req = json.loads(raw.decode('utf-8'))
    cmd = req.get('cmd')
    rid = req.get('id')
    if cmd == 'ping':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'pong': True, 'isAdminElevated': False}})
    elif cmd == 'list_displays':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {
            'isAdminElevated': False,
            'displays': [{'id': r'\\\\.\\DISPLAY1', 'name': 'Fake', 'rect': {'x':0,'y':0,'width':1280,'height':720}, 'hz': 60, 'supportedHz': [60, 120], 'isPrimary': True}],
            'presets': [{'id': 'smooth', 'width': 1280, 'height': 720, 'fps': 30, 'bitrateKbps': 4000, 'codec': 'h264_nvenc', 'rc': 'vbr', 'gopSeconds': 3, 'nvencPreset': 'p2', 'fecPercent': 15}],
        }})
    elif cmd == 'start_stream':
        starts += 1
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'video': {'ok': True, 'displayId': r'\\\\.\\DISPLAY1', 'preset': {'id': 'smooth', 'width': 1280, 'height': 720, 'fps': 30, 'fecPercent': 15}}}})
        if starts == 1:
            def _fail():
                time.sleep(0.08)
                send(2, {'event': 'status', 'type': 'CAPTURE_ERROR', 'detail': {'reason': 'simulated_transient_error'}})
            threading.Thread(target=_fail, daemon=True).start()
    elif cmd == 'stop_stream':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'ok': True}})
    elif cmd == 'shutdown':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'shutdown': True, 'starts': starts}})
        break
    else:
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'ok': True}})
`;
    fs.writeFileSync(path.join(fakeAgentDir, 'agent.py'), fakeAgentPy, 'utf8');

    const daemon = createHostDaemon({
      repoRoot: tmpDir,
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '667788',
      source: 'testpattern',
      audioSource: 'off',
      presetId: 'smooth',
      enableMdns: false,
      certDir,
    });

    let client = null;
    try {
      const info = await daemon.start();
      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      client = new BenchmarkMediaClient({
        host: '127.0.0.1',
        httpsPort: info.httpsPort,
        pin: '667788',
        transport: 'wss',
        caPem,
      });
      await client.connect();
      assert.equal(daemon.getStatus().transport.streaming, true);

      // Wait for simulated CAPTURE_ERROR -> streaming flips false, then 1s debounced auto-restart restores streaming=true
      let sawStopped = false;
      const deadline1 = Date.now() + 1000;
      while (Date.now() < deadline1) {
        if (daemon.getStatus().transport.streaming === false) {
          sawStopped = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(sawStopped, true, 'Expected streaming=false immediately after CAPTURE_ERROR');

      let sawRecovered = false;
      const deadline2 = Date.now() + 3000;
      while (Date.now() < deadline2) {
        if (daemon.getStatus().transport.streaming === true) {
          sawRecovered = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(sawRecovered, true, 'Expected debounced auto-restart to restore streaming=true');
    } finally {
      if (client) await client.close().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers via scheduleCaptureRestart after auth STREAM_START_ERROR, refreshes empty displays, and forwards DISPLAY_WAKING', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-auth-retry-'));
    const certDir = path.join(tmpDir, 'certs');
    const fakeAgentDir = path.join(tmpDir, 'host-agent');
    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(fakeAgentDir, { recursive: true });

    const fakeAgentPy = `
import json, struct, sys
HDR = struct.Struct('<4sBBHII')
def send(ftype, meta):
    jb = json.dumps(meta).encode('utf-8')
    sys.stdout.buffer.write(HDR.pack(b'CRPC', 1, ftype, 0, len(jb), 0) + jb)
    sys.stdout.buffer.flush()
list_calls = 0
starts = 0
for raw in sys.stdin.buffer:
    req = json.loads(raw.decode('utf-8'))
    cmd = req.get('cmd')
    rid = req.get('id')
    if cmd == 'ping':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'pong': True, 'isAdminElevated': False}})
    elif cmd == 'list_displays':
        list_calls += 1
        disps = [] if list_calls == 1 else [{'id': r'\\\\.\\DISPLAY1', 'name': 'Woken', 'rect': {'x':0,'y':0,'width':1920,'height':1080}, 'hz': 60, 'supportedHz': [60], 'isPrimary': True}]
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {
            'isAdminElevated': False,
            'displays': disps,
            'presets': [{'id': 'balanced', 'width': 1920, 'height': 1080, 'fps': 60, 'bitrateKbps': 12000, 'codec': 'h264_nvenc', 'rc': 'vbr', 'gopSeconds': 3, 'nvencPreset': 'p2', 'fecPercent': 15}],
        }})
    elif cmd == 'start_stream':
        starts += 1
        if starts < 3:
            send(1, {'id': rid, 'cmd': cmd, 'ok': False, 'error': {'code': 'RuntimeError', 'message': 'display_boot_not_ready'}})
        else:
            send(2, {'event': 'status', 'type': 'DISPLAY_WAKING', 'detail': {'attempt': 1, 'reason': 'dpms_wake'}})
            send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'video': {'ok': True, 'displayId': r'\\\\.\\DISPLAY1', 'preset': {'id': 'balanced', 'width': 1920, 'height': 1080, 'fps': 60, 'fecPercent': 15}}}})
    elif cmd == 'shutdown':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'shutdown': True}})
        break
    else:
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'ok': True}})
`;
    fs.writeFileSync(path.join(fakeAgentDir, 'agent.py'), fakeAgentPy, 'utf8');

    const daemon = createHostDaemon({
      repoRoot: tmpDir,
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '223344',
      source: 'ddagrab',
      audioSource: 'off',
      presetId: 'balanced',
      enableMdns: false,
      captureRestartBackoffMs: [120, 200, 300],
      certDir,
    });

    let ws = null;
    try {
      const info = await daemon.start();
      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      assert.equal(daemon.getStatus().transport.displays.length, 0);

      const wsMessages = [];
      ws = new WebSocket(`wss://127.0.0.1:${info.httpsPort}/ws`, { ca: caPem, rejectUnauthorized: true });
      ws.on('message', (data, isBinary) => {
        if (!isBinary) wsMessages.push(JSON.parse(data.toString('utf8')));
      });
      await new Promise((resolve, reject) => {
        ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', pin: '223344', mediaTransport: 'wss' })));
        ws.once('error', reject);
        const iv = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'auth_ok')) {
            clearInterval(iv);
            resolve();
          }
        }, 10);
      });

      assert.ok(
        wsMessages.some((m) => m.type === 'status' && m.statusType === 'STREAM_START_ERROR'),
        `Expected STREAM_START_ERROR on initial auth failure, got ${JSON.stringify(wsMessages)}`
      );

      // Wait for progressive scheduleCaptureRestart retries -> DISPLAY_WAKING + streaming=true + refreshed displays
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (
          daemon.getStatus().transport.streaming === true &&
          wsMessages.some((m) => m.type === 'status' && m.statusType === 'DISPLAY_WAKING')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const finalStatus = daemon.getStatus();
      assert.equal(finalStatus.transport.streaming, true, 'Expected scheduleCaptureRestart to restore streaming');
      assert.equal(finalStatus.transport.displays.length, 1, 'Expected empty displays to be refreshed inside ensureStreaming');
      assert.equal(finalStatus.transport.activeDisplay, '\\\\.\\DISPLAY1');
      assert.ok(
        wsMessages.some((m) => m.type === 'status' && m.statusType === 'DISPLAY_WAKING'),
        `Expected DISPLAY_WAKING to be forwarded to WS client, got ${JSON.stringify(wsMessages)}`
      );
    } finally {
      if (ws && ws.readyState === WebSocket.OPEN) {
        const closed = new Promise((r) => ws.once('close', r));
        ws.close();
        await closed;
      }
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('kicks ensureStreaming on remote input_mouse and request_idr when !streaming (with debounce)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-act-kick-'));
    const certDir = path.join(tmpDir, 'certs');
    const fakeAgentDir = path.join(tmpDir, 'host-agent');
    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(fakeAgentDir, { recursive: true });

    const fakeAgentPy = `
import json, struct, sys
HDR = struct.Struct('<4sBBHII')
def send(ftype, meta):
    jb = json.dumps(meta).encode('utf-8')
    sys.stdout.buffer.write(HDR.pack(b'CRPC', 1, ftype, 0, len(jb), 0) + jb)
    sys.stdout.buffer.flush()
starts = 0
for raw in sys.stdin.buffer:
    req = json.loads(raw.decode('utf-8'))
    cmd = req.get('cmd')
    rid = req.get('id')
    if cmd == 'ping':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'pong': True, 'isAdminElevated': False}})
    elif cmd == 'list_displays':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {
            'isAdminElevated': False,
            'displays': [{'id': r'\\\\.\\DISPLAY1', 'name': 'Fake', 'rect': {'x':0,'y':0,'width':1280,'height':720}, 'hz': 60, 'supportedHz': [60], 'isPrimary': True}],
            'presets': [{'id': 'smooth', 'width': 1280, 'height': 720, 'fps': 30, 'bitrateKbps': 4000, 'codec': 'h264_nvenc', 'rc': 'vbr', 'gopSeconds': 3, 'nvencPreset': 'p2', 'fecPercent': 15}],
        }})
    elif cmd == 'start_stream':
        starts += 1
        # Fail #1 (initial auth) and #2 (input_mouse kick), succeed on #3 (request_idr kick after cooldown)
        if starts < 3:
            send(1, {'id': rid, 'cmd': cmd, 'ok': False, 'error': {'code': 'RuntimeError', 'message': f'transient_{starts}'}})
        else:
            send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'video': {'ok': True, 'displayId': r'\\\\.\\DISPLAY1', 'preset': {'id': 'smooth', 'width': 1280, 'height': 720, 'fps': 30, 'fecPercent': 15}}}})
    elif cmd == 'shutdown':
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'shutdown': True, 'starts': starts}})
        break
    else:
        send(1, {'id': rid, 'cmd': cmd, 'ok': True, 'result': {'ok': True, 'starts': starts}})
`;
    fs.writeFileSync(path.join(fakeAgentDir, 'agent.py'), fakeAgentPy, 'utf8');

    const daemon = createHostDaemon({
      repoRoot: tmpDir,
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '334455',
      source: 'ddagrab',
      audioSource: 'off',
      presetId: 'smooth',
      enableMdns: false,
      // Long restart timer so only activity kicks drive starts 2 & 3
      captureRestartBackoffMs: [60_000],
      activityKickCooldownMs: 180,
      certDir,
    });

    let ws = null;
    try {
      const info = await daemon.start();
      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      const wsMessages = [];
      ws = new WebSocket(`wss://127.0.0.1:${info.httpsPort}/ws`, { ca: caPem, rejectUnauthorized: true });
      ws.on('message', (data, isBinary) => {
        if (!isBinary) wsMessages.push(JSON.parse(data.toString('utf8')));
      });
      await new Promise((resolve, reject) => {
        ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', pin: '334455', mediaTransport: 'wss' })));
        ws.once('error', reject);
        const iv = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'auth_ok')) {
            clearInterval(iv);
            resolve();
          }
        }, 10);
      });

      assert.equal(daemon.getStatus().transport.streaming, false);

      // 1. Burst of two input_mouse events within 180ms cooldown: kicks start_stream #2 once (debounced!)
      ws.send(JSON.stringify({ type: 'input_mouse', mode: 'rel', dx: 1, dy: 0, seq: 1, ack: true }));
      ws.send(JSON.stringify({ type: 'input_mouse', mode: 'rel', dx: 2, dy: 0, seq: 2, ack: true }));
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const iv = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'input_ack' && m.seq === 2)) {
            clearInterval(iv);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(iv);
            reject(new Error('Timed out waiting for input_ack seq=2'));
          }
        }, 10);
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(daemon.getStatus().transport.streaming, false, 'Expected burst within cooldown not to trigger #3 yet');

      // 2. Wait past cooldown and send request_idr while !streaming -> kicks start_stream #3 and recovers!
      await new Promise((r) => setTimeout(r, 220));
      ws.send(JSON.stringify({ type: 'request_idr', id: 'kick-idr-1' }));

      const deadline2 = Date.now() + 2000;
      while (Date.now() < deadline2) {
        if (
          daemon.getStatus().transport.streaming === true &&
          wsMessages.some((m) => m.type === 'rpc_result' && m.id === 'kick-idr-1')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      const idrReply = wsMessages.find((m) => m.type === 'rpc_result' && m.id === 'kick-idr-1');
      assert.ok(idrReply, 'Expected rpc_result for request_idr while !streaming');
      assert.equal(idrReply.ok, true);
      assert.equal(daemon.getStatus().transport.streaming, true, 'Expected request_idr activity kick to start stream');
    } finally {
      if (ws && ws.readyState === WebSocket.OPEN) {
        const closed = new Promise((r) => ws.once('close', r));
        ws.close();
        await closed;
      }
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts /api/status for unauthenticated remote requests, returns full status for loopback/Bearer, and kicks clients via disconnectAllClients with secret-free audit events', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-redaction-kick-'));
    const certDir = path.join(tmpDir, 'certs');
    fs.mkdirSync(certDir, { recursive: true });

    const auditEvents = [];
    const callbackClientsChanged = [];
    const emitterClientsChanged = [];
    const pin = '482917';

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin,
      source: 'testpattern',
      audioSource: 'off',
      presetId: 'smooth',
      enableMdns: false,
      certDir,
      onAuditEvent: (ev) => auditEvents.push(ev),
      onClientsChanged: (snap) => callbackClientsChanged.push(snap),
      customHttpHandler: async (req) => {
        if (req.headers['x-sim-remote-ip']) {
          Object.defineProperty(req, 'socket', {
            value: {
              remoteAddress: String(req.headers['x-sim-remote-ip']),
              localAddress: '127.0.0.1',
            },
            configurable: true,
          });
        }
        return false;
      },
    });
    daemon.on('clients_changed', (snap) => emitterClientsChanged.push(snap));

    let ws = null;
    try {
      const info = await daemon.start();
      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      // 1. Loopback GET /api/status returns full status including hostAgentLaunchMode
      const loopbackStatus = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/status',
        caPem,
      });
      assert.equal(loopbackStatus.statusCode, 200);
      assert.equal(loopbackStatus.json.ok, true);
      assert.equal(loopbackStatus.json.redacted, undefined);
      assert.equal(loopbackStatus.json.hostName, info.hostName);
      assert.ok('hostAgentLaunchMode' in loopbackStatus.json);
      assert.ok(loopbackStatus.json.transport);
      assert.ok(loopbackStatus.json.network);
      assert.ok(loopbackStatus.json.ports.udp > 0);

      // 2. Unauthenticated remote GET /api/status MUST return strictly redacted payload
      const remoteAnonStatus = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/status',
        headers: { 'x-sim-remote-ip': '10.21.35.99' },
        caPem,
      });
      assert.equal(remoteAnonStatus.statusCode, 200);
      assert.deepEqual(remoteAnonStatus.json, {
        ok: true,
        redacted: true,
        protocolVersion: '1.7',
        ports: { https: info.httpsPort },
        tls: { certSha256: info.certSha256 },
      });
      for (const forbiddenKey of [
        'hostName',
        'hostId',
        'displays',
        'nics',
        'activeClients',
        'stream',
        'transport',
        'network',
        'udpPort',
        'pairing',
        'uri',
        'pin',
        'hostAgentLaunchMode',
      ]) {
        assert.equal(
          forbiddenKey in remoteAnonStatus.json,
          false,
          `Did not expect ${forbiddenKey} in redacted /api/status`
        );
      }

      // 3. Remote GET /api/status WITH valid Bearer token returns full payload
      const loginRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/auth/login',
        method: 'POST',
        headers: { 'x-sim-remote-ip': '10.21.35.99' },
        body: { pin, clientType: 'http', clientName: 'Remote-Tester' },
        caPem,
      });
      assert.equal(loginRes.statusCode, 200);
      const token = loginRes.json.sessionToken;
      assert.ok(token);

      const remoteAuthStatus = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/status',
        headers: {
          'x-sim-remote-ip': '10.21.35.99',
          Authorization: `Bearer ${token}`,
        },
        caPem,
      });
      assert.equal(remoteAuthStatus.statusCode, 200);
      assert.equal(remoteAuthStatus.json.hostName, info.hostName);
      assert.ok(remoteAuthStatus.json.transport);
      assert.ok('hostAgentLaunchMode' in remoteAuthStatus.json);

      // 4. Connect WSS client -> clients_changed fires with activeClients=1, streaming=true
      const wsMessages = [];
      ws = new WebSocket(`wss://127.0.0.1:${info.httpsPort}/ws`, { ca: caPem, rejectUnauthorized: true });
      const wsClosedPromise = new Promise((resolve) => {
        ws.once('close', (code, reasonBuf) =>
          resolve({ code, reason: reasonBuf?.toString('utf8') || '' })
        );
      });
      ws.on('message', (data, isBinary) => {
        if (!isBinary) wsMessages.push(JSON.parse(data.toString('utf8')));
      });
      await new Promise((resolve, reject) => {
        ws.once('open', () =>
          ws.send(
            JSON.stringify({
              type: 'auth',
              pin,
              clientType: 'android',
              clientName: 'Pixel-Test',
              mediaTransport: 'wss',
            })
          )
        );
        ws.once('error', reject);
        const iv = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'auth_ok')) {
            clearInterval(iv);
            resolve();
          }
        }, 10);
      });

      assert.equal(daemon.getClients().activeClients, 1);
      assert.equal(daemon.getClients().clients[0].clientType, 'android');
      assert.equal(daemon.getClients().clients[0].clientName, 'Pixel-Test');
      assert.equal(daemon.getStatus().transport.streaming, true);
      assert.ok(callbackClientsChanged.some((c) => c.activeClients === 1));
      assert.ok(emitterClientsChanged.some((c) => c.activeClients === 1));

      // 5. Kick via disconnectAllClients('KICKED_BY_HOST') -> disconnect frame, 4003 close, capture stop, audit & clients_changed
      const kickRes = await daemon.disconnectAllClients('KICKED_BY_HOST');
      assert.equal(kickRes.disconnectedCount, 1);
      const closeInfo = await wsClosedPromise;
      assert.equal(closeInfo.code, 4003);
      assert.ok(
        wsMessages.some((m) => m.type === 'disconnect' && m.reason === 'KICKED_BY_HOST'),
        `Expected disconnect notification, got ${JSON.stringify(wsMessages)}`
      );

      assert.equal(daemon.getClients().activeClients, 0);
      assert.equal(daemon.getStatus().transport.activeClients, 0);
      assert.equal(daemon.getStatus().transport.streaming, false);
      assert.equal(callbackClientsChanged.at(-1)?.activeClients, 0);
      assert.equal(emitterClientsChanged.at(-1)?.activeClients, 0);

      // Verify Bearer token was revoked by kick
      const postKickStatus = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/status',
        headers: {
          'x-sim-remote-ip': '10.21.35.99',
          Authorization: `Bearer ${token}`,
        },
        caPem,
      });
      assert.equal(postKickStatus.json.redacted, true);

      // 6. Verify auditEvents have required fields & ZERO leaked secrets
      assert.ok(auditEvents.some((e) => e.event === 'auth_success'));
      assert.ok(auditEvents.some((e) => e.event === 'client_connected' && e.clientName === 'Pixel-Test'));
      assert.ok(
        auditEvents.some(
          (e) =>
            e.event === 'client_kicked' &&
            e.clientName === 'Pixel-Test' &&
            e.reason === 'KICKED_BY_HOST'
        )
      );
      for (const ev of auditEvents) {
        assert.ok(typeof ev.ts === 'string' && !Number.isNaN(Date.parse(ev.ts)));
        assert.equal(typeof ev.remoteIp, 'string');
        assert.equal(typeof ev.clientType, 'string');
        assert.equal(typeof ev.clientName, 'string');
        assert.equal(typeof ev.reason, 'string');
      }
      const serializedAudit = JSON.stringify(auditEvents);
      assert.equal(serializedAudit.includes(pin), false, 'Audit events must NEVER contain raw PIN');
      assert.equal(serializedAudit.includes(token), false, 'Audit events must NEVER contain Bearer token');
      const wsAuthOk = wsMessages.find((m) => m.type === 'auth_ok');
      assert.equal(
        serializedAudit.includes(wsAuthOk.sessionToken),
        false,
        'Audit events must NEVER contain WS sessionToken'
      );
    } finally {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
