"""HTTP client for the Convex export/import endpoints (shared-secret auth).

All write-backs go in batches of at most IMPORT_BATCH_MAX records per call,
and exports are paginated — mirroring the Convex side (PLAN.md D8).
"""

from __future__ import annotations

import os
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any

import httpx

IMPORT_BATCH_MAX = 100
_RETRIES = 3
_TIMEOUT = httpx.Timeout(30.0, connect=10.0)


class ConvexError(RuntimeError):
    pass


class ConvexServerError(ConvexError):
    """Convex kept answering 5xx after every retry."""


@dataclass
class ConvexClient:
    base_url: str
    secret: str
    transport: httpx.BaseTransport | None = None
    _client: httpx.Client = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self._client = httpx.Client(
            base_url=self.base_url.rstrip("/"),
            headers={
                "Authorization": f"Bearer {self.secret}",
                "User-Agent": "intern-radar-ml (personal project)",
            },
            timeout=_TIMEOUT,
            transport=self.transport,
        )

    @classmethod
    def from_env(cls) -> "ConvexClient":
        base_url = os.environ.get("CONVEX_SITE_URL")
        secret = os.environ.get("ML_SHARED_SECRET")
        if not base_url or not secret:
            raise ConvexError("CONVEX_SITE_URL and ML_SHARED_SECRET must be set")
        return cls(base_url=base_url, secret=secret)

    def _request(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        last: Exception | None = None
        server_error = False
        for attempt in range(_RETRIES):
            try:
                res = self._client.request(method, path, **kwargs)
                server_error = res.status_code >= 500
                if server_error:
                    # The body carries Convex's request id, which finds the
                    # real error in the dashboard logs.
                    raise ConvexError(
                        f"{method} {path} -> {res.status_code}: {res.text[:300]}"
                    )
                if res.status_code >= 400:
                    raise ConvexError(
                        f"{method} {path} -> {res.status_code}: {res.text[:500]}"
                    )
                return res
            except (httpx.TransportError, ConvexError) as err:
                # 4xx is our bug, not transient — don't retry it.
                if isinstance(err, ConvexError) and not server_error:
                    raise
                last = err
                server_error = server_error and isinstance(err, ConvexError)
                if attempt < _RETRIES - 1:
                    time.sleep(2**attempt)
        error_type = ConvexServerError if server_error else ConvexError
        raise error_type(f"{method} {path} failed after {_RETRIES} tries: {last}")

    def export_pages(self, kind: str) -> Iterator[list[dict[str, Any]]]:
        """Yields pages of export items until the cursor is exhausted."""
        cursor: str | None = None
        while True:
            params = {"kind": kind}
            if cursor:
                params["cursor"] = cursor
            body = self._request("GET", "/ml/export", params=params).json()
            page = body.get("page", [])
            if page:
                yield page
            if body.get("isDone", True):
                return
            cursor = body.get("continueCursor")
            if not cursor:
                return

    def import_jd(self, items: list[dict[str, Any]]) -> int:
        applied = 0
        for start in range(0, len(items), IMPORT_BATCH_MAX):
            batch = items[start : start + IMPORT_BATCH_MAX]
            applied += self._import_jd_batch(batch)
        return applied

    def _import_jd_batch(self, batch: list[dict[str, Any]]) -> int:
        """Imports one batch, halving it when Convex rejects it with a 5xx.

        The import is one transaction, so a single bad record (or a batch over
        a transaction limit) would otherwise lose every JD in it, every night.
        A record that fails alone is reported as a failed fetch, which counts
        toward its attempt cap. If that is rejected too, the backend itself is
        broken and the error propagates.
        """
        try:
            res = self._request("POST", "/ml/import/jd", json={"items": batch})
            return res.json().get("applied", 0)
        except ConvexServerError as err:
            if len(batch) > 1:
                print(f"jd import: batch of {len(batch)} rejected, splitting: {err}")
                mid = len(batch) // 2
                return self._import_jd_batch(batch[:mid]) + self._import_jd_batch(
                    batch[mid:]
                )
            item = batch[0]
            if item.get("jdStatus") == "failed":
                raise
            print(f"jd import: listing {item['listingId']} rejected: {err}")
            failed = {
                "listingId": item["listingId"],
                "jdStatus": "failed",
                "jdError": "import rejected by backend",
            }
            res = self._request("POST", "/ml/import/jd", json={"items": [failed]})
            return res.json().get("applied", 0)

    def import_embeddings(
        self,
        items: list[dict[str, Any]],
        resumes: list[dict[str, Any]] | None = None,
    ) -> int:
        resumes = resumes or []
        applied = 0
        for start in range(0, max(len(items), 1), IMPORT_BATCH_MAX):
            batch = items[start : start + IMPORT_BATCH_MAX]
            batch_resumes = resumes if start == 0 else []
            if not batch and not batch_resumes:
                continue
            res = self._request(
                "POST",
                "/ml/import/embeddings",
                json={"items": batch, "resumes": batch_resumes},
            )
            applied += res.json().get("applied", 0)
        return applied
