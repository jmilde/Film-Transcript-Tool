from fastapi import APIRouter, Depends, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import require_min_role, require_speaker_access, require_video_access
from app.db.session import get_db
from app.models.membership import MembershipRole
from app.models.speaker import Speaker
from app.models.video import Video
from app.schemas.speaker import SpeakerCreate, SpeakerRead, SpeakerUpdate

router = APIRouter(tags=["speakers"])


@router.get("/videos/{video_id}/speakers", response_model=list[SpeakerRead])
def list_speakers(
    video: Video = Depends(require_video_access),
    db: Session = Depends(get_db),
) -> list[Speaker]:
    return list(
        db.execute(
            select(Speaker)
            .where(Speaker.video_id == video.id)
            # Detected speakers first; ones added by hand (no identifier)
            # after them, in the order they were added.
            .order_by(Speaker.provider_identifier.asc().nulls_last(), Speaker.created_at)
        )
        .scalars()
        .all()
    )


@router.post(
    "/videos/{video_id}/speakers",
    response_model=SpeakerRead,
    status_code=status.HTTP_201_CREATED,
)
def create_speaker(
    payload: SpeakerCreate,
    video: Video = Depends(require_min_role(require_video_access, MembershipRole.EDITOR)),
    db: Session = Depends(get_db),
) -> Speaker:
    """Add a speaker the transcription's speaker detection missed."""
    name = payload.name.strip() if payload.name else None
    speaker = Speaker(
        video_id=video.id,
        project_id=video.project_id,
        provider_identifier=None,
        name=name or None,
    )
    db.add(speaker)
    db.commit()
    db.refresh(speaker)
    return speaker


@router.patch("/speakers/{speaker_id}", response_model=SpeakerRead)
def update_speaker(
    payload: SpeakerUpdate,
    speaker: Speaker = Depends(require_speaker_access),
    db: Session = Depends(get_db),
) -> Speaker:
    fields = payload.model_fields_set
    if "name" in fields:
        speaker.name = payload.name
    if "color" in fields:
        speaker.color = payload.color
    db.commit()
    db.refresh(speaker)
    return speaker
