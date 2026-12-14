from app.models.asset import AssetType, VideoAsset
from app.models.folder import Folder
from app.models.job import JobStatus, JobType, ProcessingJob
from app.models.project import Project
from app.models.user import User
from app.models.video import Video
from app.worker.backfill import enqueue_cleanup, videos_needing_cleanup
from sqlalchemy import select
from sqlalchemy.orm import Session


def _video(db: Session, folder: Folder, user: User, *, original: bool) -> Video:
    video = Video(
        folder_id=folder.id,
        project_id=folder.project_id,
        name="clip",
        original_filename="clip.mp4",
        created_by=user.id,
        updated_by=user.id,
    )
    db.add(video)
    db.flush()
    if original:
        db.add(
            VideoAsset(
                video_id=video.id,
                type=AssetType.ORIGINAL,
                storage_path=f"videos/{video.id}/original.mp4",
            )
        )
    db.flush()
    return video


def _folder(db: Session, user: User) -> Folder:
    project = Project(name="P", created_by=user.id, updated_by=user.id)
    db.add(project)
    db.flush()
    folder = Folder(project_id=project.id, name="F", created_by=user.id, updated_by=user.id)
    db.add(folder)
    db.flush()
    return folder


def test_selects_only_idle_videos_with_an_original(db_session: Session, user: User) -> None:
    folder = _folder(db_session, user)
    done = _video(db_session, folder, user, original=True)
    db_session.add(
        ProcessingJob(
            video_id=done.id,
            project_id=done.project_id,
            type=JobType.TRANSCRIBE,
            status=JobStatus.COMPLETED,
        )
    )
    cleaned = _video(db_session, folder, user, original=False)
    busy = _video(db_session, folder, user, original=True)
    db_session.add(
        ProcessingJob(
            video_id=busy.id,
            project_id=busy.project_id,
            type=JobType.TRANSCRIBE,
            status=JobStatus.PENDING,
        )
    )
    db_session.flush()

    selected = {v.id for v in videos_needing_cleanup(db_session)}

    assert done.id in selected
    assert cleaned.id not in selected
    assert busy.id not in selected


def test_enqueue_starts_chain_at_proxy(db_session: Session, user: User) -> None:
    video = _video(db_session, _folder(db_session, user), user, original=True)

    enqueue_cleanup(db_session, [video])
    db_session.flush()

    job = db_session.execute(
        select(ProcessingJob).where(ProcessingJob.video_id == video.id)
    ).scalar_one()
    assert job.type is JobType.GENERATE_PROXY
    assert job.status is JobStatus.PENDING
