"""
Pharaoh Post Server - port 18004.

Owns neural post-processing work that must run on the ML host. The first
endpoint wraps AudioSR for 48 kHz audio super-resolution.
"""
from __future__ import annotations

import asyncio
import datetime
import importlib.util
import json
import logging
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path
from typing import List, Optional, Tuple

import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask
from pydantic import BaseModel

from _common import (
    JobStore,
    inference_lock,
    is_server_owned,
    new_job_id,
    register_upload_route,
    remap_path,
    server_output_path,
    spawn_job,
)

log = logging.getLogger(__name__)


def _write_sidecar(audio_path: str, meta: dict) -> None:
    """Write a .meta.json sidecar next to the generated audio file."""
    sidecar = {
        "model":              meta.get("model", ""),
        "model_variant":      meta.get("model_variant", ""),
        "prompt":             meta.get("prompt", ""),
        "instruct":           None,
        "speaker":            None,
        "language":           None,
        "seed":               meta.get("seed", 0),
        "temperature":        None,
        "top_p":              None,
        "duration_target_ms": meta.get("duration_target_ms"),
        "duration_actual_ms": meta.get("duration_actual_ms"),
        "sample_rate":        meta.get("sample_rate"),
        "generated_at":       datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "parent":             meta.get("parent"),
        "take_index":         1,
        "qa_status":          "unreviewed",
        "qa_notes":           "",
    }
    try:
        Path(str(audio_path) + ".meta.json").write_text(json.dumps(sidecar, indent=2))
    except Exception as exc:
        log.warning(f"Failed to write sidecar for {audio_path}: {exc}")

PORT = int(os.environ.get("PHARAOH_POST_PORT", 18004))
SCRIPT_DIR = Path(__file__).parent
AUDIOSR_CLI = Path(
    os.environ.get("PHARAOH_AUDIOSR_CLI", Path(sys.executable).parent / "audiosr")
).expanduser()
AUDIOSR_WORKER = SCRIPT_DIR / "audiosr_worker.py"
AUDIOSR_REPLY = "@@AUDIOSR "

app = FastAPI(title="Pharaoh Post Server", version="0.2.0")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
register_upload_route(app)
jobs = JobStore()

# ── Persistent AudioSR worker state ──────────────────────────────────────────

_worker_proc: Optional[asyncio.subprocess.Process] = None
_worker_start_lock = asyncio.Lock()
_worker_stderr_tail: List[str] = []
_worker_stderr_task: Optional[asyncio.Task] = None
_loaded_models: List[str] = []
_vram_mb: int = 0
_active_job_id: Optional[str] = None
_active_max_progress: float = 0.1


class UpscaleParams(BaseModel):
    job_id: Optional[str] = None
    input_path: str
    output_path: str
    model_name: str = "basic"
    ddim_steps: int = 50
    guidance_scale: float = 3.5
    seed: int = 0


class LoadParams(BaseModel):
    model_name: str = "basic"


def _audiosr_python() -> Optional[Path]:
    """Locate the Python interpreter that has `audiosr` installed."""
    explicit = os.environ.get("PHARAOH_AUDIOSR_PYTHON", "").strip()
    if explicit:
        p = Path(explicit).expanduser()
        if p.is_file():
            return p

    for cand in (
        AUDIOSR_CLI.parent / "python3",
        AUDIOSR_CLI.parent / "python",
        SCRIPT_DIR / ".venv-audiosr" / "bin" / "python3",
        SCRIPT_DIR / ".venv-audiosr" / "bin" / "python",
    ):
        if cand.is_file():
            return cand

    if importlib.util.find_spec("audiosr") is not None:
        return Path(sys.executable)
    return None


def _can_use_worker() -> bool:
    return AUDIOSR_WORKER.is_file() and _audiosr_python() is not None


def _audiosr_status() -> dict:
    if _can_use_worker() or AUDIOSR_CLI.is_file():
        return {"ok": True, "reason": ""}
    return {
        "ok": False,
        "reason": (
            f"AudioSR not found (checked worker python and CLI at {AUDIOSR_CLI}). "
            "Run: PHARAOH_INSTALL_AUDIOSR=1 ./inference/setup.sh"
        ),
    }


def _model_dump(model: BaseModel) -> dict:
    if hasattr(model, "model_dump"):
        return model.model_dump()
    return model.dict()


def _newest_wav(root: Path) -> Optional[Path]:
    newest: Optional[Tuple[float, Path]] = None
    for path in root.rglob("*.wav"):
        mtime = path.stat().st_mtime
        if newest is None or mtime > newest[0]:
            newest = (mtime, path)
    return newest[1] if newest else None


def _extract_last_percent(text: str) -> Optional[float]:
    found = None
    for match in re.finditer(r"(\d{1,3})%", text):
        found = min(1.0, max(0.0, int(match.group(1)) / 100.0))
    return found


async def _read_stream(stream: asyncio.StreamReader, job_id: str, chunks: List[str]) -> None:
    max_progress = 0.1
    while True:
        chunk = await stream.read(1024)
        if not chunk:
            return
        text = chunk.decode("utf-8", errors="replace")
        chunks.append(text)
        percent = _extract_last_percent(text)
        if percent is not None:
            progress = 0.1 + percent * 0.8
            if progress > max_progress:
                max_progress = progress
                jobs.update(job_id, status="running", progress=progress)


async def _drain_worker_stderr(stream: asyncio.StreamReader) -> None:
    global _active_max_progress
    while True:
        chunk = await stream.read(1024)
        if not chunk:
            return
        text = chunk.decode("utf-8", errors="replace")
        for line in text.replace("\r", "\n").splitlines():
            line = line.strip()
            if not line:
                continue
            _worker_stderr_tail.append(line)
            del _worker_stderr_tail[:-60]
            log.debug("audiosr-worker: %s", line)
        if _active_job_id is not None:
            percent = _extract_last_percent(text)
            if percent is not None:
                progress = 0.1 + percent * 0.8
                if progress > _active_max_progress:
                    _active_max_progress = progress
                    jobs.update(_active_job_id, status="running", progress=round(progress, 3))


async def _worker_read_reply(timeout: float) -> dict:
    assert _worker_proc is not None and _worker_proc.stdout is not None
    deadline = asyncio.get_running_loop().time() + timeout
    while True:
        left = deadline - asyncio.get_running_loop().time()
        if left <= 0:
            raise TimeoutError("AudioSR worker didn't answer in time")
        line = await asyncio.wait_for(_worker_proc.stdout.readline(), timeout=left)
        if not line:
            tail = "\n".join(_worker_stderr_tail[-12:])
            raise RuntimeError(f"AudioSR worker exited unexpectedly: {tail}")
        text = line.decode("utf-8", errors="replace")
        if text.startswith(AUDIOSR_REPLY):
            return json.loads(text[len(AUDIOSR_REPLY):])
        stripped = text.strip()
        if stripped:
            log.debug("audiosr-worker stdout: %s", stripped)


async def _stop_worker() -> None:
    global _worker_proc, _worker_stderr_task, _loaded_models, _vram_mb
    proc = _worker_proc
    _worker_proc = None
    _loaded_models = []
    _vram_mb = 0
    if proc is not None and proc.returncode is None:
        try:
            if proc.stdin is not None and not proc.stdin.is_closing():
                proc.stdin.close()
            await asyncio.wait_for(proc.wait(), timeout=10.0)
        except Exception:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass
    if _worker_stderr_task is not None:
        _worker_stderr_task.cancel()
        _worker_stderr_task = None


async def _ensure_worker() -> Optional[str]:
    """Start the persistent AudioSR worker if not running. Returns error or None."""
    global _worker_proc, _worker_stderr_task, _loaded_models, _vram_mb
    async with _worker_start_lock:
        if _worker_proc is not None and _worker_proc.returncode is None:
            return None
        # Previous worker died — reset stale state before respawning.
        _worker_proc = None
        _loaded_models = []
        _vram_mb = 0

        py = _audiosr_python()
        if py is None or not AUDIOSR_WORKER.is_file():
            return _audiosr_status()["reason"] or "AudioSR worker unavailable"

        _worker_stderr_tail.clear()
        log.info("Starting resident AudioSR worker (%s %s)", py, AUDIOSR_WORKER)
        _worker_proc = await asyncio.create_subprocess_exec(
            str(py),
            str(AUDIOSR_WORKER),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=1 << 20,
        )
        assert _worker_proc.stderr is not None
        _worker_stderr_task = asyncio.create_task(_drain_worker_stderr(_worker_proc.stderr))
        try:
            ready = await _worker_read_reply(timeout=120.0)
            if not ready.get("ready"):
                raise RuntimeError(f"AudioSR worker failed handshake: {ready}")
            return None
        except Exception as exc:
            await _stop_worker()
            return str(exc)


async def _worker_call(req: dict, timeout: float = 600.0) -> dict:
    """Send one JSON command to the resident worker and wait for its reply."""
    global _loaded_models, _vram_mb
    err = await _ensure_worker()
    if err:
        raise RuntimeError(err)
    assert _worker_proc is not None and _worker_proc.stdin is not None
    try:
        _worker_proc.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
        await _worker_proc.stdin.drain()
        res = await _worker_read_reply(timeout=timeout)
    except Exception:
        await _stop_worker()
        raise
    if "loaded" in res and isinstance(res["loaded"], list):
        _loaded_models = list(res["loaded"])
    if "vram_mb" in res:
        try:
            _vram_mb = int(res["vram_mb"])
        except (TypeError, ValueError):
            pass
    return res


async def _run_upscale_cli(job_id: str, params: UpscaleParams, input_path: Path, resolved_output: str) -> None:
    """Fallback one-shot CLI path when resident worker cannot be used."""
    output_path = Path(resolved_output)
    tmp = Path(await asyncio.to_thread(tempfile.mkdtemp, prefix="pharaoh-audiosr-"))
    chunks: List[str] = []
    try:
        proc = await asyncio.create_subprocess_exec(
            str(AUDIOSR_CLI),
            "-i",
            str(input_path),
            "-s",
            str(tmp),
            "--model_name",
            params.model_name,
            "--ddim_steps",
            str(params.ddim_steps),
            "-gs",
            str(params.guidance_scale),
            "--seed",
            str(params.seed),
            "--suffix",
            "pharaoh",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        jobs.update(job_id, progress=0.08)
        assert proc.stdout is not None
        assert proc.stderr is not None
        await asyncio.gather(
            _read_stream(proc.stdout, job_id, chunks),
            _read_stream(proc.stderr, job_id, chunks),
        )
        returncode = await proc.wait()
        if returncode != 0:
            msg = "".join(chunks)[-4000:] or f"AudioSR exited with {returncode}"
            jobs.update(job_id, status="failed", error=f"AudioSR failed:\n{msg}")
            return

        generated = await asyncio.to_thread(_newest_wav, tmp)
        if generated is None:
            jobs.update(job_id, status="failed", error="AudioSR completed without producing a WAV")
            return

        jobs.update(job_id, progress=0.92)
        await asyncio.to_thread(shutil.copyfile, generated, output_path)
        await asyncio.to_thread(_write_sidecar, resolved_output, {
            "model": "audiosr", "model_variant": f"AudioSR-{params.model_name}",
            "prompt": f"[upscale: {params.input_path}]",
            "seed": params.seed, "sample_rate": 48000,
            "parent": str(params.input_path),
        })
        jobs.update(job_id, status="complete", progress=1.0, output_path=resolved_output)
    finally:
        await asyncio.to_thread(shutil.rmtree, tmp, True)


async def _run_upscale(job_id: str, params: UpscaleParams) -> None:
    global _active_job_id, _active_max_progress
    status = _audiosr_status()
    if not status["ok"]:
        jobs.update(job_id, status="failed", error=status["reason"])
        return

    resolved_input = remap_path(params.input_path) or params.input_path
    input_path = Path(resolved_input)
    resolved_output = remap_path(params.output_path) or server_output_path(job_id)
    output_path = Path(resolved_output)
    if not input_path.is_file():
        jobs.update(job_id, status="failed", error=f"input audio not found: {input_path}")
        return

    await asyncio.to_thread(output_path.parent.mkdir, parents=True, exist_ok=True)
    jobs.update(job_id, status="running", progress=0.03)

    try:
        async with inference_lock():
            if not _can_use_worker():
                await _run_upscale_cli(job_id, params, input_path, resolved_output)
                return

            jobs.update(job_id, progress=0.08)
            _active_job_id = job_id
            _active_max_progress = 0.1
            try:
                res = await _worker_call(
                    {
                        "cmd": "upscale",
                        "id": job_id,
                        "input_path": str(input_path),
                        "output_path": str(output_path),
                        "model_name": params.model_name,
                        "ddim_steps": params.ddim_steps,
                        "guidance_scale": params.guidance_scale,
                        "seed": params.seed,
                    },
                    timeout=600.0,
                )
            finally:
                _active_job_id = None

            if not res.get("ok"):
                jobs.update(job_id, status="failed", error=res.get("error", "AudioSR upscale failed"))
                return

            if not output_path.is_file():
                jobs.update(job_id, status="failed", error="AudioSR completed without producing a WAV")
                return

            jobs.update(job_id, progress=0.95)
            await asyncio.to_thread(_write_sidecar, resolved_output, {
                "model": "audiosr",
                "model_variant": f"AudioSR-{params.model_name}",
                "prompt": f"[upscale: {params.input_path}]",
                "seed": params.seed,
                "sample_rate": res.get("sample_rate", 48000),
                "duration_actual_ms": res.get("duration_ms"),
                "parent": str(params.input_path),
            })
            jobs.update(job_id, status="complete", progress=1.0, output_path=resolved_output)
    except Exception as exc:
        log.exception("AudioSR upscale failed")
        jobs.update(job_id, status="failed", error=str(exc))


def _submit(params: UpscaleParams) -> dict:
    job_id = params.job_id or new_job_id()
    jobs.create(job_id, "post", "upscale", _model_dump(params))
    spawn_job(_run_upscale(job_id, params))
    return {"job_id": job_id, "status": "queued"}


@app.on_event("shutdown")
async def _on_shutdown() -> None:
    await _stop_worker()


@app.get("/health")
async def health() -> dict:
    global _loaded_models, _vram_mb
    if _worker_proc is not None and _worker_proc.returncode is not None:
        _loaded_models = []
        _vram_mb = 0
    status = _audiosr_status()
    worker_alive = bool(_worker_proc is not None and _worker_proc.returncode is None)
    return {
        "status": "ok",
        "model_loaded": bool(_loaded_models) if _can_use_worker() else status["ok"],
        "loaded_models": list(_loaded_models),
        "worker_alive": worker_alive,
        "model_variant": "AudioSR",
        "vram_mb": _vram_mb,
        "stub": False,
        "audiosr_ready": status["ok"],
        "audiosr_error": status["reason"],
        "audiosr_cli": str(AUDIOSR_CLI),
    }


@app.post("/generate/upscale")
async def generate_upscale(p: UpscaleParams) -> dict:
    if p.model_name not in ("basic", "speech"):
        raise HTTPException(status_code=400, detail="model_name must be basic or speech")
    return _submit(p)


@app.get("/jobs/{job_id}")
async def get_job(job_id: str) -> dict:
    job = jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    return jobs.response(job_id)


@app.get("/files/{job_id}")
async def download_file(job_id: str) -> FileResponse:
    """Stream the output file for a completed job, then delete it from the server.

    Used by remote clients to retrieve generated audio without needing shared
    filesystem access.  The file (and its .meta.json sidecar) are removed after
    the response is fully sent, keeping server-output/ clean automatically.
    """
    job = jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    output_path = job.get("output_path")
    if not output_path or not Path(output_path).is_file():
        raise HTTPException(status_code=404, detail="output file not available")

    def _cleanup():
        # Only reap files this server created under server-output/. In local
        # (same-machine) mode output_path IS the project asset, and deleting it
        # here destroyed the take and its sidecar the moment anything fetched
        # /files.
        if not is_server_owned(output_path):
            return
        for p in [output_path, output_path + ".meta.json"]:
            try:
                Path(p).unlink(missing_ok=True)
            except Exception:
                pass

    return FileResponse(
        output_path,
        media_type="audio/wav",
        filename=Path(output_path).name,
        background=BackgroundTask(_cleanup),
    )


@app.post("/load")
async def load(params: Optional[LoadParams] = None) -> dict:
    status = _audiosr_status()
    if not status["ok"]:
        return {"status": "error", "error": status["reason"]}
    model_name = (params.model_name if params else "basic") or "basic"
    if model_name not in ("basic", "speech"):
        raise HTTPException(status_code=400, detail="model_name must be basic or speech")
    if not _can_use_worker():
        return {"status": "loaded"}
    async with inference_lock():
        try:
            res = await _worker_call({"cmd": "load", "id": new_job_id(), "model_name": model_name}, timeout=300.0)
        except Exception as exc:
            log.exception("AudioSR worker load failed")
            return {"status": "error", "error": str(exc)}
    if not res.get("ok"):
        return {"status": "error", "error": res.get("error", "AudioSR load failed")}
    return {"status": "loaded", "loaded_models": list(_loaded_models)}


@app.post("/unload")
async def unload() -> dict:
    async with inference_lock():
        if _worker_proc is not None and _worker_proc.returncode is None:
            try:
                await _worker_call({"cmd": "unload", "id": new_job_id()}, timeout=30.0)
            except Exception:
                pass
        await _stop_worker()
    return {"status": "unloaded", "loaded_models": []}


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="info")
