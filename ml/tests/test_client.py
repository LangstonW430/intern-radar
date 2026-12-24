import json

import httpx
import pytest

from intern_radar_ml.client import ConvexClient, ConvexError


def make_client(handler) -> ConvexClient:
    return ConvexClient(
        base_url="https://example.convex.site",
        secret="test-secret",
        transport=httpx.MockTransport(handler),
    )


def test_auth_header_and_pagination():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        assert request.headers["Authorization"] == "Bearer test-secret"
        cursor = request.url.params.get("cursor")
        if cursor is None:
            return httpx.Response(
                200,
                json={"page": [{"id": 1}], "isDone": False, "continueCursor": "c1"},
            )
        assert cursor == "c1"
        return httpx.Response(
            200, json={"page": [{"id": 2}], "isDone": True, "continueCursor": None}
        )

    client = make_client(handler)
    pages = list(client.export_pages("embed_pending"))
    assert pages == [[{"id": 1}], [{"id": 2}]]
    assert len(calls) == 2


def test_import_batching_caps_at_100():
    bodies = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        bodies.append(body)
        return httpx.Response(200, json={"applied": len(body["items"])})

    client = make_client(handler)
    items = [{"listingId": str(i)} for i in range(250)]
    applied = client.import_jd(items)
    assert applied == 250
    assert [len(b["items"]) for b in bodies] == [100, 100, 50]


def test_retries_5xx_then_succeeds():
    attempts = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        if len(attempts) < 3:
            return httpx.Response(500)
        return httpx.Response(200, json={"page": [], "isDone": True})

    client = make_client(handler)
    assert list(client.export_pages("jd_pending")) == []
    assert len(attempts) == 3


def test_no_retry_on_4xx():
    attempts = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        return httpx.Response(400, text="bad request")

    client = make_client(handler)
    with pytest.raises(ConvexError):
        list(client.export_pages("nope"))
    assert len(attempts) == 1


@pytest.fixture
def no_sleep(monkeypatch):
    monkeypatch.setattr("intern_radar_ml.client.time.sleep", lambda _: None)


def fetched(count: int) -> list[dict]:
    return [
        {"listingId": str(i), "jdStatus": "fetched", "jdText": "x"}
        for i in range(count)
    ]


def test_import_isolates_a_record_the_backend_rejects(no_sleep):
    stored = {}

    def handler(request: httpx.Request) -> httpx.Response:
        items = json.loads(request.content)["items"]
        if any(i["listingId"] == "13" and i["jdStatus"] == "fetched" for i in items):
            return httpx.Response(500, text="Server Error")
        stored.update({i["listingId"]: i["jdStatus"] for i in items})
        return httpx.Response(200, json={"applied": len(items)})

    assert make_client(handler).import_jd(fetched(40)) == 40
    assert stored.pop("13") == "failed"
    assert len(stored) == 39
    assert set(stored.values()) == {"fetched"}


def test_import_splits_batches_over_a_backend_limit(no_sleep):
    sizes = []

    def handler(request: httpx.Request) -> httpx.Response:
        items = json.loads(request.content)["items"]
        if len(items) > 30:
            return httpx.Response(500)
        sizes.append(len(items))
        return httpx.Response(200, json={"applied": len(items)})

    assert make_client(handler).import_jd(fetched(100)) == 100
    assert sizes == [25, 25, 25, 25]


def test_import_still_raises_when_the_backend_is_down(no_sleep):
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(1)
        return httpx.Response(500, text="[Request ID: abc] Server Error")

    with pytest.raises(ConvexError, match="Request ID: abc"):
        make_client(handler).import_jd(fetched(100))
    assert len(calls) < 30  # gives up after one descent, not once per record
