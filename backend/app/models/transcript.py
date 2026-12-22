import enum
import uuid
from decimal import Decimal
from typing import Any

from sqlalchemy import Computed, Enum, ForeignKey, Index, Numeric
from sqlalchemy.dialects.postgresql import JSONB, TSVECTOR
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, OwnedMixin, TimestampMixin, UUIDPrimaryKeyMixin


class TranscriptType(enum.StrEnum):
    ORIGINAL = "original"
    TRANSLATION = "translation"


class TimingSource(enum.StrEnum):
    """Where a token's start/end times come from.

    ``source`` timing was measured by the transcription provider (or derived
    by the pipeline, e.g. translation). ``estimated`` timing was guessed for
    words a user typed; it is re-estimated on later edits. ``manual`` timing
    was set by a user and, like ``source``, is never re-estimated.
    """

    SOURCE = "source"
    ESTIMATED = "estimated"
    MANUAL = "manual"


class Transcript(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    """One language version of a video's spoken content.

    A video may hold several transcripts (the original plus translations); each
    is edited independently and can be regenerated without affecting the others.
    """

    __tablename__ = "transcripts"

    video_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("videos.id", ondelete="CASCADE"), index=True
    )
    # Denormalized owning project for O(1) authorization.
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    language: Mapped[str | None]
    type: Mapped[TranscriptType] = mapped_column(
        Enum(TranscriptType, native_enum=False, values_callable=lambda e: [m.value for m in e])
    )
    # Raw provider JSON, kept separate from the normalized model for debugging /
    # reprocessing (only populated for originals, never for translations).
    provider_raw_response: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))


class TranscriptSegment(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    """A block of speech grouping tokens under one speaker.

    Initially one provider utterance — phrase-sized, split at short pauses —
    so segments are structural units (subtitle blocks in SRT), not paragraphs;
    a paragraph starts at a speaker change or at a segment flagged
    ``starts_paragraph``. A segment boundary is why tokens cannot be merged
    across segments.
    """

    __tablename__ = "transcript_segments"

    transcript_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("transcripts.id", ondelete="CASCADE"), index=True
    )
    # Denormalized owning project for O(1) authorization on segment-level
    # writes (reassigning a speaker) — see backend/CLAUDE.md's authorization rule.
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    speaker_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("speakers.id", ondelete="SET NULL"), index=True
    )
    # Fractional ordering within the transcript; NUMERIC lets edits insert
    # between existing positions without renumbering.
    position: Mapped[Decimal] = mapped_column(Numeric)
    # A user-inserted paragraph break before this segment. Speaker changes
    # start a paragraph regardless; the viewer adds its own time-based breaks.
    starts_paragraph: Mapped[bool] = mapped_column(default=False, server_default="false")


class TranscriptToken(Base, UUIDPrimaryKeyMixin, TimestampMixin, OwnedMixin):
    """The smallest editable transcript unit — initially one provider word.

    Editing is non-destructive: ``edited_text`` overlays ``original_text`` for
    display, deletion is the soft ``is_deleted`` flag, and merge/split create
    replacement tokens rather than mutating the originals.
    """

    __tablename__ = "transcript_tokens"
    __table_args__ = (
        # GIN index over the full-text vector powers project search on transcript
        # text. Deleted tokens stay indexed; the query filters `is_deleted`.
        Index(
            "ix_transcript_tokens_search_vector",
            "search_vector",
            postgresql_using="gin",
        ),
    )

    transcript_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("transcripts.id", ondelete="CASCADE"), index=True
    )
    segment_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("transcript_segments.id", ondelete="CASCADE"), index=True
    )
    # Denormalized owning project for O(1) authorization on token-level edits.
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    original_text: Mapped[str]
    edited_text: Mapped[str | None]
    start_time: Mapped[float]
    end_time: Mapped[float]
    timing_source: Mapped[TimingSource] = mapped_column(
        Enum(TimingSource, native_enum=False, values_callable=lambda e: [m.value for m in e]),
        default=TimingSource.SOURCE,
        server_default=TimingSource.SOURCE.value,
    )
    is_deleted: Mapped[bool] = mapped_column(default=False)
    # Highlighting is purely a display flag — unlike edited_text/is_deleted it
    # carries no editorial meaning and never affects search_vector or export.
    is_highlighted: Mapped[bool] = mapped_column(default=False, server_default="false")
    # Fractional ordering within the segment; NUMERIC lets merge/split insert
    # replacement tokens between existing positions without renumbering.
    position: Mapped[Decimal] = mapped_column(Numeric)
    # Full-text vector over the displayed text (edited overlays original),
    # maintained by Postgres as a stored generated column so it always tracks
    # edits without application code. English config is fixed for stemming.
    search_vector: Mapped[str] = mapped_column(
        TSVECTOR,
        Computed(
            "to_tsvector('english', coalesce(edited_text, original_text))",
            persisted=True,
        ),
    )
