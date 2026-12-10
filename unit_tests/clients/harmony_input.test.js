import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CODE_TO_WIN32,
  WheelAccumulator,
  computeLetterboxNorm,
  createHarmonyInputController,
  isLocalHarmonyChord,
  mapCodeToWin32,
  mapKeyEventToWin32,
} from '../../client-harmony/harmony_input.js';
import {
  buildSameOriginWsUrl,
  clearTrustedDevice,
  connectWithCodeFallback,
  evaluateCaTrustWarning,
  formatDisconnectReason,
  getTrustedDevice,
  isTokenRevocationError,
  saveTrustedDevice,
} from '../../client-harmony/harmony_pairing.js';
import { createHarmonyUiController } from '../../client-harmony/harmony_ui.js';
import { ImeBridge } from '../../client-shared/ime_bridge.js';

function makeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      listeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    },
    emit(type, ev = {}) {
      let prevented = false;
      let stopped = false;
      const wrapped = {
        ...ev,
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
      };
      for (const fn of [...(listeners.get(type) || [])]) {
        fn(wrapped);
      }
      return { prevented, stopped };
    },
  };
}

function makeFakeTextarea() {
  const base = makeEventTarget();
  return {
    ...base,
    value: '',
    style: {},
    focused: false,
    setSelectionRange() {},
    focus() {
      this.focused = true;
    },
    blur() {
      this.focused = false;
    },
  };
}

describe('client-harmony/harmony_input & harmony_pairing unit tests', () => {
  it('covers complete Win32 CODE_TO_WIN32 map including A-Z, 0-9, F1-F24, numpad, modifiers, navigation, locks, and ev.key fallback', () => {
    for (let c = 65; c <= 90; c += 1) {
      const ch = String.fromCharCode(c);
      assert.ok(CODE_TO_WIN32[`Key${ch}`], `Missing Key${ch}`);
    }
    for (let d = 0; d <= 9; d += 1) {
      assert.ok(CODE_TO_WIN32[`Digit${d}`], `Missing Digit${d}`);
      assert.ok(CODE_TO_WIN32[`Numpad${d}`], `Missing Numpad${d}`);
    }
    for (let f = 1; f <= 24; f += 1) {
      assert.ok(CODE_TO_WIN32[`F${f}`], `Missing F${f}`);
      assert.equal(CODE_TO_WIN32[`F${f}`].vk, 0x70 + (f - 1));
    }
    for (const req of [
      'ControlLeft',
      'ControlRight',
      'ShiftLeft',
      'ShiftRight',
      'AltLeft',
      'AltRight',
      'MetaLeft',
      'MetaRight',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'Insert',
      'Delete',
      'Escape',
      'Backspace',
      'Tab',
      'Enter',
      'Space',
      'PrintScreen',
      'Pause',
      'ScrollLock',
      'NumLock',
      'NumpadEnter',
      'NumpadDivide',
      'NumpadMultiply',
      'NumpadAdd',
      'NumpadSubtract',
      'NumpadDecimal',
    ]) {
      assert.ok(mapCodeToWin32(req), `Missing ${req}`);
    }

    // ev.key fallback when ArkWeb emits empty ev.code
    assert.deepEqual(mapKeyEventToWin32({ code: '', key: 'a' }), CODE_TO_WIN32.KeyA);
    assert.deepEqual(mapKeyEventToWin32({ code: '', key: 'Escape' }), CODE_TO_WIN32.Escape);
    assert.deepEqual(mapKeyEventToWin32({ code: '', key: 'F15' }), CODE_TO_WIN32.F15);
    assert.deepEqual(mapKeyEventToWin32({ code: '', key: 'Control', location: 2 }), CODE_TO_WIN32.ControlRight);
    assert.equal(mapKeyEventToWin32({ code: '', key: 'Process', keyCode: 229 }), null);
  });

  it('swallows local Ctrl+Alt+Shift+P/Q/K chords, releases held keys on Q/blur/visibilitychange, and forwards bare F9', async () => {
    const stage = {
      ...makeEventTarget(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
      requestPointerLockCalls: 0,
      async requestPointerLock() {
        this.requestPointerLockCalls += 1;
      },
    };
    const win = makeEventTarget();
    const doc = {
      ...makeEventTarget(),
      hidden: false,
      fullscreenElement: null,
      pointerLockElement: null,
      activeElement: null,
      exitPointerLockCalls: 0,
      exitPointerLock() {
        this.exitPointerLockCalls += 1;
        this.pointerLockElement = null;
      },
    };
    const keyboardCalls = [];
    const nav = {
      keyboard: {
        async lock(codes) {
          keyboardCalls.push({ op: 'lock', codes });
        },
        unlock() {
          keyboardCalls.push({ op: 'unlock' });
        },
      },
    };

    const sentKeys = [];
    const sentMouse = [];
    let drawerToggles = 0;
    let emergencyReleases = 0;

    const ctrl = createHarmonyInputController({
      stageEl: stage,
      canvas: { focus() {} },
      win,
      doc,
      nav,
      onSendKey: (k) => sentKeys.push(k),
      onSendMouse: (m) => sentMouse.push(m),
      onToggleDrawer: () => {
        drawerToggles += 1;
      },
      onEmergencyRelease: () => {
        emergencyReleases += 1;
      },
    });

    // Bare F9 MUST be forwarded to host (not intercepted locally)
    assert.equal(isLocalHarmonyChord({ code: 'F9', ctrlKey: false, altKey: false, shiftKey: false }), null);
    win.emit('keydown', { code: 'F9', key: 'F9' });
    win.emit('keyup', { code: 'F9', key: 'F9' });
    assert.equal(sentKeys.length, 2);
    assert.equal(sentKeys[0].vk, 0x78);
    assert.equal(sentKeys[0].down, true);
    assert.equal(sentKeys[1].vk, 0x78);
    assert.equal(sentKeys[1].down, false);
    assert.equal(stage.requestPointerLockCalls, 0);

    // Keyboard lock in fullscreen
    doc.fullscreenElement = stage;
    await ctrl.syncKeyboardLock();
    assert.equal(ctrl.isKeyboardLocked(), true);
    assert.equal(keyboardCalls[0].op, 'lock');

    // Ctrl+Alt+Shift+P toggles pointer lock and is swallowed
    sentKeys.length = 0;
    const pRes = win.emit('keydown', { code: 'KeyP', key: 'P', ctrlKey: true, altKey: true, shiftKey: true });
    win.emit('keyup', { code: 'KeyP', key: 'P', ctrlKey: true, altKey: true, shiftKey: true });
    assert.equal(pRes.prevented, true);
    assert.equal(pRes.stopped, true);
    assert.equal(stage.requestPointerLockCalls, 1);
    assert.equal(sentKeys.some((k) => k.vk === 0x50), false);

    // Ctrl+Alt+Shift+K toggles drawer and is swallowed
    const kRes = win.emit('keydown', { code: 'KeyK', key: 'K', ctrlKey: true, altKey: true, shiftKey: true });
    win.emit('keyup', { code: 'KeyK', key: 'K', ctrlKey: true, altKey: true, shiftKey: true });
    assert.equal(kRes.prevented, true);
    assert.equal(drawerToggles, 1);
    assert.equal(sentKeys.some((k) => k.vk === 0x4b), false);

    // Hold KeyW + mouse left button, then trigger Ctrl+Alt+Shift+Q
    sentKeys.length = 0;
    sentMouse.length = 0;
    doc.pointerLockElement = stage;
    win.emit('keydown', { code: 'KeyW', key: 'w' });
    stage.emit('pointerdown', { pointerType: 'mouse', clientX: 640, clientY: 400, buttons: 1 });
    assert.deepEqual(ctrl.getPressedCodes(), ['KeyW']);
    assert.equal(ctrl.getButtonsMask(), 1);

    win.emit('keydown', { code: 'KeyQ', key: 'Q', ctrlKey: true, altKey: true, shiftKey: true });
    win.emit('keyup', { code: 'KeyQ', key: 'Q', ctrlKey: true, altKey: true, shiftKey: true });
    assert.equal(emergencyReleases, 1);
    assert.deepEqual(ctrl.getPressedCodes(), []);
    assert.equal(ctrl.getButtonsMask(), 0);
    assert.equal(doc.exitPointerLockCalls, 1);
    assert.equal(sentKeys.some((k) => k.vk === 0x57 && k.down === false), true);
    assert.equal(sentKeys.some((k) => k.vk === 0x51), false);
    assert.equal(sentMouse.some((m) => m.buttons === 0), true);

    // Hold KeyA then blur releases it
    sentKeys.length = 0;
    win.emit('keydown', { code: 'KeyA', key: 'a' });
    win.emit('blur');
    assert.deepEqual(ctrl.getPressedCodes(), []);
    assert.equal(sentKeys.some((k) => k.vk === 0x41 && k.down === false), true);

    // Hold KeyD then visibilitychange(hidden=true) releases it
    sentKeys.length = 0;
    win.emit('keydown', { code: 'KeyD', key: 'd' });
    doc.hidden = true;
    doc.emit('visibilitychange');
    assert.deepEqual(ctrl.getPressedCodes(), []);
    assert.equal(sentKeys.some((k) => k.vk === 0x44 && k.down === false), true);

    ctrl.destroy();
  });

  it('coalesces pointermove via rAF, maps letterbox coordinates clamped [0,1], switches to rel under Pointer Lock, and preserves 5-button mask', () => {
    // 1920x1080 video inside 1280x800 MatePad stage:
    // fitScale = min(1280/1920, 800/1080) = 0.66667 -> drawW = 1280, drawH = 720, offY = 40
    const topBar = computeLetterboxNorm({
      clientX: 640,
      clientY: 10, // inside top 40px letterbox
      stageRect: { left: 0, top: 0, width: 1280, height: 800 },
      videoWidth: 1920,
      videoHeight: 1080,
    });
    assert.equal(topBar.xNorm, 0.5);
    assert.equal(topBar.yNorm, 0);

    const bottomBar = computeLetterboxNorm({
      clientX: 1280,
      clientY: 790, // inside bottom 40px letterbox
      stageRect: { left: 0, top: 0, width: 1280, height: 800 },
      videoWidth: 1920,
      videoHeight: 1080,
    });
    assert.equal(bottomBar.xNorm, 1);
    assert.equal(bottomBar.yNorm, 1);

    const stage = {
      ...makeEventTarget(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    };
    const doc = {
      ...makeEventTarget(),
      pointerLockElement: null,
      fullscreenElement: null,
      hidden: false,
      activeElement: null,
    };
    const rafQueue = [];
    const sentMouse = [];

    const ctrl = createHarmonyInputController({
      stageEl: stage,
      doc,
      win: makeEventTarget(),
      getVideoDims: () => ({ width: 1920, height: 1080 }),
      onSendMouse: (m) => sentMouse.push(m),
      raf: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      caf: () => {},
    });

    // Multiple pointermove events coalesce to a single rAF emission
    stage.emit('pointermove', { pointerType: 'mouse', clientX: 100, clientY: 100, buttons: 0 });
    stage.emit('pointermove', { pointerType: 'mouse', clientX: 640, clientY: 400, buttons: 0 });
    assert.equal(sentMouse.length, 0);
    assert.equal(rafQueue.length, 1);
    rafQueue.shift()();
    assert.equal(sentMouse.length, 1);
    assert.equal(sentMouse[0].mode, 'abs');
    assert.ok(Math.abs(sentMouse[0].xNorm - 0.5) < 0.001);
    assert.ok(Math.abs(sentMouse[0].yNorm - 0.5) < 0.001);

    // Exact 5-button mask (X1=8 + X2=16 + Right=2 = 26, high bits masked off)
    stage.emit('pointerdown', { pointerType: 'mouse', clientX: 640, clientY: 400, buttons: 0xff });
    assert.equal(sentMouse[sentMouse.length - 1].buttons, 0x1f);

    // Contextmenu & auxclick prevented
    assert.equal(stage.emit('contextmenu').prevented, true);
    assert.equal(stage.emit('auxclick').prevented, true);

    // Pointer Lock -> relative movement accumulated across coalesced pointermove events
    doc.pointerLockElement = stage;
    doc.emit('pointerlockchange');
    assert.equal(ctrl.isPointerLocked(), true);
    sentMouse.length = 0;
    stage.emit('pointermove', { pointerType: 'mouse', movementX: 10, movementY: -4, buttons: 1 });
    stage.emit('pointermove', { pointerType: 'mouse', movementX: 5, movementY: -6, buttons: 1 });
    rafQueue.shift()();
    assert.equal(sentMouse.length, 1);
    assert.deepEqual(sentMouse[0], { mode: 'rel', dx: 15, dy: -10, buttons: 1 });

    ctrl.destroy();
  });

  it('normalizes wheel deltaMode (0/1/2) with fractional 120-unit accumulator and forwards Ctrl+Wheel', () => {
    const acc = new WheelAccumulator();
    // Pixel mode: 100px = 120 units (vertical sign inverted)
    assert.deepEqual(acc.accumulate(0, 100, 0), { wheelX: 0, wheelY: -120 });
    // Line mode: 3 lines = 120 units
    assert.deepEqual(acc.accumulate(0, -3, 1), { wheelX: 0, wheelY: 120 });
    // Page mode: 1 page = 360 units
    assert.deepEqual(acc.accumulate(1, 1, 2), { wheelX: 360, wheelY: -360 });

    // Fractional remainder accumulates without loss
    acc.reset();
    const r1 = acc.accumulate(0.5, 0.5, 0); // +0.6 / -0.6 -> trunc 0
    assert.deepEqual(r1, { wheelX: 0, wheelY: 0 });
    const r2 = acc.accumulate(0.5, 0.5, 0); // +1.2 / -1.2 -> emits +1 / -1
    assert.deepEqual(r2, { wheelX: 1, wheelY: -1 });

    // Ctrl+Wheel wraps with synthetic ControlLeft down/up when Ctrl not held
    const stage = {
      ...makeEventTarget(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    };
    const events = [];
    const ctrl = createHarmonyInputController({
      stageEl: stage,
      win: makeEventTarget(),
      doc: makeEventTarget(),
      onSendKey: (k) => events.push({ kind: 'key', ...k }),
      onSendMouse: (m) => events.push({ kind: 'mouse', ...m }),
    });

    const wheelRes = stage.emit('wheel', { deltaX: 50, deltaY: -100, deltaMode: 0, ctrlKey: true });
    assert.equal(wheelRes.prevented, true);
    assert.equal(events.length, 3);
    assert.equal(events[0].kind, 'key');
    assert.equal(events[0].vk, 0xa2);
    assert.equal(events[0].down, true);
    assert.equal(events[1].kind, 'mouse');
    assert.equal(events[1].wheelY, 120);
    assert.equal(events[1].wheelX, 60);
    assert.equal(events[2].kind, 'key');
    assert.equal(events[2].vk, 0xa2);
    assert.equal(events[2].down, false);

    ctrl.destroy();
  });

  it('supports Direct Win32 vs Local HarmonyOS IME toggle with ImeBridge and touch tap/long-press/scroll/pinch fallback', async () => {
    const stage = {
      ...makeEventTarget(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    };
    const mediaWrap = { style: {} };
    const ta = makeFakeTextarea();
    const sentKeys = [];
    const sentMouse = [];
    const compEvents = [];
    let now = 1000;

    const ctrl = createHarmonyInputController({
      stageEl: stage,
      mediaWrapEl: mediaWrap,
      imeTextarea: ta,
      ImeBridgeClass: ImeBridge,
      win: makeEventTarget(),
      doc: makeEventTarget(),
      nowFn: () => now,
      onSendKey: (k) => sentKeys.push(k),
      onSendMouse: (m) => sentMouse.push(m),
      onCompositionChange: (st) => compEvents.push(st),
    });

    assert.equal(ctrl.getImeMode(), 'direct');
    assert.equal(ctrl.toggleImeMode(), 'ime');
    assert.equal(ta.focused, true);

    ta.emit('compositionstart');
    ta.emit('compositionupdate', { data: '鸿蒙' });
    ta.emit('compositionend', { data: '鸿蒙平板' });
    assert.equal(compEvents.some((c) => c.active && c.text === '鸿蒙'), true);
    assert.equal(sentKeys.some((k) => k.textUtf8 === '鸿蒙平板'), true);

    // Touch tap -> abs left click
    sentMouse.length = 0;
    stage.emit('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 640, clientY: 400 });
    now += 80;
    stage.emit('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 640, clientY: 400 });
    assert.equal(sentMouse.length, 2);
    assert.equal(sentMouse[0].mode, 'abs');
    assert.equal(sentMouse[0].buttons, 1);
    assert.equal(sentMouse[1].buttons, 0);

    // Two-finger pinch zoom -> updates transform & resetZoom clears it
    stage.emit('pointerdown', { pointerType: 'touch', pointerId: 10, clientX: 500, clientY: 400 });
    stage.emit('pointerdown', { pointerType: 'touch', pointerId: 11, clientX: 600, clientY: 400 });
    stage.emit('pointermove', { pointerType: 'touch', pointerId: 11, clientX: 700, clientY: 400 });
    assert.ok(ctrl.getZoomState().scale > 1.5);
    ctrl.resetZoom();
    assert.equal(ctrl.getZoomState().scale, 1);
    assert.equal(mediaWrap.style.transform, '');

    ctrl.destroy();
  });

  it('enforces same-origin WS URL, per-hostId trusted token persistence, and revocation/disconnect helpers', () => {
    assert.equal(buildSameOriginWsUrl({ protocol: 'https:', host: '192.168.1.10:48443' }), 'wss://192.168.1.10:48443/ws');
    assert.equal(buildSameOriginWsUrl({ protocol: 'http:', host: '127.0.0.1:8080' }), 'ws://127.0.0.1:8080/ws');

    const map = new Map();
    const fakeStorage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };

    assert.equal(
      saveTrustedDevice('host-a', { deviceId: 'dev-1', deviceToken: 'tok-1', hostName: 'LabPC' }, fakeStorage),
      true
    );
    assert.equal(
      saveTrustedDevice('host-b', { deviceId: 'dev-2', deviceToken: 'tok-2', hostName: 'DormPC' }, fakeStorage),
      true
    );
    assert.equal(getTrustedDevice('host-a', fakeStorage).deviceToken, 'tok-1');
    assert.equal(getTrustedDevice('host-b', fakeStorage).deviceToken, 'tok-2');

    assert.equal(isTokenRevocationError('ERR_DEVICE_REVOKED'), true);
    assert.equal(isTokenRevocationError('ERR_INVALID_DEVICE_TOKEN'), true);
    assert.equal(isTokenRevocationError('HOST_STOPPED'), false);

    clearTrustedDevice('host-a', fakeStorage);
    assert.equal(getTrustedDevice('host-a', fakeStorage), null);
    assert.equal(getTrustedDevice('host-b', fakeStorage).deviceToken, 'tok-2');

    for (const reason of [
      'HOST_STOPPED',
      'KICKED_BY_HOST',
      'DEVICE_REVOKED',
      'AUTH_LOCKED',
      'HOST_SLEEP',
      'UDP_BLOCKED',
    ]) {
      const formatted = formatDisconnectReason(reason);
      assert.equal(formatted.code, reason);
      assert.ok(formatted.title.length > 0);
      assert.ok(formatted.desc.length > 0);
    }
  });

  it('captures mouse pointer on pointerdown and clears buttons to 0 on sibling pointerup, pointercancel, and lostpointercapture', () => {
    const captured = new Set();
    const captureLog = [];
    const stage = {
      ...makeEventTarget(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
      setPointerCapture(id) {
        captured.add(id);
        captureLog.push({ op: 'set', id });
      },
      releasePointerCapture(id) {
        captured.delete(id);
        captureLog.push({ op: 'release', id });
      },
      hasPointerCapture(id) {
        return captured.has(id);
      },
    };
    const doc = {
      ...makeEventTarget(),
      pointerLockElement: null,
      fullscreenElement: null,
      hidden: false,
      activeElement: null,
    };
    const sentMouse = [];

    const ctrl = createHarmonyInputController({
      stageEl: stage,
      doc,
      win: makeEventTarget(),
      onSendMouse: (m) => sentMouse.push(m),
      raf: (cb) => {
        cb();
        return 1;
      },
      caf: () => {},
    });

    // 1. Stage pointerdown sets capture -> pointerup over top #dock-hotzone sibling sends buttons:0 & releases capture
    stage.emit('pointerdown', { pointerType: 'mouse', pointerId: 7, clientX: 640, clientY: 400, buttons: 1 });
    assert.equal(captured.has(7), true);
    assert.equal(ctrl.getButtonsMask(), 1);
    stage.emit('pointerup', {
      pointerType: 'mouse',
      pointerId: 7,
      clientX: 640,
      clientY: 2, // top edge sibling #dock-hotzone
      buttons: 0,
    });
    assert.equal(captured.has(7), false);
    assert.equal(ctrl.getButtonsMask(), 0);
    assert.equal(sentMouse[sentMouse.length - 1].buttons, 0);

    // 2. Non-touch pointercancel sends buttons:0 & releases capture
    sentMouse.length = 0;
    stage.emit('pointerdown', { pointerType: 'mouse', pointerId: 8, clientX: 500, clientY: 300, buttons: 2 });
    assert.equal(captured.has(8), true);
    stage.emit('pointercancel', { pointerType: 'mouse', pointerId: 8, buttons: 0 });
    assert.equal(captured.has(8), false);
    assert.equal(ctrl.getButtonsMask(), 0);
    assert.deepEqual(sentMouse[sentMouse.length - 1], { mode: 'rel', dx: 0, dy: 0, buttons: 0 });

    // 3. lostpointercapture sends buttons:0 and clears capture state
    sentMouse.length = 0;
    stage.emit('pointerdown', { pointerType: 'mouse', pointerId: 9, clientX: 500, clientY: 300, buttons: 1 });
    assert.equal(ctrl.getButtonsMask(), 1);
    stage.emit('lostpointercapture', { pointerId: 9 });
    assert.equal(ctrl.getButtonsMask(), 0);
    assert.deepEqual(sentMouse[sentMouse.length - 1], { mode: 'rel', dx: 0, dy: 0, buttons: 0 });

    // 4. Destroy detaches lostpointercapture listener
    sentMouse.length = 0;
    ctrl.destroy();
    stage.emit('lostpointercapture', { pointerId: 9 });
    assert.equal(sentMouse.length, 0);
  });

  it('suppresses ev.repeat for modifier keys and releases non-modifiers before modifiers in releaseAllKeys', () => {
    const win = makeEventTarget();
    const sentKeys = [];
    const ctrl = createHarmonyInputController({
      stageEl: {
        ...makeEventTarget(),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
      },
      win,
      doc: { ...makeEventTarget(), hidden: false, fullscreenElement: null, pointerLockElement: null, activeElement: null },
      onSendKey: (k) => sentKeys.push(k),
    });

    win.emit('keydown', { code: 'ControlLeft', key: 'Control', repeat: false });
    win.emit('keydown', { code: 'ControlLeft', key: 'Control', repeat: true });
    win.emit('keydown', { code: 'AltLeft', key: 'Alt', repeat: false });
    win.emit('keydown', { code: 'AltLeft', key: 'Alt', repeat: true });
    win.emit('keydown', { code: 'KeyC', key: 'c', repeat: false });
    win.emit('keydown', { code: 'KeyC', key: 'c', repeat: true });

    // Modifiers sent once (repeats suppressed), KeyC sent twice (repeat allowed)
    assert.equal(sentKeys.filter((k) => k.vk === 0xa2 && k.down).length, 1);
    assert.equal(sentKeys.filter((k) => k.vk === 0xa4 && k.down).length, 1);
    assert.equal(sentKeys.filter((k) => k.vk === 0x43 && k.down).length, 2);

    // Release order: KeyC (non-modifier) -> AltLeft -> ControlLeft
    sentKeys.length = 0;
    ctrl.releaseAllKeys();
    const releaseVks = sentKeys.filter((k) => k.down === false).map((k) => k.vk);
    assert.deepEqual(releaseVks, [0x43, 0xa4, 0xa2]);

    ctrl.destroy();
  });

  it('throttles HUD updateDiagnostics to <= 4 Hz while rendering first frame and tier changes immediately', () => {
    const els = new Map();
    const makeEl = (testid) => ({
      dataset: { testid },
      textContent: '',
      hidden: false,
      style: {},
      classList: { toggle() {} },
      addEventListener() {},
      removeEventListener() {},
      contains() {
        return false;
      },
      appendChild() {},
      insertBefore() {},
    });
    for (const id of [
      'dock-tier-badge',
      'hud-tier-badge',
      'dock-stats',
      'hud-tier-label',
      'hud-fps-latency',
      'hud-codec-res',
      'hud-frame-counts',
      'hud-error-counts',
      'hud-last-error',
      'drawer-session-summary',
      'harmony-status-banner',
      'status-banner-text',
      'btn-banner-dismiss',
    ]) {
      els.set(`[data-testid="${id}"]`, makeEl(id));
    }
    const createdBtns = [];
    const fakeDoc = {
      ...makeEventTarget(),
      querySelector: (sel) => els.get(sel) || null,
      createElement: (tag) => {
        const node = { ...makeEl(tag), tagName: tag.toUpperCase(), click() { this._onClick?.(); }, addEventListener(t, fn) { if (t === 'click') this._onClick = fn; } };
        createdBtns.push(node);
        return node;
      },
    };

    let now = 1000;
    const ui = createHarmonyUiController({
      doc: fakeDoc,
      isAuthenticated: () => true,
      nowFn: () => now,
      diagThrottleMs: 250,
    });

    // Initial pre-frame call renders immediately
    assert.equal(ui.updateDiagnostics({ tier: 1, framesReceived: 1, framesRendered: 0 }, { fps: 0 }), true);
    assert.equal(ui.getDiagRenderCount(), 1);

    // First rendered frame (16ms later) renders immediately despite < 250ms
    now += 16;
    assert.equal(ui.updateDiagnostics({ tier: 1, framesReceived: 2, framesRendered: 1 }, { fps: 60 }), true);
    assert.equal(ui.getDiagRenderCount(), 2);

    // Next 10 frames within 200ms are throttled (0 immediate DOM writes)
    for (let i = 2; i <= 11; i += 1) {
      now += 16;
      assert.equal(ui.updateDiagnostics({ tier: 1, framesReceived: i + 1, framesRendered: i }, { fps: 60 }), false);
    }
    assert.equal(ui.getDiagRenderCount(), 2);

    // After >= 250ms total elapsed since last render, update runs immediately
    now += 100; // total elapsed = 10*16 + 100 = 260ms
    assert.equal(ui.updateDiagnostics({ tier: 1, framesReceived: 13, framesRendered: 12 }, { fps: 60 }), true);
    assert.equal(ui.getDiagRenderCount(), 3);

    // Tier change renders immediately even within 16ms
    now += 16;
    assert.equal(ui.updateDiagnostics({ tier: 2, framesReceived: 14, framesRendered: 13 }, { fps: 60 }), true);
    assert.equal(ui.getDiagRenderCount(), 4);

    // CA warning banner creates clickable onboarding entry
    let opened = 0;
    const warnMsg = evaluateCaTrustWarning({ isSecureContext: false });
    assert.match(warnMsg, /\/ca\.crt/);
    assert.match(evaluateCaTrustWarning({ isSecureContext: true, swRejected: true }), /\/ca\.crt/);
    assert.equal(evaluateCaTrustWarning({ isSecureContext: true, swRejected: false }), '');
    ui.showStatusBanner(warnMsg, 'warn', { actionLabel: '查看证书向导', onAction: () => { opened += 1; } });
    assert.equal(createdBtns.length, 1);
    createdBtns[0].click();
    assert.equal(opened, 1);

    ui.destroy();
  });

  it('gates pairCode->PIN fallback strictly on ERR_INVALID_PAIR_CODE and preserves original error on ERR_FIXED_PIN_DISABLED', async () => {
    // 1. Retries PIN on ERR_INVALID_PAIR_CODE and succeeds
    const calls1 = [];
    const res1 = await connectWithCodeFallback('123456', async (auth) => {
      calls1.push(auth);
      if (auth.pairCode) {
        const e = new Error('Invalid pair code');
        e.code = 'ERR_INVALID_PAIR_CODE';
        throw e;
      }
      return { ok: true, via: 'pin' };
    });
    assert.deepEqual(calls1, [{ pairCode: '123456' }, { pin: '123456' }]);
    assert.deepEqual(res1, { ok: true, via: 'pin' });

    // 2. Does NOT retry on ERR_AUTH_LOCKED or ERR_AUTH_FAILED
    for (const code of ['ERR_AUTH_LOCKED', 'ERR_AUTH_FAILED', 'ERR_PAIR_REJECTED']) {
      const calls = [];
      await assert.rejects(
        () =>
          connectWithCodeFallback('123456', async (auth) => {
            calls.push(auth);
            const e = new Error(code);
            e.code = code;
            throw e;
          }),
        (err) => err.code === code
      );
      assert.equal(calls.length, 1, `Must not retry on ${code}`);
    }

    // 3. Rethrows original ERR_INVALID_PAIR_CODE if PIN fallback returns ERR_FIXED_PIN_DISABLED
    const calls3 = [];
    await assert.rejects(
      () =>
        connectWithCodeFallback('123456', async (auth) => {
          calls3.push(auth);
          if (auth.pairCode) {
            const e = new Error('Bad pair code');
            e.code = 'ERR_INVALID_PAIR_CODE';
            throw e;
          }
          const e = new Error('Fixed PIN disabled');
          e.code = 'ERR_FIXED_PIN_DISABLED';
          throw e;
        }),
      (err) => err.code === 'ERR_INVALID_PAIR_CODE' && err.message === 'Bad pair code'
    );
    assert.equal(calls3.length, 2);
  });
});
