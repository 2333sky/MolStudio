"""Persistent isolated native runtime. stdout is reserved for framed JSON."""
import json
import os
import sys
from time import monotonic

# Native dependencies may write diagnostics directly to file descriptor 1.
wire = os.fdopen(os.dup(1), "w")
os.dup2(2, 1)


def send(message):
    print(json.dumps(message, allow_nan=False), file=wire, flush=True)


def main():
    import resource

    import torch
    import tmol
    from engine import DEVICE, Rejected, compute, digest, warmup

    device = torch.device(DEVICE)
    info = {"device": DEVICE, "pid": os.getpid(), "cuda_runtime": torch.version.cuda}
    if device.type == "cuda":
        if not torch.cuda.is_available() or not tmol.has_cuda():
            raise RuntimeError("CUDA unavailable in torch or TMol")
        torch.cuda.set_device(device)
        info["gpu"] = torch.cuda.get_device_name(device)
        info["compute_capability"] = torch.cuda.get_device_capability(device)
    torch.empty(1, device=device)
    # Warm before announcing readiness: the first caller job then measures the
    # engine, not the import and parameter-database cost.
    info["warmup"] = warmup()
    send(info)
    # Binary lines: the reply echoes the digest of the exact bytes received, so
    # the API can tell that a result belongs to the request it queued.
    for line in sys.stdin.buffer:
        payload = line[:-1] if line.endswith(b"\n") else line
        if not payload.strip():
            continue
        request = json.loads(payload)
        started = monotonic()
        try:
            if device.type == "cuda":
                torch.cuda.reset_peak_memory_stats(device)
            result = compute(request)
            result["request_sha256"] = digest(payload)
            if result["device"] != DEVICE:
                raise RuntimeError("Unexpected tensor device")
            if device.type == "cuda":
                torch.cuda.synchronize(device)
                result["peak_allocated_bytes"] = torch.cuda.max_memory_allocated(device)
            # ru_maxrss is KiB on Linux but bytes on macOS; whole worker process.
            rss_unit = 1 if sys.platform == "darwin" else 1024
            result["peak_rss_bytes"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * rss_unit
            result["compute_ms"] = round((monotonic() - started) * 1000, 2)
            send({"result": result})
        except Rejected as exc:
            # A refused structure is the caller's answer, not a runtime fault:
            # report the reason and keep the native runtime warm.
            send({"error": str(exc), "fatal": False})
        except torch.cuda.OutOfMemoryError:
            send({"error": "CUDA out of memory", "fatal": True})
            return
        except Exception as exc:
            send({"error": f"TMol execution failed ({type(exc).__name__}): {exc}", "fatal": True})
            return


if __name__ == "__main__":
    main()
