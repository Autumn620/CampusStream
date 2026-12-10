# CampusStream Development & Build Guide

This guide covers local development prerequisites, architecture layout, automated tests, release packaging, and the MatePad/HarmonyOS manual verification checklist for **CampusStream `v1.8.1`**.

> **PowerShell ExecutionPolicy Note**: On Windows PowerShell 5.1, always run `npm.cmd` (never bare `npm`) and use `;` instead of `&&` when chaining commands.

---

## 1. Prerequisites

| Tool | Requirement | Purpose |
|---|---|---|
| **OS (Host)** | Windows 10 / 11 (x64) | `ddagrab`, Win32 `IP_UNICAST_IF = 31`, WASAPI loopback, `SendInput` |
| **Node.js** | `>= 24.0.0` | Host daemon, Windows client bridge, network/transport tests, Electron shell |
| **Python + `uv`** | Python `3.12–3.13` + `uv` | `host-agent/` capture/encode/audio/input engine and PyInstaller bundling |
| **Portable FFmpeg** | `vendor/ffmpeg/bin/{ffmpeg,ffprobe}.exe` (`Gyan.FFmpeg 9.1-essentials_build`) | Verified via `host-agent/ffmpeg_setup.py --check` |
| **MinGW64 `g++`** *(optional)* | `MINGW_CXX` env var or `g++` on `PATH` | Only needed when recompiling `network/native/win_net_native.node` |
| **Java 17 + Android SDK / Gradle 8.9** *(optional)* | `JAVA_HOME` (JDK 17) + `ANDROID_HOME` | Building/testing `apps/android-client/` |

---

## 2. Initial Workspace Setup & Diagnostic Scripts

Run from the repository root:

```powershell
npm.cmd install
npm.cmd --prefix apps\windows-desktop install
uv sync
uv run python host-agent/ffmpeg_setup.py --check
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-network.ps1
```

CLI launchers for manual dev sessions:

```powershell
# Start host daemon directly (Node + Python .venv)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-host.ps1 --nic auto --preset balanced

# Start standalone Windows client bridge
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-client.ps1 --uri "campusrdp://v2/..."
```

---

## 3. Architecture Map

```text
[Host Display (ddagrab)] ──> [FFmpeg NVENC / libx264] ──(16B CRPC)──> [Host Daemon (transport/)]
[Host Audio (WASAPI)]   ──> [PyAudioWPatch / Opus/PCM] ──(16B CRPC)──┘   │
                                                                         │
   ├──(Pinned UDP via IP_UNICAST_IF=31, 40B CR + 16B CRCK + 18B CRCF)────> [Desktop / Win Bridge / Android]
   └──(Pinned HTTPS/WSS TLS, SHA-256 Pinned or 365d LAN-Scoped CA)───────> [Android / Win / HarmonyOS & Mobile PWA]
                                                                         │
[Mouse / Keyboard / IME / Touch / Preset / Clipboard] ──(WS / CRUI)──────> [SendInput + Watchdog + Clipboard]
```

| Directory | Responsibility |
|---|---|
| `network/` | Offline 5-stage physical NIC classifier (`nic_classifier.js`), MinGW64 N-API addon (`win_net_native.cpp`, `IP_UNICAST_IF = 31`), `proxy_guard.js`, 365-day private-CIDR `nameConstraints` CA (`tls_ca.js` incl. `harmonyos` steps), `discovery.js`, `rendezvous.js` |
| `host-agent/` | `VideoCaptureEngine` (`capture_encode.py` with `ddagrab` + display-wake recovery), `presets.py` / `presets.json`, `audio_capture.py`, `input_win32.py`, `display_win32.py`, `clipboard_win32.py`, `agent.py` (`CRPC` daemon), `campus_host_agent.spec` |
| `transport/` | `host_daemon.js` (HTTPS/WSS, redacted `/api/status`, `disconnectAllClients`), `http_routes.js` (`/harmony/` & `/mobile/` mounts, `pickRootClientPrefix`), `auth.js` (`v2` pairing, lockouts, `isWeakPin`), `protocol.js` (`CR`/`CRCK`/`CRCF`), `udp_media.js`, `ipc_bridge.js` |
| `apps/windows-desktop/` | Electron desktop app (`main.cjs`, `config_store.cjs`, `autostart_and_firewall.cjs`, `tray_and_overlay.cjs`, `ipc_handlers.cjs`, `preload.cjs`, `core_paths.cjs`, `renderer/`, `build/installer.nsh`; bundles both `client-harmony` & `client-mobile`) |
| `apps/android-client/` | Native Kotlin Android client (`OkHttp` pinned TLS, `ContainerCompatDetector`, `VideoCodecSelector` 4-step ladder, `RendererFallbackController` `TextureView` fallback, `FramePacer`, `PhysicalPointerController`, `PhysicalKeyState`, `ImeSyncEngine`, `ZXing` QR) |
| `client-shared/` | Shared browser `protocol_browser.js` (`v1`/`v2`), `stream_client.js` (`videoSink` & `pair_pending`), `WebCodecs` worker, `AudioWorklet` PCM player, `ime_bridge.js` |
| `client-win/` | Standalone `127.0.0.1` `IP_UNICAST_IF` bridge + Edge/Chrome `--app` viewer |
| `client-harmony/` | HarmonyOS 5.x/6.x Huawei Browser (ArkWeb) fullscreen landscape PWA (`/harmony/`): zero-dep ISO-BMFF `fmp4_muxer.js`, 4-tier main-thread `harmony_video_pipeline.js`, magnetic keyboard & 5-button/wheel mouse (`harmony_input.js`), scoped `manifest.webmanifest` & `sw.js` |
| `client-mobile/` | Responsive `/mobile/` browser PWA (`Direct Touch` / `Virtual Trackpad`, `/ca.crt` onboarding) |
| `super-screen/` | Win32 `SetDisplayConfig` multi-monitor topology (`display_topology.{py,js}`) & Go/Defer evaluator |
| `benchmarks/` | Loopback `S1..S4` latency (`bench_latency.js`), bandwidth (`bench_bandwidth.js`), preset switch (`bench_presets.js`) |
| `scripts/` | Launchers (`start-host.*`, `start-client.*`), diagnostics (`check-network.ps1`, `check-workspace-integrity.ps1`), PyInstaller build (`build-host-agent.ps1`) |
| `unit_tests/` & `e2e_tests/` | Per-module Node (`node:test`), Python (`pytest`/`unittest`), Playwright browser, and end-to-end verification suites |

### Quality Presets (`host-agent/presets.json`)

| Preset ID | Resolution & FPS | Bitrate & RC | Notes |
|---|---|---|---|
| `smooth` | `1280x720 @ 30` | `4,000 kbps` (`VBR`) | Low-bandwidth campus Wi-Fi |
| `balanced` *(default)* | `1920x1080 @ 60` | `12,000 kbps` (`VBR`) | Daily desktop & study default |
| `ultra` | `2560x1440 @ 60` (`native`) | `25,000 kbps` (`VBR`) | Zero-copy native capture |
| `max` | `2560x1440 @ 60/120` (`native`) | `120,000 kbps` (`CBR`) | High-motion / up to `250,000 kbps` override |

---

## 4. Build & Packaging Commands

### 4.1 Native Win32 Networking Addon (Optional)

Uses `$env:MINGW_CXX` if set, otherwise searches `PATH` for `g++`:

```powershell
npm.cmd run build:native
```

### 4.2 Standalone Python Host-Agent (`--onedir`)

Packages `host-agent/agent.py` via PyInstaller into `dist/host-agent-bin/` (`campus-host-agent.exe` + `_internal/`) and executes a stripped-`PATH` CRPC stdio self-test (`ping`, `list_displays`, `start_stream`, `stop_stream`, `shutdown`):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-host-agent.ps1
```

### 4.3 Windows Desktop App (NSIS Installer + Portable ZIP)

```powershell
# Dev smoke test
npm.cmd --prefix apps\windows-desktop run smoke

# Full Windows packaging (run scripts/build-host-agent.ps1 first)
# Produces dist/windows/CampusStream-Setup-1.8.1.exe,
# dist/windows/CampusStream-1.8.1-win-x64-portable.zip, and win-unpacked/
npm.cmd --prefix apps\windows-desktop run build
```

### 4.4 Android Client (`apps/android-client/`)

Debug unit tests and debug APK builds require **zero signing secrets**:

```powershell
# If the repository lives on a non-ASCII Windows path, mount an ASCII drive letter
# temporarily (e.g. subst Z: "<repo-root>" inside try { ... } finally { subst Z: /D }).
# Ensure apps/android-client/local.properties is absent or clean before running.
gradle.bat -p apps\android-client testDebugUnitTest assembleDebug --no-daemon --max-workers=1
```

For signed release builds, supply `CS_KEYSTORE_PASS` and `CS_KEY_PASS` via environment variables (or gitignored `apps/android-client/local.properties`) when running `testReleaseUnitTest assembleRelease`:

```powershell
$env:CS_KEYSTORE_PASS = '<keystore-password>'
$env:CS_KEY_PASS = '<key-password>'
gradle.bat -p apps\android-client testReleaseUnitTest assembleRelease --no-daemon --max-workers=1
```

Verify the resulting APK with Android SDK `apksigner` and `aapt2 dump badging`.

---

## 5. Running Automated Tests & Benchmarks

```powershell
# Full Node.js unit test suite
npm.cmd test

# Focused Phase-1 security hardening tests (CA nameConstraints, auth lockouts, /api/status redaction)
node --test unit_tests/network/tls_ca.test.js unit_tests/transport/auth.test.js unit_tests/transport/host_daemon_hardening.test.js unit_tests/transport/host_daemon_integration.test.js

# HarmonyOS PWA, fMP4 muxer, routing & v2 pairing unit tests
node --test --test-concurrency=1 unit_tests/clients/protocol_browser.test.js unit_tests/clients/stream_client_auth_extras.test.js unit_tests/clients/harmony_fmp4_muxer.test.js unit_tests/clients/harmony_video_tiers.test.js unit_tests/clients/harmony_input.test.js unit_tests/clients/harmony_static_assets.test.js unit_tests/transport/harmony_routes.test.js

# Browser E2E tests (Playwright / headless Edge)
node --test --test-concurrency=1 unit_tests/clients/clients_e2e.test.js unit_tests/clients/harmony_e2e.test.js

# Individual module suites (recommended when running FFmpeg-spawning suites sequentially)
npm.cmd run test:network
npm.cmd run test:network:py
npm.cmd run test:transport
npm.cmd run test:clients
npm.cmd run test:super-screen

# Python host-agent & super-screen tests
uv run pytest
uv run pytest unit_tests/host_agent unit_tests/super_screen -v

# Benchmarks & Super Screen evaluation
npm.cmd run bench:all
npm.cmd run eval:superscreen
```

---

## 6. MatePad (HarmonyOS 5.x/6.x & DroI Container) Manual Device Test Checklist

1. **Huawei Browser ArkWeb PWA (`https://<PC-IP>:48443/harmony/`)**:
   - Visit `https://<PC-IP>:48443/` from Huawei Browser on MatePad; confirm automatic redirect to `/harmony/`.
   - Confirm lockscreen PIN is configured, download `/ca.crt`, install under *Settings -> Security & privacy -> More security settings -> Encryption & credentials -> Install certificate -> CA certificate*, restart Huawei Browser, verify TLS padlock, and tap **Add to Desktop** for fullscreen landscape launch.
   - Pair with 6-digit `pairCode` or `campusrdp://v2/...`; verify Windows host approval modal labels the client `鸿蒙平板 · 华为浏览器`.
   - Verify live video rendering via Tier 1/2 (`WebCodecs`) or Tier 3 (`MSE fMP4`), HUD diagnostic metrics, **请求关键帧**, **重置解码器**, and **复制诊断** clipboard export.
   - Attach Huawei Magnetic Keyboard and Bluetooth mouse/trackpad: verify `Ctrl+Alt+Shift+P` (pointer lock), `Ctrl+Alt+Shift+K` (drawer toggle), `Ctrl+Alt+Shift+Q` (release all held keys & capture), `F1–F12` pass-through, right-click context suppression, V/H scroll wheel, and Direct Win32 vs Local IME toggle.
2. **DroI / 卓易通 Container APK (`CampusStream-android.apk`)**:
   - Install APK in container and pair over campus Wi-Fi; verify **"鸿蒙兼容模式"** (`TextureView` fallback) prevents `SurfaceView` black screens and prevents decoder/render stalls from falsely forcing UDP→WSS fallback.
   - Snap Magnetic Keyboard on/off mid-session and confirm `RemoteSessionActivity` stays connected without recreation; verify `ESC` vs system `Back`, mouse right-click not exiting session, 5-button + V/H scroll input, and **"复制诊断"** / **"重置解码器缓存"**.

---

## 7. Further Documentation

- [`docs/CAMPUS_NETWORK.md`](CAMPUS_NETWORK.md) — Campus multi-NIC topology, `Meta` TUN `IP_UNICAST_IF = 31` bypass, and proxy isolation
- [`docs/OSS_EVALUATION.md`](docs/OSS_EVALUATION.md) — Open-source evaluation & clean-room design rationale
- [`docs/SUPER_SCREEN_EVALUATION.md`](SUPER_SCREEN_EVALUATION.md) — Multi-monitor topology & empirical virtual display gates
- [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) — Complete third-party OSS license attributions
- [`LICENSE`](../LICENSE) — MIT License
