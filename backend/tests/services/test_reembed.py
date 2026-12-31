import time
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta

import pytest
from app.config import get_settings
from app.models.folder import Folder
from app.models.job import JobStatus, JobType, ProcessingJob
from app.models.membership import MembershipRole, ProjectMembership
from app.models.project import Project
from app.models.transcript import Transcript, TranscriptType
from app.models.user import User
from app.models.video import Video
from app.services.reembed import REEMBED_DEBOUNCE_SECONDS, enqueue_reembed, schedule_reembed
from sqlalchemy import Engine, create_engine, delete, select
from sqlalchemy.orm import Session


def _transcript(db: Session, user: User) -> Transcript:
    project = Project(name="P", created_by=user.id, updated_by=user.id)
    db.add(project)
    db.flush()
    db.add(ProjectMembership(project_id=project.id, user_id=user.id, role=MembershipRole.OWNER))
    folder = Folder(project_id=project.id, name="F", created_by=user.id, updated_by=user.id)
    db.add(folder)
    db.flush()
    video = Video(
        folder_id=folder.id,
        project_id=project.id,
        name="clip",
        original_filename="clip.mp4",
        created_by=user.id,
        updated_by=user.id,
    )
    db.add(video)
    db.flush()
    transcript = Transcript(
        video_id=video.id,
        project_id=project.id,
        language="en",
        type=TranscriptType.ORIGINAL,
        created_by=user.id,
    )
    db.add(transcript)
    db.flush()
    return transcript


def _pending_embed_jobs(db: Session) -> list[ProcessingJob]:
    return list(
        db.execute(
            select(ProcessingJob).where(
                ProcessingJob.type == JobType.GENERATE_EMBEDDINGS,
                ProcessingJob.status == JobStatus.PENDING,
            )
        ).scalars()
    )


def test_schedule_reembed_creates_a_debounced_pending_job(db_session: Session, user: User) -> None:
    transcript = _transcript(db_session, user)

    schedule_reembed(db_session, transcript.id)

    jobs = _pending_embed_jobs(db_session)
    assert len(jobs) == 1
    job = jobs[0]
    assert job.video_id == transcript.video_id
    assert job.project_id == transcript.project_id
    assert job.result == {"transcript_id": str(transcript.id), "force": True}
    assert job.run_after is not None
    now = datetime.now(UTC)
    assert now < job.run_after <= now + timedelta(seconds=REEMBED_DEBOUNCE_SECONDS + 5)


def test_schedule_reembed_debounces_repeated_calls_into_one_job(
    db_session: Session, user: User
) -> None:
    transcript = _transcript(db_session, user)

    schedule_reembed(db_session, transcript.id)
    first_run_after = _pending_embed_jobs(db_session)[0].run_after
    assert first_run_after is not None

    # Simulate a second edit landing right away: the existing job's run_after
    # should be pushed out rather than a second job being queued.
    schedule_reembed(db_session, transcript.id)

    jobs = _pending_embed_jobs(db_session)
    assert len(jobs) == 1
    assert jobs[0].run_after is not None
    assert jobs[0].run_after >= first_run_after


def test_schedule_reembed_ignores_unknown_transcript(db_session: Session) -> None:
    schedule_reembed(db_session, uuid.uuid4())

    assert _pending_embed_jobs(db_session) == []


def test_schedule_reembed_survives_duplicate_pending_jobs(db_session: Session, user: User) -> None:
    # Duplicates left by an earlier race (or a failed job retried back to
    # pending) must not make every later edit fail.
    transcript = _transcript(db_session, user)
    for _ in range(2):
        db_session.add(
            ProcessingJob(
                video_id=transcript.video_id,
                project_id=transcript.project_id,
                type=JobType.GENERATE_EMBEDDINGS,
                status=JobStatus.PENDING,
                result={"transcript_id": str(transcript.id), "force": True},
            )
        )
    db_session.flush()

    schedule_reembed(db_session, transcript.id)

    jobs = _pending_embed_jobs(db_session)
    assert len(jobs) == 2
    assert all(job.run_after is not None for job in jobs)


def test_enqueue_reembed_folds_into_the_pending_job(db_session: Session, user: User) -> None:
    transcript = _transcript(db_session, user)
    schedule_reembed(db_session, transcript.id)
    debounced = _pending_embed_jobs(db_session)[0]

    job = enqueue_reembed(db_session, transcript.id, run_after=None)

    assert job is debounced
    assert job.run_after is None
    assert len(_pending_embed_jobs(db_session)) == 1


def test_enqueue_reembed_forces_a_pending_first_embed(db_session: Session, user: User) -> None:
    transcript = _transcript(db_session, user)
    db_session.add(
        ProcessingJob(
            video_id=transcript.video_id,
            project_id=transcript.project_id,
            type=JobType.GENERATE_EMBEDDINGS,
            status=JobStatus.PENDING,
            result={"transcript_id": str(transcript.id)},
        )
    )
    db_session.flush()

    schedule_reembed(db_session, transcript.id)

    jobs = _pending_embed_jobs(db_session)
    assert len(jobs) == 1
    assert jobs[0].result == {"transcript_id": str(transcript.id), "force": True}


@pytest.fixture
def engine() -> Iterator[Engine]:
    eng = create_engine(get_settings().database_url_worker, pool_pre_ping=True)
    yield eng
    eng.dispose()


@pytest.fixture
def committed_transcript(engine: Engine) -> Iterator[uuid.UUID]:
    """A real, committed transcript (and its owners), deleted explicitly.

    The race test needs two connections to see the same rows, which the
    rolled-back ``db_session`` fixture cannot provide.
    """
    with Session(engine) as session:
        user = User(id=uuid.uuid4(), email=f"{uuid.uuid4()}@example.com")
        session.add(user)
        session.flush()
        transcript = _transcript(session, user)
        session.commit()
        ids = (user.id, transcript.project_id, transcript.id)
    try:
        yield ids[2]
    finally:
        with Session(engine) as session:
            session.execute(delete(ProcessingJob).where(ProcessingJob.project_id == ids[1]))
            session.execute(delete(Project).where(Project.id == ids[1]))
            session.execute(delete(User).where(User.id == ids[0]))
            session.commit()


def test_concurrent_edits_queue_a_single_job(
    engine: Engine, committed_transcript: uuid.UUID
) -> None:
    # Two edit requests for one transcript, in parallel: the second must wait
    # for the first instead of also finding nothing pending and inserting.
    first = Session(engine)
    try:
        schedule_reembed(first, committed_transcript)  # holds the lock, uncommitted
        with ThreadPoolExecutor(max_workers=1) as pool:

            def second_edit() -> None:
                with Session(engine) as second:
                    schedule_reembed(second, committed_transcript)
                    second.commit()

            pending = pool.submit(second_edit)
            time.sleep(0.5)
            assert not pending.done(), "the second edit should wait for the first"
            first.commit()
            pending.result(timeout=10)
    finally:
        first.close()

    with Session(engine) as session:
        jobs = session.execute(
            select(ProcessingJob).where(
                ProcessingJob.type == JobType.GENERATE_EMBEDDINGS,
                ProcessingJob.status == JobStatus.PENDING,
                ProcessingJob.result["transcript_id"].astext == str(committed_transcript),
            )
        ).scalars()
        assert len(list(jobs)) == 1


def test_concurrent_edits_that_insert_tokens_do_not_deadlock(
    engine: Engine, committed_transcript: uuid.UUID
) -> None:
    # An edit that inserts tokens holds a FOR KEY SHARE lock on the transcript
    # row (the tokens' foreign key) before it schedules the re-embed. Two such
    # edits in parallel must still both succeed: the scheduling lock may not
    # conflict with the other edit's key-share lock, or each waits on the
    # other and Postgres aborts one with a deadlock.
    sessions = [Session(engine), Session(engine)]
    try:
        for session in sessions:
            session.execute(
                select(Transcript.id)
                .where(Transcript.id == committed_transcript)
                .with_for_update(read=True, key_share=True)
            )

        def edit(session: Session) -> None:
            schedule_reembed(session, committed_transcript)
            session.commit()

        with ThreadPoolExecutor(max_workers=2) as pool:
            for future in [pool.submit(edit, session) for session in sessions]:
                future.result(timeout=10)
    finally:
        for session in sessions:
            session.close()

    with Session(engine) as session:
        jobs = session.execute(
            select(ProcessingJob).where(
                ProcessingJob.type == JobType.GENERATE_EMBEDDINGS,
                ProcessingJob.status == JobStatus.PENDING,
                ProcessingJob.result["transcript_id"].astext == str(committed_transcript),
            )
        ).scalars()
        assert len(list(jobs)) == 1
