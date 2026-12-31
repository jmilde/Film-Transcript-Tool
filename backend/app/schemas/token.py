import uuid

from pydantic import BaseModel


class TokenEdit(BaseModel):
    # Nullable so a client can clear an edit and fall back to original_text.
    edited_text: str | None


class TokenHighlightUpdate(BaseModel):
    is_highlighted: bool


class TokenTimingUpdate(BaseModel):
    # Either or both; setting one edge alone keeps the token's duration.
    start_time: float | None = None
    end_time: float | None = None


class TokenMergeItem(BaseModel):
    token_id: uuid.UUID


class TokenMergeRequest(BaseModel):
    tokens: list[TokenMergeItem]
    text: str


class TokenRangeReplaceRequest(BaseModel):
    # Inclusive range in transcript order; may span segments.
    start_token_id: uuid.UUID
    end_token_id: uuid.UUID
    # Whitespace-separated words; empty deletes the range.
    text: str


class TokenRangeHighlightRequest(BaseModel):
    # Inclusive range in transcript order; may span segments.
    start_token_id: uuid.UUID
    end_token_id: uuid.UUID
    is_highlighted: bool


class TokenSplitPiece(BaseModel):
    text: str


class TokenSplitRequest(BaseModel):
    tokens: list[TokenSplitPiece]
