"""Provider failures in one shape, and the retry the HTTP providers do before any output streamed."""

from __future__ import annotations

import asyncio
import email.utils
import errno
import http.client
import json
import random
import time
import urllib.error
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Literal, TypeVar

ProviderErrorKind = Literal[
    "transport",
    "auth",
    "rate_limit",
    "context_overflow",
    "invalid_request",
    "modality",
    "model_unavailable",
    "protocol",
    "unknown",
]


class ProviderError(Exception):
    """A failed model call.

    ``kind`` says what went wrong; ``retryable`` says whether the same request may succeed later.
    The built-in HTTP providers raise only this for failures of the call itself.
    """

    def __init__(
        self,
        message: str,
        *,
        provider: str,
        kind: ProviderErrorKind,
        retryable: bool,
        http_status: int | None = None,
        provider_code: str | None = None,
        retry_after: float | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.provider = provider
        self.kind = kind
        self.retryable = retryable
        self.http_status = http_status
        #: The vendor's error code or type, such as ``rate_limit_exceeded`` or ``overloaded_error``.
        self.provider_code = provider_code
        #: Seconds the vendor asked to wait before trying again (``Retry-After``).
        self.retry_after = retry_after

    def __repr__(self) -> str:
        return (
            f"ProviderError({self.message!r}, provider={self.provider!r}, kind={self.kind!r}, "
            f"retryable={self.retryable!r}, http_status={self.http_status!r}, provider_code={self.provider_code!r})"
        )


@dataclass(frozen=True)
class ProviderRetry:
    """Retry of a failed model call: only retryable errors, and only before any output streamed.

    Each retry waits ``base_delay * 2**n`` seconds with jitter, or the vendor's ``Retry-After``.
    When ``Retry-After`` asks for longer than ``max_delay``, the error is raised at once, so the
    caller can reschedule.
    """

    max_retries: int = 2
    base_delay: float = 0.5
    max_delay: float = 30.0


_CODE_KINDS: dict[str, ProviderErrorKind] = {
    # Anthropic error types
    "overloaded_error": "model_unavailable",
    "api_error": "model_unavailable",
    "rate_limit_error": "rate_limit",
    "authentication_error": "auth",
    "permission_error": "auth",
    "not_found_error": "model_unavailable",
    "invalid_request_error": "invalid_request",
    "request_too_large": "context_overflow",
    # OpenAI codes
    "server_error": "model_unavailable",
    "rate_limit_exceeded": "rate_limit",
    "insufficient_quota": "rate_limit",
    "invalid_api_key": "auth",
    "model_not_found": "model_unavailable",
    "context_length_exceeded": "context_overflow",
    "string_above_max_length": "context_overflow",
    "prompt_too_long": "context_overflow",
    # Google RPC statuses
    "unavailable": "model_unavailable",
    "internal": "model_unavailable",
    "resource_exhausted": "rate_limit",
    "unauthenticated": "auth",
    "permission_denied": "auth",
    "not_found": "model_unavailable",
    "invalid_argument": "invalid_request",
    "failed_precondition": "invalid_request",
    "deadline_exceeded": "transport",
}

_NOT_RETRYABLE_CODES = frozenset({"insufficient_quota", "model_not_found", "not_found_error", "not_found"})

_CONTEXT_OVERFLOW_TEXT = (
    "prompt is too long",
    "maximum context length",
    "context length exceeded",
    "context window",
    "too many input tokens",
)

_TRANSPORT_CLASS_NAMES = frozenset(
    {
        "APIConnectionError",
        "APITimeoutError",
        "ConnectError",
        "ConnectTimeout",
        "ReadTimeout",
        "WriteTimeout",
        "PoolTimeout",
        "TimeoutException",
        "RemoteProtocolError",
    }
)


def _classify(status: int | None, code: str | None, message: str) -> tuple[ProviderErrorKind, bool]:
    c = code.lower() if code else None
    kind: ProviderErrorKind | None = _CODE_KINDS.get(c) if c else None
    lowered = message.lower()
    if status == 413 or any(t in lowered for t in _CONTEXT_OVERFLOW_TEXT):
        kind = "context_overflow"
    elif status in (401, 403):
        kind = "auth"
    elif status == 429:
        kind = "rate_limit"
    elif status == 408:
        kind = "transport"
    elif status is not None and status >= 500:
        kind = kind or "model_unavailable"
    elif status == 404:
        kind = kind or "model_unavailable"
    elif status in (400, 422):
        kind = kind or "invalid_request"
    elif status == 409:
        kind = kind or "transport"
    kind = kind or "unknown"

    retryable = kind in ("transport", "rate_limit", "model_unavailable")
    if status in (404, 501) or (c is not None and c in _NOT_RETRYABLE_CODES):
        retryable = False
    return kind, retryable


def _str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def provider_error_body(body: Any) -> tuple[str | None, str | None]:
    """The code and message in a vendor's error body (``{"error": {...}}`` or the bare object)."""
    if not isinstance(body, dict):
        return None, None
    inner = body.get("error") if isinstance(body.get("error"), dict) else body
    code = _str(inner.get("code")) or _str(inner.get("status")) or _str(inner.get("type"))
    if code == "error":
        code = None
    return code, _str(inner.get("message"))


def _retry_after(headers: Any) -> float | None:
    if headers is None:
        return None
    try:
        ms = float(headers.get("retry-after-ms") or "nan")
        if ms > 0:
            return ms / 1000
    except (TypeError, ValueError):
        pass
    raw = headers.get("retry-after")
    if not raw:
        return None
    try:
        return max(0.0, float(raw))
    except ValueError:
        pass
    try:
        at = email.utils.parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        return None
    return max(0.0, at.timestamp() - time.time())


def http_error(provider: str, label: str, err: urllib.error.HTTPError) -> ProviderError:
    """The error for a response whose status is not 2xx."""
    try:
        text = err.read().decode("utf-8", errors="replace")
    except Exception:
        text = ""
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    code, message = provider_error_body(parsed)
    kind, retryable = _classify(err.code, code, message or text)
    return ProviderError(
        f"{label} HTTP {err.code}: {text}",
        provider=provider,
        kind=kind,
        retryable=retryable,
        http_status=err.code,
        provider_code=code,
        retry_after=_retry_after(err.headers),
    )


def stream_error(provider: str, message: str, body: Any) -> ProviderError:
    """The error for an error event inside a stream that had started with status 200."""
    code, inner_message = provider_error_body(body)
    status = body.get("error", {}).get("code") if isinstance(body, dict) and isinstance(body.get("error"), dict) else None
    http_status = status if isinstance(status, int) and 100 <= status <= 599 else None
    kind, retryable = _classify(http_status, code, inner_message or message)
    return ProviderError(
        message, provider=provider, kind=kind, retryable=retryable, http_status=http_status, provider_code=code
    )


def _network_code(error: BaseException) -> str | None:
    seen = 0
    e: BaseException | None = error
    while e is not None and seen < 4:
        reason = getattr(e, "reason", None)
        if isinstance(reason, BaseException):
            e = reason
        errno_name = getattr(e, "errno", None)
        if isinstance(errno_name, int):
            return errno.errorcode.get(errno_name)
        e = e.__cause__
        seen += 1
    return None


def transport_error(provider: str, label: str, error: BaseException) -> ProviderError:
    """The error for a request that got no response, or whose response stopped mid-way."""
    code = _network_code(error)
    reason = str(error) or type(error).__name__
    out = ProviderError(
        f"{label} request failed: {reason}",
        provider=provider,
        kind="transport",
        retryable=True,
        provider_code=code,
    )
    out.__cause__ = error
    return out


def is_transport_failure(error: BaseException) -> bool:
    """A failure to reach the vendor or to read its reply (not an HTTP status)."""
    if isinstance(error, urllib.error.HTTPError):
        return False
    return isinstance(error, (OSError, http.client.HTTPException)) or type(error).__name__ in _TRANSPORT_CLASS_NAMES


def classify_provider_error(provider: str, error: BaseException) -> ProviderError:
    """Any error as a ``ProviderError``: HTTP-like errors (a status, a code) and network errors are
    classified; anything else is ``unknown`` and not retryable."""
    if isinstance(error, ProviderError):
        return error
    status: int | None = None
    for attr in ("http_status", "status_code", "status"):
        value = getattr(error, attr, None)
        if isinstance(value, int) and 100 <= value <= 599:
            status = value
            break
    if status is None:
        response = getattr(error, "response", None)
        value = getattr(response, "status_code", None) or getattr(response, "status", None)
        if isinstance(value, int) and 100 <= value <= 599:
            status = value
    body_code, _ = provider_error_body(getattr(error, "body", None))
    code = _str(getattr(error, "provider_code", None)) or body_code or _str(getattr(error, "code", None))
    if status is None and is_transport_failure(error):
        return transport_error(provider, provider, error)
    message = str(error) or type(error).__name__
    kind, retryable = _classify(status, code, message)
    out = ProviderError(
        message, provider=provider, kind=kind, retryable=retryable, http_status=status, provider_code=code
    )
    out.__cause__ = error
    return out


T = TypeVar("T")
DeltaCallback = Callable[[dict[str, Any]], None]


async def with_provider_retry(
    retry: ProviderRetry | Literal[False] | None,
    on_delta: DeltaCallback | None,
    attempt: Callable[[DeltaCallback | None], Awaitable[T]],
) -> T:
    """Run ``attempt`` and retry it while it raises a retryable ``ProviderError`` and nothing has
    streamed yet (no ``on_delta`` call)."""
    cfg = ProviderRetry(max_retries=0) if retry is False else (retry or ProviderRetry())
    n = 0
    while True:
        streamed = [False]
        forward = on_delta
        wrapped: DeltaCallback | None = None
        if forward is not None:

            def wrapped(delta: dict[str, Any], _f: DeltaCallback = forward, _s: list[bool] = streamed) -> None:
                _s[0] = True
                _f(delta)

        try:
            return await attempt(wrapped)
        except ProviderError as err:
            if n >= max(0, cfg.max_retries) or streamed[0] or not err.retryable:
                raise
            backoff = min(cfg.max_delay, cfg.base_delay * 2**n) * (0.5 + random.random() / 2)
            wait = err.retry_after if err.retry_after is not None else backoff
            if wait > cfg.max_delay:
                raise
            await asyncio.sleep(wait)
            n += 1
