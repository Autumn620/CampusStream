import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('Documentation and OSS attribution deliverables exist with required coverage', () => {
  const licenseText = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
  assert.match(licenseText, /MIT License/);
  assert.match(licenseText, /2026 Autumn620/);

  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const readmeLines = readme.split(/\r?\n/).length;
  assert.ok(readmeLines >= 140 && readmeLines <= 240, `Expected concise README.md (~160-220 lines), got ${readmeLines}`);
  assert.match(readme, /CampusStream-Setup-1\.7\.0\.exe/);
  assert.match(readme, /CampusStream-android\.apk/);
  assert.match(readme, /campusrdp:\/\//);
  assert.match(readme, /\/ca\.crt/);
  assert.match(readme, /nameConstraints/);
  assert.match(readme, /365/);
  assert.match(readme, /IP_UNICAST_IF/);
  assert.match(readme, /198\.18\.0\.0\/15/);
  assert.match(readme, /docs\/DEVELOPMENT\.md/);
  assert.match(readme, /THIRD_PARTY_NOTICES\.md/);
  assert.match(readme, /LICENSE/);
  assert.match(readme, /MIT/);
  assert.match(readme, /GPL v3|GPL-3\.0/);
  assert.match(readme, /npm\.cmd/);
  assert.equal(/agentwork|C:\\mingw64|campusstream2026/i.test(readme), false, 'README.md must not leak personal paths or secrets');

  const devGuide = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'DEVELOPMENT.md'), 'utf8');
  assert.match(devGuide, /npm\.cmd test/);
  assert.match(devGuide, /uv run pytest/);
  assert.match(devGuide, /scripts\/build-host-agent\.ps1/);
  assert.match(devGuide, /testDebugUnitTest/);
  assert.match(devGuide, /assembleDebug/);
  assert.match(devGuide, /network\//);
  assert.match(devGuide, /host-agent\//);
  assert.match(devGuide, /transport\//);
  assert.match(devGuide, /apps\/windows-desktop\//);
  assert.match(devGuide, /apps\/android-client\//);
  assert.equal(/agentwork|C:\\mingw64|campusstream2026/i.test(devGuide), false, 'docs/DEVELOPMENT.md must not leak personal paths or secrets');

  const notices = fs.readFileSync(path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.match(notices, /9\.1-essentials_build/);
  assert.match(notices, /GPL-3\.0/);
  assert.match(notices, /b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd/);
  assert.match(notices, /node-forge/);
  assert.match(notices, /BSD-3-Clause/);
  assert.match(notices, /PyAudioWPatch/);
  assert.match(notices, /oem165\.inf/);
  assert.match(notices, /electron/i);
  assert.match(notices, /PyAV/i);
  assert.match(notices, /PyInstaller/i);
  assert.match(notices, /OkHttp/i);
  assert.match(notices, /ZXing/i);
  assert.match(notices, /Kotlin/i);

  const ossEval = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'OSS_EVALUATION.md'), 'utf8');
  assert.match(ossEval, /Sunshine/);
  assert.match(ossEval, /Apollo/);
  assert.match(ossEval, /moonlight-qt/);
  assert.match(ossEval, /rustdesk/);
  assert.match(ossEval, /mediamtx/);
  assert.match(ossEval, /go2rtc/);
  assert.match(ossEval, /TigerVNC/);
  assert.match(ossEval, /Windows 11 Home/);

  const campusNet = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'CAMPUS_NETWORK.md'), 'utf8');
  assert.match(campusNet, /10\.21\.35\.181/);
  assert.match(campusNet, /10\.21\.161\.63/);
  assert.match(campusNet, /198\.18\.0\.0\/15/);
  assert.match(campusNet, /Sangfor aTrust/);
  assert.match(campusNet, /IP_UNICAST_IF = 31/);
});

test('M5 code and scripts contain zero public IP curl or external internet latency probes', () => {
  const dirsToScan = ['super-screen', 'scripts', 'unit_tests/super_screen'];
  const forbiddenPatterns = [
    /\bcurl\b/i,
    /Invoke-WebRequest/i,
    /Invoke-RestMethod/i,
    /ipify\.org/i,
    /ifconfig\.me/i,
    /ipinfo\.io/i,
    /ip-api\.com/i,
    /icanhazip/i,
    /checkip\.amazonaws/i,
  ];

  const selfFile = path.resolve(__filename);
  for (const relDir of dirsToScan) {
    const absDir = path.join(REPO_ROOT, relDir);
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const filePath = path.join(absDir, ent.name);
      if (path.resolve(filePath) === selfFile) continue;
      if (!/\.(py|js|ps1|bat)$/i.test(ent.name)) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      for (const pat of forbiddenPatterns) {
        assert.ok(!pat.test(content), `Forbidden external probe pattern ${pat} found in ${filePath}`);
      }
    }
  }
});

test('package.json preserves all M1-M4 scripts and adds only test:super-screen and eval:superscreen', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.7.0');
  assert.equal(/C:\\mingw64/i.test(pkg.scripts['build:native']), false, 'build:native must not hardcode C:\\mingw64');
  const expectedM1ToM4 = [
    'build:native',
    'test',
    'test:network',
    'test:network:py',
    'network:nics',
    'network:rendezvous',
    'start:host',
    'host:daemon',
    'test:transport',
    'bench:latency',
    'bench:bandwidth',
    'bench:presets',
    'bench:all',
    'test:clients',
    'start:client',
  ];
  for (const key of expectedM1ToM4) {
    assert.ok(pkg.scripts[key], `Missing M1-M4 script: ${key}`);
  }
  assert.ok(pkg.scripts['test:super-screen']);
  assert.ok(pkg.scripts['eval:superscreen']);
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['node-forge', 'qrcode', 'ws']);
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['playwright-core']);
});
