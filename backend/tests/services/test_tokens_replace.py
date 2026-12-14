import pytest
from app.models.transcript import Transcript, TranscriptSegment, TranscriptToken
from app.models.user import User
from app.services.tokens import TokenRangeInvalidError, replace_range
from sqlalchemy import select
from sqlalchemy.orm import Session

from tests.services.test_tokens import _seed

# The sample transcript reads "Hello there." | "How are you?" (two segments).


def _visible(db: Session, transcript: Transcript) -> list[TranscriptToken]:
    return list(
        db.execute(
            select(TranscriptToken)
            .join(TranscriptSegment, TranscriptSegment.id == TranscriptToken.segment_id)
            .where(
                TranscriptToken.transcript_id == transcript.id,
                TranscriptToken.is_deleted.is_(False),
            )
            .order_by(TranscriptSegment.position, TranscriptToken.position)
        ).scalars()
    )


def _text(db: Session, transcript: Transcript) -> str:
    return " ".join(t.edited_text or t.original_text for t in _visible(db, transcript))


def _replace(
    db: Session, user: User, transcript: Transcript, i: int, j: int, text: str
) -> list[TranscriptToken]:
    tokens = _visible(db, transcript)
    return replace_range(db, tokens[i], tokens[j], text, user_id=user.id)


def test_unchanged_text_touches_nothing(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    before = [(t.id, t.edited_text) for t in _visible(db_session, transcript)]

    result = _replace(db_session, user, transcript, 0, 4, "Hello there. How are you?")

    assert [t.id for t in result] == [b[0] for b in before]
    assert [(t.id, t.edited_text) for t in _visible(db_session, transcript)] == before


def test_same_count_change_edits_in_place_keeping_timing(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    how = _visible(db_session, transcript)[2]
    timing = (how.start_time, how.end_time)

    _replace(db_session, user, transcript, 2, 4, "Who are you?")

    who = _visible(db_session, transcript)[2]
    assert who.id == how.id
    assert who.edited_text == "Who"
    assert (who.start_time, who.end_time) == timing
    assert _text(db_session, transcript) == "Hello there. Who are you?"


def test_editing_back_to_the_original_clears_the_edit(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    _replace(db_session, user, transcript, 2, 4, "Who are you?")

    _replace(db_session, user, transcript, 2, 4, "How are you?")

    assert _visible(db_session, transcript)[2].edited_text is None


def test_count_change_replaces_the_run_over_its_time_span(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    old = _visible(db_session, transcript)[2:5]
    span = (old[0].start_time, old[-1].end_time)

    result = _replace(db_session, user, transcript, 2, 4, "Howdy?")

    assert [t.original_text for t in result] == ["Howdy?"]
    assert (result[0].start_time, result[0].end_time) == span
    assert all(t.is_deleted for t in old)
    assert _text(db_session, transcript) == "Hello there. Howdy?"


def test_new_words_keep_their_place_before_unchanged_ones(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)

    # "Hello" -> "Hi you" (a count change) must stay before the unchanged "there.".
    _replace(db_session, user, transcript, 0, 4, "Hi you there. How are you?")

    assert _text(db_session, transcript) == "Hi you there. How are you?"


def test_insertion_goes_between_its_neighbours(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    hello, there = _visible(db_session, transcript)[:2]

    _replace(db_session, user, transcript, 0, 1, "Hello my friend there.")

    tokens = _visible(db_session, transcript)
    assert _text(db_session, transcript) == "Hello my friend there. How are you?"
    assert [t.id for t in (tokens[0], tokens[3])] == [hello.id, there.id]
    inserted = tokens[1:3]
    assert all(hello.end_time <= t.start_time <= t.end_time <= there.start_time for t in inserted)


def test_insertion_at_the_start_of_the_range(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)

    _replace(db_session, user, transcript, 2, 4, "So how are you?")

    assert _text(db_session, transcript) == "Hello there. So how are you?"


def test_deleting_words_soft_deletes_them(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    there = _visible(db_session, transcript)[1]

    _replace(db_session, user, transcript, 0, 1, "Hello")

    assert there.is_deleted
    assert _text(db_session, transcript) == "Hello How are you?"


def test_empty_text_deletes_the_range(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)

    result = _replace(db_session, user, transcript, 1, 3, "  ")

    assert result == []
    assert _text(db_session, transcript) == "Hello you?"


def test_a_count_change_across_segments_lands_in_the_first(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    first_segment = _visible(db_session, transcript)[0].segment_id

    _replace(db_session, user, transcript, 1, 2, "thereabouts")

    tokens = _visible(db_session, transcript)
    assert _text(db_session, transcript) == "Hello thereabouts are you?"
    assert tokens[1].segment_id == first_segment


def test_reversed_range_is_rejected(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)

    with pytest.raises(TokenRangeInvalidError):
        _replace(db_session, user, transcript, 3, 1, "x")
