import uuid

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    SegmentMergeContext,
    require_min_role,
    require_segment_access,
    require_segment_merge_context,
    require_transcript_access,
    require_video_access,
)
from app.core.errors import BadRequestError, NotFoundError
from app.db.session import get_db
from app.models.job import JobStatus, JobType, ProcessingJob
from app.models.membership import MembershipRole
from app.models.speaker import Speaker
from app.models.transcript import Transcript, TranscriptSegment, TranscriptToken
from app.models.video import Video
from app.schemas.transcript import (
    ReindexResponse,
    SegmentRead,
    SegmentSplitRequest,
    SegmentSummary,
    SegmentUpdate,
    TokenRead,
    TranscriptRead,
    TranscriptSummary,
    TranslationCreate,
    TranslationResponse,
)
from app.services.reembed import schedule_reembed
from app.services.segments import merge_segments, split_segment

router = APIRouter(tags=["transcripts"])


@router.get("/videos/{video_id}/transcripts", response_model=list[TranscriptSummary])
def list_transcripts(
    video: Video = Depends(require_video_access),
    db: Session = Depends(get_db),
) -> list[Transcript]:
    return list(
        db.execute(
            select(Transcript)
            .where(Transcript.video_id == video.id)
            .order_by(Transcript.created_at)
        )
        .scalars()
        .all()
    )


@router.get("/transcripts/{transcript_id}", response_model=TranscriptRead)
def get_transcript(
    transcript: Transcript = Depends(require_transcript_access),
    db: Session = Depends(get_db),
) -> TranscriptRead:
    segments = list(
        db.execute(
            select(TranscriptSegment)
            .where(TranscriptSegment.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position)
        )
        .scalars()
        .all()
    )
    # Deleted tokens do not appear in the transcript (they persist for history).
    tokens = list(
        db.execute(
            select(TranscriptToken)
            .where(
                TranscriptToken.transcript_id == transcript.id,
                TranscriptToken.is_deleted.is_(False),
            )
            .order_by(TranscriptToken.position)
        )
        .scalars()
        .all()
    )
    tokens_by_segment: dict[uuid.UUID, list[TranscriptToken]] = {}
    for token in tokens:
        tokens_by_segment.setdefault(token.segment_id, []).append(token)

    return TranscriptRead(
        id=transcript.id,
        video_id=transcript.video_id,
        language=transcript.language,
        type=transcript.type,
        created_at=transcript.created_at,
        segments=[
            SegmentRead(
                id=segment.id,
                speaker_id=segment.speaker_id,
                starts_paragraph=segment.starts_paragraph,
                tokens=[
                    TokenRead(
                        id=token.id,
                        segment_id=token.segment_id,
                        original_text=token.original_text,
                        edited_text=token.edited_text,
                        text=token.edited_text
                        if token.edited_text is not None
                        else token.original_text,
                        start_time=token.start_time,
                        end_time=token.end_time,
                        timing_source=token.timing_source,
                        is_highlighted=token.is_highlighted,
                    )
                    for token in tokens_by_segment.get(segment.id, [])
                ],
            )
            for segment in segments
        ],
    )


@router.post("/transcripts/{transcript_id}/translate", response_model=TranslationResponse)
def create_translation(
    payload: TranslationCreate,
    transcript: Transcript = Depends(
        require_min_role(require_transcript_access, MembershipRole.EDITOR)
    ),
    db: Session = Depends(get_db),
) -> TranslationResponse:
    """Request a translation: enqueue the worker that produces it.

    The long-running translation runs in the worker, never inline. The job
    carries the source transcript and target language; the worker builds a new
    translation transcript and leaves the source untouched.
    """
    job = ProcessingJob(
        video_id=transcript.video_id,
        project_id=transcript.project_id,
        type=JobType.TRANSLATE,
        status=JobStatus.PENDING,
        result={
            "source_transcript_id": str(transcript.id),
            "target_language": payload.target_language,
        },
    )
    db.add(job)
    db.flush()
    db.commit()
    return TranslationResponse(job_id=job.id)


@router.post("/transcripts/{transcript_id}/reindex", response_model=ReindexResponse)
def reindex_transcript(
    transcript: Transcript = Depends(
        require_min_role(require_transcript_access, MembershipRole.EDITOR)
    ),
    db: Session = Depends(get_db),
) -> ReindexResponse:
    """Force an immediate full re-embed of this transcript.

    Token edits already schedule a debounced re-embed automatically (see
    ``app/services/reembed.py``); this route is only needed to jump the
    queue — e.g. right before asking a question you need answered now, or
    after changing the embedding model/config for existing content.
    """
    job = ProcessingJob(
        video_id=transcript.video_id,
        project_id=transcript.project_id,
        type=JobType.GENERATE_EMBEDDINGS,
        status=JobStatus.PENDING,
        result={"transcript_id": str(transcript.id), "force": True},
    )
    db.add(job)
    db.flush()
    db.commit()
    return ReindexResponse(job_id=job.id)


@router.patch("/segments/{segment_id}", response_model=SegmentSummary)
def update_segment(
    payload: SegmentUpdate,
    segment: TranscriptSegment = Depends(require_segment_access),
    db: Session = Depends(get_db),
) -> TranscriptSegment:
    """Change a segment's speaker and/or paragraph break; omitted fields stay.

    Reassigning the speaker is distinct from renaming a speaker
    (``PATCH /speakers/{id}``), which changes that speaker's display name
    everywhere they're credited instead. Neither field touches token text, so
    no re-embed is needed."""
    fields = payload.model_fields_set
    if "speaker_id" in fields:
        if payload.speaker_id is not None:
            speaker = db.get(Speaker, payload.speaker_id)
            transcript = db.get(Transcript, segment.transcript_id)
            assert transcript is not None
            if speaker is None or speaker.video_id != transcript.video_id:
                raise BadRequestError("speaker_id does not belong to this video")
        segment.speaker_id = payload.speaker_id
    if "starts_paragraph" in fields:
        if payload.starts_paragraph is None:
            raise BadRequestError("starts_paragraph must be true or false")
        segment.starts_paragraph = payload.starts_paragraph
    db.commit()
    db.refresh(segment)
    return segment


@router.post("/segments/{segment_id}/split", response_model=list[SegmentSummary])
def split_segment_route(
    payload: SegmentSplitRequest,
    segment: TranscriptSegment = Depends(require_segment_access),
    db: Session = Depends(get_db),
) -> list[TranscriptSegment]:
    """Start a new segment (same speaker) at ``token_id``: a paragraph break,
    or the first step of a mid-segment speaker change. Returns both halves."""
    token = db.get(TranscriptToken, payload.token_id)
    if token is None:
        raise NotFoundError("Token not found")
    new_segment = split_segment(db, segment, token, starts_paragraph=payload.starts_paragraph)
    schedule_reembed(db, segment.transcript_id)
    db.commit()
    db.refresh(segment)
    db.refresh(new_segment)
    return [segment, new_segment]


@router.post("/segments/merge", response_model=SegmentSummary)
def merge_segments_route(
    context: SegmentMergeContext = Depends(require_segment_merge_context),
    db: Session = Depends(get_db),
) -> TranscriptSegment:
    """Join two adjacent segments, keeping the first one's id and speaker."""
    merged = merge_segments(db, context.first, context.second)
    schedule_reembed(db, merged.transcript_id)
    db.commit()
    db.refresh(merged)
    return merged
