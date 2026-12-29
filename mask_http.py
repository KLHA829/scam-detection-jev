"""HTTP server handler, request validation, active-request tracking, and shutdown."""
from __future__ import annotations

import hmac
import json
import signal
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from mask_config import HOST_HEADER_ALIASES, is_loopback_host

class ActiveRequestTracker:
    def __init__(self) -> None:
        self._condition = threading.Condition()
        self._active = 0

    def begin(self) -> None:
        with self._condition:
            self._active += 1

    def end(self) -> None:
        with self._condition:
            self._active -= 1
            if self._active <= 0:
                self._active = 0
                self._condition.notify_all()

    @property
    def active(self) -> int:
        with self._condition:
            return self._active

    def wait_idle(self, timeout: float) -> bool:
        deadline = time.monotonic() + max(0.0, float(timeout))
        with self._condition:
            while self._active > 0:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._condition.wait(remaining)
            return True


_ACTIVE_REQUESTS = ActiveRequestTracker()

def authorized(handler: BaseHTTPRequestHandler) -> bool:
    key = _serve_module().API_KEY.strip()
    if not key:
        return True
    header = handler.headers.get("Authorization") or ""
    if not isinstance(header, str):
        return False
    return hmac.compare_digest(
        header.encode("utf-8"),
        f"Bearer {key}".encode(),
    )


def _host_header_hostname(value: str) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return ""
        return raw[1:end]
    host, sep, port = raw.rpartition(":")
    if sep and port.isdigit():
        return host
    return raw


def _host_header_port(value: str) -> int | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return None
        rest = raw[end + 1 :]
        if rest.startswith(":") and rest[1:].isdigit():
            return int(rest[1:])
        return None
    _, sep, port = raw.rpartition(":")
    if sep and port.isdigit():
        return int(port)
    return None


def _host_header_allowed(handler: BaseHTTPRequestHandler) -> bool:
    if not is_loopback_host(_serve_module().HOST):
        return True
    value = handler.headers.get("Host") or ""
    hostname = _host_header_hostname(value).lower()
    return is_loopback_host(hostname) or hostname in HOST_HEADER_ALIASES


def _origin_header_allowed(handler: BaseHTTPRequestHandler) -> bool:
    origin = handler.headers.get("Origin")
    if origin is None or not str(origin).strip():
        return True
    raw = str(origin).strip()
    if raw.lower() == "null":
        return False
    try:
        parsed = urlsplit(raw)
        origin_port = parsed.port
    except ValueError:
        return False
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        return False
    if not is_loopback_host(parsed.hostname):
        return False
    host_header = str(handler.headers.get("Host") or "").strip().lower()
    if parsed.netloc.lower() == host_header:
        return True
    host_name = _host_header_hostname(host_header).lower()
    host_port = _host_header_port(host_header)
    if origin_port is None:
        origin_port = 443 if scheme == "https" else 80
    return parsed.hostname.lower() == host_name and (
        host_port is None or origin_port == host_port
    )


def _is_json_content_type(handler: BaseHTTPRequestHandler) -> bool:
    content_type = handler.headers.get("Content-Type") or ""
    if not isinstance(content_type, str):
        return False
    return content_type.split(";", 1)[0].strip().lower() == "application/json"


ThreadingHTTPServer.daemon_threads = True


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("[INFO] " + (fmt % args) + "\n")

    def _send(
        self,
        status: int,
        payload: dict | list,
        *,
        close: bool = False,
        headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        if close:
            self.close_connection = True
            self.send_header("connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _reject_forbidden_request(self) -> bool:
        if not _host_header_allowed(self):
            self._send(403, {"error": "forbidden host"}, close=True)
            return True
        if not _origin_header_allowed(self):
            self._send(403, {"error": "forbidden origin"}, close=True)
            return True
        return False

    def _health_payload(self) -> dict:
        serve = _serve_module()
        ready = serve._mask_runtime_ready()
        payload = {
            "ok": ready,
            "model": "jevlike",
            "pii_mask": ready,
            "pii_mask_threshold": serve._MASK_THRESHOLD if ready else None,
            "mask_temperature": serve._MASK_TEMPERATURE if ready else None,
        }
        if serve.API_KEY.strip() and serve.authorized(self):
            payload.update(
                {
                    "encoder": serve._ENCODER_ID,
                    "device": None if serve._DEVICE is None else str(serve._DEVICE),
                    "context_tokens": None if serve._MASK_CFG is None else serve._MASK_CFG.get("context_tokens"),
                    "pii_mask_checkpoint": None if serve._MASK_PATH is None else str(serve._MASK_PATH),
                    "backend": serve._BACKEND,
                    "name_guard": bool(getattr(serve, "_NAME_GUARD", None) is not None),
                }
            )
        return payload

    def _content_length_values(self) -> list[str]:
        return [str(value) for value in (self.headers.get_all("content-length") or [])]

    def _parse_content_length(self) -> int | None:
        values = self._content_length_values()
        if not values:
            return 0
        if len(values) != 1:
            return None
        raw = values[0].strip()
        if "," in raw:
            return None
        try:
            length = int(raw)
        except ValueError:
            return None
        if length < 0:
            return None
        return length

    def _has_unconsumed_body_headers(self) -> bool:
        transfer_encoding = self.headers.get("transfer-encoding")
        return bool(transfer_encoding and transfer_encoding.strip()) or bool(
            self._content_length_values()
        )

    def do_GET(self) -> None:
        _ACTIVE_REQUESTS.begin()
        try:
            self._handle_get()
        finally:
            _ACTIVE_REQUESTS.end()

    def _handle_get(self) -> None:
        if self._reject_forbidden_request():
            return
        path = self.path.split("?", 1)[0]
        if path not in ("/health", "/healthz"):
            self._send(404, {"error": "not found"}, close=True)
            return
        if self._content_length_values() and self._parse_content_length() is None:
            self._send(400, {"error": "bad_content_length"}, close=True)
            return
        self._send(
            200,
            self._health_payload(),
            close=self._has_unconsumed_body_headers(),
        )

    def do_POST(self) -> None:
        _ACTIVE_REQUESTS.begin()
        try:
            self._handle_post()
        finally:
            _ACTIVE_REQUESTS.end()

    def _handle_post(self) -> None:
        serve = _serve_module()
        if self._reject_forbidden_request():
            return
        if not serve.authorized(self):
            self._send(401, {"error": "unauthorized"}, close=True)
            return
        path = self.path.split("?", 1)[0]
        if path != "/v1/mask":
            self._send(404, {"error": "not found"}, close=True)
            return
        transfer_encoding = self.headers.get("transfer-encoding")
        if transfer_encoding is not None:
            if "chunked" in transfer_encoding.lower():
                self._send(411, {"error": "length_required"}, close=True)
            else:
                self._send(400, {"error": "unsupported_transfer_encoding"}, close=True)
            return
        length = self._parse_content_length()
        if length is None:
            self._send(400, {"error": "bad_content_length"}, close=True)
            return
        if length > serve.MAX_BODY:
            self._send(413, {"error": "payload_too_large"}, close=True)
            return
        if not _is_json_content_type(self):
            self._send(
                415,
                {"error": "unsupported media type"},
                close=self._has_unconsumed_body_headers(),
            )
            return
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8") or "{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            self._send(422, {"error": "invalid json"})
            return
        if not isinstance(payload, dict):
            self._send(422, {"error": "body must be an object"})
            return
        messages = payload.get("messages")
        if messages is None and isinstance(payload.get("text"), str):
            messages = [payload["text"]]
        if not isinstance(messages, list):
            self._send(422, {"error": "messages must be a list"})
            return
        if not serve._MASK_SEMAPHORE.acquire(blocking=False):
            self._send(
                503,
                {"error": "mask worker busy"},
                headers={"Retry-After": "2"},
                close=self._has_unconsumed_body_headers(),
            )
            return
        try:
            try:
                self._send(200, serve.mask_payload(messages))
            except ValueError as exc:
                self._send(422, {"error": str(exc)})
            except RuntimeError as exc:
                self._send(503, {"error": str(exc)})
            except Exception:  # noqa: BLE001 - any other failure must still answer 500, never crash the worker
                traceback.print_exc()
                self._send(500, {"error": "mask failed"})
        finally:
            serve._MASK_SEMAPHORE.release()

def _install_shutdown_handlers(server):
    stopping = threading.Event()

    def request_shutdown(_signum, _frame) -> None:
        if stopping.is_set():
            return
        stopping.set()
        threading.Thread(
            target=server.shutdown,
            name="jevlike-shutdown",
            daemon=True,
        ).start()

    previous = {}
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            previous[sig] = signal.signal(sig, request_shutdown)
        except (ValueError, OSError):
            pass

    def restore() -> None:
        for sig, handler in previous.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass

    return restore

def _serve_module():
    import jevlike_serve

    return jevlike_serve

