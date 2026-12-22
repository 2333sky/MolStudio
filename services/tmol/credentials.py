"""One private provider per trust domain. No default credential."""
import os
from pathlib import Path
from urllib.parse import urlsplit


def token():
    path = os.getenv("TMOL_TOKEN_FILE")
    value = Path(path).read_text().strip() if path else os.getenv("TMOL_TOKEN", "")
    if len(value) < 32 or not value.isascii() or not value.isprintable() or " " in value:
        raise RuntimeError("Set TMOL_TOKEN_FILE or TMOL_TOKEN (32+ printable ASCII characters without spaces)")
    return value


def endpoint():
    base = os.getenv("TMOL_URL", "http://127.0.0.1:8788").rstrip("/")
    url = urlsplit(base)
    local = url.hostname in ("127.0.0.1", "::1", "localhost")
    if not url.hostname or url.username or url.password or url.query or url.fragment or (
        url.scheme != "https" and not (local and url.scheme == "http")
    ):
        raise ValueError("Use HTTPS or loopback HTTP for TMOL_URL")
    return base
