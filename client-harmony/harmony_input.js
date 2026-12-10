// HarmonyOS Huawei Magnetic Keyboard, Bluetooth Mouse/Trackpad, Pointer Lock,
// Local IME Bridge, and Touch Fallback input controller.

export const CODE_TO_WIN32 = Object.freeze({
  Escape: { scancode: 0x01, extended: false, vk: 0x1b },
  Digit1: { scancode: 0x02, extended: false, vk: 0x31 },
  Digit2: { scancode: 0x03, extended: false, vk: 0x32 },
  Digit3: { scancode: 0x04, extended: false, vk: 0x33 },
  Digit4: { scancode: 0x05, extended: false, vk: 0x34 },
  Digit5: { scancode: 0x06, extended: false, vk: 0x35 },
  Digit6: { scancode: 0x07, extended: false, vk: 0x36 },
  Digit7: { scancode: 0x08, extended: false, vk: 0x37 },
  Digit8: { scancode: 0x09, extended: false, vk: 0x38 },
  Digit9: { scancode: 0x0a, extended: false, vk: 0x39 },
  Digit0: { scancode: 0x0b, extended: false, vk: 0x30 },
  Minus: { scancode: 0x0c, extended: false, vk: 0xbd },
  Equal: { scancode: 0x0d, extended: false, vk: 0xbb },
  Backspace: { scancode: 0x0e, extended: false, vk: 0x08 },
  Tab: { scancode: 0x0f, extended: false, vk: 0x09 },

  KeyQ: { scancode: 0x10, extended: false, vk: 0x51 },
  KeyW: { scancode: 0x11, extended: false, vk: 0x57 },
  KeyE: { scancode: 0x12, extended: false, vk: 0x45 },
  KeyR: { scancode: 0x13, extended: false, vk: 0x52 },
  KeyT: { scancode: 0x14, extended: false, vk: 0x54 },
  KeyY: { scancode: 0x15, extended: false, vk: 0x59 },
  KeyU: { scancode: 0x16, extended: false, vk: 0x55 },
  KeyI: { scancode: 0x17, extended: false, vk: 0x49 },
  KeyO: { scancode: 0x18, extended: false, vk: 0x4f },
  KeyP: { scancode: 0x19, extended: false, vk: 0x50 },
  BracketLeft: { scancode: 0x1a, extended: false, vk: 0xdb },
  BracketRight: { scancode: 0x1b, extended: false, vk: 0xdd },
  Enter: { scancode: 0x1c, extended: false, vk: 0x0d },
  ControlLeft: { scancode: 0x1d, extended: false, vk: 0xa2 },

  KeyA: { scancode: 0x1e, extended: false, vk: 0x41 },
  KeyS: { scancode: 0x1f, extended: false, vk: 0x53 },
  KeyD: { scancode: 0x20, extended: false, vk: 0x44 },
  KeyF: { scancode: 0x21, extended: false, vk: 0x46 },
  KeyG: { scancode: 0x22, extended: false, vk: 0x47 },
  KeyH: { scancode: 0x23, extended: false, vk: 0x48 },
  KeyJ: { scancode: 0x24, extended: false, vk: 0x4a },
  KeyK: { scancode: 0x25, extended: false, vk: 0x4b },
  KeyL: { scancode: 0x26, extended: false, vk: 0x4c },
  Semicolon: { scancode: 0x27, extended: false, vk: 0xba },
  Quote: { scancode: 0x28, extended: false, vk: 0xde },
  Backquote: { scancode: 0x29, extended: false, vk: 0xc0 },
  ShiftLeft: { scancode: 0x2a, extended: false, vk: 0xa0 },
  Backslash: { scancode: 0x2b, extended: false, vk: 0xdc },
  IntlBackslash: { scancode: 0x56, extended: false, vk: 0xe2 },

  KeyZ: { scancode: 0x2c, extended: false, vk: 0x5a },
  KeyX: { scancode: 0x2d, extended: false, vk: 0x58 },
  KeyC: { scancode: 0x2e, extended: false, vk: 0x43 },
  KeyV: { scancode: 0x2f, extended: false, vk: 0x56 },
  KeyB: { scancode: 0x30, extended: false, vk: 0x42 },
  KeyN: { scancode: 0x31, extended: false, vk: 0x4e },
  KeyM: { scancode: 0x32, extended: false, vk: 0x4d },
  Comma: { scancode: 0x33, extended: false, vk: 0xbc },
  Period: { scancode: 0x34, extended: false, vk: 0xbe },
  Slash: { scancode: 0x35, extended: false, vk: 0xbf },
  ShiftRight: { scancode: 0x36, extended: false, vk: 0xa1 },
  NumpadMultiply: { scancode: 0x37, extended: false, vk: 0x6a },
  AltLeft: { scancode: 0x38, extended: false, vk: 0xa4 },
  Space: { scancode: 0x39, extended: false, vk: 0x20 },
  CapsLock: { scancode: 0x3a, extended: false, vk: 0x14 },

  F1: { scancode: 0x3b, extended: false, vk: 0x70 },
  F2: { scancode: 0x3c, extended: false, vk: 0x71 },
  F3: { scancode: 0x3d, extended: false, vk: 0x72 },
  F4: { scancode: 0x3e, extended: false, vk: 0x73 },
  F5: { scancode: 0x3f, extended: false, vk: 0x74 },
  F6: { scancode: 0x40, extended: false, vk: 0x75 },
  F7: { scancode: 0x41, extended: false, vk: 0x76 },
  F8: { scancode: 0x42, extended: false, vk: 0x77 },
  F9: { scancode: 0x43, extended: false, vk: 0x78 },
  F10: { scancode: 0x44, extended: false, vk: 0x79 },
  F11: { scancode: 0x57, extended: false, vk: 0x7a },
  F12: { scancode: 0x58, extended: false, vk: 0x7b },

  F13: { scancode: 0x64, extended: false, vk: 0x7c },
  F14: { scancode: 0x65, extended: false, vk: 0x7d },
  F15: { scancode: 0x66, extended: false, vk: 0x7e },
  F16: { scancode: 0x67, extended: false, vk: 0x7f },
  F17: { scancode: 0x68, extended: false, vk: 0x80 },
  F18: { scancode: 0x69, extended: false, vk: 0x81 },
  F19: { scancode: 0x6a, extended: false, vk: 0x82 },
  F20: { scancode: 0x6b, extended: false, vk: 0x83 },
  F21: { scancode: 0x6c, extended: false, vk: 0x84 },
  F22: { scancode: 0x6d, extended: false, vk: 0x85 },
  F23: { scancode: 0x6e, extended: false, vk: 0x86 },
  F24: { scancode: 0x76, extended: false, vk: 0x87 },

  NumLock: { scancode: 0x45, extended: true, vk: 0x90 },
  ScrollLock: { scancode: 0x46, extended: false, vk: 0x91 },
  Pause: { scancode: 0x45, extended: false, vk: 0x13 },

  Numpad7: { scancode: 0x47, extended: false, vk: 0x67 },
  Numpad8: { scancode: 0x48, extended: false, vk: 0x68 },
  Numpad9: { scancode: 0x49, extended: false, vk: 0x69 },
  NumpadSubtract: { scancode: 0x4a, extended: false, vk: 0x6d },
  Numpad4: { scancode: 0x4b, extended: false, vk: 0x64 },
  Numpad5: { scancode: 0x4c, extended: false, vk: 0x65 },
  Numpad6: { scancode: 0x4d, extended: false, vk: 0x66 },
  NumpadAdd: { scancode: 0x4e, extended: false, vk: 0x6b },
  Numpad1: { scancode: 0x4f, extended: false, vk: 0x61 },
  Numpad2: { scancode: 0x50, extended: false, vk: 0x62 },
  Numpad3: { scancode: 0x51, extended: false, vk: 0x63 },
  Numpad0: { scancode: 0x52, extended: false, vk: 0x60 },
  NumpadDecimal: { scancode: 0x53, extended: false, vk: 0x6e },
  NumpadEqual: { scancode: 0x59, extended: false, vk: 0x92 },
  NumpadEnter: { scancode: 0x1c, extended: true, vk: 0x0d },
  NumpadDivide: { scancode: 0x35, extended: true, vk: 0x6f },

  ControlRight: { scancode: 0x1d, extended: true, vk: 0xa3 },
  PrintScreen: { scancode: 0x37, extended: true, vk: 0x2c },
  AltRight: { scancode: 0x38, extended: true, vk: 0xa5 },
  Home: { scancode: 0x47, extended: true, vk: 0x24 },
  ArrowUp: { scancode: 0x48, extended: true, vk: 0x26 },
  PageUp: { scancode: 0x49, extended: true, vk: 0x21 },
  ArrowLeft: { scancode: 0x4b, extended: true, vk: 0x25 },
  ArrowRight: { scancode: 0x4d, extended: true, vk: 0x27 },
  End: { scancode: 0x4f, extended: true, vk: 0x23 },
  ArrowDown: { scancode: 0x50, extended: true, vk: 0x28 },
  PageDown: { scancode: 0x51, extended: true, vk: 0x22 },
  Insert: { scancode: 0x52, extended: true, vk: 0x2d },
  Delete: { scancode: 0x53, extended: true, vk: 0x2e },
  MetaLeft: { scancode: 0x5b, extended: true, vk: 0x5b },
  MetaRight: { scancode: 0x5c, extended: true, vk: 0x5c },
  OSLeft: { scancode: 0x5b, extended: true, vk: 0x5b },
  OSRight: { scancode: 0x5c, extended: true, vk: 0x5c },
  ContextMenu: { scancode: 0x5d, extended: true, vk: 0x5d },

  AudioVolumeMute: { scancode: 0x20, extended: true, vk: 0xad },
  AudioVolumeDown: { scancode: 0x2e, extended: true, vk: 0xae },
  AudioVolumeUp: { scancode: 0x30, extended: true, vk: 0xaf },
  MediaTrackNext: { scancode: 0x19, extended: true, vk: 0xb0 },
  MediaTrackPrevious: { scancode: 0x10, extended: true, vk: 0xb1 },
  MediaStop: { scancode: 0x24, extended: true, vk: 0xb2 },
  MediaPlayPause: { scancode: 0x22, extended: true, vk: 0xb3 },
});

const KEY_NAME_FALLBACK = Object.freeze({
  Escape: 'Escape',
  Esc: 'Escape',
  Enter: 'Enter',
  Backspace: 'Backspace',
  Tab: 'Tab',
  ' ': 'Space',
  Spacebar: 'Space',
  CapsLock: 'CapsLock',
  NumLock: 'NumLock',
  ScrollLock: 'ScrollLock',
  Pause: 'Pause',
  PrintScreen: 'PrintScreen',
  Insert: 'Insert',
  Delete: 'Delete',
  Del: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Control: 'ControlLeft',
  Shift: 'ShiftLeft',
  Alt: 'AltLeft',
  Meta: 'MetaLeft',
  OS: 'MetaLeft',
  ContextMenu: 'ContextMenu',
  '-': 'Minus',
  '_': 'Minus',
  '=': 'Equal',
  '+': 'Equal',
  '[': 'BracketLeft',
  '{': 'BracketLeft',
  ']': 'BracketRight',
  '}': 'BracketRight',
  '\\': 'Backslash',
  '|': 'Backslash',
  ';': 'Semicolon',
  ':': 'Semicolon',
  "'": 'Quote',
  '"': 'Quote',
  '`': 'Backquote',
  '~': 'Backquote',
  ',': 'Comma',
  '<': 'Comma',
  '.': 'Period',
  '>': 'Period',
  '/': 'Slash',
  '?': 'Slash',
  AudioVolumeMute: 'AudioVolumeMute',
  AudioVolumeDown: 'AudioVolumeDown',
  AudioVolumeUp: 'AudioVolumeUp',
  MediaTrackNext: 'MediaTrackNext',
  MediaTrackPrevious: 'MediaTrackPrevious',
  MediaStop: 'MediaStop',
  MediaPlayPause: 'MediaPlayPause',
});

const SHIFTED_DIGIT_FALLBACK = Object.freeze({
  '!': 'Digit1',
  '@': 'Digit2',
  '#': 'Digit3',
  $: 'Digit4',
  '%': 'Digit5',
  '^': 'Digit6',
  '&': 'Digit7',
  '*': 'Digit8',
  '(': 'Digit9',
  ')': 'Digit0',
});

export const KEYBOARD_LOCK_CODES = Object.freeze([
  'AltLeft',
  'AltRight',
  'Tab',
  'Escape',
  'MetaLeft',
  'MetaRight',
  'ControlLeft',
  'ControlRight',
]);

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
]);

const MODIFIER_VKS = new Set([0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0x5b, 0x5c, 0x10, 0x11, 0x12]);

function isModifierKey(code, vk) {
  return MODIFIER_CODES.has(String(code || '')) || MODIFIER_VKS.has(Number(vk || 0));
}

function modifierReleaseRank(vk) {
  const n = Number(vk || 0);
  if (n === 0xa4 || n === 0xa5 || n === 0x12) return 1; // Alt first
  if (n === 0xa0 || n === 0xa1 || n === 0x10) return 2; // Shift
  if (n === 0x5b || n === 0x5c) return 3; // Win/Meta
  if (n === 0xa2 || n === 0xa3 || n === 0x11) return 4; // Ctrl last
  return 0; // non-modifiers first
}

export function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function mapCodeToWin32(code) {
  return CODE_TO_WIN32[String(code || '')] || null;
}

export function mapKeyEventToWin32(ev) {
  if (!ev) return null;
  const code = String(ev.code || '');
  if (code && CODE_TO_WIN32[code]) {
    return CODE_TO_WIN32[code];
  }

  const key = typeof ev.key === 'string' ? ev.key : '';
  if (key === 'Process' || key === 'Unidentified' || Number(ev.keyCode) === 229) {
    return null;
  }

  if (key) {
    if (ev.location === 2) {
      if (key === 'Control') return CODE_TO_WIN32.ControlRight;
      if (key === 'Shift') return CODE_TO_WIN32.ShiftRight;
      if (key === 'Alt') return CODE_TO_WIN32.AltRight;
      if (key === 'Meta' || key === 'OS') return CODE_TO_WIN32.MetaRight;
    }
    if (KEY_NAME_FALLBACK[key]) {
      return CODE_TO_WIN32[KEY_NAME_FALLBACK[key]];
    }
    if (SHIFTED_DIGIT_FALLBACK[key]) {
      return CODE_TO_WIN32[SHIFTED_DIGIT_FALLBACK[key]];
    }
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key) && CODE_TO_WIN32[key]) {
      return CODE_TO_WIN32[key];
    }
    if (key.length === 1) {
      const upper = key.toUpperCase();
      if (upper >= 'A' && upper <= 'Z') {
        return CODE_TO_WIN32[`Key${upper}`];
      }
      if (upper >= '0' && upper <= '9') {
        return CODE_TO_WIN32[`Digit${upper}`];
      }
    }
  }

  const keyCode = Number(ev.keyCode || 0);
  if (keyCode > 0 && keyCode !== 229) {
    return { scancode: 0, extended: false, vk: keyCode };
  }
  return null;
}

export function computeLetterboxNorm({
  clientX,
  clientY,
  stageRect,
  videoWidth,
  videoHeight,
  zoomScale = 1,
  panX = 0,
  panY = 0,
}) {
  const rawCx = Number(clientX);
  const rawCy = Number(clientY);
  if (!Number.isFinite(rawCx) || !Number.isFinite(rawCy)) {
    return { xNorm: 0.5, yNorm: 0.5 };
  }
  const cw = Math.max(1, Number.isFinite(Number(stageRect?.width)) ? Number(stageRect.width) : 1);
  const ch = Math.max(1, Number.isFinite(Number(stageRect?.height)) ? Number(stageRect.height) : 1);
  const vw = Math.max(1, Number.isFinite(Number(videoWidth)) && Number(videoWidth) > 0 ? Number(videoWidth) : cw);
  const vh = Math.max(1, Number.isFinite(Number(videoHeight)) && Number(videoHeight) > 0 ? Number(videoHeight) : ch);
  const z = Number.isFinite(Number(zoomScale)) ? Math.max(0.01, Number(zoomScale)) : 1;
  const px = Number.isFinite(Number(panX)) ? Number(panX) : 0;
  const py = Number.isFinite(Number(panY)) ? Number(panY) : 0;
  const left = Number.isFinite(Number(stageRect?.left)) ? Number(stageRect.left) : 0;
  const top = Number.isFinite(Number(stageRect?.top)) ? Number(stageRect.top) : 0;

  const fitScale = Math.min(cw / vw, ch / vh);
  const drawW = vw * fitScale;
  const drawH = vh * fitScale;
  const offX = (cw - drawW) / 2;
  const offY = (ch - drawH) / 2;

  const sx = rawCx - left;
  const sy = rawCy - top;
  const ux = (sx - px) / z;
  const uy = (sy - py) / z;

  return {
    xNorm: clamp((ux - offX) / Math.max(1, drawW), 0, 1),
    yNorm: clamp((uy - offY) / Math.max(1, drawH), 0, 1),
  };
}

/**
 * Normalizes WheelEvent deltaMode (0=pixel, 1=line, 2=page) into Win32 120-unit
 * wheel deltas with fractional remainder accumulation for smooth trackpads.
 */
export class WheelAccumulator {
  constructor({ pixelsPerNotch = 100, linesPerNotch = 3, notchesPerPage = 3, unitPerNotch = 120 } = {}) {
    this.pixelsPerNotch = pixelsPerNotch;
    this.linesPerNotch = linesPerNotch;
    this.notchesPerPage = notchesPerPage;
    this.unitPerNotch = unitPerNotch;
    this.accX = 0;
    this.accY = 0;
  }

  _toNotches(delta, deltaMode) {
    const d = Number(delta || 0);
    if (!Number.isFinite(d) || d === 0) return 0;
    if (deltaMode === 1) return d / this.linesPerNotch;
    if (deltaMode === 2) return d * this.notchesPerPage;
    return d / this.pixelsPerNotch;
  }

  accumulate(deltaX = 0, deltaY = 0, deltaMode = 0) {
    const notchesX = this._toNotches(deltaX, deltaMode);
    const notchesY = this._toNotches(deltaY, deltaMode);

    // Win32 WHEEL_DELTA: positive Y scrolls UP (opposite of DOM deltaY); positive X scrolls RIGHT
    this.accY += -notchesY * this.unitPerNotch;
    this.accX += notchesX * this.unitPerNotch;

    const wheelY = Math.trunc(this.accY);
    const wheelX = Math.trunc(this.accX);
    this.accY -= wheelY;
    this.accX -= wheelX;

    return {
      wheelX: Object.is(wheelX, -0) ? 0 : wheelX,
      wheelY: Object.is(wheelY, -0) ? 0 : wheelY,
    };
  }

  reset() {
    this.accX = 0;
    this.accY = 0;
  }
}

export function isLocalHarmonyChord(ev) {
  if (!ev || !ev.ctrlKey || !ev.altKey || !ev.shiftKey) return null;
  const code = String(ev.code || '');
  const key = String(ev.key || '').toUpperCase();
  if (code === 'KeyP' || key === 'P') return 'pointer_capture';
  if (code === 'KeyQ' || key === 'Q') return 'emergency_release';
  if (code === 'KeyK' || key === 'K') return 'toggle_drawer';
  return null;
}

export function createHarmonyInputController({
  stageEl = null,
  mediaWrapEl = null,
  canvas = null,
  video = null,
  dropOverlayEl = null,
  imeTextarea = null,
  ImeBridgeClass = null,
  imeBridge = null,
  onSendMouse = () => {},
  onSendKey = () => {},
  isAuthenticated = () => true,
  getVideoDims = () => ({ width: 1920, height: 1080 }),
  getStageRect = null,
  getInputBlocked = () => false,
  onToggleDrawer = null,
  onPointerLockChange = null,
  onImeModeChange = null,
  onCompositionChange = null,
  onPhysicalPointerChange = null,
  onZoomChange = null,
  onRipple = null,
  onFileDrop = null,
  onEmergencyRelease = null,
  onUserGesture = null,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  nav = typeof navigator !== 'undefined' ? navigator : null,
  raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0),
  caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : (id) => clearTimeout(id),
  nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
} = {}) {
  const pressedKeys = new Map();
  const swallowedChordKeys = new Set();
  const wheelAcc = new WheelAccumulator();

  let imeMode = 'direct'; // 'direct' | 'ime'
  let pointerLocked = false;
  let currentButtonsMask = 0;
  let capturedMousePointerId = null;
  let physicalPointerActive = false;
  let physicalPointerTimer = null;
  let keyboardLocked = false;
  let dragDepth = 0;

  // rAF-coalesced pointermove state
  let moveRafId = null;
  let pendingAbsMove = null;
  let pendingRelDx = 0;
  let pendingRelDy = 0;
  let pendingRelDirty = false;

  // Touch fallback state
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;
  const touchPointers = new Map();
  let touchGesture = null;
  let touchLongPressTimer = null;
  let pinchCooldownUntilMs = 0;

  const lockTarget = stageEl || canvas || null;

  // Optional ImeBridge wiring for Local HarmonyOS IME mode
  let ownImeBridge = null;
  const activeImeBridge =
    imeBridge ||
    (ImeBridgeClass && imeTextarea
      ? (ownImeBridge = new ImeBridgeClass({
          textarea: imeTextarea,
          onSendKey: (cmd) => {
            if (isAuthenticated()) onSendKey(cmd);
          },
        }))
      : null);

  const onCompStart = () => {
    onCompositionChange?.({ active: true, text: '' });
  };
  const onCompUpdate = (ev) => {
    onCompositionChange?.({ active: true, text: String(ev?.data || '') });
  };
  const onCompEnd = () => {
    onCompositionChange?.({ active: false, text: '' });
  };
  if (imeTextarea) {
    imeTextarea.addEventListener('compositionstart', onCompStart);
    imeTextarea.addEventListener('compositionupdate', onCompUpdate);
    imeTextarea.addEventListener('compositionend', onCompEnd);
  }

  function resolveStageRect() {
    if (typeof getStageRect === 'function') return getStageRect();
    if (stageEl && typeof stageEl.getBoundingClientRect === 'function') {
      return stageEl.getBoundingClientRect();
    }
    if (canvas && typeof canvas.getBoundingClientRect === 'function') {
      return canvas.getBoundingClientRect();
    }
    return { left: 0, top: 0, width: 1280, height: 800 };
  }

  function mapClientEvent(ev) {
    const dims = getVideoDims();
    return computeLetterboxNorm({
      clientX: ev.clientX,
      clientY: ev.clientY,
      stageRect: resolveStageRect(),
      videoWidth: dims.width,
      videoHeight: dims.height,
      zoomScale,
      panX,
      panY,
    });
  }

  function markPhysicalPointerActive() {
    if (!physicalPointerActive) {
      physicalPointerActive = true;
      onPhysicalPointerChange?.(true);
    }
    if (physicalPointerTimer) clearTimeout(physicalPointerTimer);
    physicalPointerTimer = setTimeout(() => {
      physicalPointerTimer = null;
      if (physicalPointerActive) {
        physicalPointerActive = false;
        onPhysicalPointerChange?.(false);
      }
    }, 10000);
    physicalPointerTimer.unref?.();
  }

  function clearTouchLongPress() {
    if (touchLongPressTimer) {
      clearTimeout(touchLongPressTimer);
      touchLongPressTimer = null;
    }
  }

  function flushPendingMove() {
    if (moveRafId !== null) {
      caf(moveRafId);
      moveRafId = null;
    }
    if (!isAuthenticated()) {
      pendingAbsMove = null;
      pendingRelDx = 0;
      pendingRelDy = 0;
      pendingRelDirty = false;
      return;
    }
    if (pointerLocked && pendingRelDirty) {
      const dx = Math.round(pendingRelDx);
      const dy = Math.round(pendingRelDy);
      pendingRelDx = 0;
      pendingRelDy = 0;
      pendingRelDirty = false;
      if (dx !== 0 || dy !== 0) {
        onSendMouse({ mode: 'rel', dx, dy, buttons: currentButtonsMask });
      }
      return;
    }
    if (!pointerLocked && pendingAbsMove) {
      const { xNorm, yNorm } = pendingAbsMove;
      pendingAbsMove = null;
      onSendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
    }
  }

  function scheduleMoveFlush() {
    if (moveRafId !== null) return;
    moveRafId = raf(() => {
      moveRafId = null;
      flushPendingMove();
    });
  }

  function updateButtonsMask(ev) {
    if (typeof ev?.buttons === 'number') {
      currentButtonsMask = ev.buttons & 0x1f;
    }
    return currentButtonsMask;
  }

  function releaseMousePointerCapture(pointerId = capturedMousePointerId) {
    if (pointerId === null || pointerId === undefined) return;
    if (capturedMousePointerId === pointerId) {
      capturedMousePointerId = null;
    }
    try {
      if (
        typeof stageEl?.releasePointerCapture === 'function' &&
        (typeof stageEl?.hasPointerCapture !== 'function' || stageEl.hasPointerCapture(pointerId))
      ) {
        stageEl.releasePointerCapture(pointerId);
      }
    } catch {
      // ignore if capture was already released
    }
  }

  function releaseAllKeys(reason = '') {
    if (moveRafId !== null) {
      caf(moveRafId);
      moveRafId = null;
    }
    pendingAbsMove = null;
    pendingRelDx = 0;
    pendingRelDy = 0;
    pendingRelDirty = false;
    wheelAcc.reset();
    releaseMousePointerCapture();

    if (pressedKeys.size > 0) {
      const entries = Array.from(pressedKeys.values()).reverse();
      pressedKeys.clear();
      const nonModifiers = [];
      const modifiers = [];
      for (const mapped of entries) {
        if (modifierReleaseRank(mapped.vk) > 0) modifiers.push(mapped);
        else nonModifiers.push(mapped);
      }
      modifiers.sort((a, b) => modifierReleaseRank(a.vk) - modifierReleaseRank(b.vk));
      if (isAuthenticated()) {
        for (const mapped of [...nonModifiers, ...modifiers]) {
          onSendKey({ ...mapped, down: false });
        }
      }
    }
    if (currentButtonsMask !== 0) {
      currentButtonsMask = 0;
      if (isAuthenticated()) {
        onSendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
      }
    }
    if (reason === 'chord_q') {
      exitPointerLock();
      unlockKeyboard();
      onEmergencyRelease?.();
    }
  }

  async function syncKeyboardLock() {
    const isFs = Boolean(doc?.fullscreenElement);
    if (!isFs || imeMode !== 'direct') {
      unlockKeyboard();
      return false;
    }
    try {
      if (typeof nav?.keyboard?.lock === 'function') {
        await nav.keyboard.lock(KEYBOARD_LOCK_CODES);
        keyboardLocked = true;
        return true;
      }
    } catch {
      // Best-effort: ArkWeb/browser may deny keyboard.lock outside fullscreen
    }
    return false;
  }

  function unlockKeyboard() {
    if (!keyboardLocked && typeof nav?.keyboard?.unlock !== 'function') return;
    keyboardLocked = false;
    try {
      nav?.keyboard?.unlock?.();
    } catch {
      // ignore
    }
  }

  async function requestPointerLock() {
    if (!lockTarget || typeof lockTarget.requestPointerLock !== 'function') {
      return false;
    }
    try {
      await lockTarget.requestPointerLock({ unadjustedMovement: true });
      return true;
    } catch {
      try {
        await lockTarget.requestPointerLock();
        return true;
      } catch {
        return false;
      }
    }
  }

  function exitPointerLock() {
    if (doc?.pointerLockElement && typeof doc.exitPointerLock === 'function') {
      try {
        doc.exitPointerLock();
      } catch {
        // ignore
      }
    }
  }

  async function togglePointerLock() {
    if (doc?.pointerLockElement === lockTarget) {
      exitPointerLock();
      return false;
    }
    return requestPointerLock();
  }

  function setImeMode(mode) {
    const next = mode === 'ime' ? 'ime' : 'direct';
    if (imeMode === next) {
      if (next === 'ime') activeImeBridge?.focus?.();
      return imeMode;
    }
    releaseAllKeys('ime_mode_switch');
    imeMode = next;
    if (imeMode === 'ime') {
      unlockKeyboard();
      activeImeBridge?.focus?.();
    } else {
      activeImeBridge?.blur?.();
      onCompositionChange?.({ active: false, text: '' });
      canvas?.focus?.({ preventScroll: true });
      syncKeyboardLock().catch(() => {});
    }
    onImeModeChange?.(imeMode);
    return imeMode;
  }

  function toggleImeMode() {
    return setImeMode(imeMode === 'direct' ? 'ime' : 'direct');
  }

  function resetZoom() {
    zoomScale = 1;
    panX = 0;
    panY = 0;
    if (mediaWrapEl?.style) {
      mediaWrapEl.style.transform = '';
    }
    onZoomChange?.({ scale: 1, panX: 0, panY: 0 });
  }

  async function sendHotkeyCombo(codes) {
    if (!isAuthenticated() || !Array.isArray(codes) || codes.length === 0) return false;
    const mapped = codes.map((c) => mapCodeToWin32(c)).filter(Boolean);
    if (mapped.length === 0) return false;
    try {
      for (const k of mapped) {
        onSendKey({ ...k, down: true });
      }
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      if (isAuthenticated()) {
        for (let i = mapped.length - 1; i >= 0; i -= 1) {
          onSendKey({ ...mapped[i], down: false });
        }
      }
    }
    return true;
  }

  // ---- Keyboard Handlers ----
  function isFormElementFocused() {
    const active = doc?.activeElement;
    if (!active || active === imeTextarea || active === canvas || active === stageEl) return false;
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(String(active.tagName || '').toUpperCase());
  }

  function handleKeyDown(ev) {
    const chord = isLocalHarmonyChord(ev);
    if (chord) {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      const keyId = String(ev.code || ev.key || '').toUpperCase();
      swallowedChordKeys.add(keyId);
      if (chord === 'emergency_release') {
        releaseAllKeys('chord_q');
      } else if (chord === 'pointer_capture') {
        releaseAllKeys('chord_p');
        togglePointerLock().catch(() => {});
      } else if (chord === 'toggle_drawer') {
        releaseAllKeys('chord_k');
        onToggleDrawer?.();
      }
      return;
    }

    if (getInputBlocked() || !isAuthenticated() || isFormElementFocused()) return;

    // In local IME mode, let ImeBridge handle textarea events
    if (imeMode === 'ime') return;

    if (ev.isComposing || ev.key === 'Process' || ev.keyCode === 229) return;

    const mapped = mapKeyEventToWin32(ev);
    if (!mapped) return;

    if (ev.repeat && isModifierKey(ev.code, mapped.vk)) {
      ev.preventDefault?.();
      return;
    }

    ev.preventDefault?.();
    const keyId = String(ev.code || `vk_${mapped.vk}`);
    pressedKeys.set(keyId, mapped);
    onSendKey({ ...mapped, down: true });
  }

  function handleKeyUp(ev) {
    const chordKeyId = String(ev.code || ev.key || '').toUpperCase();
    if (swallowedChordKeys.has(chordKeyId)) {
      swallowedChordKeys.delete(chordKeyId);
      ev.preventDefault?.();
      ev.stopPropagation?.();
      return;
    }

    const mapped = mapKeyEventToWin32(ev);
    const keyId = String(ev.code || (mapped ? `vk_${mapped.vk}` : ''));
    const held = pressedKeys.get(keyId);
    if (!held && (getInputBlocked() || imeMode === 'ime')) return;

    pressedKeys.delete(keyId);
    const target = held || mapped;
    if (target && isAuthenticated()) {
      ev.preventDefault?.();
      onSendKey({ ...target, down: false });
    }
  }

  // ---- Touch Fallback Handlers ----
  function emitTouchClick(button, norm) {
    if (!isAuthenticated()) return;
    const bit = button === 'right' ? 2 : 1;
    onSendMouse({ mode: 'abs', xNorm: norm.xNorm, yNorm: norm.yNorm, buttons: bit });
    onSendMouse({ mode: 'abs', xNorm: norm.xNorm, yNorm: norm.yNorm, buttons: 0 });
  }

  function handleTouchDown(ev) {
    ev.preventDefault?.();
    const now = nowFn();
    touchPointers.set(ev.pointerId, {
      id: ev.pointerId,
      x: ev.clientX,
      y: ev.clientY,
      startX: ev.clientX,
      startY: ev.clientY,
      startMs: now,
    });

    if (touchPointers.size === 1) {
      if (now < pinchCooldownUntilMs) {
        touchGesture = { kind: 'cooldown' };
        return;
      }
      const startNorm = mapClientEvent(ev);
      touchGesture = {
        kind: 'single',
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        lastX: ev.clientX,
        lastY: ev.clientY,
        startMs: now,
        moved: false,
        dragging: false,
        longPressed: false,
        startNorm,
      };
      clearTouchLongPress();
      touchLongPressTimer = setTimeout(() => {
        touchLongPressTimer = null;
        if (touchGesture?.kind === 'single' && !touchGesture.moved) {
          touchGesture.longPressed = true;
          onRipple?.({ clientX: touchGesture.startX, clientY: touchGesture.startY });
          emitTouchClick('right', touchGesture.startNorm);
        }
      }, 450);
      return;
    }

    if (touchPointers.size === 2) {
      clearTouchLongPress();
      if (touchGesture?.kind === 'single' && touchGesture.dragging && isAuthenticated()) {
        onSendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
      }
      const pts = Array.from(touchPointers.values());
      const cx = (pts[0].x + pts[1].x) / 2;
      const cy = (pts[0].y + pts[1].y) / 2;
      const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      touchGesture = {
        kind: 'two',
        startMs: now,
        startCx: cx,
        startCy: cy,
        lastCx: cx,
        lastCy: cy,
        startDist: dist,
        startScale: zoomScale,
        startPanX: panX,
        startPanY: panY,
        subMode: 'pending',
        maxTravel: 0,
      };
    }
  }

  function handleTouchMove(ev) {
    const pt = touchPointers.get(ev.pointerId);
    if (!pt) return;
    pt.x = ev.clientX;
    pt.y = ev.clientY;
    if (!touchGesture || touchGesture.kind === 'cooldown') return;

    if (touchGesture.kind === 'single' && ev.pointerId === touchGesture.pointerId) {
      const dist = Math.hypot(ev.clientX - touchGesture.startX, ev.clientY - touchGesture.startY);
      if (!touchGesture.moved && dist >= 10) {
        touchGesture.moved = true;
        clearTouchLongPress();
        if (!touchGesture.longPressed) {
          touchGesture.dragging = true;
          const norm = mapClientEvent(ev);
          if (isAuthenticated()) {
            onSendMouse({ mode: 'abs', xNorm: norm.xNorm, yNorm: norm.yNorm, buttons: 1 });
          }
        }
      } else if (touchGesture.moved && !touchGesture.longPressed && isAuthenticated()) {
        const norm = mapClientEvent(ev);
        onSendMouse({
          mode: 'abs',
          xNorm: norm.xNorm,
          yNorm: norm.yNorm,
          buttons: touchGesture.dragging ? 1 : 0,
        });
      }
      touchGesture.lastX = ev.clientX;
      touchGesture.lastY = ev.clientY;
      return;
    }

    if (touchGesture.kind === 'two' && touchPointers.size >= 2) {
      const pts = Array.from(touchPointers.values());
      const cx = (pts[0].x + pts[1].x) / 2;
      const cy = (pts[0].y + pts[1].y) / 2;
      const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const distDelta = Math.abs(dist - touchGesture.startDist);
      const ratio = dist / touchGesture.startDist;
      const centroidTravel = Math.hypot(cx - touchGesture.startCx, cy - touchGesture.startCy);
      touchGesture.maxTravel = Math.max(touchGesture.maxTravel, centroidTravel, distDelta);

      if (touchGesture.subMode === 'pending') {
        if (distDelta >= 24 && Math.abs(ratio - 1) >= 0.2) {
          touchGesture.subMode = 'pinch';
        } else if (centroidTravel >= 12) {
          touchGesture.subMode = 'scroll';
        }
      }

      if (touchGesture.subMode === 'pinch') {
        const rect = resolveStageRect();
        const nextScale = clamp(touchGesture.startScale * ratio, 1.0, 4.0);
        const anchorX = touchGesture.startCx - (rect.left || 0);
        const anchorY = touchGesture.startCy - (rect.top || 0);
        const curAnchorX = cx - (rect.left || 0);
        const curAnchorY = cy - (rect.top || 0);
        const factor = nextScale / Math.max(0.01, touchGesture.startScale);
        let nextPanX = curAnchorX - (anchorX - touchGesture.startPanX) * factor;
        let nextPanY = curAnchorY - (anchorY - touchGesture.startPanY) * factor;
        nextPanX = clamp(nextPanX, rect.width * (1 - nextScale), 0);
        nextPanY = clamp(nextPanY, rect.height * (1 - nextScale), 0);
        if (nextScale <= 1.01) {
          nextPanX = 0;
          nextPanY = 0;
        }
        zoomScale = nextScale;
        panX = nextPanX;
        panY = nextPanY;
        if (mediaWrapEl?.style) {
          mediaWrapEl.style.transform =
            zoomScale <= 1.01 ? '' : `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
        }
        onZoomChange?.({ scale: zoomScale, panX, panY });
      } else if (touchGesture.subMode === 'scroll' && isAuthenticated()) {
        const dCx = cx - touchGesture.lastCx;
        const dCy = cy - touchGesture.lastCy;
        const { wheelX, wheelY } = wheelAcc.accumulate(dCx * 2.5, -dCy * 2.5, 0);
        if (wheelX !== 0 || wheelY !== 0) {
          onSendMouse({ mode: 'rel', dx: 0, dy: 0, wheelY, wheelX, buttons: 0 });
        }
      }
      touchGesture.lastCx = cx;
      touchGesture.lastCy = cy;
    }
  }

  function handleTouchEnd(ev, cancelled = false) {
    touchPointers.delete(ev.pointerId);
    const now = nowFn();

    if (touchGesture?.kind === 'single' && ev.pointerId === touchGesture.pointerId) {
      clearTouchLongPress();
      const g = touchGesture;
      touchGesture = null;
      if (!g.longPressed) {
        if (g.dragging && isAuthenticated()) {
          const norm = mapClientEvent({
            clientX: Number.isFinite(ev?.clientX) ? ev.clientX : g.lastX,
            clientY: Number.isFinite(ev?.clientY) ? ev.clientY : g.lastY,
          });
          onSendMouse({ mode: 'abs', xNorm: norm.xNorm, yNorm: norm.yNorm, buttons: 0 });
        } else if (!cancelled && !g.moved && now - g.startMs < 250) {
          emitTouchClick('left', g.startNorm);
        }
      }
      return;
    }

    if (touchGesture?.kind === 'two' && touchPointers.size < 2) {
      const g = touchGesture;
      if (!cancelled && g.subMode === 'pending' && now - g.startMs < 250 && g.maxTravel < 12) {
        const norm = mapClientEvent({ clientX: g.lastCx, clientY: g.lastCy });
        emitTouchClick('right', norm);
      }
      if (g.subMode === 'pinch') {
        pinchCooldownUntilMs = now + 120;
      }
      touchGesture = touchPointers.size === 0 ? null : { kind: 'cooldown' };
    } else if (touchPointers.size === 0) {
      touchGesture = null;
    }
  }

  // ---- Mouse / Trackpad Pointer Handlers ----
  function handlePointerDown(ev) {
    onUserGesture?.();
    if (getInputBlocked()) return;
    if (ev.pointerType === 'touch') {
      handleTouchDown(ev);
      return;
    }
    markPhysicalPointerActive();
    ev.preventDefault?.();
    if (imeMode === 'direct') {
      canvas?.focus?.({ preventScroll: true });
    } else {
      activeImeBridge?.focus?.();
    }
    if (!isAuthenticated()) return;
    if (!pointerLocked && typeof ev.pointerId === 'number') {
      try {
        stageEl?.setPointerCapture?.(ev.pointerId);
        capturedMousePointerId = ev.pointerId;
      } catch {
        // ignore if pointer capture is unsupported
      }
    }
    flushPendingMove();
    updateButtonsMask(ev);
    if (pointerLocked) {
      onSendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: currentButtonsMask });
    } else {
      const { xNorm, yNorm } = mapClientEvent(ev);
      onSendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
    }
  }

  function handlePointerMove(ev) {
    if (getInputBlocked()) return;
    if (ev.pointerType === 'touch') {
      handleTouchMove(ev);
      return;
    }
    markPhysicalPointerActive();
    if (!isAuthenticated()) return;
    updateButtonsMask(ev);
    if (pointerLocked) {
      pendingRelDx += Number(ev.movementX || 0);
      pendingRelDy += Number(ev.movementY || 0);
      pendingRelDirty = true;
    } else {
      pendingAbsMove = mapClientEvent(ev);
    }
    scheduleMoveFlush();
  }

  function handlePointerUp(ev) {
    if (ev.pointerType === 'touch') {
      handleTouchEnd(ev, false);
      return;
    }
    markPhysicalPointerActive();
    flushPendingMove();
    updateButtonsMask(ev);
    if (currentButtonsMask === 0 || ev.pointerId === capturedMousePointerId) {
      releaseMousePointerCapture(ev.pointerId);
    }
    if (!isAuthenticated()) return;
    if (pointerLocked) {
      onSendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: currentButtonsMask });
    } else {
      const { xNorm, yNorm } = mapClientEvent(ev);
      onSendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
    }
  }

  function handlePointerCancel(ev) {
    if (ev.pointerType === 'touch') {
      handleTouchEnd(ev, true);
      return;
    }
    flushPendingMove();
    releaseMousePointerCapture(ev.pointerId);
    const hadButtons = currentButtonsMask !== 0;
    currentButtonsMask = 0;
    if (isAuthenticated() && hadButtons) {
      onSendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
    }
  }

  function handleLostPointerCapture(ev) {
    if (ev && touchPointers.has(ev.pointerId)) return;
    if (ev && ev.pointerId === capturedMousePointerId) {
      capturedMousePointerId = null;
    } else if (!ev) {
      capturedMousePointerId = null;
    }
    flushPendingMove();
    const hadButtons = currentButtonsMask !== 0;
    currentButtonsMask = 0;
    if (isAuthenticated() && hadButtons) {
      onSendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
    }
  }

  function handleWheel(ev) {
    if (getInputBlocked()) return;
    ev.preventDefault?.();
    if (!isAuthenticated()) return;
    markPhysicalPointerActive();
    flushPendingMove();

    const { wheelX, wheelY } = wheelAcc.accumulate(ev.deltaX, ev.deltaY, ev.deltaMode);
    if (wheelX === 0 && wheelY === 0) return;

    // Synthesize Ctrl wrap for trackpad pinch-zoom (browser sets ctrlKey=true without physical Ctrl down)
    const ctrlAlreadyHeld =
      pressedKeys.has('ControlLeft') || pressedKeys.has('ControlRight');
    const needSyntheticCtrl = Boolean(ev.ctrlKey) && !ctrlAlreadyHeld;

    if (needSyntheticCtrl) {
      onSendKey({ ...CODE_TO_WIN32.ControlLeft, down: true });
    }
    onSendMouse({
      mode: 'rel',
      dx: 0,
      dy: 0,
      wheelY,
      wheelX,
      buttons: currentButtonsMask,
    });
    if (needSyntheticCtrl) {
      onSendKey({ ...CODE_TO_WIN32.ControlLeft, down: false });
    }
  }

  function handleContextMenu(ev) {
    ev.preventDefault?.();
  }

  function handleAuxClick(ev) {
    ev.preventDefault?.();
  }

  function handlePointerLockChange() {
    pointerLocked = Boolean(lockTarget && doc?.pointerLockElement === lockTarget);
    onPointerLockChange?.(pointerLocked);
  }

  function handleFullscreenChange() {
    syncKeyboardLock().catch(() => {});
  }

  function handleWindowBlur() {
    releaseAllKeys('blur');
  }

  function handleVisibilityChange() {
    if (doc?.hidden) {
      releaseAllKeys('visibilitychange');
    }
  }

  // Drag-and-drop file upload onto stage
  const setDropOverlay = (visible) => {
    if (dropOverlayEl) dropOverlayEl.hidden = !visible;
  };
  const handleDragEnter = (ev) => {
    if (!ev.dataTransfer?.types?.includes?.('Files')) return;
    ev.preventDefault?.();
    dragDepth += 1;
    setDropOverlay(true);
  };
  const handleDragOver = (ev) => {
    if (!ev.dataTransfer?.types?.includes?.('Files')) return;
    ev.preventDefault?.();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  };
  const handleDragLeave = (ev) => {
    if (!ev.dataTransfer?.types?.includes?.('Files')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDropOverlay(false);
  };
  const handleDrop = (ev) => {
    if (!ev.dataTransfer?.files || ev.dataTransfer.files.length === 0) return;
    ev.preventDefault?.();
    dragDepth = 0;
    setDropOverlay(false);
    const file = ev.dataTransfer.files[0];
    if (file) onFileDrop?.(file);
  };

  if (stageEl) {
    stageEl.addEventListener('pointerdown', handlePointerDown);
    stageEl.addEventListener('pointermove', handlePointerMove);
    stageEl.addEventListener('pointerup', handlePointerUp);
    stageEl.addEventListener('pointercancel', handlePointerCancel);
    stageEl.addEventListener('lostpointercapture', handleLostPointerCapture);
    stageEl.addEventListener('wheel', handleWheel, { passive: false });
    stageEl.addEventListener('contextmenu', handleContextMenu);
    stageEl.addEventListener('auxclick', handleAuxClick);
    stageEl.addEventListener('dragenter', handleDragEnter);
    stageEl.addEventListener('dragover', handleDragOver);
    stageEl.addEventListener('dragleave', handleDragLeave);
    stageEl.addEventListener('drop', handleDrop);
  }
  if (win) {
    win.addEventListener('keydown', handleKeyDown);
    win.addEventListener('keyup', handleKeyUp);
    win.addEventListener('blur', handleWindowBlur);
  }
  if (doc) {
    doc.addEventListener('pointerlockchange', handlePointerLockChange);
    doc.addEventListener('fullscreenchange', handleFullscreenChange);
    doc.addEventListener('visibilitychange', handleVisibilityChange);
  }

  function destroy() {
    releaseAllKeys('destroy');
    clearTouchLongPress();
    if (physicalPointerTimer) {
      clearTimeout(physicalPointerTimer);
      physicalPointerTimer = null;
    }
    unlockKeyboard();
    if (imeTextarea) {
      imeTextarea.removeEventListener('compositionstart', onCompStart);
      imeTextarea.removeEventListener('compositionupdate', onCompUpdate);
      imeTextarea.removeEventListener('compositionend', onCompEnd);
    }
    ownImeBridge?.destroy?.();
    if (stageEl) {
      stageEl.removeEventListener('pointerdown', handlePointerDown);
      stageEl.removeEventListener('pointermove', handlePointerMove);
      stageEl.removeEventListener('pointerup', handlePointerUp);
      stageEl.removeEventListener('pointercancel', handlePointerCancel);
      stageEl.removeEventListener('lostpointercapture', handleLostPointerCapture);
      stageEl.removeEventListener('wheel', handleWheel);
      stageEl.removeEventListener('contextmenu', handleContextMenu);
      stageEl.removeEventListener('auxclick', handleAuxClick);
      stageEl.removeEventListener('dragenter', handleDragEnter);
      stageEl.removeEventListener('dragover', handleDragOver);
      stageEl.removeEventListener('dragleave', handleDragLeave);
      stageEl.removeEventListener('drop', handleDrop);
    }
    if (win) {
      win.removeEventListener('keydown', handleKeyDown);
      win.removeEventListener('keyup', handleKeyUp);
      win.removeEventListener('blur', handleWindowBlur);
    }
    if (doc) {
      doc.removeEventListener('pointerlockchange', handlePointerLockChange);
      doc.removeEventListener('fullscreenchange', handleFullscreenChange);
      doc.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  }

  return {
    releaseAllKeys,
    syncKeyboardLock,
    unlockKeyboard,
    requestPointerLock,
    exitPointerLock,
    togglePointerLock,
    setImeMode,
    toggleImeMode,
    resetZoom,
    sendHotkeyCombo,
    flushPendingMove,
    destroy,
    // Expose event handlers for direct unit testing
    handleKeyDown,
    handleKeyUp,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleLostPointerCapture,
    handleWheel,
    handleContextMenu,
    handleAuxClick,
    handleWindowBlur,
    handleVisibilityChange,
    getImeMode: () => imeMode,
    isPointerLocked: () => pointerLocked,
    isKeyboardLocked: () => keyboardLocked,
    isPhysicalPointerActive: () => physicalPointerActive,
    getButtonsMask: () => currentButtonsMask,
    getPressedCodes: () => Array.from(pressedKeys.keys()),
    getZoomState: () => ({ scale: zoomScale, panX, panY }),
  };
}
