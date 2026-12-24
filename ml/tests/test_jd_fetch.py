"""run_jd_fetch: incremental imports and surviving a batch that won't save."""

import json

import httpx
import pytest

from intern_radar_ml import __main__ as cli
from intern_radar_ml.client import ConvexClient, ConvexError
from intern_radar_ml.jd import fetch
from intern_radar_ml.jd.base import FetchResult


class Backend:
    """Fake Convex: one page of pending listings, scripted import statuses."""

    def __init__(self, pending: int, reject=lambda ids: None) -> None:
        self.pending = pending
        self.reject = reject
        self.events: list[str] = []
        self.imported: list[list[str]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            page = [
                {"listingId": f"L{i}", "url": "", "atsType": "lever"}
                for i in range(self.pending)
            ]
            return httpx.Response(200, json={"page": page, "isDone": True})
        ids = [i["listingId"] for i in json.loads(request.content)["items"]]
        self.events.append("import")
        error = self.reject(ids)
        if isinstance(error, Exception):
            raise error
        if error:
            return httpx.Response(error, text="nope")
        self.imported.append(ids)
        return httpx.Response(200, json={"applied": len(ids)})

    def client(self) -> ConvexClient:
        return ConvexClient(
            base_url="https://example.convex.site",
            secret="s",
            transport=httpx.MockTransport(self),
        )


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.setattr("intern_radar_ml.client.time.sleep", lambda _: None)
    monkeypatch.setitem(
        fetch.FETCHERS, "lever", lambda item, http: FetchResult.fetched("lever", "jd")
    )


def test_flushes_every_25_results(monkeypatch):
    backend = Backend(60)

    def fetcher(item, http):
        backend.events.append("fetch")
        return FetchResult.fetched("lever", "jd")

    monkeypatch.setitem(fetch.FETCHERS, "lever", fetcher)
    counts = fetch.run_jd_fetch(backend.client())

    assert [len(b) for b in backend.imported] == [25, 25, 10]
    # The first import happens before the 26th fetch, not after the page.
    assert backend.events.index("import") == 25
    assert counts["fetched"] == 60
    assert counts["import_failed"] == 0


@pytest.mark.parametrize("error", [500, httpx.ReadTimeout("slow")])
def test_continues_after_a_failed_batch_and_exits_nonzero(monkeypatch, capsys, error):
    backend = Backend(60, reject=lambda ids: error if "L30" in ids else None)
    monkeypatch.setattr(cli.ConvexClient, "from_env", backend.client)

    assert cli.main(["jd"]) == 1

    assert [b[0] for b in backend.imported] == ["L0", "L50"]
    captured = capsys.readouterr()
    assert "L25, L26" in captured.out
    assert "25 results could not be saved" in captured.err


def test_exits_zero_when_everything_saves(monkeypatch):
    monkeypatch.setattr(cli.ConvexClient, "from_env", Backend(3).client)
    assert cli.main(["jd"]) == 0


@pytest.mark.parametrize("status", [400, 401])
def test_4xx_stops_the_run_immediately(status):
    backend = Backend(60, reject=lambda ids: status)
    with pytest.raises(ConvexError, match=f"-> {status}"):
        fetch.run_jd_fetch(backend.client())
    assert backend.events == ["import"]
