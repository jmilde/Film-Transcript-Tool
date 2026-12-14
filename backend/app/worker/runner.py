import logging
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.db.session import WorkerSessionLocal, worker_engine
from app.models.job import JobStatus, JobType, ProcessingJob
from app.services.pipeline import next_stage
from app.worker.claim import claim_next_job
from app.worker.handlers.audio_extract import handle_extract_audio
from app.worker.handlers.cleanup import handle_cleanup_sources
from app.worker.handlers.embed import handle_generate_embeddings
from app.worker.handlers.export import handle_export
from app.worker.handlers.metadata import handle_extract_metadata
from app.worker.handlers.noop import handle_noop
from app.worker.handlers.proxy import handle_generate_proxy
from app.worker.handlers.thumbnail import handle_generate_thumbnail
from app.worker.handlers.transcribe import handle_transcribe
from app.worker.handlers.translate import handle_translate
from app.worker.handlers.waveform import handle_generate_waveform

logger = logging.getLogger(__name__)

JobHandler = Callable[[Session, ProcessingJob], dict[str, Any] | None]

HANDLERS: dict[JobType, JobHandler] = {
    JobType.NOOP: handle_noop,
    JobType.EXTRACT_METADATA: handle_extract_metadata,
    JobType.GENERATE_PROXY: handle_generate_proxy,
    JobType.GENERATE_THUMBNAIL: handle_generate_thumbnail,
    JobType.GENERATE_WAVEFORM: handle_generate_waveform,
    JobType.EXTRACT_AUDIO: handle_extract_audio,
    JobType.TRANSCRIBE: handle_transcribe,
    JobType.CLEANUP_SOURCES: handle_cleanup_sources,
    JobType.TRANSLATE: handle_translate,
    JobType.GENERATE_EMBEDDINGS: handle_generate_embeddings,
    JobType.EXPORT: handle_export,
}


def _enqueue_next_stage(session: Session, job: ProcessingJob) -> None:
    """Enqueue the job that follows ``job`` in the upload pipeline, if any.

    Chaining on completion (rather than up front) is what gives the pipeline its
    resume-only-failed-stage behaviour: a stage's successor is created only once
    that stage succeeds, so a failed stage's retry picks up exactly where it
    stopped without re-running earlier, already-completed stages.
    """
    following = next_stage(job.type)
    if following is None or job.video_id is None or job.project_id is None:
        return
    session.add(
        ProcessingJob(
            video_id=job.video_id,
            project_id=job.project_id,
            type=following,
            status=JobStatus.PENDING,
        )
    )


def run_once(
    session: Session, handlers: dict[JobType, JobHandler] | None = None
) -> ProcessingJob | None:
    """Claim and process a single job, if one is available.

    Returns the processed job (in its terminal state), or ``None`` if the queue
    had no claimable work. The claim is committed immediately so the row lock is
    released while the (potentially long-running) handler executes.
    """
    registry = HANDLERS if handlers is None else handlers

    job = claim_next_job(session)
    if job is None:
        return None
    job_id = job.id
    session.commit()

    try:
        handler = registry.get(job.type)
        if handler is None:
            raise RuntimeError(f"No handler registered for job type {job.type.value!r}")
        result = handler(session, job)
    except Exception as exc:
        session.rollback()
        failed = session.get(ProcessingJob, job_id)
        if failed is not None:
            failed.status = JobStatus.FAILED
            failed.error_message = str(exc)
            failed.completed_at = datetime.now(UTC)
            session.commit()
        return failed

    job.status = JobStatus.COMPLETED
    job.progress = 100
    job.result = result
    job.completed_at = datetime.now(UTC)
    _enqueue_next_stage(session, job)
    session.commit()
    return job


def run_forever(poll_interval: float = 2.0, max_poll_interval: float = 30.0) -> None:
    """Poll the queue forever, sleeping when idle.

    The idle sleep backs off exponentially (doubling, capped at
    ``max_poll_interval``) the longer the queue stays empty, and resets to
    ``poll_interval`` the moment a job is found. A dev machine sitting idle
    for hours would otherwise poll Postgres every ``poll_interval`` seconds
    all day for no reason; backing off keeps latency low right after work
    shows up while cutting idle wakeups (and battery/CPU use) the rest of
    the time.

    Losing the database connection (Postgres restarting or not up yet) is
    treated like an idle poll — logged and retried with the same backoff —
    rather than crashing the worker, which under `make run` would also take
    down the API and frontend (honcho stops everything when one process exits).
    """
    current_interval = poll_interval
    while True:
        try:
            with WorkerSessionLocal() as session:
                job = run_once(session)
        except OperationalError as exc:
            logger.warning(
                "Database unavailable, retrying in %.0fs: %s",
                current_interval,
                str(exc.orig).splitlines()[0] if exc.orig else exc,
            )
            job = None
        if job is None:
            time.sleep(current_interval)
            current_interval = min(current_interval * 2, max_poll_interval)
        else:
            current_interval = poll_interval


if __name__ == "__main__":
    # Separate process from the API, so it needs its own handler — see
    # app/main.py's basicConfig call for why this is necessary at all.
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    # `render_as_string(hide_password=True)` masks the password but keeps
    # host/port/database visible — makes it obvious at a glance whether this
    # process is polling the local Docker Postgres or a hosted one (e.g.
    # Supabase), without ever logging a credential.
    logger.info(
        "Worker connecting to database: %s", worker_engine.url.render_as_string(hide_password=True)
    )
    run_forever()
