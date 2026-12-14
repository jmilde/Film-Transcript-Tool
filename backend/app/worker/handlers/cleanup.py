from typing import Any

from sqlalchemy.orm import Session

from app.models.asset import AssetType
from app.models.job import ProcessingJob
from app.storage import factory
from app.worker.media import HandlerInputError, audio_key, find_asset, require_video


def handle_cleanup_sources(session: Session, job: ProcessingJob) -> dict[str, Any] | None:
    """Delete the uploaded original and the extracted audio once processing is done.

    Final upload-pipeline stage. Every earlier stage has produced its derived
    asset by now, and the proxy is the long-lived playback (and re-processing)
    source, so the original and ``audio.wav`` are no longer needed. This is
    irreversible, so it refuses to run unless the proxy file actually exists.

    Idempotent: with no original asset left, only the audio file is
    (re)checked.
    """
    video = require_video(session, job)
    storage = factory.get_local_storage()
    removed: list[str] = []

    original = find_asset(session, video.id, AssetType.ORIGINAL)
    if original is not None:
        proxy = find_asset(session, video.id, AssetType.PROXY)
        if proxy is None:
            raise HandlerInputError(f"Video {video.id} has no proxy; keeping the original")
        proxy_path = storage.path_for(proxy.storage_path)
        if not proxy_path.is_file() or proxy_path.stat().st_size == 0:
            raise HandlerInputError(f"Video {video.id} proxy file is missing or empty")
        # The worker commits after this returns, so if that commit fails the
        # row survives pointing at a deleted file; the job is then marked
        # failed and its retry drops the row (delete tolerates a missing file).
        session.delete(original)
        storage.delete(original.storage_path)
        removed.append(original.storage_path)

    key = audio_key(video.id)
    if storage.exists(key):
        storage.delete(key)
        removed.append(key)

    if not removed:
        return {"skipped": True, "reason": "sources already removed"}
    return {"removed": removed}
