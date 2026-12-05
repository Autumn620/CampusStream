# Third-Party Notices & Open-Source Attribution

CampusStream first-party source code is licensed under the **MIT License** (see [`LICENSE`](LICENSE)). This document lists all bundled external binaries, Node.js / Electron packages, Python packages, Android dependencies, and system/reference components used by **CampusStream** (`campus_remote_desktop`).

---

## 1. Bundled External Binaries (Out-of-Process CLI Subprocess)

| Component | Version | License | Upstream URL | Archive SHA-256 |
|---|---|---|---|---|
| **FFmpeg (`Gyan.FFmpeg` `9.1-essentials_build`)** | `9.1-essentials_build-www.gyan.dev` (upstream FFmpeg commit `74e4393595`) | **GPL-3.0** (`--enable-gpl --enable-version3 --enable-static`) | https://www.gyan.dev/ffmpeg/builds/ (`https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip`) | `b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd` |

### Integration & GPL-3.0 License Notice
- Binaries stored under `vendor/ffmpeg/bin/ffmpeg.exe` and `vendor/ffmpeg/bin/ffprobe.exe` (and bundled in packaged Windows distributions under `resources/core/vendor/ffmpeg/bin/`), accompanied by the verbatim upstream license text at [`vendor/ffmpeg/LICENSE`](vendor/ffmpeg/LICENSE) and build manifest at `vendor/ffmpeg/README.txt`.
- Managed and verified by `host-agent/ffmpeg_setup.py`.
- Invoked strictly as an **external out-of-process CLI subprocess** (`ddagrab` / `pipe:0` rawvideo -> `h264_nvenc`/`hevc_nvenc`/`libx264` -> `-f nut pipe:1`), never statically or dynamically linked into CampusStream Node.js or Python modules.
- **Corresponding Source**: Upstream FFmpeg source corresponding to this build is available at `https://github.com/FFmpeg/FFmpeg/commit/74e4393595` (and GyanD codexffmpeg build scripts at `https://github.com/GyanD/codexffmpeg`).

---

## 2. Node.js & Desktop Shell Dependencies (`package.json`, `apps/windows-desktop/package.json`)

### 2.1 Direct Runtime & Desktop Shell Dependencies

| Package | Version | License | Role in CampusStream | Upstream URL |
|---|---|---|---|---|
| `electron` | `35.7.5` | `MIT` | Windows desktop application shell (`apps/windows-desktop/`, bundling Chromium & Node.js) | https://github.com/electron/electron |
| `electron-builder` *(devDependency)* | `25.1.8` | `MIT` | Windows NSIS installer and portable ZIP packager | https://github.com/electron-userland/electron-builder |
| `ws` | `8.23.0` | `MIT` | Binary + JSON WebSocket server/client (`transport/`, `client-win/`) | https://github.com/websockets/ws |
| `qrcode` | `1.5.4` | `MIT` | Terminal ASCII, SVG, and PNG QR pairing generation (`network/`, `transport/`) | https://github.com/soldair/node-qrcode |
| `node-forge` | `1.4.4` | `(BSD-3-Clause OR GPL-2.0)` *(used by CampusStream under **BSD-3-Clause**)* | Pure-JS X.509 Root CA (with RFC 5280 `nameConstraints`) & LAN IP SAN leaf cert generation (`network/tls_ca.js`) | https://github.com/digitalbazaar/forge |
| `playwright-core` *(devDependency)* | `1.65.1` | `Apache-2.0` | Headless Edge/Chrome automation for client integration tests (`unit_tests/clients/`) | https://github.com/microsoft/playwright |

> **Electron Notice**: Packaged Electron distributions include Chromium and Node.js components; full Electron/Chromium third-party license disclosures ship inside the Electron runtime (`LICENSES.chromium.html` and `LICENSE` in the application directory).

### 2.2 Transitive Node.js Packages (`node_modules/`, under `qrcode@1.5.4`)

| Package | Version | License | Upstream URL |
|---|---|---|---|
| `ansi-regex` | `5.0.1` | `MIT` | https://github.com/chalk/ansi-regex |
| `ansi-styles` | `4.3.0` | `MIT` | https://github.com/chalk/ansi-styles |
| `camelcase` | `5.3.1` | `MIT` | https://github.com/sindresorhus/camelcase |
| `cliui` | `6.0.0` | `ISC` | https://github.com/yargs/cliui |
| `color-convert` | `2.0.1` | `MIT` | https://github.com/Qix-/color-convert |
| `color-name` | `1.1.4` | `MIT` | https://github.com/colorjs/color-name |
| `decamelize` | `1.2.0` | `MIT` | https://github.com/sindresorhus/decamelize |
| `dijkstrajs` | `1.0.3` | `MIT` | https://github.com/tcort/dijkstrajs |
| `emoji-regex` | `8.0.0` | `MIT` | https://github.com/mathiasbynens/emoji-regex |
| `find-up` | `4.1.0` | `MIT` | https://github.com/sindresorhus/find-up |
| `get-caller-file` | `2.0.5` | `ISC` | https://github.com/stefanpenner/get-caller-file |
| `is-fullwidth-code-point` | `3.0.0` | `MIT` | https://github.com/sindresorhus/is-fullwidth-code-point |
| `locate-path` | `5.0.0` | `MIT` | https://github.com/sindresorhus/locate-path |
| `p-limit` | `2.3.0` | `MIT` | https://github.com/sindresorhus/p-limit |
| `p-locate` | `4.1.0` | `MIT` | https://github.com/sindresorhus/p-locate |
| `p-try` | `2.2.0` | `MIT` | https://github.com/sindresorhus/p-try |
| `path-exists` | `4.0.0` | `MIT` | https://github.com/sindresorhus/path-exists |
| `pngjs` | `5.0.0` | `MIT` | https://github.com/lukeapage/pngjs |
| `require-directory` | `2.1.1` | `MIT` | https://github.com/troygoode/node-require-directory |
| `require-main-filename` | `2.0.0` | `ISC` | https://github.com/yargs/require-main-filename |
| `set-blocking` | `2.0.0` | `ISC` | https://github.com/yargs/set-blocking |
| `string-width` | `4.2.3` | `MIT` | https://github.com/sindresorhus/string-width |
| `strip-ansi` | `6.0.1` | `MIT` | https://github.com/chalk/strip-ansi |
| `which-module` | `2.0.1` | `ISC` | https://github.com/nexdrew/which-module |
| `wrap-ansi` | `6.2.0` | `MIT` | https://github.com/chalk/wrap-ansi |
| `y18n` | `4.0.3` | `ISC` | https://github.com/yargs/y18n |
| `yargs` | `15.4.1` | `MIT` | https://github.com/yargs/yargs |
| `yargs-parser` | `18.1.3` | `ISC` | https://github.com/yargs/yargs-parser |

---

## 3. Python Dependencies & Host-Agent Bundler (`pyproject.toml`, `uv.lock`)

### 3.1 Runtime & Packaging Dependencies

| Package | Version | License | Role in CampusStream | Upstream URL |
|---|---|---|---|---|
| `PyAudioWPatch` | `0.2.12.9` | `Apache-2.0` | Windows WASAPI loopback audio capture (`host-agent/audio_capture.py`) | https://github.com/s0d3s/PyAudioWPatch/ |
| `av` (`PyAV`) | `19.0.2` | `BSD-3-Clause` | Pythonic FFmpeg/libav bindings used for NUT/codec parsing & benchmark decode verification (`benchmarks/`, `host-agent/`) | https://github.com/PyAV-Org/PyAV |
| `numpy` | `2.5.5` | `BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0` | High-entropy test pattern & PCM audio buffer handling | https://github.com/numpy/numpy |
| `pycaw` | `20260927` | `MIT` | Windows Core Audio endpoint enumeration & device-change monitoring | https://github.com/AndreMiras/pycaw |
| `comtypes` | `1.5.0` | `MIT` | Windows COM bindings for Core Audio (`pycaw`) | https://github.com/enthought/comtypes |
| `psutil` | `7.2.2` | `BSD-3-Clause` | Host memory/process telemetry & zero-leak FFmpeg auditing (`super-screen/`, `host-agent/`) | https://github.com/giampaolo/psutil |
| `PyInstaller` *(build tool)* | `6.x` | `GPL-2.0-or-later` *(with PyInstaller Bootloader Exception)* | Packages `host-agent/agent.py` into standalone `resources/core/host-agent-bin/campus-host-agent.exe` (`--onedir`) | https://github.com/pyinstaller/pyinstaller |

> **PyInstaller Bootloader Exception Notice**: CampusStream uses PyInstaller solely as a build-time bundler to package `host-agent` into a standalone Windows executable. Under the PyInstaller License's explicit Bootloader Exception (`COPYING.txt`), the `GPL-2.0` terms covering PyInstaller's bootloader do not restrict or relicense CampusStream's MIT-licensed Python modules.

> **PyAV Notice**: Binary PyAV wheels include prebuilt FFmpeg shared libraries under LGPL/GPL-compatible terms; see `PyAV` upstream documentation (`https://github.com/PyAV-Org/PyAV`) for corresponding FFmpeg build notices.

### 3.2 Development & Transitive Python Packages

| Package | Version | License | Upstream URL |
|---|---|---|---|
| `pytest` | `9.2.0` | `MIT` | https://github.com/pytest-dev/pytest |
| `colorama` | `0.4.6` | `BSD-3-Clause` | https://github.com/tartley/colorama |
| `iniconfig` | `2.3.1` | `MIT` | https://github.com/pytest-dev/iniconfig |
| `packaging` | `26.4` | `Apache-2.0 OR BSD-2-Clause` | https://github.com/pypa/packaging |
| `pluggy` | `1.7.0` | `MIT` | https://github.com/pytest-dev/pluggy |
| `Pygments` | `2.21.0` | `BSD-2-Clause` | https://pygments.org |

---

## 4. Android Client Dependencies (`apps/android-client/app/build.gradle.kts`)

| Component / Artifact | Version | License | Role in CampusStream | Upstream URL |
|---|---|---|---|---|
| **Kotlin** (`org.jetbrains.kotlin.android` & `kotlinx-coroutines-android`) | `2.0.20` / `1.8.1` | `Apache-2.0` | Primary language, coroutines, and structured async I/O for Android client | https://github.com/JetBrains/kotlin |
| **OkHttp** (`com.squareup.okhttp3:okhttp`) | `4.12.0` | `Apache-2.0` | HTTPS/WSS transport with pinned TLS certificate SHA-256 verification | https://github.com/square/okhttp |
| **ZXing Android Embedded** (`com.journeyapps:zxing-android-embedded` + ZXing Core) | `4.3.0` | `Apache-2.0` | Camera QR code scanning for `campusrdp://v1/...` pairing bundles | https://github.com/journeyapps/zxing-android-embedded |
| **AndroidX & Material** (`core-ktx`, `appcompat`, `material`, `constraintlayout`) | `1.13.1` / `1.7.0` / `1.12.0` / `2.1.4` | `Apache-2.0` | Jetpack UI, Material components, and compatibility shims | https://developer.android.com/jetpack |
| **JUnit** (`junit:junit`, *testImplementation*) | `4.13.2` | `EPL-1.0` | Android local JVM unit tests | https://github.com/junit-team/junit4 |
| **org.json** (`org.json:json`, *testImplementation*) | `20240303` | `MIT` *(JSON License)* | JVM unit-test JSON parser shim | https://github.com/stleary/JSON-java |

---

## 5. CampusStream Clean-Room Local Code & Improvements

CampusStream does **not** copy or fork GPL/AGPL monolith source code from Sunshine, Apollo, or RustDesk. All core modules in this repository are clean-room MIT implementations tailored to campus multi-NIC Windows environments:

- **`network/`**: MinGW64 C++17 N-API addon (`win_net_native.cpp` using Windows SDK `ws2_32.dll`, `iphlpapi.dll`, `ole32.dll`, `oleaut32.dll`), 5-stage offline physical NIC classifier (`nic_classifier.js`), `IP_UNICAST_IF = 31` egress pinner (`unicast_pin.js` / `unicast_pin.py`), local proxy bypass (`proxy_guard.js`), 365-day Root CA with RFC 5280 private-CIDR `nameConstraints` + LAN IP SAN leaf cert generator (`tls_ca.js`), and cross-subnet QR/URI/PIN + metadata-only rendezvous discovery (`discovery.js`, `rendezvous.js`).
- **`host-agent/`**: Portable FFmpeg `ddagrab` + `h264_nvenc`/`hevc_nvenc`/`libx264` overlapped preset-swap engine with display-wake recovery (`capture_encode.py`), Annex-B NUT stream parser (`nal_parser.py`), Win32 DXGI/Monitor enumeration (`display_win32.py`), WASAPI loopback capture (`audio_capture.py`), `SendInput` mouse/keyboard + held-key watchdog (`input_win32.py`), clipboard sync (`clipboard_win32.py`), and `CRPC` IPC daemon (`agent.py`, frozen via PyInstaller `--onedir` for standalone Windows distribution).
- **`transport/` & `benchmarks/`**: 40-byte `CR` binary framing + 16-byte `CRCK` UDP fragmentation + 18-byte `CRCF` interleaved XOR FEC (`protocol.js`), `IP_UNICAST_IF`-pinned UDP + TLS WSS server with brute-force lockouts, weak-PIN guard, redacted pre-auth `/api/status`, and audit callbacks (`auth.js`, `host_daemon.js`, `udp_media.js`), NTP 4-timestamp clock sync (`clock_sync.js`), and repeatable `S1..S4` benchmark suites.
- **`apps/windows-desktop/`, `apps/android-client/`, `client-shared/`, `client-win/`, `client-mobile/`**: Electron Windows desktop launcher & always-on-top control indicator (`apps/windows-desktop/`), native Android client with `MediaCodec` + VSync `FramePacer` + `ImeSyncEngine` + custom hotkeys (`apps/android-client/`), shared `WebCodecs` `OffscreenCanvas` worker + `AudioWorklet` PCM player, Windows `127.0.0.1` `IP_UNICAST_IF` bridge, and Mobile/Tablet PWA.
- **`super-screen/`**: Non-invasive Win32 `SetDisplayConfig` / `EnumDisplayDevicesW` multi-monitor topology provider (`display_topology.py` / `.js`) and empirical NVENC/RAM/VRAM evaluator (`evaluate_superscreen.py` / `.js`).

---

## 6. Untouched Third-Party & Evaluated Software Notice

- **`UU远程` / `GameViewer Virtual Display Adapter` (`oem165.inf` / `gamevieweridddriver.inf`, `Oray` `orayidddriver.inf` `oem104.inf`)**: Preinstalled on the reference test host outside this repository. CampusStream neither bundles, redistributes, modifies, attaches, nor detaches any third-party virtual display driver (`super-screen/` treats all third-party virtual display adapters as strictly read-only protected).
- **Evaluated Optional Virtual Display Projects (Deferred, Not Bundled)**: `VirtualDrivers/Virtual-Display-Driver` (`MIT`) and `SudoVDA` (`MIT`) were evaluated as architectural candidates in `docs/OSS_EVALUATION.md` and `docs/SUPER_SCREEN_EVALUATION.md` and deferred based on live host Go/Defer gates.
