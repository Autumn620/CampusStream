"""Tests for pure-ctypes Win32 + DXGI display enumeration (F1.1)."""

from __future__ import annotations

import pytest

from display_win32 import (
    CDS_RESET,
    CDS_TEST,
    CDS_UPDATEREGISTRY,
    DISP_CHANGE_SUCCESSFUL,
    DM_DISPLAYFREQUENCY,
    get_display_by_id,
    list_displays,
    set_display_refresh_rate,
)
import display_win32


def test_list_displays_active_primary() -> None:
    displays = list_displays(include_detached=False)
    assert len(displays) >= 1

    primary = next((d for d in displays if d["isPrimary"]), None)
    assert primary is not None
    assert primary["id"].startswith(r"\\.\DISPLAY")
    assert primary["attached"] is True
    assert primary["rect"]["width"] >= 640
    assert primary["rect"]["height"] >= 480
    assert primary["workRect"]["width"] <= primary["rect"]["width"]
    assert primary["dpi"] >= 96
    assert primary["scale"] >= 1.0
    assert primary["hz"] > 0
    assert primary["hzExact"] > 0
    assert isinstance(primary["supportedHz"], list)
    assert len(primary["supportedHz"]) >= 1
    assert primary["supportedHz"] == sorted(primary["supportedHz"])
    assert primary["hz"] in primary["supportedHz"]
    assert len(primary["adapterName"]) > 0
    assert primary["dxgiAdapterIdx"] == 0
    assert primary["ddagrabOutputIdx"] == 0


def test_get_display_by_id_default_and_unknown() -> None:
    primary = get_display_by_id(None)
    assert primary["id"].startswith(r"\\.\DISPLAY")
    same = get_display_by_id(primary["id"])
    assert same["id"] == primary["id"]

    with pytest.raises(KeyError):
        get_display_by_id(r"\\.\DISPLAY999")


def test_set_display_refresh_rate_validation_and_mocked_win32_apply(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_disp = {
        "id": r"\\.\DISPLAY1",
        "name": "FakeMonitor",
        "rect": {"x": 0, "y": 0, "width": 2560, "height": 1440},
        "workRect": {"x": 0, "y": 0, "width": 2560, "height": 1400},
        "dpi": 96,
        "scale": 1.0,
        "hz": 60,
        "hzExact": 60.0,
        "supportedHz": [60, 120, 240],
        "isPrimary": True,
        "attached": True,
        "adapterName": "Fake GPU",
        "dxgiAdapterIdx": 0,
        "ddagrabOutputIdx": 0,
    }
    monkeypatch.setattr(display_win32, "get_display_by_id", lambda _did=None: dict(fake_disp))

    # Reject unsupported / invalid Hz values before touching Win32
    calls: list[tuple[str, int, int, int, int, int]] = []

    def _fake_cds_ex(dev_name: str, dm, flags: int) -> int:
        calls.append(
            (
                dev_name,
                int(dm.dmFields),
                int(dm.dmDisplayFrequency),
                int(dm.dmPelsWidth),
                int(dm.dmPelsHeight),
                int(flags),
            )
        )
        return DISP_CHANGE_SUCCESSFUL

    monkeypatch.setattr(display_win32, "_change_display_settings_ex", _fake_cds_ex)

    for bad_hz in (999, 144, 0, -60, True, 60.5):
        with pytest.raises(ValueError):
            set_display_refresh_rate(r"\\.\DISPLAY1", bad_hz)  # type: ignore[arg-type]
    assert calls == []

    # Valid switch to 120Hz: mock EnumDisplaySettingsW current mode to 2560x1440@60Hz
    orig_enum = display_win32._user32.EnumDisplaySettingsW

    def _fake_enum(dev_name, mode_idx, dm_ptr):
        if mode_idx == display_win32.ENUM_CURRENT_SETTINGS:
            dm_obj = display_win32.DEVMODEW.from_address(
                display_win32.ctypes.addressof(dm_ptr._obj)
            )
            dm_obj.dmPelsWidth = 2560
            dm_obj.dmPelsHeight = 1440
            dm_obj.dmBitsPerPel = 32
            dm_obj.dmDisplayFrequency = 60
            return 1
        return orig_enum(dev_name, mode_idx, dm_ptr)

    monkeypatch.setattr(display_win32._user32, "EnumDisplaySettingsW", _fake_enum)

    res = set_display_refresh_rate(r"\\.\DISPLAY1", 120)
    assert res["ok"] is True
    assert res["changed"] is True
    assert res["hz"] == 120
    assert res["previousHz"] == 60
    assert res["width"] == 2560
    assert res["height"] == 1440
    assert len(calls) == 2
    # First call: CDS_TEST; second call: CDS_UPDATEREGISTRY | CDS_RESET; resolution untouched
    assert calls[0] == (r"\\.\DISPLAY1", DM_DISPLAYFREQUENCY, 120, 2560, 1440, CDS_TEST)
    assert calls[1] == (
        r"\\.\DISPLAY1",
        DM_DISPLAYFREQUENCY,
        120,
        2560,
        1440,
        CDS_UPDATEREGISTRY | CDS_RESET,
    )
