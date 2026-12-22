"""reelwright worker for LongCat-Video-Avatar 1.5 (image + audio -> talking video).

Standard library only. One GPU job at a time; jobs survive client disconnects and are
persisted under WORK_DIR so a client can resume polling after a crash.

Generation runs in one persistent child process (runner.py --serve) that loads the models on
the first job and keeps them resident, so later jobs skip the ~40-75 s load. The child exits
after LONGCAT_IDLE_UNLOAD_S idle seconds (default 1800) to free memory, and is restarted on the
next job; if it crashes, the job fails and the next job starts a fresh one. Model options
(LONGCAT_MERGE_LORA, LONGCAT_INT8, LONGCAT_ATTN) are environment settings of the container.

API (JSON):
  GET  /health                -> {model, weights, longcat_ref, build, busy, queued}
  POST /jobs                  <- {image_b64, image_ext, audio_b64, audio_ext, prompt, resolution, seed}
                              -> {id}
  GET  /jobs/<id>             -> {id, status: queued|running|done|failed, error?, elapsed_s?, log_tail?}
  GET  /jobs/<id>/output      -> video/mp4 bytes (when done)
"""
import base64
import hashlib
import json
import math
import os
import queue
import signal
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODELS = Path(os.environ.get("MODELS_DIR", "/models"))
WORK = Path(os.environ.get("WORK_DIR", "/work"))
REPO = Path(os.environ.get("LONGCAT_REPO", "/opt/LongCat-Video"))
AVATAR = MODELS / "LongCat-Video-Avatar-1.5"
PORT = int(os.environ.get("PORT", "7860"))
SEG_FIRST = 93 / 25  # seconds in the first segment (93 frames at 25 fps)
SEG_NEXT = 80 / 25  # each continuation adds 80 new frames

JOBS = WORK / "jobs"
JOBS.mkdir(parents=True, exist_ok=True)
q: "queue.Queue[str]" = queue.Queue()
state = {"busy": None}


def weights_fingerprint() -> str:
    """Cheap identity of the installed weights: relative paths and sizes of every file."""
    h = hashlib.sha256()
    for base in [AVATAR, MODELS / "LongCat-Video"]:
        for p in sorted(base.rglob("*")):
            if p.is_file() and ".cache" not in p.parts:
                h.update(f"{p.relative_to(MODELS)}:{p.stat().st_size}\n".encode())
    return h.hexdigest()[:16]


WEIGHTS = weights_fingerprint()


def job_dir(jid: str) -> Path:
    return JOBS / jid


def read_status(jid: str) -> dict:
    p = job_dir(jid) / "status.json"
    return json.loads(p.read_text()) if p.exists() else {"id": jid, "status": "unknown"}


def write_status(jid: str, **kw) -> None:
    s = read_status(jid) if (job_dir(jid) / "status.json").exists() else {"id": jid}
    s.update(kw)
    tmp = job_dir(jid) / "status.json.tmp"
    tmp.write_text(json.dumps(s))
    tmp.replace(job_dir(jid) / "status.json")


def duration(path: Path) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(path)], capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


class RunnerProc:
    """The persistent model process. Its stdout and stderr are copied into the current job's log."""

    def __init__(self) -> None:
        self.p: "subprocess.Popen[str] | None" = None
        self.log = None
        self.lock = threading.Lock()
        self.results: "queue.Queue[str | None]" = queue.Queue()

    def _pump(self, stream, is_stdout: bool) -> None:
        for line in stream:
            if is_stdout and line.startswith(("@@DONE ", "@@FAIL ")):
                self.results.put(line.strip())
                continue
            with self.lock:
                if self.log is not None:
                    self.log.write(line)
                    self.log.flush()
        if is_stdout:
            self.results.put(None)  # the runner exited

    def alive(self) -> bool:
        return self.p is not None and self.p.poll() is None

    def start(self) -> None:
        self.results = queue.Queue()
        self.p = subprocess.Popen(["python3", str(Path(__file__).with_name("runner.py")), "--serve"], cwd=REPO, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        threading.Thread(target=self._pump, args=(self.p.stdout, True), daemon=True).start()
        threading.Thread(target=self._pump, args=(self.p.stderr, False), daemon=True).start()

    def run(self, msg: dict, log) -> bool:
        """Send one job; block until the runner reports it. Returns True on success."""
        with self.lock:
            self.log = log
        try:
            if not self.alive():
                log.write("starting model runner\n")
                log.flush()
                self.start()
            self.p.stdin.write(json.dumps(msg) + "\n")
            self.p.stdin.flush()
            res = self.results.get()
            if res is None:
                raise RuntimeError(f"model runner exited (code {self.p.wait()})")
            return res.startswith("@@DONE")
        finally:
            with self.lock:
                self.log = None

    def stop(self) -> None:
        if self.alive():
            self.p.kill()


RUNNER = RunnerProc()


def run_job(jid: str) -> None:
    d = job_dir(jid)
    req = json.loads((d / "request.json").read_text())
    started = time.time()
    write_status(jid, status="running", started=started)
    log = open(d / "log.txt", "w")
    try:
        audio = d / f"audio.{req['audio_ext']}"
        dur = duration(audio)
        segments = 1 if dur <= SEG_FIRST else 1 + math.ceil((dur - SEG_FIRST) / SEG_NEXT)
        out = d / "out"
        out.mkdir(exist_ok=True)
        msg = {"job": str(d), "segments": segments, "prompt": req["prompt"], "resolution": req.get("resolution", "480p"), "seed": int(req.get("seed", 42))}
        log.write(f"audio {dur:.3f}s -> {segments} segment(s); request {json.dumps(msg)}\n")
        log.flush()
        ok = RUNNER.run(msg, log)
        result = json.loads((d / "result.json").read_text()) if (d / "result.json").exists() else {}
        if not ok:
            raise RuntimeError(result.get("error", "generation failed"))
        mp4s = sorted(out.glob("*.mp4"), key=lambda p: p.stat().st_mtime)
        if not mp4s:
            raise RuntimeError("no video produced")
        # Trim to the exact line length and mux the original (clean) audio.
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(mp4s[-1]), "-i", str(audio), "-map", "0:v", "-map", "1:a", "-t", f"{dur:.3f}",
                        "-c:v", "libx264", "-crf", "16", "-preset", "medium", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", str(d / "output.mp4")], check=True, stdout=log, stderr=subprocess.STDOUT)
        write_status(jid, status="done", elapsed_s=round(time.time() - started, 1), segments=segments, audio_s=dur, timings=result.get("timings"))
    except Exception as e:  # noqa: BLE001
        log.flush()
        tail = (d / "log.txt").read_text()[-3000:]
        write_status(jid, status="failed", error=str(e), elapsed_s=round(time.time() - started, 1), log_tail=tail)
    finally:
        log.close()


def worker_loop() -> None:
    while True:
        jid = q.get()
        state["busy"] = jid
        try:
            run_job(jid)
        finally:
            state["busy"] = None


class Handler(BaseHTTPRequestHandler):
    def _json(self, code: int, obj: dict) -> None:
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, fmt, *args):  # quieter logs
        pass

    def do_GET(self):
        parts = [p for p in self.path.split("/") if p]
        if parts == ["health"]:
            return self._json(200, {"model": "LongCat-Video-Avatar-1.5", "weights": WEIGHTS, "longcat_ref": os.environ.get("LONGCAT_REF", "unknown"), "build": os.environ.get("REELWRIGHT_BUILD", ""), "busy": state["busy"], "queued": q.qsize()})
        if len(parts) == 2 and parts[0] == "jobs":
            return self._json(200, read_status(parts[1]))
        if len(parts) == 3 and parts[0] == "jobs" and parts[2] == "output":
            p = job_dir(parts[1]) / "output.mp4"
            if not p.exists():
                return self._json(404, {"error": "not ready"})
            b = p.read_bytes()
            self.send_response(200)
            self.send_header("content-type", "video/mp4")
            self.send_header("content-length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)
            return None
        return self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path.rstrip("/") != "/jobs":
            return self._json(404, {"error": "not found"})
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))))
            jid = uuid.uuid4().hex[:16]
            d = job_dir(jid)
            d.mkdir(parents=True)
            (d / f"image.{body['image_ext']}").write_bytes(base64.b64decode(body.pop("image_b64")))
            (d / f"audio.{body['audio_ext']}").write_bytes(base64.b64decode(body.pop("audio_b64")))
            (d / "request.json").write_text(json.dumps(body))
            write_status(jid, status="queued", created=time.time())
            q.put(jid)
            return self._json(202, {"id": jid})
        except (KeyError, ValueError) as e:
            return self._json(400, {"error": f"bad request: {e}"})


if __name__ == "__main__":
    # As PID 1 in a container, Python ignores SIGTERM unless told otherwise.
    signal.signal(signal.SIGTERM, lambda *_: (RUNNER.stop(), os._exit(0)))
    # Jobs left 'queued' or 'running' by a previous container are re-queued.
    for p in sorted(JOBS.glob("*/status.json")):
        s = json.loads(p.read_text())
        if s.get("status") in ("queued", "running"):
            q.put(s["id"])
    threading.Thread(target=worker_loop, daemon=True).start()
    print(f"reelwright longcat worker on :{PORT}, weights {WEIGHTS}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
