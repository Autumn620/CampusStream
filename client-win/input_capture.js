import { mapCodeToWin32 } from '/shared/ime_bridge.js';

export const SHORTCUT_PREFIX_META = Object.freeze({
  ctrl_alt_shift: {
    id: 'ctrl_alt_shift',
    label: 'Ctrl+Alt+Shift+',
    matches: (ev) => Boolean(ev.ctrlKey && ev.altKey && ev.shiftKey),
  },
  alt_shift: {
    id: 'alt_shift',
    label: 'Alt+Shift+',
    matches: (ev) => Boolean(!ev.ctrlKey && ev.altKey && ev.shiftKey),
  },
});

export function getShortcutPrefixLabel(prefixId) {
  return (SHORTCUT_PREFIX_META[prefixId] || SHORTCUT_PREFIX_META.ctrl_alt_shift).label;
}

export function createInputCaptureController({
  canvas,
  stageEl,
  dropOverlayEl,
  btnPointerLock,
  streamClient,
  hud,
  getDrawerOpen,
  getDialogOpen,
  getShortcutPrefix,
  onCloseDrawer,
  onToggleToolbar,
  onToggleFullscreen,
  onStateSync,
  onFileDrop,
  showToast,
}) {
  let hotkeyCaptureEnabled = true;
  let pointerLocked = false;
  let currentButtonsMask = 0;
  let dragDepth = 0;
  const pressedCodes = new Set();

  function computeNormCoords(ev) {
    const rect = canvas.getBoundingClientRect();
    const cw = Math.max(1, rect.width);
    const ch = Math.max(1, rect.height);
    const vw = streamClient.metrics.width || canvas.width || cw;
    const vh = streamClient.metrics.height || canvas.height || ch;

    const scale = Math.min(cw / vw, ch / vh);
    const drawW = vw * scale;
    const drawH = vh * scale;
    const offX = (cw - drawW) / 2;
    const offY = (ch - drawH) / 2;

    const xNorm = Math.min(1, Math.max(0, (ev.clientX - rect.left - offX) / Math.max(1, drawW)));
    const yNorm = Math.min(1, Math.max(0, (ev.clientY - rect.top - offY) / Math.max(1, drawH)));
    return { xNorm, yNorm };
  }

  function updateButtonsMaskFromEvent(ev) {
    if (typeof ev.buttons === 'number') {
      currentButtonsMask = ev.buttons & 0x1f;
    }
    return currentButtonsMask;
  }

  function releaseAllHeldKeys(reason = '') {
    if (pressedCodes.size > 0) {
      for (const code of Array.from(pressedCodes)) {
        const mapped = mapCodeToWin32(code);
        if (mapped && streamClient.authenticated) {
          streamClient.sendKey({ ...mapped, down: false });
        }
      }
      pressedCodes.clear();
    }
    if (currentButtonsMask !== 0 && streamClient.authenticated) {
      currentButtonsMask = 0;
      streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
    }
    if (reason) {
      showToast(reason);
    }
  }

  async function setHotkeyCapture(enabled) {
    hotkeyCaptureEnabled = Boolean(enabled);
    hud.setCaptureActive(hotkeyCaptureEnabled);
    onStateSync?.();
    if (!hotkeyCaptureEnabled) {
      const prefixLabel = getShortcutPrefixLabel(getShortcutPrefix?.());
      releaseAllHeldKeys(`已释放键鼠控制 (${prefixLabel}Q) — 点击 Hotkey 按钮可恢复接管`);
      if (document.pointerLockElement === canvas) {
        try {
          document.exitPointerLock();
        } catch {
          // ignore
        }
      }
      try {
        navigator.keyboard?.unlock?.();
      } catch {
        // ignore
      }
    } else {
      canvas.focus({ preventScroll: true });
      try {
        await navigator.keyboard?.lock?.([
          'AltLeft',
          'AltRight',
          'Tab',
          'Escape',
          'MetaLeft',
          'MetaRight',
          'ControlLeft',
          'ControlRight',
        ]);
      } catch {
        // Keyboard Lock may reject outside fullscreen; standard window key capture still works
      }
    }
  }

  async function togglePointerLock() {
    if (document.pointerLockElement === canvas) {
      document.exitPointerLock();
      return;
    }
    try {
      await canvas.requestPointerLock({ unadjustedMovement: true });
    } catch {
      try {
        await canvas.requestPointerLock();
      } catch {
        showToast('当前窗口上下文暂不支持锁定相对鼠标');
      }
    }
  }

  function matchesConfiguredPrefix(ev) {
    const id = getShortcutPrefix?.() || 'ctrl_alt_shift';
    const meta = SHORTCUT_PREFIX_META[id] || SHORTCUT_PREFIX_META.ctrl_alt_shift;
    return meta.matches(ev);
  }

  canvas.addEventListener('pointerdown', (ev) => {
    canvas.focus({ preventScroll: true });
    if (getDrawerOpen?.()) onCloseDrawer?.();
    if (!streamClient.authenticated) return;
    updateButtonsMaskFromEvent(ev);
    if (pointerLocked) {
      streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: currentButtonsMask });
    } else {
      const { xNorm, yNorm } = computeNormCoords(ev);
      streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
    }
  });

  canvas.addEventListener('pointerup', (ev) => {
    if (!streamClient.authenticated) return;
    updateButtonsMaskFromEvent(ev);
    if (pointerLocked) {
      streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: currentButtonsMask });
    } else {
      const { xNorm, yNorm } = computeNormCoords(ev);
      streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
    }
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (!streamClient.authenticated) return;
    updateButtonsMaskFromEvent(ev);
    if (pointerLocked) {
      const dx = Math.round(ev.movementX || 0);
      const dy = Math.round(ev.movementY || 0);
      if (dx !== 0 || dy !== 0) {
        streamClient.sendMouse({ mode: 'rel', dx, dy, buttons: currentButtonsMask });
      }
    } else {
      const { xNorm, yNorm } = computeNormCoords(ev);
      streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
    }
  });

  canvas.addEventListener(
    'wheel',
    (ev) => {
      if (!streamClient.authenticated) return;
      ev.preventDefault();
      const wheelY = ev.deltaY ? Math.round(-Math.sign(ev.deltaY) * 120) : 0;
      const wheelX = ev.deltaX ? Math.round(Math.sign(ev.deltaX) * 120) : 0;
      streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, wheelY, wheelX, buttons: currentButtonsMask });
    },
    { passive: false }
  );

  canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());

  document.addEventListener('pointerlockchange', () => {
    pointerLocked = document.pointerLockElement === canvas;
    if (btnPointerLock) {
      btnPointerLock.classList.toggle('cs-btn-active', pointerLocked);
      btnPointerLock.textContent = pointerLocked ? 'Pointer Locked' : 'Pointer Lock';
    }
    onStateSync?.();
  });

  window.addEventListener('keydown', (ev) => {
    if (getDialogOpen?.()) return;

    if (getDrawerOpen?.() && ev.code === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      onCloseDrawer?.();
      return;
    }

    // Universal emergency release: Ctrl+Alt+Shift+Q always works, plus configured prefix + Q
    const isUniversalEscape = ev.ctrlKey && ev.altKey && ev.shiftKey && ev.code === 'KeyQ';
    if (isUniversalEscape || (matchesConfiguredPrefix(ev) && ev.code === 'KeyQ')) {
      ev.preventDefault();
      ev.stopPropagation();
      setHotkeyCapture(false);
      return;
    }

    if (matchesConfiguredPrefix(ev) && ev.code === 'KeyK') {
      ev.preventDefault();
      ev.stopPropagation();
      onToggleToolbar?.();
      return;
    }

    if (matchesConfiguredPrefix(ev) && ev.code === 'KeyF') {
      ev.preventDefault();
      ev.stopPropagation();
      onToggleFullscreen?.();
      return;
    }

    if (ev.code === 'F9' && !ev.ctrlKey && !ev.altKey) {
      ev.preventDefault();
      togglePointerLock();
      return;
    }

    if (getDrawerOpen?.()) return;
    if (!hotkeyCaptureEnabled || !streamClient.authenticated) return;
    if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
      return;
    }

    const mapped = mapCodeToWin32(ev.code);
    if (!mapped) return;
    ev.preventDefault();
    pressedCodes.add(ev.code);
    streamClient.sendKey({ ...mapped, down: true });
  });

  window.addEventListener('keyup', (ev) => {
    if (getDialogOpen?.()) return;
    if (!pressedCodes.has(ev.code) && !hotkeyCaptureEnabled) return;
    const mapped = mapCodeToWin32(ev.code);
    pressedCodes.delete(ev.code);
    if (mapped && streamClient.authenticated) {
      ev.preventDefault();
      streamClient.sendKey({ ...mapped, down: false });
    }
  });

  window.addEventListener('blur', () => releaseAllHeldKeys());
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseAllHeldKeys();
  });

  // Drag-and-drop file upload onto remote stage
  const dropTarget = stageEl || canvas;
  const setDropOverlay = (visible) => {
    if (dropOverlayEl) dropOverlayEl.hidden = !visible;
  };
  dropTarget?.addEventListener('dragenter', (ev) => {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
    dragDepth += 1;
    setDropOverlay(true);
  });
  dropTarget?.addEventListener('dragover', (ev) => {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  });
  dropTarget?.addEventListener('dragleave', (ev) => {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDropOverlay(false);
  });
  dropTarget?.addEventListener('drop', (ev) => {
    if (!ev.dataTransfer?.files || ev.dataTransfer.files.length === 0) return;
    ev.preventDefault();
    dragDepth = 0;
    setDropOverlay(false);
    const file = ev.dataTransfer.files[0];
    if (file) onFileDrop?.(file);
  });

  return {
    releaseAllHeldKeys,
    setHotkeyCapture,
    togglePointerLock,
    isCaptureEnabled: () => hotkeyCaptureEnabled,
    isPointerLocked: () => pointerLocked,
    getPressedCodes: () => Array.from(pressedCodes),
  };
}
