import pytest
from app.models.asset import AssetType
from app.models.job import JobType
from app.worker.handlers.cleanup import handle_cleanup_sources
from app.worker.handlers.proxy import handle_generate_proxy
from app.worker.handlers.thumbnail import handle_generate_thumbnail
from app.worker.media import HandlerInputError, audio_key, find_asset

from tests.worker.handlers.conftest import MediaFixture


def _write_audio(media: MediaFixture) -> str:
    key = audio_key(media.video.id)
    path = media.storage.path_for(key)
    path.write_bytes(b"RIFF")
    return key


def test_cleanup_removes_original_and_audio(media: MediaFixture) -> None:
    handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))
    audio = _write_audio(media)

    result = handle_cleanup_sources(media.db, media.job(JobType.CLEANUP_SOURCES))

    assert result == {"removed": [media.original_key, audio]}
    assert find_asset(media.db, media.video.id, AssetType.ORIGINAL) is None
    assert not media.storage.exists(media.original_key)
    assert not media.storage.exists(audio)
    proxy = find_asset(media.db, media.video.id, AssetType.PROXY)
    assert proxy is not None and media.storage.exists(proxy.storage_path)


def test_cleanup_is_idempotent(media: MediaFixture) -> None:
    handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))
    handle_cleanup_sources(media.db, media.job(JobType.CLEANUP_SOURCES))

    result = handle_cleanup_sources(media.db, media.job(JobType.CLEANUP_SOURCES))

    assert result == {"skipped": True, "reason": "sources already removed"}


def test_cleanup_keeps_original_without_proxy(media: MediaFixture) -> None:
    with pytest.raises(HandlerInputError, match="no proxy"):
        handle_cleanup_sources(media.db, media.job(JobType.CLEANUP_SOURCES))

    assert find_asset(media.db, media.video.id, AssetType.ORIGINAL) is not None
    assert media.storage.exists(media.original_key)


def test_cleanup_keeps_original_when_proxy_file_missing(media: MediaFixture) -> None:
    handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))
    proxy = find_asset(media.db, media.video.id, AssetType.PROXY)
    assert proxy is not None
    media.storage.delete(proxy.storage_path)

    with pytest.raises(HandlerInputError, match="missing or empty"):
        handle_cleanup_sources(media.db, media.job(JobType.CLEANUP_SOURCES))

    assert media.storage.exists(media.original_key)


def test_media_stages_fall_back_to_proxy_after_cleanup(media: MediaFixture) -> None:
    handle_generate_proxy(media.db, media.job(JobType.GENERATE_PROXY))
    handle_cleanup_sources(media.db, media.job(JobType.CLEANUP_SOURCES))
    media.video.duration = 1.0

    result = handle_generate_thumbnail(media.db, media.job(JobType.GENERATE_THUMBNAIL))

    assert result is not None and "skipped" not in result
    assert find_asset(media.db, media.video.id, AssetType.THUMBNAIL) is not None
