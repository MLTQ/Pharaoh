#!/usr/bin/env python3
"""
Applio RVC inference worker (one-shot CLI + persistent --daemon mode).

Called by rvc_server.py using the .venv-applio Python interpreter — ensures the
same architecture (768-dim contentvec, v2) used during training is used at
inference time.

One-shot usage (backwards-compatible):
    python3 applio_infer_worker.py <params.json>

Persistent daemon usage:
    python3 applio_infer_worker.py --daemon --applio-dir <path>

In daemon mode, commands arrive as JSON lines on stdin and replies are written
to stdout prefixed with REPLY_PREFIX ("@@APPLIO "):
    {"cmd": "convert", "id": "...", "input_path": "...", "output_path": "...",
     "pth_path": "...", "index_path": "", "pitch_shift": 0, "index_rate": 0.5,
     "f0_method": "rmvpe", "filter_radius": 3, "rms_mix_rate": 0.25, "protect": 0.33}
    {"cmd": "unload", "id": "..."}
    {"cmd": "status", "id": "..."}

Daemon mode keeps Applio's VoiceConverter (HuBERT / ContentVec), RMVPE pitch
extractor, and an LRU cache of loaded (.pth, .index) models resident across
requests, eliminating per-line startup and weight reload overhead.
"""
from __future__ import annotations

import gc
import json
import os
import sys
import traceback
from collections import OrderedDict
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

# Fix: PyTorch and faiss-cpu each bundle their own libomp, causing a duplicate
# OpenMP runtime conflict on macOS that produces a SIGSEGV during FAISS search.
# KMP_DUPLICATE_LIB_OK=TRUE + single-threaded OMP is the standard workaround.
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")
os.environ.setdefault("OMP_NUM_THREADS", "1")

REPLY_PREFIX = "@@APPLIO "
DEFAULT_MODEL_CACHE_SIZE = max(1, int(os.environ.get("PHARAOH_RVC_MODEL_CACHE", "6")))


def _reply(obj: dict) -> None:
    sys.stdout.write(REPLY_PREFIX + json.dumps(obj) + "\n")
    sys.stdout.flush()


def _empty_cache() -> None:
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            torch.mps.empty_cache()
    except Exception:
        pass


def _vram_mb(has_loaded: bool) -> int:
    if not has_loaded:
        return 0
    try:
        import torch
        if torch.cuda.is_available():
            return int(torch.cuda.memory_reserved() / (1024 * 1024))
    except Exception:
        pass
    return 0


def _file_sig(path: str) -> Tuple[str, int, int]:
    st = os.stat(path)
    return (os.path.abspath(path), st.st_mtime_ns, st.st_size)


def _setup_applio_env(applio_dir: str) -> None:
    if applio_dir not in sys.path:
        sys.path.insert(0, applio_dir)
    os.chdir(applio_dir)
    # Ensure single-threaded FAISS at runtime (belt-and-suspenders alongside env vars)
    try:
        import faiss  # type: ignore
        faiss.omp_set_num_threads(1)
    except Exception:
        pass


class _CachedFaissIndex:
    """Thin proxy around a loaded FAISS index with pre-reconstructed vectors."""

    def __init__(self, index: Any, big_npy: Any) -> None:
        self._index = index
        self._big_npy = big_npy
        self.ntotal = index.ntotal

    def reconstruct_n(self, i0: int, n: int):
        if i0 == 0 and n == self.ntotal:
            return self._big_npy
        return self._index.reconstruct_n(i0, n)

    def search(self, x: Any, k: int):
        return self._index.search(x, k)

    def __getattr__(self, name: str):
        return getattr(self._index, name)


class _DaemonRunner:
    """Resident Applio VoiceConverter with HuBERT, RMVPE, and LRU model/index caches."""

    def __init__(self, applio_dir: str, max_models: int = DEFAULT_MODEL_CACHE_SIZE) -> None:
        self.applio_dir = applio_dir
        self.max_models = max(1, max_models)
        self._converter: Any = None
        self._model_cache: "OrderedDict[Tuple[str, int, int], Dict[str, Any]]" = OrderedDict()
        self._faiss_cache: "OrderedDict[Tuple[str, int, int], _CachedFaissIndex]" = OrderedDict()
        self._rmvpe_cache: Dict[Tuple[str, int, int], Any] = {}
        self._hooks_installed = False

    def _install_pipeline_caches(self) -> None:
        if self._hooks_installed:
            return
        try:
            import rvc.infer.pipeline as pipeline_mod  # type: ignore
        except Exception:
            return

        # Cache RMVPE predictor across calls (Applio's Pipeline.get_f0 otherwise
        # constructs and deletes RMVPE on every single conversion).
        orig_rmvpe = getattr(pipeline_mod, "RMVPE", None)
        if orig_rmvpe is not None and not getattr(orig_rmvpe, "_pharaoh_cached", False):
            rmvpe_cache = self._rmvpe_cache

            def _cached_rmvpe(device=None, sample_rate=16000, hop_size=160, **kwargs):
                if kwargs:
                    return orig_rmvpe(device=device, sample_rate=sample_rate, hop_size=hop_size, **kwargs)
                key = (str(device), int(sample_rate), int(hop_size))
                inst = rmvpe_cache.get(key)
                if inst is None:
                    inst = orig_rmvpe(device=device, sample_rate=sample_rate, hop_size=hop_size)
                    rmvpe_cache[key] = inst
                return inst

            _cached_rmvpe._pharaoh_cached = True  # type: ignore[attr-defined]
            pipeline_mod.RMVPE = _cached_rmvpe

        # Cache FAISS index + reconstructed vectors by (path, mtime_ns, size).
        faiss_mod = getattr(pipeline_mod, "faiss", None)
        if faiss_mod is not None and not getattr(faiss_mod.read_index, "_pharaoh_cached", False):
            orig_read_index = faiss_mod.read_index
            faiss_cache = self._faiss_cache
            max_items = self.max_models

            def _cached_read_index(path: str, *args, **kwargs):
                if args or kwargs:
                    return orig_read_index(path, *args, **kwargs)
                try:
                    key = _file_sig(path)
                except OSError:
                    return orig_read_index(path)
                cached = faiss_cache.get(key)
                if cached is not None:
                    faiss_cache.move_to_end(key)
                    return cached
                idx = orig_read_index(path)
                big_npy = idx.reconstruct_n(0, idx.ntotal)
                wrapped = _CachedFaissIndex(idx, big_npy)
                faiss_cache[key] = wrapped
                while len(faiss_cache) > max_items:
                    faiss_cache.popitem(last=False)
                return wrapped

            _cached_read_index._pharaoh_cached = True  # type: ignore[attr-defined]
            faiss_mod.read_index = _cached_read_index

        self._hooks_installed = True

    def _ensure_converter(self):
        if self._converter is None:
            self._install_pipeline_caches()
            from rvc.infer.infer import VoiceConverter  # type: ignore
            self._converter = VoiceConverter()
        return self._converter

    def _activate_model(self, converter: Any, pth_path: str) -> None:
        key = _file_sig(pth_path)
        entry = self._model_cache.get(key)
        if entry is not None:
            self._model_cache.move_to_end(key)
            for attr, val in entry.items():
                setattr(converter, attr, val)
            converter.loaded_model = pth_path
            return

        # Detach current model refs before loading a new one so cached entries
        # aren't overwritten in place.
        converter.loaded_model = None
        converter.get_vc(pth_path, 0)
        if converter.cpt is None or converter.net_g is None:
            raise RuntimeError(f"Failed to load RVC model weights: {pth_path}")

        self._model_cache[key] = {
            "cpt": converter.cpt,
            "tgt_sr": converter.tgt_sr,
            "use_f0": converter.use_f0,
            "version": converter.version,
            "text_enc_hidden_dim": getattr(converter, "text_enc_hidden_dim", 768),
            "vocoder": getattr(converter, "vocoder", "HiFi-GAN"),
            "net_g": converter.net_g,
            "vc": converter.vc,
            "n_spk": converter.n_spk,
        }
        while len(self._model_cache) > self.max_models:
            _, evicted = self._model_cache.popitem(last=False)
            evicted.clear()
            gc.collect()
            _empty_cache()

    def convert(self, params: dict) -> dict:
        input_path = params["input_path"]
        output_path = params["output_path"]
        pth_path = params["pth_path"]
        index_path = params.get("index_path", "") or ""
        pitch_shift = int(params.get("pitch_shift", 0))
        index_rate = float(params.get("index_rate", 0.5))
        f0_method = params.get("f0_method", "rmvpe")
        rms_mix_rate = float(params.get("rms_mix_rate", 0.25))
        protect = float(params.get("protect", 0.33))

        Path(output_path).parent.mkdir(parents=True, exist_ok=True)
        converter = self._ensure_converter()
        self._activate_model(converter, pth_path)

        converter.convert_audio(
            audio_input_path=input_path,
            audio_output_path=output_path,
            model_path=pth_path,
            index_path=index_path,
            pitch=pitch_shift,
            f0_method=f0_method,
            index_rate=index_rate,
            volume_envelope=rms_mix_rate,
            protect=protect,
            split_audio=False,
            f0_autotune=False,
            f0_autotune_strength=1.0,
            proposed_pitch=False,
            proposed_pitch_threshold=155.0,
            clean_audio=False,
            clean_strength=0.7,
            export_format="WAV",
            embedder_model="contentvec",
            formant_shifting=False,
        )

        if not Path(output_path).is_file():
            raise RuntimeError(f"Output not found at {output_path}")

        return {
            "id": params.get("id"),
            "ok": True,
            "output_path": output_path,
            "loaded_models": len(self._model_cache),
            "vram_mb": _vram_mb(self.has_loaded),
        }

    @property
    def has_loaded(self) -> bool:
        return bool(
            self._model_cache
            or self._rmvpe_cache
            or (self._converter is not None and getattr(self._converter, "hubert_model", None) is not None)
        )

    def unload(self) -> None:
        for entry in self._model_cache.values():
            entry.clear()
        self._model_cache.clear()
        self._faiss_cache.clear()
        self._rmvpe_cache.clear()
        if self._converter is not None:
            self._converter.hubert_model = None
            self._converter.last_embedder_model = None
            self._converter.net_g = None
            self._converter.vc = None
            self._converter.cpt = None
            self._converter.loaded_model = None
            self._converter = None
        gc.collect()
        _empty_cache()

    def status(self, req_id: Optional[str]) -> dict:
        return {
            "id": req_id,
            "ok": True,
            "loaded_models": len(self._model_cache),
            "has_loaded": self.has_loaded,
            "vram_mb": _vram_mb(self.has_loaded),
        }


def _run_daemon(applio_dir: str) -> None:
    _setup_applio_env(applio_dir)
    runner = _DaemonRunner(applio_dir)
    _reply({"ready": True})

    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req: dict = {}
            try:
                req = json.loads(line)
                cmd = req.get("cmd", "convert")
                if cmd == "convert":
                    _reply(runner.convert(req))
                elif cmd == "unload":
                    runner.unload()
                    _reply({
                        "id": req.get("id"),
                        "ok": True,
                        "loaded_models": 0,
                        "vram_mb": 0,
                    })
                elif cmd == "status":
                    _reply(runner.status(req.get("id")))
                else:
                    _reply({
                        "id": req.get("id"),
                        "ok": False,
                        "error": f"Unknown command: {cmd}",
                    })
            except Exception as exc:
                traceback.print_exc(file=sys.stderr)
                _reply({
                    "id": req.get("id"),
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                })
    finally:
        runner.unload()


def _run_oneshot(params_file: str) -> None:
    params_path = Path(params_file)
    if not params_path.is_file():
        print(f"params file not found: {params_path}", file=sys.stderr)
        sys.exit(1)

    params = json.loads(params_path.read_text())

    applio_dir = params["applio_dir"]
    input_path = params["input_path"]
    output_path = params["output_path"]
    pth_path = params["pth_path"]
    index_path = params.get("index_path", "")
    pitch_shift = int(params.get("pitch_shift", 0))
    index_rate = float(params.get("index_rate", 0.5))
    f0_method = params.get("f0_method", "rmvpe")
    rms_mix_rate = float(params.get("rms_mix_rate", 0.25))
    protect = float(params.get("protect", 0.33))

    _setup_applio_env(applio_dir)

    try:
        from core import run_infer_script  # type: ignore
    except ImportError as exc:
        print(f"Cannot import Applio core: {exc}", file=sys.stderr)
        sys.exit(1)

    # Ensure output directory exists
    Path(output_path).parent.mkdir(parents=True, exist_ok=True)

    result = run_infer_script(
        pitch=pitch_shift,
        index_rate=index_rate,
        volume_envelope=rms_mix_rate,   # renamed from rms_mix_rate in Applio HEAD
        protect=protect,
        f0_method=f0_method,
        input_path=input_path,
        output_path=output_path,
        pth_path=pth_path,
        index_path=index_path,
        split_audio=False,
        f0_autotune=False,
        f0_autotune_strength=1.0,
        proposed_pitch=False,
        proposed_pitch_threshold=155.0,
        clean_audio=False,
        clean_strength=0.7,
        export_format="WAV",
        embedder_model="contentvec",
        formant_shifting=False,
    )

    print(f"[applio] Inference result: {result}", flush=True)

    if not Path(output_path).is_file():
        print(f"Output not found at {output_path}", file=sys.stderr)
        sys.exit(1)


def main() -> None:
    args = sys.argv[1:]
    if args and args[0] == "--daemon":
        applio_dir = ""
        i = 1
        while i < len(args):
            if args[i] == "--applio-dir" and i + 1 < len(args):
                applio_dir = args[i + 1]
                i += 2
            else:
                i += 1
        if not applio_dir:
            applio_dir = os.environ.get(
                "PHARAOH_APPLIO_DIR",
                str(Path(__file__).resolve().parent / ".applio"),
            )
        _run_daemon(applio_dir)
        return

    if len(args) != 1:
        print(
            "Usage: applio_infer_worker.py <params.json> | --daemon [--applio-dir <path>]",
            file=sys.stderr,
        )
        sys.exit(1)

    _run_oneshot(args[0])


if __name__ == "__main__":
    main()
