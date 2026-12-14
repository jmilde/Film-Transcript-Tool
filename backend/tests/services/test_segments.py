from decimal import Decimal

import pytest
from app.models.transcript import Transcript, TranscriptSegment, TranscriptToken
from app.models.user import User
from app.services.segments import (
    SegmentMergeInvalidError,
    SegmentSplitInvalidError,
    merge_segments,
    split_segment,
)
from sqlalchemy import select
from sqlalchemy.orm import Session

from tests.services.test_tokens import _seed


def _segments(db: Session, transcript: Transcript) -> list[TranscriptSegment]:
    return list(
        db.execute(
            select(TranscriptSegment)
            .where(TranscriptSegment.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position)
        ).scalars()
    )


def _tokens(db: Session, segment: TranscriptSegment) -> list[TranscriptToken]:
    return list(
        db.execute(
            select(TranscriptToken)
            .where(TranscriptToken.segment_id == segment.id)
            .order_by(TranscriptToken.position)
        ).scalars()
    )


def _transcript_order(db: Session, transcript: Transcript) -> list[TranscriptToken]:
    """All tokens in transcript order — what every reader (viewer, export, clips) uses."""
    return list(
        db.execute(
            select(TranscriptToken)
            .join(TranscriptSegment, TranscriptSegment.id == TranscriptToken.segment_id)
            .where(TranscriptToken.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position, TranscriptToken.position)
        ).scalars()
    )


def test_split_moves_the_tail_into_a_new_segment(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    # The sample's first segment is "Hello there." (2 words), the second
    # "How are you?" (3 words).
    segment = _segments(db_session, transcript)[1]
    tokens = _tokens(db_session, segment)
    order_before = [t.id for t in _transcript_order(db_session, transcript)]

    new_segment = split_segment(db_session, segment, tokens[1])

    assert [t.id for t in _tokens(db_session, segment)] == [tokens[0].id]
    assert [t.id for t in _tokens(db_session, new_segment)] == [t.id for t in tokens[1:]]
    assert new_segment.speaker_id == segment.speaker_id
    # Same token ids, same order: comment/clip anchors are untouched.
    assert [t.id for t in _transcript_order(db_session, transcript)] == order_before
    assert _segments(db_session, transcript)[2].id == new_segment.id


def test_split_of_the_last_segment(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    last = _segments(db_session, transcript)[-1]
    tokens = _tokens(db_session, last)

    new_segment = split_segment(db_session, last, tokens[1])

    assert _segments(db_session, transcript)[-1].id == new_segment.id


def test_split_carries_deleted_tokens_with_their_neighbours(
    db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    segment = _segments(db_session, transcript)[1]
    tokens = _tokens(db_session, segment)
    tokens[2].is_deleted = True
    db_session.flush()

    new_segment = split_segment(db_session, segment, tokens[1])

    assert tokens[2].id in {t.id for t in _tokens(db_session, new_segment)}


def test_split_rejects_an_empty_side(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    segment = _segments(db_session, transcript)[0]
    tokens = _tokens(db_session, segment)
    tokens[0].is_deleted = True
    db_session.flush()

    # Only a deleted token would be left before the split point.
    with pytest.raises(SegmentSplitInvalidError):
        split_segment(db_session, segment, tokens[1])
    with pytest.raises(SegmentSplitInvalidError):
        split_segment(db_session, segment, tokens[0])


def test_split_rejects_a_token_from_another_segment(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    first, second = _segments(db_session, transcript)[:2]

    with pytest.raises(SegmentSplitInvalidError):
        split_segment(db_session, first, _tokens(db_session, second)[1])


def test_merge_appends_tokens_in_order_and_removes_the_second(
    db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    first, second = _segments(db_session, transcript)[:2]
    # Force interleaved positions: the second segment's tokens sort *before*
    # the first's within a segment, so a naive move would scramble order.
    for i, token in enumerate(_tokens(db_session, second)):
        token.position = Decimal(i) - Decimal(100)
    db_session.flush()
    order_before = [t.id for t in _transcript_order(db_session, transcript)]
    second_id = second.id
    first_speaker = first.speaker_id

    merged = merge_segments(db_session, first, second)

    assert merged.id == first.id
    assert merged.speaker_id == first_speaker
    assert db_session.get(TranscriptSegment, second_id) is None
    assert [t.id for t in _transcript_order(db_session, transcript)] == order_before


def test_merge_undoes_a_split(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    segment = _segments(db_session, transcript)[1]
    token_ids = [t.id for t in _tokens(db_session, segment)]
    count = len(_segments(db_session, transcript))

    new_segment = split_segment(db_session, segment, _tokens(db_session, segment)[1])
    merge_segments(db_session, segment, new_segment)

    assert [t.id for t in _tokens(db_session, segment)] == token_ids
    assert len(_segments(db_session, transcript)) == count


def test_merge_rejects_non_adjacent_or_reversed_segments(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    second = _segments(db_session, transcript)[1]
    split_segment(db_session, second, _tokens(db_session, second)[1])
    segments = _segments(db_session, transcript)

    with pytest.raises(SegmentMergeInvalidError):
        merge_segments(db_session, segments[0], segments[2])
    with pytest.raises(SegmentMergeInvalidError):
        merge_segments(db_session, segments[1], segments[0])
    with pytest.raises(SegmentMergeInvalidError):
        merge_segments(db_session, segments[0], segments[0])


def test_merge_rejects_segments_of_different_transcripts(db_session: Session, user: User) -> None:
    first = _segments(db_session, _seed(db_session, user))[0]
    other = _segments(db_session, _seed(db_session, user))[1]

    with pytest.raises(SegmentMergeInvalidError):
        merge_segments(db_session, first, other)
