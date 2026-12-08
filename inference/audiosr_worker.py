"""Resident AudioSR worker for the Post server.

Runs in inference/.venv-audiosr, spawned by post_server.py and kept alive so
AudioSR weights ("basic" / "speech") stay resident across upscale jobs instead
of reloading PyTorch + checkpoints on every request.

Protocol (matching moss_sfx_worker.py):
  Jobs arrive as JSON lines on stdin; each reply is one line on stdout prefixed
  with REPLY_PREFIX (libraries write progress/chatter to stdout/stderr too).

Commands:
  {"cmd": "load",    "id": "...", "model_name": "basic" | "speech"}
  {"cmd": "upscale", "id": "...", "input_path": "...", "output_path": "...",
                     "model_name": "basic" | "speech", "ddim_steps": 50,
                     "guidance_scale": 3.5, "seed": 0}
  {"cmd": "status",  "id": "..."}
  {"cmd": "unload",  "id": "..."}

Replies:
  Startup: {"ready": true}
  Result:  {"id": "...", "ok": true, ...}
        or {"id": "...", "ok": false, "error": "..."}

Exits cleanly on stdin EOF.
"""
from __future__ import annotations

import gc
import json
import logging
import os
import sys
import time
import traceback
from pathlib import Path
from typing import Any, Dict, Optional

REPLY_PREFIX = "@@AUDIOSR "
SAMPLE_RATE = 48000
LATENT_T_PER_SECOND = 12.8

os.environ.setdefault("TOKENIZERS_PARALLELISM", "true")
logging.getLogger("matplotlib").setLevel(logging.WARNING)

_models: Dict[str, Any] = {}


def reply(obj: dict) -> None:
    sys.stdout.write(REPLY_PREFIX + json.dumps(obj) + "\n")
    sys.stdout.flush()


def _vram_mb() -> int:
    if not _models:
        return 0
    try:
        import torch
        if torch.cuda.is_available():
            return int(torch.cuda.memory_reserved() / (1024 * 1024))
    except Exception:
        pass
    return 0


def _empty_cache() -> None:
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            torch.mps.empty_cache()
    except Exception:
        pass


def _unload_all() -> None:
    _models.clear()
    gc.collect()
    _empty_cache()


def _get_model(model_name: str):
    if model_name in _models:
        return _models[model_name]
    import torch
    from audiosr import build_model

    if hasattr(torch, "set_float32_matmul_precision"):
        try:
            torch.set_float32_matmul_precision("high")
        except Exception:
            pass

    model = build_model(model_name=model_name, device="auto")
    _models[model_name] = model
    return model


def _input_duration(input_path: str) -> Optional[float]:
    try:
        import soundfile as sf
        info = sf.info(input_path)
        if info.samplerate > 0 and info.frames > 0:
            return float(info.frames) / float(info.samplerate)
    except Exception:
        pass
    try:
        import torchaudio
        info = torchaudio.info(input_path)
        if info.sample_rate > 0 and info.num_frames > 0:
            return float(info.num_frames) / float(info.sample_rate)
    except Exception:
        pass
    return None


def _save_output_wav(waveform: Any, input_path: str, output_path: str) -> int:
    import numpy as np

    arr = np.asarray(waveform, dtype=np.float32)
    while arr.ndim > 1:
        arr = arr[0]

    # AudioSR pads inputs to multiples of 5.12 s; match CLI's strip_silence by
    # trimming back to the original input duration.
    orig_dur = _input_duration(input_path)
    if orig_dur is not None and orig_dur > 0:
        target_samples = int(round(orig_dur * SAMPLE_RATE))
        if 0 < target_samples < len(arr):
            arr = arr[:target_samples]

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        import soundfile as sf
        sf.write(str(out), arr, SAMPLE_RATE)
    except ImportError:
        import scipy.io.wavfile
        peak = max(float(np.max(np.abs(arr))) if arr.size else 1.0, 1.0)
        pcm = (np.clip(arr / peak, -1.0, 1.0) * 32767.0).astype(np.int16)
        scipy.io.wavfile.write(str(out), SAMPLE_RATE, pcm)

    return int(len(arr) / SAMPLE_RATE * 1000)


def _handle_upscale(req: dict) -> dict:
    from audiosr import super_resolution

    model_name = req.get("model_name", "basic")
    if model_name not in ("basic", "speech"):
        raise ValueError(f"Unsupported AudioSR model_name: {model_name}")

    input_path = req["input_path"]
    output_path = req["output_path"]
    ddim_steps = int(req.get("ddim_steps", 50))
    guidance_scale = float(req.get("guidance_scale", 3.5))
    seed = int(req.get("seed", 0))

    model = _get_model(model_name)
    try:
        waveform = super_resolution(
            model,
            input_path,
            seed=seed,
            guidance_scale=guidance_scale,
            ddim_steps=ddim_steps,
            latent_t_per_second=LATENT_T_PER_SECOND,
        )
        duration_ms = _save_output_wav(waveform, input_path, output_path)
    finally:
        _empty_cache()

    return {
        "id": req.get("id"),
        "ok": True,
        "output_path": output_path,
        "sample_rate": SAMPLE_RATE,
        "duration_ms": duration_ms,
        "loaded": sorted(_models),
        "vram_mb": _vram_mb(),
    }


def main() -> None:
    reply({"ready": True})

    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req: dict = {}
            try:
                req = json.loads(line)
                cmd = req.get("cmd", "upscale")
                if cmd == "upscale":
                    reply(_handle_upscale(req))
                elif cmd == "load":
                    t0 = time.time()
                    model_name = req.get("model_name", "basic")
                    if model_name not in ("basic", "speech"):
                        raise ValueError(f"Unsupported AudioSR model_name: {model_name}")
                    _get_model(model_name)
                    reply({
                        "id": req.get("id"),
                        "ok": True,
                        "load_s": round(time.time() - t0, 2),
                        "loaded": sorted(_models),
                        "vram_mb": _vram_mb(),
                    })
                elif cmd == "unload":
                    _unload_all()
                    reply({
                        "id": req.get("id"),
                        "ok": True,
                        "loaded": [],
                        "vram_mb": 0,
                    })
                elif cmd == "status":
                    reply({
                        "id": req.get("id"),
                        "ok": True,
                        "loaded": sorted(_models),
                        "vram_mb": _vram_mb(),
                    })
                else:
                    reply({
                        "id": req.get("id"),
                        "ok": False,
                        "error": f"Unknown command: {cmd}",
                    })
            except Exception as exc:
                traceback.print_exc(file=sys.stderr)
                reply({
                    "id": req.get("id"),
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                })
    finally:
        _unload_all()


if __name__ == "__main__":
    main()
