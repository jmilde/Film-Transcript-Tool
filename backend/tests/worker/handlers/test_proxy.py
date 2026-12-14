from dataclasses import replace
from pathlib import Path

import pytest
from app.media.ffmpeg import FFmpegError, probe
from app.models.asset import AssetType, VideoAsset
from app.models.job import JobType
from app.worker.handlers import proxy
from app.worker.handlers.proxy import handle_generate_proxy
from app.worker.media import find_asset
from sqlalchemy import func, select

from tests.worker.handlers.conftest import MediaFixture


def test_generate_proxy_creates_playable_asset(media: MediaFixture) -> None:
    job = media.job(JobType.GENERATE_PROXY)

    result = handle_generate_proxy(media.db, job)

    assert result is not None
    asset = find_asset(media.db, media.video.id, AssetType.PROXY)
    assert asset is not None
    assert asset.storage_path == f"videos/{media.video.id}/proxy.mp4"
    assert asset.mime_type == "video/mp4"
    assert asset.size is not None and asset.size > 0
    # The written file is real, valid H.264.
    assert probe(media.storage.path_for(asset.storage_path)).video_codec == "h264"


def test_generate_proxy_is_idempotent(media: MediaFixture) -> None:
    handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))

    result = handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))

    assert result == {"skipped": True, "reason": "proxy already generated"}
    # Still exactly one proxy asset — the second run did not create a duplicate.
    count = media.db.execute(
        select(func.count())
        .select_from(VideoAsset)
        .where(VideoAsset.video_id == media.video.id, VideoAsset.type == AssetType.PROXY)
    ).scalar_one()
    assert count == 1


def test_generate_proxy_remuxes_small_playable_source(media: MediaFixture) -> None:
    # The sample clip is 320x240 H.264/AAC: copied, not re-encoded.
    result = handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))

    assert result is not None
    assert result["method"] == "remux"
    assert find_asset(media.db, media.video.id, AssetType.PROXY) is not None


def test_generate_proxy_transcodes_tall_source(
    media: MediaFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = probe(media.storage.path_for(media.original_key))
    monkeypatch.setattr(proxy, "probe", lambda _path: replace(real, height=1080))

    result = handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))

    assert result is not None
    assert result["method"] == "transcode"


def test_generate_proxy_transcodes_unplayable_codec(
    media: MediaFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = probe(media.storage.path_for(media.original_key))
    monkeypatch.setattr(proxy, "probe", lambda _path: replace(real, video_codec="prores"))

    result = handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))

    assert result is not None
    assert result["method"] == "transcode"


def test_generate_proxy_falls_back_to_transcode_when_remux_fails(
    media: MediaFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(_input: Path, _output: Path) -> None:
        raise FFmpegError("Could not find tag for codec tmcd")

    monkeypatch.setattr(proxy, "remux_to_mp4", fail)

    result = handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))

    assert result is not None
    assert result["method"] == "transcode"
    assert find_asset(media.db, media.video.id, AssetType.PROXY) is not None
