import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field

from app.models.transcript import TimingSource, TranscriptType


class TranscriptSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    video_id: uuid.UUID
    language: str | None
    type: TranscriptType
    created_at: datetime


class TokenRead(BaseModel):
    id: uuid.UUID
    segment_id: uuid.UUID
    original_text: str
    edited_text: str | None
    # Display text: edited_text if present, otherwise original_text.
    text: str
    start_time: float
    end_time: float
    # "source" (provider), "estimated" (guessed for typed words) or "manual".
    timing_source: TimingSource
    is_highlighted: bool


class SegmentRead(BaseModel):
    id: uuid.UUID
    # Tokens inherit their speaker through the segment; the frontend joins this
    # against GET /videos/{id}/speakers so a speaker rename propagates for free.
    speaker_id: uuid.UUID | None
    # A user-inserted paragraph break before this segment (speaker changes
    # start a paragraph anyway).
    starts_paragraph: bool
    tokens: list[TokenRead]


class SegmentUpdate(BaseModel):
    """Partial update: only the fields present in the body are changed."""

    # Which speaker is credited for this segment — distinct from renaming a
    # speaker (PATCH /speakers/{id}). Null clears attribution.
    speaker_id: uuid.UUID | None = None
    # Insert (true) or remove (false) a paragraph break before this segment.
    starts_paragraph: bool | None = None


class SegmentSplitRequest(BaseModel):
    # The token that starts the new segment; it and everything after it move.
    token_id: uuid.UUID
    # Whether the new segment also starts a paragraph ("New paragraph here");
    # false for a split that only isolates a range for a speaker change.
    starts_paragraph: bool = False


class SegmentMergeRequest(BaseModel):
    # Two adjacent segments of one transcript, in transcript order. The merged
    # segment keeps the first one's id and speaker.
    segment_ids: list[uuid.UUID] = Field(min_length=2, max_length=2)


class SegmentSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    speaker_id: uuid.UUID | None
    starts_paragraph: bool


class TranscriptRead(BaseModel):
    id: uuid.UUID
    video_id: uuid.UUID
    language: str | None
    type: TranscriptType
    created_at: datetime
    segments: list[SegmentRead]


class TranslationCreate(BaseModel):
    # ISO 639-1 language code to translate into (e.g. "en"). Version 1 ships the
    # Spanish->English Argos model; other pairs work once their model is present.
    target_language: str


class TranslationResponse(BaseModel):
    job_id: uuid.UUID


class ReindexResponse(BaseModel):
    job_id: uuid.UUID
