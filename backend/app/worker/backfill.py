"""One-off backfill: delete the originals of videos uploaded before ``cleanup_sources``.

Re-enqueues each such video's upload pipeline from ``GENERATE_PROXY``. Every
stage is idempotent, so already-done stages skip, a video that never got a
proxy (<= 720p sources used to skip it) gets one, and the chain ends in
``CLEANUP_SOURCES``. The worker does the actual work, so it must be running
against the same database and storage root.

Usage (from ``backend/``)::

    uv run python -m app.worker.backfill           # dry run: list what would be queued
    uv run python -m app.worker.backfill --apply   # enqueue the jobs
"""

import argparse

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.session import WorkerSessionLocal
from app.models.asset import AssetType, VideoAsset
from app.models.job import JobStatus, JobType, ProcessingJob
from app.models.video import Video


def videos_needing_cleanup(session: Session) -> list[Video]:
    """Videos that still have an original and no queued or running job.

    Videos mid-pipeline are left alone: their own chain already ends in
    cleanup, and a second chain would race it.
    """
    busy = select(ProcessingJob.video_id).where(
        ProcessingJob.video_id.is_not(None),
        ProcessingJob.status.in_([JobStatus.PENDING, JobStatus.RUNNING]),
    )
    with_original = select(VideoAsset.video_id).where(VideoAsset.type == AssetType.ORIGINAL)
    return list(
        session.execute(
            select(Video)
            .where(Video.id.in_(with_original), Video.id.not_in(busy))
            .order_by(Video.created_at)
        ).scalars()
    )


def enqueue_cleanup(session: Session, videos: list[Video]) -> None:
    for video in videos:
        session.add(
            ProcessingJob(
                video_id=video.id,
                project_id=video.project_id,
                type=JobType.GENERATE_PROXY,
                status=JobStatus.PENDING,
            )
        )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true", help="enqueue jobs (default: dry run)")
    args = parser.parse_args()

    with WorkerSessionLocal() as session:
        videos = videos_needing_cleanup(session)
        for video in videos:
            print(f"{video.id}  {video.original_filename}")
        if not args.apply:
            print(f"\n{len(videos)} video(s) would be queued. Re-run with --apply to enqueue.")
            return
        enqueue_cleanup(session, videos)
        session.commit()
        print(f"\nQueued {len(videos)} video(s). The worker deletes their originals as it goes.")


if __name__ == "__main__":
    main()
