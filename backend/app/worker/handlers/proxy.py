from typing import Any

from sqlalchemy.orm import Session

from app.media.ffmpeg import PROXY_HEIGHT, FFmpegError, generate_proxy, probe, remux_to_mp4
from app.models.asset import AssetType, VideoAsset
from app.models.job import ProcessingJob
from app.storage import factory
from app.worker.media import find_asset, proxy_key, require_asset, require_video

# Codecs every target browser plays inside an MP4 container. A source that
# already uses them and is no taller than the proxy target is remuxed (stream
# copy) rather than re-encoded: lossless and near-instant.
PLAYABLE_VIDEO_CODECS = {"h264"}
PLAYABLE_AUDIO_CODECS = {"aac"}


def handle_generate_proxy(session: Session, job: ProcessingJob) -> dict[str, Any] | None:
    """Produce the browser-friendly playback proxy for every video.

    The proxy is the long-lived playback file: the original is deleted once the
    upload pipeline finishes (see ``handlers/cleanup.py``). A small,
    browser-playable source is remuxed into the proxy; anything else (taller
    than 720p, HEVC/ProRes, PCM audio, ...) is transcoded.

    Idempotent: skip if a proxy asset already exists.
    """
    video = require_video(session, job)
    if find_asset(session, video.id, AssetType.PROXY) is not None:
        return {"skipped": True, "reason": "proxy already generated"}

    original = require_asset(session, video.id, AssetType.ORIGINAL)
    storage = factory.get_local_storage()
    source = storage.path_for(original.storage_path)
    key = proxy_key(video.id)
    output = storage.path_for(key)

    info = probe(source)
    remux = (
        info.height is not None
        and info.height <= PROXY_HEIGHT
        and info.video_codec in PLAYABLE_VIDEO_CODECS
        and (not info.has_audio or info.audio_codec in PLAYABLE_AUDIO_CODECS)
    )
    if remux:
        try:
            remux_to_mp4(source, output)
        except FFmpegError:
            # A stream the MP4 container rejects; re-encoding always works.
            remux = False
    if not remux:
        generate_proxy(source, output)

    size = output.stat().st_size
    session.add(
        VideoAsset(
            video_id=video.id,
            type=AssetType.PROXY,
            storage_path=key,
            mime_type="video/mp4",
            size=size,
        )
    )
    return {"storage_path": key, "size": size, "method": "remux" if remux else "transcode"}
