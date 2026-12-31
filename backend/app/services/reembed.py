"""Debounced re-embedding after transcript edits.

Auto-embedding runs once, right after transcription/translation completes
(see ``app/worker/handlers/transcribe.py``/``translate.py``). Edits made
afterwards (``app/services/tokens.py``) don't touch that job — instead every
edit calls ``schedule_reembed``, which either creates a pending
``GENERATE_EMBEDDINGS`` job set to run a short delay from now, or, if one is
already pending for this transcript, just pushes its ``run_after`` further
out. That means a burst of edits in one sitting collapses into a single
re-embed fired shortly after the user stops editing, instead of one job per
keystroke-level save.
"""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.job import JobStatus, JobType, ProcessingJob
from app.models.transcript import Transcript

# How long a transcript must go untouched before its debounced re-embed fires.
REEMBED_DEBOUNCE_SECONDS = 30


def schedule_reembed(session: Session, transcript_id: uuid.UUID) -> None:
    """Ensure exactly one debounced re-embed job is pending for ``transcript_id``."""
    enqueue_reembed(
        session,
        transcript_id,
        run_after=datetime.now(UTC) + timedelta(seconds=REEMBED_DEBOUNCE_SECONDS),
    )


def enqueue_reembed(
    session: Session, transcript_id: uuid.UUID, *, run_after: datetime | None
) -> ProcessingJob | None:
    """Queue a forced re-embed of ``transcript_id`` to run at ``run_after``
    (``None``: as soon as a worker is free), folding into the one already
    pending if there is one. Returns that job, or ``None`` for an unknown
    transcript.

    Edits to one transcript arrive in parallel (the editor saves paragraphs
    concurrently), so the look-up-then-insert below runs under a row lock on
    the transcript (``FOR NO KEY UPDATE``, see below): concurrent callers
    queue up behind it instead of each seeing "nothing pending" and
    inserting a job of their own. Duplicates
    can still exist from before this lock, or from a failed job retried back
    to pending, so every pending job is updated rather than assuming one —
    a duplicate costs one extra re-embed, never a failed edit.
    """
    # FOR NO KEY UPDATE, not FOR UPDATE: an edit that inserted tokens already
    # holds a FOR KEY SHARE lock on this row (the tokens' foreign key), and
    # FOR UPDATE conflicts with another edit's key-share lock — two parallel
    # edits would each wait on the other until Postgres aborts one as a
    # deadlock. NO KEY UPDATE still serializes callers here against each
    # other, but not against those foreign-key locks.
    transcript = session.execute(
        select(Transcript).where(Transcript.id == transcript_id).with_for_update(key_share=True)
    ).scalar_one_or_none()
    if transcript is None:
        return None

    pending = list(
        session.execute(
            select(ProcessingJob)
            .where(
                ProcessingJob.type == JobType.GENERATE_EMBEDDINGS,
                ProcessingJob.status == JobStatus.PENDING,
                ProcessingJob.result["transcript_id"].astext == str(transcript_id),
            )
            .order_by(ProcessingJob.created_at)
        ).scalars()
    )
    for job in pending:
        job.run_after = run_after
        # A pending first-time embed (no ``force``) skips transcripts that
        # already have chunks; after an edit it has to rebuild them.
        job.result = {**(job.result or {}), "force": True}
    if pending:
        return pending[0]

    job = ProcessingJob(
        video_id=transcript.video_id,
        project_id=transcript.project_id,
        type=JobType.GENERATE_EMBEDDINGS,
        status=JobStatus.PENDING,
        run_after=run_after,
        result={"transcript_id": str(transcript_id), "force": True},
    )
    session.add(job)
    return job
