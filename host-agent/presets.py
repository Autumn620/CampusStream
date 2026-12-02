"""Quality preset loader and validation for CampusStream host-agent."""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
from typing import Any

PRESETS_FILE = Path(__file__).resolve().with_name("presets.json")
MAX_ALLOWED_BITRATE_KBPS = 250_000
MIN_ALLOWED_BITRATE_KBPS = 500
VALID_CODECS = {"h264_nvenc", "hevc_nvenc", "libx264", "h264", "hevc"}


@dataclass(frozen=True)
class StreamPreset:
    id: str
    index: int
    label: str
    width: int
    height: int
    fps: int
    bitrate_kbps: int
    codec: str
    rc: str
    native: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "index": self.index,
            "label": self.label,
            "width": self.width,
            "height": self.height,
            "fps": self.fps,
            "bitrateKbps": self.bitrate_kbps,
            "codec": self.codec,
            "rc": self.rc,
            "native": self.native,
        }


def load_presets_config(path: Path | str | None = None) -> dict[str, Any]:
    target = Path(path) if path is not None else PRESETS_FILE
    with target.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if "presets" not in data or not isinstance(data["presets"], dict):
        raise ValueError(f"Invalid presets config in {target}: missing 'presets' map")
    return data


def list_presets(path: Path | str | None = None) -> list[dict[str, Any]]:
    cfg = load_presets_config(path)
    items = list(cfg["presets"].values())
    items.sort(key=lambda item: int(item.get("index", 0)))
    return items


def normalize_codec_name(codec: str | None, fallback: str = "h264_nvenc") -> str:
    if not codec:
        return fallback
    c = str(codec).strip().lower()
    if c == "h264":
        return "h264_nvenc"
    if c == "hevc":
        return "hevc_nvenc"
    if c not in VALID_CODECS:
        raise ValueError(f"Unsupported codec '{codec}'; expected one of {sorted(VALID_CODECS)}")
    return c


def resolve_preset(
    preset_id: str | None = None,
    *,
    width: int | None = None,
    height: int | None = None,
    fps: int | None = None,
    bitrate_kbps: int | None = None,
    codec: str | None = None,
    native_rect: dict[str, int] | None = None,
    config_path: Path | str | None = None,
) -> StreamPreset:
    cfg = load_presets_config(config_path)
    presets_map: dict[str, dict[str, Any]] = cfg["presets"]
    pid = preset_id or cfg.get("defaultPresetId", "balanced")
    if pid not in presets_map:
        raise KeyError(f"Unknown presetId '{pid}'; available: {sorted(presets_map)}")

    raw = presets_map[pid]
    is_native = bool(raw.get("native", False))
    resolved_w = int(width) if width is not None else (
        int(native_rect["width"]) if (is_native and native_rect and "width" in native_rect) else int(raw["width"])
    )
    resolved_h = int(height) if height is not None else (
        int(native_rect["height"]) if (is_native and native_rect and "height" in native_rect) else int(raw["height"])
    )
    resolved_fps = int(fps) if fps is not None else int(raw["fps"])
    resolved_kbps = int(bitrate_kbps) if bitrate_kbps is not None else int(raw["bitrateKbps"])
    resolved_codec = normalize_codec_name(codec, fallback=str(raw.get("codec", "h264_nvenc")))

    max_kbps = int(cfg.get("maxBitrateKbps", MAX_ALLOWED_BITRATE_KBPS))
    min_kbps = int(cfg.get("minBitrateKbps", MIN_ALLOWED_BITRATE_KBPS))
    if not (min_kbps <= resolved_kbps <= max_kbps):
        raise ValueError(
            f"bitrateKbps={resolved_kbps} out of allowed range [{min_kbps}, {max_kbps}]"
        )
    if not (10 <= resolved_fps <= 240):
        raise ValueError(f"fps={resolved_fps} out of allowed range [10, 240]")
    if resolved_w < 128 or resolved_h < 128 or (resolved_w % 2 != 0) or (resolved_h % 2 != 0):
        raise ValueError(
            f"Invalid resolution {resolved_w}x{resolved_h}: must be even integers >= 128"
        )

    return StreamPreset(
        id=pid,
        index=int(raw.get("index", 0)),
        label=str(raw.get("label", pid)),
        width=resolved_w,
        height=resolved_h,
        fps=resolved_fps,
        bitrate_kbps=resolved_kbps,
        codec=resolved_codec,
        rc=str(raw.get("rc", "cbr")),
        native=is_native,
    )
