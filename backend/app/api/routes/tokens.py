from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.api.deps import (
    MergeContext,
    RangeHighlightContext,
    RangeReplaceContext,
    require_merge_context,
    require_range_highlight_context,
    require_range_replace_context,
    require_token_access,
)
from app.core.auth import get_current_user
from app.db.session import get_db
from app.models.transcript import TranscriptToken
from app.models.user import User
from app.schemas.token import TokenEdit, TokenHighlightUpdate, TokenSplitRequest, TokenTimingUpdate
from app.schemas.transcript import TokenRead
from app.services.reembed import schedule_reembed
from app.services.tokens import (
    delete_token,
    edit_token,
    merge_tokens,
    replace_range,
    set_range_highlight,
    set_token_highlight,
    set_token_timing,
    split_token,
)

router = APIRouter(tags=["tokens"])


def _token_read(token: TranscriptToken) -> TokenRead:
    return TokenRead(
        id=token.id,
        segment_id=token.segment_id,
        original_text=token.original_text,
        edited_text=token.edited_text,
        text=token.edited_text if token.edited_text is not None else token.original_text,
        start_time=token.start_time,
        end_time=token.end_time,
        timing_source=token.timing_source,
        is_highlighted=token.is_highlighted,
    )


@router.patch("/tokens/{token_id}", response_model=TokenRead)
def update_token(
    payload: TokenEdit,
    token: TranscriptToken = Depends(require_token_access),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> TokenRead:
    edit_token(db, token, payload.edited_text, user_id=user.id)
    schedule_reembed(db, token.transcript_id)
    db.commit()
    db.refresh(token)
    return _token_read(token)


@router.patch("/tokens/{token_id}/highlight", response_model=TokenRead)
def update_token_highlight(
    payload: TokenHighlightUpdate,
    token: TranscriptToken = Depends(require_token_access),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> TokenRead:
    set_token_highlight(db, token, payload.is_highlighted, user_id=user.id)
    db.commit()
    db.refresh(token)
    return _token_read(token)


@router.patch("/tokens/{token_id}/timing", response_model=list[TokenRead])
def update_token_timing(
    payload: TokenTimingUpdate,
    token: TranscriptToken = Depends(require_token_access),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[TokenRead]:
    """Set a token's timing by hand; returns it plus the re-estimated typed
    words around it, in order."""
    tokens = set_token_timing(db, token, payload.start_time, payload.end_time, user_id=user.id)
    db.commit()
    # No per-token refresh: see `replace`.
    return [_token_read(changed) for changed in tokens]


@router.delete("/tokens/{token_id}", response_model=TokenRead)
def remove_token(
    token: TranscriptToken = Depends(require_token_access),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> TokenRead:
    delete_token(db, token, user_id=user.id)
    schedule_reembed(db, token.transcript_id)
    db.commit()
    db.refresh(token)
    return _token_read(token)


@router.post("/tokens/merge", response_model=TokenRead)
def merge(
    context: MergeContext = Depends(require_merge_context),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> TokenRead:
    replacement = merge_tokens(db, context.tokens, context.text, user_id=user.id)
    schedule_reembed(db, replacement.transcript_id)
    db.commit()
    db.refresh(replacement)
    return _token_read(replacement)


@router.post("/tokens/highlight", response_model=list[TokenRead])
def highlight_range(
    context: RangeHighlightContext = Depends(require_range_highlight_context),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[TokenRead]:
    """Highlight (or clear) a whole token range in one atomic request."""
    tokens = set_range_highlight(
        db, context.start, context.end, context.is_highlighted, user_id=user.id
    )
    db.commit()
    return [_token_read(token) for token in tokens]


@router.post("/tokens/replace", response_model=list[TokenRead])
def replace(
    context: RangeReplaceContext = Depends(require_range_replace_context),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[TokenRead]:
    """Replace a token range's text, keeping unchanged words (and their timing)."""
    tokens = replace_range(db, context.start, context.end, context.text, user_id=user.id)
    schedule_reembed(db, context.start.transcript_id)
    db.commit()
    # No per-token refresh: every field `TokenRead` returns was set in Python
    # (ids included) and survives the commit (`expire_on_commit=False`). A
    # refresh was one SELECT per word, and a paragraph can be a whole
    # single-speaker transcript — thousands of round trips per save.
    return [_token_read(token) for token in tokens]


@router.post("/tokens/{token_id}/split", response_model=list[TokenRead])
def split(
    payload: TokenSplitRequest,
    token: TranscriptToken = Depends(require_token_access),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[TokenRead]:
    parts = split_token(
        db,
        token,
        [piece.text for piece in payload.tokens],
        user_id=user.id,
    )
    schedule_reembed(db, token.transcript_id)
    db.commit()
    for part in parts:
        db.refresh(part)
    return [_token_read(part) for part in parts]
