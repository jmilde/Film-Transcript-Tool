"""Segment structure editing: split a segment in two, merge two adjacent ones.

Segments start out as provider utterances — phrase-sized — so they aren't
paragraphs; a paragraph break is the ``starts_paragraph`` flag (set at split
time here, or toggled via ``PATCH /segments/{id}``).

These only move tokens between segments — no token is created, deleted or
re-identified — so every token-id anchor (comments, document clip blocks)
survives untouched, and transcript order, ``(segment.position,
token.position)``, is preserved. Deleted tokens move with their neighbours so
history stays in order.

A segment carries the speaker, so splitting is also how a speaker change in the
middle of a segment is expressed: split, then reassign the new segment.

Segment rows hold no user-authored content (text lives on tokens), so they
record only ``created_at``/``updated_at``, not ``created_by``/``updated_by``.

Removing a segment on merge cascades its ``transcript_chunks`` embedding rows;
the caller schedules a re-embed, which rebuilds them.
"""

from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.errors import BadRequestError
from app.models.transcript import TranscriptSegment, TranscriptToken


class SegmentSplitInvalidError(BadRequestError):
    """Raised when a split point would leave one side without visible text."""

    code = "SEGMENT_SPLIT_INVALID"


class SegmentMergeInvalidError(BadRequestError):
    """Raised when the segments to merge aren't adjacent in one transcript."""

    code = "SEGMENT_MERGE_INVALID"


def _lock_segment(session: Session, segment: TranscriptSegment) -> TranscriptSegment:
    """Re-read a segment ``FOR UPDATE`` (see ``tokens._lock`` for why ``populate_existing``)."""
    return session.execute(
        select(TranscriptSegment)
        .where(TranscriptSegment.id == segment.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).scalar_one()


def _lock_tokens(session: Session, segment: TranscriptSegment) -> list[TranscriptToken]:
    """All of a segment's tokens, deleted ones included, locked and in order."""
    return list(
        session.execute(
            select(TranscriptToken)
            .where(TranscriptToken.segment_id == segment.id)
            .order_by(TranscriptToken.position)
            .with_for_update()
            .execution_options(populate_existing=True)
        ).scalars()
    )


def split_segment(
    session: Session,
    segment: TranscriptSegment,
    at_token: TranscriptToken,
    *,
    starts_paragraph: bool = False,
) -> TranscriptSegment:
    """Split ``segment`` so ``at_token`` starts a new segment right after it.

    The new segment inherits the speaker and, if ``starts_paragraph``, also
    begins a paragraph. ``at_token`` and everything after it (deleted tokens
    included) move; there must be visible text on both sides.
    """
    locked = _lock_segment(session, segment)
    if at_token.segment_id != locked.id:
        raise SegmentSplitInvalidError("The split token is not in this segment")
    tokens = _lock_tokens(session, locked)
    before = [t for t in tokens if t.position < at_token.position]
    after = [t for t in tokens if t.position >= at_token.position]
    if not any(not t.is_deleted for t in before) or not any(not t.is_deleted for t in after):
        raise SegmentSplitInvalidError("A split needs text on both sides")

    next_position = session.execute(
        select(func.min(TranscriptSegment.position)).where(
            TranscriptSegment.transcript_id == locked.transcript_id,
            TranscriptSegment.position > locked.position,
        )
    ).scalar_one_or_none()
    upper = next_position if next_position is not None else locked.position + Decimal(2)

    new_segment = TranscriptSegment(
        transcript_id=locked.transcript_id,
        project_id=locked.project_id,
        speaker_id=locked.speaker_id,
        position=(locked.position + upper) / Decimal(2),
        starts_paragraph=starts_paragraph,
    )
    session.add(new_segment)
    session.flush()
    for token in after:
        token.segment_id = new_segment.id
    session.flush()
    return new_segment


def merge_segments(
    session: Session, first: TranscriptSegment, second: TranscriptSegment
) -> TranscriptSegment:
    """Append ``second``'s tokens to ``first`` and remove ``second``.

    The two must be adjacent segments of one transcript, ``first`` before
    ``second``; the merged segment keeps ``first``'s id, speaker and paragraph
    flag.
    """
    if first.id == second.id or first.transcript_id != second.transcript_id:
        raise SegmentMergeInvalidError("Segments must be two different segments of one transcript")
    locked_first = _lock_segment(session, first)
    locked_second = _lock_segment(session, second)
    if locked_first.position >= locked_second.position:
        raise SegmentMergeInvalidError("The first segment must come before the second")
    between = session.execute(
        select(func.count()).where(
            TranscriptSegment.transcript_id == locked_first.transcript_id,
            TranscriptSegment.position > locked_first.position,
            TranscriptSegment.position < locked_second.position,
        )
    ).scalar_one()
    if between:
        raise SegmentMergeInvalidError("Only adjacent segments can be merged")

    first_tokens = _lock_tokens(session, locked_first)
    second_tokens = _lock_tokens(session, locked_second)
    # Token positions are only ordered within a segment, so re-base the second
    # segment's after the first's, keeping their relative order.
    if second_tokens:
        tail = first_tokens[-1].position if first_tokens else Decimal(0)
        offset = tail + Decimal(1) - second_tokens[0].position
        for token in second_tokens:
            token.segment_id = locked_first.id
            token.position = token.position + offset
    session.flush()
    session.delete(locked_second)
    session.flush()
    return locked_first
