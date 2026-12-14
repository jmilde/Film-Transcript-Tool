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
from app.models.transcript import TranscriptSegment, TranscriptToken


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
      new ones spread evenly over the old run's time span;
    - pure insertions get the gap between their neighbours (zero-length if
      there is none); pure deletions are soft deletes.

    New tokens join the segment of the first word they replace (or of the word
    they follow), so the range may span segments. An empty ``text`` deletes
    the whole range. Returns the range's visible tokens afterwards, in order.
    """
    if start.transcript_id != end.transcript_id:
        raise TokenRangeInvalidError("Range tokens belong to different transcripts")
    old = _visible_range(session, start, end)
    if not old:
        raise TokenRangeInvalidError("The range is empty or its end comes before its start")

    new_words = text.split()
    result: list[TranscriptToken] = []

    def create(
        words: list[str],
        anchor: TranscriptToken,
        positions: list[Decimal],
        start_t: float,
        end_t: float,
        highlighted: bool,
    ) -> list[TranscriptToken]:
        span = end_t - start_t
        created = []
        for i, word in enumerate(words):
            token = TranscriptToken(
                transcript_id=anchor.transcript_id,
                segment_id=anchor.segment_id,
                project_id=anchor.project_id,
                original_text=word,
                edited_text=None,
                start_time=start_t + span * i / len(words),
                end_time=start_t + span * (i + 1) / len(words),
                is_deleted=False,
                is_highlighted=highlighted,
                position=positions[i],
                created_by=user_id,
                updated_by=user_id,
            )
            session.add(token)
            created.append(token)
        return created

    matcher = difflib.SequenceMatcher(None, [_display(t) for t in old], new_words, autojunk=False)
    for op, i1, i2, j1, j2 in matcher.get_opcodes():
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
                        run[0].start_time,
                        run[-1].end_time,
                        any(t.is_highlighted for t in run),
                    )
                )
        else:  # insert: between old[i1 - 1] and old[i1]
            if i1 > 0:
                before = old[i1 - 1]
                gap_end = old[i1].start_time if i1 < len(old) else before.end_time
                created = create(
                    words,
                    before,
                    _positions_after(session, before, len(words), set()),
                    before.end_time,
                    max(gap_end, before.end_time),
                    False,
                )
            else:
                after = old[0]
                created = create(
                    words,
                    after,
                    _positions_before(session, after, len(words)),
                    after.start_time,
                    after.start_time,
                    False,
                )
            result.extend(created)
    session.flush()
    return result
