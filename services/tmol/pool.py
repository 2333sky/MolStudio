"""One serialized subprocess per configured device. Only the API owns SQLite."""
import asyncio
import json
import logging
import os
import re
import sys
from importlib.metadata import version
from pathlib import Path

from engine import digest

ROOT = Path(__file__).resolve().parent
LOG = logging.getLogger("uvicorn.error")


def number(key, default, minimum=1):
    value = int(os.getenv(key, str(default)))
    if value < minimum:
        raise ValueError(f"{key} must be >= {minimum}")
    return value


def devices():
    raw = os.getenv("TMOL_DEVICES", os.getenv("TMOL_DEVICE", "cpu"))
    names = [x.strip() for x in raw.split(",")]
    names = ["cuda:0" if d == "cuda" else d for d in names]
    if names == ["cpu"]:
        return names
    if len(set(names)) != len(names) or not all(
        re.fullmatch("cuda:(0|[1-9][0-9]*)", d) for d in names
    ):
        raise ValueError("Select cpu or a list of unique CUDA indices, e.g. cuda:0,cuda:1")
    return names


def artifacts_of(result):
    """Replace artifact texts with digests; return the rows the API must store.

    A cached result already carries digests, so its rows reference content the
    store holds instead of carrying the bytes again.
    """
    rows = []

    def walk(node):
        if isinstance(node, dict):
            for artifact in node.get("artifacts") or []:
                if "text" in artifact:
                    data = artifact.pop("text").encode()
                    artifact["sha256"] = digest(data)
                    artifact["size"] = len(data)
                    rows.append((artifact["name"], artifact["sha256"], data))
                else:
                    rows.append((artifact["name"], artifact["sha256"], None))
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(result)
    return rows


class Worker:
    def __init__(self, device, queue):
        self.device = device
        self.queue = queue
        self.timeout = number("TMOL_TIMEOUT_S", 600)
        self.lifetime = number("TMOL_CACHE_S", 3600, 0)
        self.recycle = number("TMOL_RECYCLE", 100)
        self.proc = self.active = self.info = self.current = None
        self.wake = asyncio.Event()
        self.count = 0
        self.fault = None
        self.backoff = 0.5

    async def start(self):
        env = dict(os.environ, TMOL_DEVICE=self.device)
        for name in ("TMOL_TOKEN", "TMOL_TOKEN_FILE", "CREDENTIALS_DIRECTORY"):
            env.pop(name, None)
        stdout_limit = max(4_000_000, int(os.getenv("TMOL_STDOUT_LIMIT", str(64_000_000))))
        self.proc = await asyncio.create_subprocess_exec(
            sys.executable, str(ROOT / "worker.py"), env=env, limit=stdout_limit,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        line = await asyncio.wait_for(self.proc.stdout.readline(), 180)
        if not line:
            raise RuntimeError(f"Worker unavailable on {self.device}. Check torch/TMol and driver.")
        info = json.loads(line)
        if info["device"] != self.device:
            raise RuntimeError("Incorrect worker device")
        # The warm-up timing changes on every start; it must not change the
        # signature, or a restart would invalidate every cached result.
        signature = {k: v for k, v in info.items() if k not in ("pid", "warmup")}
        signature.update(torch=version("torch"), tmol=version("tmol"),
                         engine=digest((ROOT / "engine.py").read_text()),
                         worker=digest((ROOT / "worker.py").read_text()),
                         namespace=os.getenv("TMOL_CACHE_NAMESPACE", "default"))
        self.signature = digest(json.dumps(signature, sort_keys=True))
        self.info = info
        self.count = 0

    async def stop(self):
        self.info = None
        if self.proc:
            if self.proc.returncode is None:
                try:
                    self.proc.kill()
                except ProcessLookupError:
                    pass
            await self.proc.wait()
            self.proc = None

    async def exchange(self, payload):
        self.proc.stdin.write(payload.encode() + b"\n")
        await self.proc.stdin.drain()
        reply = await self.proc.stdout.readline()
        if not reply:
            raise RuntimeError("Worker exited")
        return json.loads(reply)

    async def execute(self, row):
        jid = row["id"]
        key = digest(self.signature + row["fingerprint"])
        try:
            result = self.queue.cached(key, self.lifetime)
            hit = result is not None
            if not hit:
                reply = await asyncio.wait_for(self.exchange(row["payload"]), self.timeout)
                if "error" in reply:
                    self.queue.finish(jid, "failed", error=reply["error"])
                    # Only a runtime fault recycles the process; a rejected
                    # structure leaves the warm native runtime in place.
                    if reply.get("fatal", True):
                        await self.stop()
                    return
                result = reply["result"]
                # Only a real computation counts towards TMOL_RECYCLE: a cache
                # hit runs nothing natively and leaves no native state to
                # reclaim, so a worker that only answers hits is deliberately
                # never recycled (docs/tmol-deploy.md: 缓存命中不计数). `count`
                # is also what `/v1/capabilities` reports as `processed`, so a
                # restarted worker that served one hit still reports 0.
                self.count += 1
            payload = json.loads(row["payload"])
            if result["request_sha256"] != digest(row["payload"]) or result["seed"] != payload["seed"] or (
                result["device"] != self.device
            ):
                raise ValueError("Incompatible result")
            self.queue.finish(jid, "succeeded", result, cache_key=key, hit=hit,
                              artifacts=artifacts_of(result))
            if self.count >= self.recycle:
                await self.stop()
        except asyncio.CancelledError:
            await self.stop()
            raise
        except Exception as exc:
            LOG.warning("Worker %s failed job %s (%s)", self.device, jid, type(exc).__name__)
            message = "Worker timeout" if isinstance(exc, TimeoutError) else "Worker failed"
            self.queue.finish(jid, "failed", error=message)
            await self.stop()

    async def serve(self):
        """Claim and run jobs until cancelled.

        The queue is on disk and can fail transiently (full disk, a locked or
        damaged SQLite file). Such an error must not end this task: the worker
        would never claim another job again and capabilities would report a
        dead loop until the process restarts. Every queue error is therefore
        logged, exposed as ``fault`` and retried with a capped backoff, while
        cancellation still stops the loop cleanly.
        """
        delay = self.backoff
        try:
            while True:
                try:
                    if not self.proc or self.proc.returncode is not None:
                        try:
                            await self.start()
                        except Exception:
                            LOG.exception("Restart failed on %s", self.device)
                            await self.stop()
                            await asyncio.sleep(5)
                            continue
                    self.wake.clear()
                    row = self.queue.claim(self.device)
                    self.fault, delay = None, self.backoff
                    if not row:
                        try:
                            await asyncio.wait_for(self.wake.wait(), 10)
                        except TimeoutError:
                            with self.queue.db:
                                self.queue.trim()
                        continue
                    self.current = row["id"]
                    self.active = asyncio.create_task(self.execute(row))
                    try:
                        await self.active
                    except asyncio.CancelledError:
                        if asyncio.current_task().cancelling():
                            raise
                        await self.stop()
                    finally:
                        self.current = self.active = None
                except Exception as exc:
                    self.fault = f"{type(exc).__name__}: {exc}"
                    LOG.warning("Queue unavailable on %s (%s); retrying in %.2fs",
                                self.device, self.fault, delay)
                    await asyncio.sleep(delay)
                    delay = min(delay * 2, 30)
        finally:
            await self.stop()
