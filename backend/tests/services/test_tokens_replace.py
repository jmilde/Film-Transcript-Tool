import pytest
from app.models.transcript import TimingSource, Transcript, TranscriptSegment, TranscriptToken
from app.models.user import User
from app.services.tokens import (
    SECONDS_PER_CHAR,
    TokenRangeInvalidError,
    TokenTimingInvalidError,
    replace_range,
    set_token_timing,
)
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


# ----- timing of typed words ---------------------------------------------------
# Sample timing: Hello 0.0-0.4, there. 0.4-0.8 | How 1.2-1.4, are 1.4-1.6, you? 1.6-1.9


def _shift_second_segment(db: Session, transcript: Transcript, seconds: float) -> None:
    for token in _visible(db, transcript)[2:]:
        token.start_time += seconds
        token.end_time += seconds
    db.flush()


def _assert_ordered(tokens: list[TranscriptToken]) -> None:
    for a, b in zip(tokens, tokens[1:], strict=False):
        assert a.start_time <= a.end_time <= b.start_time <= b.end_time


def test_typed_words_are_estimated_and_kept_words_are_not(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)

    _replace(db_session, user, transcript, 0, 1, "Hello my friend there.")

    sources = [t.timing_source for t in _visible(db_session, transcript)[:4]]
    assert sources == [
        TimingSource.SOURCE,
        TimingSource.ESTIMATED,
        TimingSource.ESTIMATED,
        TimingSource.SOURCE,
    ]


def test_words_typed_at_a_paragraph_end_fill_the_gap_to_the_next(
    db_session: Session, user: User
) -> None:
    """Words missing from the transcription, typed after the paragraph's last
    word, use the silence before the next paragraph — not zero length."""
    transcript = _seed(db_session, user)

    _replace(db_session, user, transcript, 0, 1, "Hello there. So yes.")

    tokens = _visible(db_session, transcript)
    so, yes = tokens[2:4]
    # Needs ~0.53s at a typical pace, but only 0.8-1.2 is free.
    assert (so.start_time, yes.end_time) == pytest.approx((0.8, 1.2))
    assert so.end_time > so.start_time
    _assert_ordered(tokens)


def test_typed_words_in_a_long_gap_take_a_speakers_pace(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    _shift_second_segment(db_session, transcript, 10)

    _replace(db_session, user, transcript, 0, 1, "Hello there. So yes.")

    so, yes = _visible(db_session, transcript)[2:4]
    assert so.start_time == pytest.approx(0.8)
    assert yes.end_time == pytest.approx(0.8 + len("So yes. ") * SECONDS_PER_CHAR)


def test_words_typed_before_a_paragraph_sit_right_before_it(
    db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    _shift_second_segment(db_session, transcript, 10)

    _replace(db_session, user, transcript, 2, 4, "Well How are you?")

    well, how = _visible(db_session, transcript)[2:4]
    assert well.end_time == pytest.approx(how.start_time)
    assert well.start_time == pytest.approx(how.start_time - len("Well ") * SECONDS_PER_CHAR)


def test_retyped_words_land_where_the_deleted_ones_were(db_session: Session, user: User) -> None:
    """Deleting a sentence and retyping it over several saves (the editor
    saves while the user types) spreads the new words over the deleted
    words' time, instead of stacking later saves at zero length."""
    transcript = _seed(db_session, user)
    _shift_second_segment(db_session, transcript, 10)  # How 11.2 ... you? 11.9

    _replace(db_session, user, transcript, 0, 4, "Hello there.")  # deleted, saved
    _replace(db_session, user, transcript, 0, 1, "Hello there. Who are")
    _replace(db_session, user, transcript, 0, 3, "Hello there. Who are they?")

    tokens = _visible(db_session, transcript)
    assert _text(db_session, transcript) == "Hello there. Who are they?"
    typed = tokens[2:]
    assert typed[0].start_time == pytest.approx(11.2)
    # The deleted span (11.2-11.9) is too short for the new words at a
    # speaker's pace, so they run on past it.
    assert typed[-1].end_time == pytest.approx(11.2 + len("Who are they? ") * SECONDS_PER_CHAR)
    assert all(t.end_time > t.start_time for t in typed)
    _assert_ordered(tokens)


def test_longer_words_get_more_time(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)

    _replace(db_session, user, transcript, 2, 4, "A wonderful")

    a, wonderful = _visible(db_session, transcript)[2:4]
    assert wonderful.end_time - wonderful.start_time > a.end_time - a.start_time


def test_an_emptied_range_takes_new_words(db_session: Session, user: User) -> None:
    """A paragraph whose words were all deleted can be typed into again: the
    editor sends the deleted words' ids as the range."""
    transcript = _seed(db_session, user)
    how, _, you = _visible(db_session, transcript)[2:5]
    replace_range(db_session, how, you, "", user_id=user.id)

    result = replace_range(db_session, how, you, "Who knows", user_id=user.id)

    assert [t.original_text for t in result] == ["Who", "knows"]
    assert _text(db_session, transcript) == "Hello there. Who knows"
    assert result[0].start_time == pytest.approx(1.2)
    assert result[-1].end_time >= 1.9 - 1e-9
    assert result[0].segment_id == how.segment_id


def test_emptying_an_emptied_range_again_is_a_no_op(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    how, _, you = _visible(db_session, transcript)[2:5]
    replace_range(db_session, how, you, "", user_id=user.id)

    assert replace_range(db_session, how, you, "", user_id=user.id) == []


def test_overlapping_neighbours_never_give_negative_durations(
    db_session: Session, user: User
) -> None:
    """With crosstalk the next paragraph can start before this one ends."""
    transcript = _seed(db_session, user)
    _shift_second_segment(db_session, transcript, -1)  # How starts at 0.2

    _replace(db_session, user, transcript, 0, 1, "Hello there. Yes")

    yes = _visible(db_session, transcript)[2]
    assert yes.start_time == yes.end_time == pytest.approx(0.8)


def test_a_short_deleted_hint_does_not_squeeze_typed_words(db_session: Session, user: User) -> None:
    """Typed words whose window later grows to include a short deleted word
    keep a speaker's pace, growing backwards from it when blocked ahead."""
    transcript = _seed(db_session, user)
    _replace(db_session, user, transcript, 0, 1, "Hello there. So yes.")  # 0.8-1.2
    tokens = _visible(db_session, transcript)
    replace_range(db_session, tokens[4], tokens[6], "are you?", user_id=user.id)  # del How

    _replace(db_session, user, transcript, 0, 3, "Hello there. So yes.")

    so, yes, are = _visible(db_session, transcript)[2:5]
    # Window 0.8-1.4 (up to "are"); "How" was 1.2-1.4; needs ~0.53s.
    assert yes.end_time == pytest.approx(1.4)
    assert so.start_time == pytest.approx(1.4 - len("So yes. ") * SECONDS_PER_CHAR)
    assert so.start_time >= 0.8


def test_retyping_mid_transcript_over_several_saves_stays_in_its_window(
    db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    _shift_second_segment(db_session, transcript, 10)  # How 11.2-11.4, are, you? -11.9

    _replace(db_session, user, transcript, 0, 4, "Hello there. you?")  # How, are deleted
    _replace(db_session, user, transcript, 0, 2, "Hello there. Who you?")
    _replace(db_session, user, transcript, 0, 3, "Hello there. Who were you?")

    tokens = _visible(db_session, transcript)
    who, were, you = tokens[2:5]
    # "How are" spanned 11.2-11.6; "Who were" needs 0.6s and "you?" blocks
    # growing later, so the run grows earlier instead.
    assert who.start_time == pytest.approx(11.6 - len("Who were ") * SECONDS_PER_CHAR)
    assert were.end_time == pytest.approx(you.start_time)
    assert who.end_time > who.start_time and were.end_time > were.start_time
    assert you.timing_source == TimingSource.SOURCE
    _assert_ordered(tokens)


# ----- setting timing by hand ---------------------------------------------------


def test_setting_a_start_moves_the_word_and_the_typed_words_after_it(
    db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    _shift_second_segment(db_session, transcript, 10)  # How at 11.2
    _replace(db_session, user, transcript, 0, 1, "Hello there. So yes indeed.")
    so, yes, indeed = _visible(db_session, transcript)[2:5]
    duration = so.end_time - so.start_time

    changed = set_token_timing(db_session, so, 5.0, None, user_id=user.id)

    assert [t.id for t in changed] == [so.id, yes.id, indeed.id]
    assert so.timing_source == TimingSource.MANUAL
    assert (so.start_time, so.end_time) == pytest.approx((5.0, 5.0 + duration))
    # The typed words after it follow it at a speaker's pace.
    assert yes.start_time == pytest.approx(so.end_time)
    assert indeed.end_time == pytest.approx(so.end_time + len("yes indeed. ") * SECONDS_PER_CHAR)
    assert yes.timing_source == TimingSource.ESTIMATED
    _assert_ordered(_visible(db_session, transcript))


def test_typed_words_before_a_set_start_sit_right_before_it(
    db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    _shift_second_segment(db_session, transcript, 10)
    _replace(db_session, user, transcript, 0, 1, "Hello there. So yes indeed.")
    so, yes, indeed = _visible(db_session, transcript)[2:5]

    set_token_timing(db_session, indeed, 6.0, 6.5, user_id=user.id)

    assert yes.end_time == pytest.approx(6.0)
    assert so.start_time == pytest.approx(6.0 - len("So yes ") * SECONDS_PER_CHAR)


def test_setting_timing_never_moves_provider_words(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    hello, there, how = _visible(db_session, transcript)[:3]

    changed = set_token_timing(db_session, there, None, 1.0, user_id=user.id)

    assert changed == [there]
    assert (there.start_time, there.end_time) == pytest.approx((0.6, 1.0))
    assert (hello.start_time, how.start_time) == (0.0, 1.2)


def test_a_timing_that_ends_before_it_starts_is_rejected(db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    there = _visible(db_session, transcript)[1]

    with pytest.raises(TokenTimingInvalidError):
        set_token_timing(db_session, there, 2.0, 1.0, user_id=user.id)


def test_a_save_narrowed_to_real_timed_anchors_times_like_a_full_one(
    db_session: Session, user: User
) -> None:
    # The editor saves only the changed stretch of a paragraph, widened over
    # typed (estimated) words to a real-timed word on each side. That must
    # time the typed words exactly as saving the whole paragraph does.
    full = _seed(db_session, user)
    narrow = _seed(db_session, user)
    for transcript in (full, narrow):
        _replace(db_session, user, transcript, 0, 4, "Hello there. a b c How are you?")

    _replace(db_session, user, full, 0, 7, "Hello there. a b c d How are you?")
    # Anchors: "there." (index 1) and "How" (index 5), the real-timed words
    # around the typed run.
    _replace(db_session, user, narrow, 1, 5, "there. a b c d How")

    def timings(transcript: Transcript) -> list[tuple[str, float, float]]:
        return [
            (t.original_text, t.start_time, t.end_time) for t in _visible(db_session, transcript)
        ]

    assert _text(db_session, narrow) == "Hello there. a b c d How are you?"
    assert timings(narrow) == timings(full)
