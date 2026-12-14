from pathlib import Path

from app.core.compression import JSONGZipMiddleware
from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.testclient import TestClient


def _client(tmp_path: Path) -> TestClient:
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"\x00\x01" * 5000)
    app = FastAPI()
    app.add_middleware(JSONGZipMiddleware)

    @app.get("/big")
    def big() -> dict[str, list[str]]:
        return {"words": ["Gegenstände"] * 2000}

    @app.get("/small")
    def small() -> dict[str, str]:
        return {"ok": "yes"}

    @app.get("/video")
    def media() -> FileResponse:
        return FileResponse(video, media_type="video/mp4")

    return TestClient(app)


def test_large_json_is_gzipped(tmp_path: Path) -> None:
    client = _client(tmp_path)

    resp = client.get("/big", headers={"Accept-Encoding": "gzip"})

    assert resp.headers["content-encoding"] == "gzip"
    assert resp.json()["words"][0] == "Gegenstände"  # httpx decodes transparently
    # Bytes on the wire are far fewer than the decoded body.
    assert resp.num_bytes_downloaded * 5 < len(resp.content)


def test_small_json_and_non_gzip_clients_are_untouched(tmp_path: Path) -> None:
    client = _client(tmp_path)

    small = client.get("/small", headers={"Accept-Encoding": "gzip"})
    plain = client.get("/big", headers={"Accept-Encoding": "identity"})

    assert "content-encoding" not in small.headers
    assert "content-encoding" not in plain.headers


def test_media_is_never_compressed_and_ranges_still_work(tmp_path: Path) -> None:
    client = _client(tmp_path)

    full = client.get("/video", headers={"Accept-Encoding": "gzip"})
    ranged = client.get("/video", headers={"Accept-Encoding": "gzip", "Range": "bytes=0-99"})

    assert "content-encoding" not in full.headers
    assert ranged.status_code == 206
    assert "content-encoding" not in ranged.headers
    assert len(ranged.content) == 100
