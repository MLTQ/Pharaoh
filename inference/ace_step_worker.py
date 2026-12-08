"""
ACE-Step v1 worker, run by yue2_music_server.py in the .venv-music
interpreter (ACE-Step's dependency pins can't share YuE2's environment).

One-shot usage (backwards-compatible):
    .venv-music/bin/python ace_step_worker.py '<json>'

Persistent daemon usage:
    .venv-music/bin/python ace_step_worker.py --daemon [--idle-timeout 300]

In daemon mode, commands arrive as JSON lines on stdin and replies are written
to stdout prefixed with REPLY_PREFIX ("@@ACESTEP "):
    {"cmd": "run",    "id": "...", "endpoint": "repaint"|"cover"|"text2music",
                      "params": {...}, "output_path": "..."}
    {"cmd": "unload", "id": "..."}
    {"cmd": "status", "id": "..."}

When idle for `--idle-timeout` seconds (default PHARAOH_ACE_IDLE_TIMEOUT_S=300)
with weights loaded, the daemon unloads weights and exits cleanly so GPU VRAM
and CUDA context are fully returned; yue2_music_server.py respawns it on demand.
"""
from __future__ import annotations

import gc
import json
import os
import select
import sys
import traceback
from typing import Optional

import ace_step_tasks

REPLY_PREFIX = "@@ACESTEP "
DEFAULT_IDLE_TIMEOUT_S = float(os.environ.get("PHARAOH_ACE_IDLE_TIMEOUT_S", "300"))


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


class _LineReader:
    """Unbuffered fd line reader compatible with select.select timeouts."""

    def __init__(self, fd: int) -> None:
        self._fd = fd
        self._buf = bytearray()
        self._eof = False

    def readline(self, timeout: Optional[float]) -> Optional[str]:
        """Return next line (without trailing newline), '' on timeout, or None on EOF."""
        while True:
            nl = self._buf.find(b"\n")
            if nl != -1:
                line = bytes(self._buf[:nl]).decode("utf-8", errors="replace")
                del self._buf[: nl + 1]
                return line
            if self._eof:
                if self._buf:
                    line = bytes(self._buf).decode("utf-8", errors="replace")
                    self._buf.clear()
                    return line
                return None

            if timeout is not None and timeout > 0:
                try:
                    ready, _, _ = select.select([self._fd], [], [], timeout)
                except (OSError, ValueError):
                    ready = [self._fd]
                if not ready:
                    return ""

            chunk = os.read(self._fd, 4096)
            if not chunk:
                self._eof = True
                continue
            self._buf.extend(chunk)


def _run_daemon(idle_timeout: float) -> int:
    pipeline = None

    def _unload() -> None:
        nonlocal pipeline
        if pipeline is not None:
            pipeline = None
            gc.collect()
            _empty_cache()

    _reply({"ready": True})
    reader = _LineReader(sys.stdin.fileno())

    try:
        while True:
            wait = idle_timeout if (idle_timeout > 0 and pipeline is not None) else None
            raw = reader.readline(wait)
            if raw is None:
                break
            if raw == "":
                # Idle timeout expired while weights were resident — unload and exit cleanly.
                print(f"[ace-step] Idle timeout ({idle_timeout:.0f}s) reached; unloading and exiting.", file=sys.stderr, flush=True)
                break
            line = raw.strip()
            if not line:
                continue

            req: dict = {}
            try:
                req = json.loads(line)
                cmd = req.get("cmd") or ("run" if "endpoint" in req else "")
                if cmd == "run":
                    if pipeline is None:
                        status = ace_step_tasks.model_dir_status()
                        if not status["ok"]:
                            raise RuntimeError(status["reason"])
                        pipeline = ace_step_tasks.load_pipeline()
                    ace_step_tasks.run_task(pipeline, req["endpoint"], req["params"], req["output_path"])
                    _empty_cache()
                    _reply({
                        "id": req.get("id"),
                        "ok": True,
                        "output_path": req["output_path"],
                    })
                elif cmd == "unload":
                    _unload()
                    _reply({"id": req.get("id"), "ok": True, "loaded": False})
                elif cmd == "status":
                    _reply({"id": req.get("id"), "ok": True, "loaded": pipeline is not None})
                else:
                    _reply({"id": req.get("id"), "ok": False, "error": f"Unknown command: {cmd}"})
            except Exception as exc:
                traceback.print_exc(file=sys.stderr)
                _reply({
                    "id": req.get("id"),
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                })
    finally:
        _unload()
    return 0


def main() -> int:
    args = sys.argv[1:]
    if args and args[0] == "--daemon":
        idle_timeout = DEFAULT_IDLE_TIMEOUT_S
        i = 1
        while i < len(args):
            if args[i] == "--idle-timeout" and i + 1 < len(args):
                idle_timeout = float(args[i + 1])
                i += 2
            else:
                i += 1
        return _run_daemon(idle_timeout)

    if len(args) != 1:
        print("Usage: ace_step_worker.py '<json>' | --daemon [--idle-timeout <sec>]", file=sys.stderr)
        return 1

    job = json.loads(args[0])
    status = ace_step_tasks.model_dir_status()
    if not status["ok"]:
        print(status["reason"], file=sys.stderr)
        return 1
    pipeline = ace_step_tasks.load_pipeline()
    ace_step_tasks.run_task(pipeline, job["endpoint"], job["params"], job["output_path"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
