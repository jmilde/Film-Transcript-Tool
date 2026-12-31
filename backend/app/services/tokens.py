"""Non-destructive token editing.

Implements the editing operations from ``docs/500_transcript_model.md`` §8:
replace text, soft delete, merge, split, and replacing a whole range with new
text (§8.8), which is built from the same primitives. Nothing is ever hard-deleted —
edits overlay ``edited_text``, deletion sets ``is_deleted``, and merge/split mark
the originals deleted while creating replacement tokens that preserve the timing
of the original range. Fractional ``NUMERIC`` positions let replacements slot in
between existing tokens without renumbering, so token order stays stable.

Every mutating operation re-reads its target row(s) with ``FOR UPDATE`` inside
the same transaction before writing, so two overlapping requests against the
same token (e.g. a double-click firing twice) serialize instead of racing —
not to detect a concurrent editor, just to keep each write atomic.
"""

import difflib
import uuid
from collections.abc import Sequence
from decimal import Decimal

from sqlalchemy import func, select, tuple_
from sqlalchemy.orm import Session

from app.core.errors import BadRequestError
from app.models.transcript import TimingSource, TranscriptSegment, TranscriptToken


class TokenMergeInvalidSegmentError(BadRequestError):
    """Raised when a merge spans more than one segment.

    A segment boundary marks a speaker change or structural break, so tokens
    from different segments cannot be merged into one.
    """

    code = "TOKEN_MERGE_CROSS_SEGMENT"


def _lock(session: Session, token_id: uuid.UUID) -> TranscriptToken:
    """Re-read a token with ``FOR UPDATE``, serializing concurrent writers.

    ``populate_existing`` is required here: the caller (e.g. the token-edit
    route) typically already loaded this token earlier in the same session,
    so without it SQLAlchemy's identity map would return that stale, already
    in-memory object instead of refreshing it from the row this query just
    locked.
    """
    return session.execute(
        select(TranscriptToken)
        .where(TranscriptToken.id == token_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).scalar_one()


def edit_token(
    session: Session,
    token: TranscriptToken,
    edited_text: str | None,
    *,
    user_id: uuid.UUID,
) -> TranscriptToken:
    """Replace a token's display text; timing and ``original_text`` are untouched."""
    locked = _lock(session, token.id)
    locked.edited_text = edited_text
    locked.updated_by = user_id
    session.flush()
    return locked


def delete_token(
    session: Session,
    token: TranscriptToken,
    *,
    user_id: uuid.UUID,
) -> TranscriptToken:
    """Soft-delete a token: it disappears from the transcript but is kept for history."""
    locked = _lock(session, token.id)
    locked.is_deleted = True
    locked.updated_by = user_id
    session.flush()
    return locked


def set_token_highlight(
    session: Session,
    token: TranscriptToken,
    is_highlighted: bool,
    *,
    user_id: uuid.UUID,
) -> TranscriptToken:
    """Toggle a token's highlight — a display-only flag with no editorial meaning."""
    locked = _lock(session, token.id)
    locked.is_highlighted = is_highlighted
    locked.updated_by = user_id
    session.flush()
    return locked


def merge_tokens(
    session: Session,
    tokens: Sequence[TranscriptToken],
    text: str,
    *,
    user_id: uuid.UUID,
) -> TranscriptToken:
    """Replace several same-segment tokens with one spanning their combined timing."""
    if len(tokens) < 2:
        raise BadRequestError("A merge needs at least two tokens")
    if len({token.segment_id for token in tokens}) > 1:
        raise TokenMergeInvalidSegmentError("Tokens must belong to the same segment to merge")

    locked = [_lock(session, token.id) for token in tokens]

    ordered = sorted(locked, key=lambda token: token.position)
    for token in ordered:
        token.is_deleted = True
        token.updated_by = user_id

    template = ordered[0]
    replacement = TranscriptToken(
        transcript_id=template.transcript_id,
        segment_id=template.segment_id,
        project_id=template.project_id,
        # The merged token is synthetic; provenance stays on the soft-deleted
        # originals, so its own original_text is simply the provided text.
        original_text=text,
        edited_text=None,
        start_time=ordered[0].start_time,
        end_time=ordered[-1].end_time,
        # The merged span is as reliable as the least reliable part.
        timing_source=TimingSource.ESTIMATED
        if any(t.timing_source == TimingSource.ESTIMATED for t in ordered)
        else TimingSource.SOURCE,
        is_deleted=False,
        # Take the first original's slot so surrounding order is preserved.
        position=ordered[0].position,
        created_by=user_id,
        updated_by=user_id,
    )
    session.add(replacement)
    session.flush()
    return replacement


def split_token(
    session: Session,
    token: TranscriptToken,
    texts: Sequence[str],
    *,
    user_id: uuid.UUID,
) -> list[TranscriptToken]:
    """Replace one token with several, interpolating timing evenly across its range."""
    count = len(texts)
    if count < 2:
        raise BadRequestError("A split needs at least two resulting tokens")

    locked = _lock(session, token.id)

    locked.is_deleted = True
    locked.updated_by = user_id

    start, end = locked.start_time, locked.end_time
    span = end - start
    lower = locked.position
    # Upper bound is the next surviving token in the segment; replacements are
    # spread across (lower, upper) so they stay ordered between their neighbours.
    next_position = session.execute(
        select(func.min(TranscriptToken.position)).where(
            TranscriptToken.segment_id == locked.segment_id,
            TranscriptToken.position > locked.position,
            TranscriptToken.is_deleted.is_(False),
        )
    ).scalar_one_or_none()
    upper = next_position if next_position is not None else lower + Decimal(1)

    parts: list[TranscriptToken] = []
    for index, part_text in enumerate(texts):
        part = TranscriptToken(
            transcript_id=locked.transcript_id,
            segment_id=locked.segment_id,
            project_id=locked.project_id,
            original_text=part_text,
            edited_text=None,
            start_time=start + span * index / count,
            end_time=start + span * (index + 1) / count,
            # An even split is a guess at where each part was spoken.
            timing_source=TimingSource.ESTIMATED,
            is_deleted=False,
            position=lower + (upper - lower) * Decimal(index) / Decimal(count),
            created_by=user_id,
            updated_by=user_id,
        )
        session.add(part)
        parts.append(part)
    session.flush()
    return parts


class TokenRangeInvalidError(BadRequestError):
    """Raised when a replace range's end comes before its start, or the two
    tokens belong to different transcripts."""

    code = "TOKEN_RANGE_INVALID"


def _display(token: TranscriptToken) -> str:
    return token.edited_text if token.edited_text is not None else token.original_text


def _visible_range(
    session: Session, start: TranscriptToken, end: TranscriptToken
) -> list[TranscriptToken]:
    """Non-deleted tokens from ``start`` to ``end`` in transcript order, locked."""
    start_segment = session.get(TranscriptSegment, start.segment_id)
    end_segment = session.get(TranscriptSegment, end.segment_id)
    assert start_segment is not None and end_segment is not None
    key = tuple_(TranscriptSegment.position, TranscriptToken.position)
    return list(
        session.execute(
            select(TranscriptToken)
            .join(TranscriptSegment, TranscriptSegment.id == TranscriptToken.segment_id)
            .where(
                TranscriptToken.transcript_id == start.transcript_id,
                TranscriptToken.is_deleted.is_(False),
                key >= (start_segment.position, start.position),
                key <= (end_segment.position, end.position),
            )
            .order_by(TranscriptSegment.position, TranscriptToken.position)
            .with_for_update(of=TranscriptToken)
            .execution_options(populate_existing=True)
        ).scalars()
    )


def _positions_after(
    session: Session,
    anchor: TranscriptToken,
    count: int,
    exclude: set[uuid.UUID],
) -> list[Decimal]:
    """``count`` ordered positions directly after ``anchor`` in its segment.

    They sit between ``anchor`` and the next token of the segment outside
    ``exclude`` (the run being replaced). Deleted tokens count, so history
    keeps its order.
    """
    conditions = [
        TranscriptToken.segment_id == anchor.segment_id,
        TranscriptToken.position > anchor.position,
    ]
    if exclude:
        conditions.append(TranscriptToken.id.not_in(exclude))
    next_position = session.execute(
        select(func.min(TranscriptToken.position)).where(*conditions)
    ).scalar_one_or_none()
    lower = anchor.position
    upper = next_position if next_position is not None else lower + Decimal(1)
    step = (upper - lower) / Decimal(count + 1)
    return [lower + step * (i + 1) for i in range(count)]


def _positions_before(session: Session, anchor: TranscriptToken, count: int) -> list[Decimal]:
    """``count`` ordered positions directly before ``anchor`` in its segment."""
    previous_position = session.execute(
        select(func.max(TranscriptToken.position)).where(
            TranscriptToken.segment_id == anchor.segment_id,
            TranscriptToken.position < anchor.position,
        )
    ).scalar_one_or_none()
    upper = anchor.position
    lower = previous_position if previous_position is not None else upper - Decimal(1)
    step = (upper - lower) / Decimal(count + 1)
    return [lower + step * (i + 1) for i in range(count)]


# A typical speaking rate for estimating typed words with no other timing
# hint: ~15 characters (each word plus one space) per second, about
# 150 words per minute.
SECONDS_PER_CHAR = 1 / 15


def _neighbour(session: Session, token: TranscriptToken, *, after: bool) -> TranscriptToken | None:
    """The visible token directly before (or after) ``token`` in transcript
    order, in any segment."""
    segment = session.get(TranscriptSegment, token.segment_id)
    assert segment is not None
    key = tuple_(TranscriptSegment.position, TranscriptToken.position)
    here = (segment.position, token.position)
    order = (
        (TranscriptSegment.position, TranscriptToken.position)
        if after
        else (TranscriptSegment.position.desc(), TranscriptToken.position.desc())
    )
    return session.execute(
        select(TranscriptToken)
        .join(TranscriptSegment, TranscriptSegment.id == TranscriptToken.segment_id)
        .where(
            TranscriptToken.transcript_id == token.transcript_id,
            TranscriptToken.is_deleted.is_(False),
            key > here if after else key < here,
        )
        .order_by(*order)
        .limit(1)
    ).scalar_one_or_none()


def _deleted_speech(
    session: Session, transcript_id: uuid.UUID, lo: float, hi: float | None
) -> tuple[float, float] | None:
    """The time span of deleted words with real timing inside ``[lo, hi]``.

    When a user deletes words and types new ones in their place, the deleted
    words show where the new ones were spoken. Deleted words with estimated
    timing are ignored — they carry earlier guesses, not evidence.
    """
    conditions = [
        TranscriptToken.transcript_id == transcript_id,
        TranscriptToken.is_deleted.is_(True),
        TranscriptToken.timing_source != TimingSource.ESTIMATED,
        TranscriptToken.start_time >= lo,
    ]
    if hi is not None:
        conditions.append(TranscriptToken.end_time <= hi)
    first, last = session.execute(
        select(func.min(TranscriptToken.start_time), func.max(TranscriptToken.end_time)).where(
            *conditions
        )
    ).one()
    return None if first is None else (first, last)


def _spread(run: Sequence[TranscriptToken], start: float, end: float) -> None:
    """Lay ``run`` over ``[start, end]``, each word's share by its length."""
    weights = [len(_display(t)) + 1 for t in run]
    total = sum(weights)
    span = end - start
    done = 0
    for token, weight in zip(run, weights, strict=True):
        token.start_time = start + span * done / total
        done += weight
        token.end_time = start + span * done / total


def _estimate_timing(
    session: Session,
    tokens: Sequence[TranscriptToken],
    before: TranscriptToken | None,
    after: TranscriptToken | None,
) -> None:
    """Re-estimate every run of ``estimated`` tokens in ``tokens``.

    ``tokens`` are a range's visible tokens in order; ``before``/``after`` are
    the visible tokens just outside it. Each run of estimated tokens sits in
    the window between the tokens around it (whatever their timing source),
    so an edit never moves words outside the range. Inside the window, a run
    goes where the deleted words it replaced were spoken; failing that, it
    takes the time a typical speaker would need, next to the paragraph's
    words it is typed beside. Re-estimating the whole run on every save means
    text typed over several saves is spread as one run, not stacked.
    """
    i = 0
    while i < len(tokens):
        if tokens[i].timing_source != TimingSource.ESTIMATED:
            i += 1
            continue
        j = i
        while j < len(tokens) and tokens[j].timing_source == TimingSource.ESTIMATED:
            j += 1
        run = tokens[i:j]
        prev = tokens[i - 1] if i > 0 else before
        nxt = tokens[j] if j < len(tokens) else after
        lo = prev.end_time if prev is not None else 0.0
        # Overlapping neighbours (crosstalk) leave an empty window, never a
        # negative one, so timing stays in order.
        hi = max(nxt.start_time, lo) if nxt is not None else None

        needed = sum(len(_display(t)) + 1 for t in run) * SECONDS_PER_CHAR
        speech = _deleted_speech(session, run[0].transcript_id, lo, hi)
        if speech is not None:
            # Where the deleted words were. If they were fewer than the new
            # ones, grow to a speaker's pace: later first, then earlier, never
            # past the window.
            start, end = speech
            short = needed - (end - start)
            if short > 0:
                end = start + needed if hi is None else min(start + needed, hi)
                start = max(lo, start - (needed - (end - start)))
        else:
            length = needed if hi is None else min(needed, hi - lo)
            # Typed at the start of the range in front of its words (or at the
            # very start of the transcript): sit right before what follows.
            # Otherwise right after what precedes.
            ends_at_next = hi is not None and (prev is None or (i == 0 and j < len(tokens)))
            start = hi - length if ends_at_next and hi is not None else lo
            end = start + length
        _spread(run, start, end)
        i = j


def _range_ids(session: Session, start: TranscriptToken, end: TranscriptToken) -> list[uuid.UUID]:
    """Ids of every token from ``start`` to ``end``, deleted ones included."""
    start_segment = session.get(TranscriptSegment, start.segment_id)
    end_segment = session.get(TranscriptSegment, end.segment_id)
    assert start_segment is not None and end_segment is not None
    key = tuple_(TranscriptSegment.position, TranscriptToken.position)
    return list(
        session.execute(
            select(TranscriptToken.id)
            .join(TranscriptSegment, TranscriptSegment.id == TranscriptToken.segment_id)
            .where(
                TranscriptToken.transcript_id == start.transcript_id,
                key >= (start_segment.position, start.position),
                key <= (end_segment.position, end.position),
            )
        ).scalars()
    )


def replace_range(
    session: Session,
    start: TranscriptToken,
    end: TranscriptToken,
    text: str,
    *,
    user_id: uuid.UUID,
) -> list[TranscriptToken]:
    """Replace the visible words from ``start`` to ``end`` with ``text``.

    The old and new word lists are diffed, so only what changed is touched:

    - unchanged words keep their token, timing and anchors;
    - a run of changed words with the same count is edited in place
      (``edited_text``, like a single-token edit — timing kept);
    - a run with a different count soft-deletes the old tokens and creates
      new ones; pure insertions create new ones; pure deletions are soft
      deletes.

    New tokens get ``estimated`` timing, and every run of estimated tokens in
    the range is re-estimated afterwards (see ``_estimate_timing``).

    New tokens join the segment of the first word they replace (or of the word
    they follow), so the range may span segments. An empty ``text`` deletes
    the whole range. A range whose words are all deleted already (a paragraph
    the user emptied) takes the new words in place of them. Returns the
    range's visible tokens afterwards, in order.
    """
    if start.transcript_id != end.transcript_id:
        raise TokenRangeInvalidError("Range tokens belong to different transcripts")
    old = _visible_range(session, start, end)
    new_words = text.split()
    if not old:
        range_ids = _range_ids(session, start, end)
        if not range_ids:
            raise TokenRangeInvalidError("The range is empty or its end comes before its start")
        if not new_words:
            return []

    def create(
        words: list[str],
        anchor: TranscriptToken,
        positions: list[Decimal],
        highlighted: bool,
    ) -> list[TranscriptToken]:
        created = []
        for word, position in zip(words, positions, strict=True):
            # Placeholder timing at the anchor; _estimate_timing sets the
            # real estimate once the whole range is known.
            token = TranscriptToken(
                transcript_id=anchor.transcript_id,
                segment_id=anchor.segment_id,
                project_id=anchor.project_id,
                original_text=word,
                edited_text=None,
                start_time=anchor.start_time,
                end_time=anchor.start_time,
                timing_source=TimingSource.ESTIMATED,
                is_deleted=False,
                is_highlighted=highlighted,
                position=position,
                created_by=user_id,
                updated_by=user_id,
            )
            session.add(token)
            created.append(token)
        return created

    # Looked up before inserting: words typed at the range's edges land
    # outside start..end and would otherwise be found as the neighbours.
    before_range = _neighbour(session, start, after=False)
    after_range = _neighbour(session, end, after=True)

    result: list[TranscriptToken] = []
    if not old:
        result = create(
            new_words,
            start,
            _positions_after(session, start, len(new_words), set(range_ids)),
            False,
        )
    matcher = difflib.SequenceMatcher(None, [_display(t) for t in old], new_words, autojunk=False)
    for op, i1, i2, j1, j2 in matcher.get_opcodes() if old else []:
        run, words = old[i1:i2], new_words[j1:j2]
        if op == "equal":
            result.extend(run)
        elif op == "replace" and len(run) == len(words):
            for token, word in zip(run, words, strict=True):
                token.edited_text = None if word == token.original_text else word
                token.updated_by = user_id
            result.extend(run)
        elif op in ("replace", "delete"):
            for token in run:
                token.is_deleted = True
                token.updated_by = user_id
            if words:
                anchor = run[0]
                result.extend(
                    create(
                        words,
                        anchor,
                        _positions_after(session, anchor, len(words), {t.id for t in run}),
                        any(t.is_highlighted for t in run),
                    )
                )
        else:  # insert: between old[i1 - 1] and old[i1]
            if i1 > 0:
                before = old[i1 - 1]
                positions = _positions_after(session, before, len(words), set())
                result.extend(create(words, before, positions, False))
            else:
                after = old[0]
                positions = _positions_before(session, after, len(words))
                result.extend(create(words, after, positions, False))
    session.flush()
    if result:
        _estimate_timing(
            session,
            result,
            before_range,
            after_range,
        )
        session.flush()
    return result


def set_range_highlight(
    session: Session,
    start: TranscriptToken,
    end: TranscriptToken,
    is_highlighted: bool,
    *,
    user_id: uuid.UUID,
) -> list[TranscriptToken]:
    """Set the highlight flag on every visible token from ``start`` to ``end``.

    One statement's worth of locks in transcript order (as ``replace_range``
    takes them), so it is all-or-nothing and can't deadlock against a
    replace over the same words. Returns the range's visible tokens.
    """
    if start.transcript_id != end.transcript_id:
        raise TokenRangeInvalidError("Range tokens belong to different transcripts")
    tokens = _visible_range(session, start, end)
    if not tokens:
        raise TokenRangeInvalidError("The range is empty or its end comes before its start")
    for token in tokens:
        token.is_highlighted = is_highlighted
        token.updated_by = user_id
    session.flush()
    return tokens


class TokenTimingInvalidError(BadRequestError):
    """Raised when a timing update would end before it starts, or is negative."""

    code = "TOKEN_TIMING_INVALID"


def _estimated_run(
    session: Session, token: TranscriptToken, *, after: bool
) -> tuple[list[TranscriptToken], TranscriptToken | None]:
    """The visible estimated tokens directly before (or after) ``token``, in
    transcript order, and the first non-estimated token beyond them."""
    run: list[TranscriptToken] = []
    current = _neighbour(session, token, after=after)
    while current is not None and current.timing_source == TimingSource.ESTIMATED:
        run.append(current)
        current = _neighbour(session, current, after=after)
    return (run if after else run[::-1]), current


def set_token_timing(
    session: Session,
    token: TranscriptToken,
    start_time: float | None,
    end_time: float | None,
    *,
    user_id: uuid.UUID,
) -> list[TranscriptToken]:
    """Set a token's start and/or end time by hand (e.g. from the playhead).

    Setting only one edge moves the token, keeping its duration. The token's
    timing becomes ``manual``, and the runs of estimated tokens directly
    before and after it are re-estimated against the new time, so fixing one
    word per sentence is enough to pull the typed words around it into
    place. Returns every token whose timing may have changed, in order.
    """
    locked = _lock(session, token.id)
    duration = locked.end_time - locked.start_time
    if start_time is not None and end_time is not None:
        start, end = start_time, end_time
    elif start_time is not None:
        start, end = start_time, start_time + duration
    elif end_time is not None:
        start, end = end_time - duration, end_time
    else:
        raise TokenTimingInvalidError("Give a start time, an end time, or both")
    start = max(start, 0.0)
    if end < start:
        raise TokenTimingInvalidError("A token cannot end before it starts")

    locked.start_time = start
    locked.end_time = end
    locked.timing_source = TimingSource.MANUAL
    locked.updated_by = user_id

    before_run, before = _estimated_run(session, locked, after=False)
    after_run, after = _estimated_run(session, locked, after=True)
    tokens = [*before_run, locked, *after_run]
    _estimate_timing(session, tokens, before, after)
    for changed in (*before_run, *after_run):
        changed.updated_by = user_id
    session.flush()
    return tokens
