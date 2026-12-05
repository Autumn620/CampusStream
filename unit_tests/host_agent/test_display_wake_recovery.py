"""Regression tests for unattended reboot display-wake & ddagrab capture recovery."""

from __future__ import annotations

import ctypes
import io
from pathlib import Path
import threading
import time

import pytest

from agent import CrpcWriter, HostAgent
import capture_encode
from capture_encode import (
    ES_CONTINUOUS,
    ES_DISPLAY_REQUIRED,
    ES_SYSTEM_REQUIRED,
    VideoCaptureEngine,
    VideoFrameEvent,
)
from input_win32 import INPUT_MOUSE, MOUSEEVENTF_MOVE
from nal_parser import ParsedAccessUnit
from presets import resolve_preset


def test_ddagrab_clean_timeout_wakes_display_without_cpu_fallback_and_recovers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    frames: list[VideoFrameEvent] = []
    statuses: list[tuple[str, dict]] = []
    wake_calls = {"count": 0}

    def _wake() -> dict:
        wake_calls["count"] += 1
        return {"ok": True, "call": wake_calls["count"]}

    attempts = {"count": 0}
    recovered_ev = threading.Event()

    class _FakeDdagrabWakeWorker:
        def __init__(self, *, worker_id: int, preset, use_cpu: bool, on_au, on_exit, **_kwargs) -> None:
            attempts["count"] += 1
            self.attempt = attempts["count"]
            self.worker_id = worker_id
            self.preset = preset
            self.use_cpu = use_cpu
            self.on_au = on_au
            self.on_exit = on_exit
            self.stderr_lines: list[str] = []
            self.first_keyframe_event = threading.Event()
            self.ready_or_exit_event = threading.Event()
            self.exited_event = threading.Event()
            self._stop = threading.Event()
            self.frames_emitted = 0
            self.last_frame_mono = time.monotonic()
            # Clean running process (poll() is None) waiting on static/DPMS desktop on attempts 1..2
            self.proc = type("_Proc", (), {"stdin": None, "poll": lambda _s: None})()

            if self.attempt >= 3:
                def _emit_after_wake() -> None:
                    time.sleep(0.02)
                    if self._stop.is_set():
                        return
                    au = ParsedAccessUnit(
                        payload=b"\x00\x00\x00\x01\x67\x64\x00\x20\x00\x00\x00\x01\x68\xeb\xef\x20\x00\x00\x00\x01\x65\x88\x84\x21",
                        is_keyframe=True,
                        nal_types=(7, 8, 5),
                        had_param_sets=True,
                        stripped_bytes=0,
                    )
                    self.frames_emitted = 1
                    self.last_frame_mono = time.monotonic()
                    self.first_keyframe_event.set()
                    self.ready_or_exit_event.set()
                    self.on_au(self, au, 1000, 1200, 1400)
                    recovered_ev.set()

                threading.Thread(target=_emit_after_wake, daemon=True).start()

        def stop(self) -> None:
            self._stop.set()
            self.exited_event.set()
            self.ready_or_exit_event.set()

    monkeypatch.setattr(capture_encode, "_EncoderWorker", _FakeDdagrabWakeWorker)

    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
        ffmpeg_exe=Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe"),
        display_resolver=lambda _did=None: {
            "id": r"\\.\DISPLAY1",
            "rect": {"x": 0, "y": 0, "width": 1920, "height": 1080},
            "ddagrabOutputIdx": 0,
        },
        desktop_probe_fn=lambda: ("Default", 0),
        display_wake_fn=_wake,
        first_frame_timeout_s=0.25,
        wake_retry_timeout_s=0.25,
        wake_retry_interval_s=0.04,
    )

    try:
        res = engine.start_stream(preset_id="balanced", encoder_mode="auto", source="ddagrab")
        assert res["ok"] is True
        assert res["displayWaking"] is True
        assert res["encoderMode"] == "nvenc"
        assert engine.is_streaming is True
        assert engine.is_waiting_for_display_wake is True
        assert engine.active_encoder_mode == "nvenc"
        # Called before spawn, mid-wait nudge, and on clean timeout
        assert wake_calls["count"] >= 3
        assert any(t == "DISPLAY_WAKING" for t, _ in statuses)
        assert not any(t == "ENCODER_FALLBACK_CPU" for t, _ in statuses)
        assert not any(t == "CAPTURE_ERROR" for t, _ in statuses)

        assert recovered_ev.wait(timeout=3.0), f"Did not recover from DISPLAY_WAKING; statuses={statuses}"
        assert len(frames) >= 1
        assert frames[0].is_keyframe is True
        assert engine.is_streaming is True
        assert engine.is_waiting_for_display_wake is False
        assert engine.active_encoder_mode == "nvenc"
        assert not any(t == "ENCODER_FALLBACK_CPU" for t, _ in statuses)
        assert not any(t == "CAPTURE_ERROR" for t, _ in statuses)
    finally:
        engine.stop_stream()


def test_ddagrab_nvenc_error_still_falls_back_to_cpu_libx264(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    frames: list[VideoFrameEvent] = []
    statuses: list[tuple[str, dict]] = []
    wake_calls = {"count": 0}
    seen_use_cpu: list[bool] = []

    class _FakeNvencFailThenCpuWorker:
        def __init__(self, *, worker_id: int, preset, use_cpu: bool, on_au, on_exit, **_kwargs) -> None:
            seen_use_cpu.append(use_cpu)
            self.worker_id = worker_id
            self.preset = preset
            self.use_cpu = use_cpu
            self.on_au = on_au
            self.on_exit = on_exit
            self.stderr_lines: list[str] = []
            self.first_keyframe_event = threading.Event()
            self.ready_or_exit_event = threading.Event()
            self.exited_event = threading.Event()
            self._stop = threading.Event()
            self.frames_emitted = 0
            self.last_frame_mono = time.monotonic()
            rc_val = None if use_cpu else 1
            self.proc = type("_Proc", (), {"stdin": None, "poll": lambda _s: rc_val})()

            def _run() -> None:
                time.sleep(0.01)
                if self._stop.is_set():
                    return
                if not use_cpu:
                    self.stderr_lines.append("[h264_nvenc] OpenEncodeSessionEx failed: unsupported device")
                    self.exited_event.set()
                    self.ready_or_exit_event.set()
                    return
                au = ParsedAccessUnit(
                    payload=b"\x00\x00\x00\x01\x65\x88\x84\x21",
                    is_keyframe=True,
                    nal_types=(5,),
                    had_param_sets=False,
                    stripped_bytes=0,
                )
                self.frames_emitted = 1
                self.first_keyframe_event.set()
                self.ready_or_exit_event.set()
                self.on_au(self, au, 1000, 1100, 1200)

            threading.Thread(target=_run, daemon=True).start()

        def stop(self) -> None:
            self._stop.set()
            self.exited_event.set()
            self.ready_or_exit_event.set()

    monkeypatch.setattr(capture_encode, "_EncoderWorker", _FakeNvencFailThenCpuWorker)

    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
        ffmpeg_exe=Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe"),
        display_resolver=lambda _did=None: {
            "id": r"\\.\DISPLAY1",
            "rect": {"x": 0, "y": 0, "width": 1920, "height": 1080},
            "ddagrabOutputIdx": 0,
        },
        desktop_probe_fn=lambda: ("Default", 0),
        display_wake_fn=lambda: wake_calls.__setitem__("count", wake_calls["count"] + 1) or {"ok": True},
        first_frame_timeout_s=0.4,
    )

    try:
        res = engine.start_stream(preset_id="smooth", encoder_mode="auto", source="ddagrab")
        assert res["ok"] is True
        assert res["encoderMode"] == "cpu"
        assert res["preset"]["codec"] == "libx264"
        assert seen_use_cpu == [False, True]
        assert any(t == "ENCODER_FALLBACK_CPU" for t, _ in statuses)
        assert not any(t == "DISPLAY_WAKING" for t, _ in statuses)
        assert len(frames) >= 1
    finally:
        engine.stop_stream()


def test_start_stream_stale_display_falls_back_to_primary_and_retries_zero_displays(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Stale saved display_id -> KeyError -> fallback to primary display
    wake_calls = {"count": 0}
    resolver_args: list[str | None] = []

    def _stale_then_primary(display_id: str | None) -> dict:
        resolver_args.append(display_id)
        if display_id is not None:
            raise KeyError(f"Display '{display_id}' not found")
        return {
            "id": r"\\.\DISPLAY1",
            "rect": {"x": 0, "y": 0, "width": 2560, "height": 1440},
            "ddagrabOutputIdx": 0,
        }

    class _InstantSuccessWorker:
        def __init__(self, *, worker_id: int, preset, use_cpu: bool, on_au, **_kwargs) -> None:
            self.worker_id = worker_id
            self.preset = preset
            self.use_cpu = use_cpu
            self.stderr_lines: list[str] = []
            self.first_keyframe_event = threading.Event()
            self.ready_or_exit_event = threading.Event()
            self.exited_event = threading.Event()
            self._stop = threading.Event()
            self.frames_emitted = 1
            self.last_frame_mono = time.monotonic()
            self.proc = type("_Proc", (), {"stdin": None, "poll": lambda _s: None})()
            au = ParsedAccessUnit(
                payload=b"\x00\x00\x00\x01\x65\x88\x84\x21",
                is_keyframe=True,
                nal_types=(5,),
                had_param_sets=False,
                stripped_bytes=0,
            )
            self.first_keyframe_event.set()
            self.ready_or_exit_event.set()
            on_au(self, au, 1000, 1100, 1200)

        def stop(self) -> None:
            self.exited_event.set()
            self.ready_or_exit_event.set()

    monkeypatch.setattr(capture_encode, "_EncoderWorker", _InstantSuccessWorker)

    engine = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda _t, _d: None,
        ffmpeg_exe=Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe"),
        display_resolver=_stale_then_primary,
        desktop_probe_fn=lambda: ("Default", 0),
        display_wake_fn=lambda: wake_calls.__setitem__("count", wake_calls["count"] + 1) or {"ok": True},
    )
    try:
        res = engine.start_stream(display_id=r"\\.\DISPLAY9", preset_id="balanced", source="ddagrab")
        assert res["ok"] is True
        assert res["displayId"] == r"\\.\DISPLAY1"
        assert resolver_args == [r"\\.\DISPLAY9", None]
    finally:
        engine.stop_stream()

    # 2. Temporary 0 active displays on boot -> calls display_wake_fn and retries briefly
    boot_calls = {"n": 0}
    wake_calls["count"] = 0
    monkeypatch.setattr(capture_encode.time, "sleep", lambda _s: None)

    def _zero_displays_then_ready(_display_id: str | None) -> dict:
        boot_calls["n"] += 1
        if boot_calls["n"] < 3:
            raise RuntimeError("No active attached displays found")
        return {
            "id": r"\\.\DISPLAY1",
            "rect": {"x": 0, "y": 0, "width": 1920, "height": 1080},
            "ddagrabOutputIdx": 0,
        }

    engine2 = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda _t, _d: None,
        ffmpeg_exe=Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe"),
        display_resolver=_zero_displays_then_ready,
        desktop_probe_fn=lambda: ("Default", 0),
        display_wake_fn=lambda: wake_calls.__setitem__("count", wake_calls["count"] + 1) or {"ok": True},
    )
    try:
        res2 = engine2.start_stream(preset_id="balanced", source="ddagrab")
        assert res2["ok"] is True
        assert res2["displayId"] == r"\\.\DISPLAY1"
        assert boot_calls["n"] == 3
        assert wake_calls["count"] >= 2
    finally:
        engine2.stop_stream()

    # 3. HostAgent updates _target_rect when video_engine falls back to primary display
    import agent as agent_mod

    writer = CrpcWriter(io.BytesIO())
    host_agent = HostAgent(writer)
    try:
        monkeypatch.setattr(
            agent_mod,
            "get_display_by_id",
            lambda did=None: (
                {"id": r"\\.\DISPLAY1", "rect": {"x": 100, "y": 50, "width": 1920, "height": 1080}}
                if did in (None, r"\\.\DISPLAY1")
                else (_ for _ in ()).throw(KeyError(f"missing {did}"))
            ),
        )
        monkeypatch.setattr(
            host_agent.video_engine,
            "start_stream",
            lambda **_kw: {"ok": True, "displayId": r"\\.\DISPLAY1", "preset": resolve_preset("smooth").to_dict()},
        )
        r = host_agent.handle_command({
            "id": 1,
            "cmd": "start_stream",
            "displayId": r"\\.\DISPLAY9",
            "presetId": "smooth",
            "audioEnabled": False,
        })
        assert r["ok"] is True
        assert host_agent._get_target_rect() == {"x": 100, "y": 50, "width": 1920, "height": 1080}
    finally:
        host_agent.cleanup()
        writer.close()


def test_default_wake_display_win32_calls_and_testpattern_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    exec_states: list[int] = []
    sent_inputs: list[list] = []
    invalidated: list[tuple] = []

    class _FakeKernel32:
        class SetThreadExecutionState:
            argtypes = []
            restype = None

            def __new__(cls, flags: int) -> int:
                exec_states.append(int(flags))
                return 0x80000000

    class _FakeUser32:
        class InvalidateRect:
            argtypes = []
            restype = None

            def __new__(cls, hwnd, rect, erase: bool) -> int:
                invalidated.append((hwnd, rect, bool(erase)))
                return 1

    orig_windll = ctypes.WinDLL

    def _fake_windll(name: str, *args, **kwargs):
        if name.lower() == "kernel32":
            return _FakeKernel32()
        if name.lower() == "user32":
            return _FakeUser32()
        return orig_windll(name, *args, **kwargs)

    monkeypatch.setattr(capture_encode.ctypes, "WinDLL", _fake_windll)
    monkeypatch.setattr(
        capture_encode,
        "_default_send_input",
        lambda inputs: sent_inputs.append(list(inputs)) or (len(inputs), 0),
    )

    # 1. testpattern must NEVER call _default_wake_display or SetThreadExecutionState
    engine_tp = VideoCaptureEngine(on_frame=lambda _f: None, on_status=lambda _t, _d: None)
    try:
        engine_tp.start_stream(preset_id="smooth", encoder_mode="cpu", source="testpattern")
        assert exec_states == []
        assert sent_inputs == []
        assert invalidated == []
    finally:
        engine_tp.stop_stream()
    assert exec_states == []

    # 2. ddagrab default wake sets ES_CONTINUOUS|ES_SYSTEM_REQUIRED|ES_DISPLAY_REQUIRED,
    #    sends 0-px MOUSEEVENTF_MOVE SendInput, invalidates desktop, and stop_stream restores ES_CONTINUOUS.
    engine_dda = VideoCaptureEngine(on_frame=lambda _f: None, on_status=lambda _t, _d: None)
    engine_dda._source = "ddagrab"
    wake_res = engine_dda._default_wake_display()
    assert wake_res["ok"] is True
    assert wake_res["sendInputSent"] == 1
    assert wake_res["invalidated"] is True
    assert exec_states == [ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED]
    assert len(sent_inputs) == 1 and len(sent_inputs[0]) == 1
    inp = sent_inputs[0][0]
    assert inp.type == INPUT_MOUSE
    assert inp.DUMMYUNIONNAME.mi.dwFlags == MOUSEEVENTF_MOVE
    assert inp.DUMMYUNIONNAME.mi.dx == 0 and inp.DUMMYUNIONNAME.mi.dy == 0
    assert invalidated == [(None, None, False)]

    engine_dda.stop_stream()
    assert exec_states == [
        ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED,
        ES_CONTINUOUS,
    ]
