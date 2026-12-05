# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller --onedir build specification for CampusStream Host Agent."""

from pathlib import Path
from PyInstaller.utils.hooks import collect_all

spec_dir = Path(SPECPATH).resolve()

datas = [
    (str(spec_dir / "presets.json"), "."),
    (str(spec_dir / "presets.json"), "host-agent"),
]
binaries = []
hiddenimports = [
    "audio_capture",
    "capture_encode",
    "clipboard_win32",
    "clock",
    "display_win32",
    "ffmpeg_setup",
    "input_win32",
    "nal_parser",
    "presets",
    "test_pattern",
    "ctypes",
    "ctypes.wintypes",
    "msvcrt",
    "pycaw.pycaw",
    "comtypes.client",
    "comtypes.gen",
    "comtypes.server",
    "comtypes.stream",
]

for pkg in ("av", "numpy", "psutil", "comtypes", "pyaudiowpatch", "pycaw"):
    pkg_datas, pkg_bins, pkg_hidden = collect_all(pkg)
    datas.extend(pkg_datas)
    binaries.extend(pkg_bins)
    hiddenimports.extend(pkg_hidden)

hiddenimports = sorted(set(hiddenimports))

excludes = [
    "tkinter",
    "_tkinter",
    "matplotlib",
    "scipy",
    "PIL",
    "Pillow",
    "pytest",
    "_pytest",
    "PyQt5",
    "PyQt6",
    "PySide2",
    "PySide6",
    "IPython",
    "jupyter",
    "notebook",
]

a = Analysis(
    [str(spec_dir / "agent.py")],
    pathex=[str(spec_dir)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=excludes,
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="campus-host-agent",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="campus-host-agent",
)
