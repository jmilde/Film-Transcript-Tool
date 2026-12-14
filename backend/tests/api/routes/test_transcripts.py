from collections.abc import Callable

import pytest
from app.models.folder import Folder
from app.models.job import JobStatus, JobType, ProcessingJob
from app.models.membership import MembershipRole, ProjectMembership
from app.models.project import Project
from app.models.speaker import Speaker
from app.models.transcript import Transcript, TranscriptSegment, TranscriptToken
from app.models.user import User
from app.models.video import Video
from app.services.transcripts import create_transcript_from_normalized
from app.transcription.normalize import normalize
from app.translation import factory as translation_factory
from app.worker.runner import run_once
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from tests.transcription.deepgram_fixture import load_deepgram_sample


class _FakeTranslationProvider:
    def translate(
        self, texts: list[str], *, source_language: str, target_language: str
    ) -> list[str]:
        return [text.upper() for text in texts]


def _seed_transcript(db: Session, user: User) -> tuple[Video, Transcript]:
    project = Project(name="P", created_by=user.id, updated_by=user.id)
    db.add(project)
    db.flush()
    db.add(ProjectMembership(project_id=project.id, user_id=user.id, role=MembershipRole.OWNER))
    folder = Folder(project_id=project.id, name="F", created_by=user.id, updated_by=user.id)
    db.add(folder)
    db.flush()
    video = Video(
        folder_id=folder.id,
        project_id=project.id,
        name="clip",
        original_filename="clip.mp4",
        created_by=user.id,
        updated_by=user.id,
    )
    db.add(video)
    db.flush()
    raw = load_deepgram_sample()
    transcript = create_transcript_from_normalized(
        db, video, normalize(raw), raw, created_by=user.id
    )
    db.flush()
    return video, transcript


def test_list_transcripts(auth_client: TestClient, db_session: Session, user: User) -> None:
    video, transcript = _seed_transcript(db_session, user)

    resp = auth_client.get(f"/videos/{video.id}/transcripts")

    assert resp.status_code == 200
    body = resp.json()
    assert len(body) == 1
    assert body[0]["id"] == str(transcript.id)
    assert body[0]["language"] == "en"
    assert body[0]["type"] == "original"


def test_get_transcript_returns_segments_and_tokens(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)

    resp = auth_client.get(f"/transcripts/{transcript.id}")

    assert resp.status_code == 200
    body = resp.json()
    assert body["language"] == "en"
    assert len(body["segments"]) == 2
    first = body["segments"][0]
    assert first["speaker_id"] is not None
    assert [t["text"] for t in first["tokens"]] == ["Hello", "there."]
    assert first["tokens"][0]["start_time"] == 0.0
    assert body["segments"][1]["tokens"][-1]["text"] == "you?"


def test_get_transcript_uses_edited_text_for_display(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    token = (
        db_session.execute(
            select(TranscriptToken)
            .where(TranscriptToken.transcript_id == transcript.id)
            .order_by(TranscriptToken.position)
        )
        .scalars()
        .first()
    )
    assert token is not None
    token.edited_text = "Hi"
    db_session.flush()

    resp = auth_client.get(f"/transcripts/{transcript.id}")

    tokens = resp.json()["segments"][0]["tokens"]
    assert tokens[0]["text"] == "Hi"
    assert tokens[0]["original_text"] == "Hello"
    assert tokens[0]["edited_text"] == "Hi"


def test_get_transcript_excludes_deleted_tokens(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    token = (
        db_session.execute(
            select(TranscriptToken)
            .where(TranscriptToken.transcript_id == transcript.id)
            .order_by(TranscriptToken.position)
        )
        .scalars()
        .first()
    )
    assert token is not None
    token.is_deleted = True
    db_session.flush()

    resp = auth_client.get(f"/transcripts/{transcript.id}")

    texts = [t["text"] for seg in resp.json()["segments"] for t in seg["tokens"]]
    assert "Hello" not in texts
    assert "there." in texts


def test_get_transcript_non_member_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    _video, transcript = _seed_transcript(db_session, user)

    other = app_client(other_user)
    resp = other.get(f"/transcripts/{transcript.id}")
    assert resp.status_code == 403


def test_create_translation_enqueues_job(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)

    resp = auth_client.post(
        f"/transcripts/{transcript.id}/translate", json={"target_language": "es"}
    )

    assert resp.status_code == 200
    job_id = resp.json()["job_id"]
    job = db_session.get(ProcessingJob, job_id)
    assert job is not None
    assert job.type is JobType.TRANSLATE
    assert job.status is JobStatus.PENDING
    assert job.result == {"source_transcript_id": str(transcript.id), "target_language": "es"}


def test_create_translation_then_worker_produces_translation(
    auth_client: TestClient,
    db_session: Session,
    user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        translation_factory, "get_translation_provider", lambda: _FakeTranslationProvider()
    )
    video, transcript = _seed_transcript(db_session, user)
    db_session.commit()

    auth_client.post(f"/transcripts/{transcript.id}/translate", json={"target_language": "es"})
    processed = run_once(db_session)
    assert processed is not None
    assert processed.status is JobStatus.COMPLETED

    listing = auth_client.get(f"/videos/{video.id}/transcripts").json()
    languages = {(row["type"], row["language"]) for row in listing}
    assert ("original", "en") in languages
    assert ("translation", "es") in languages


def test_create_translation_non_member_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    _video, transcript = _seed_transcript(db_session, user)

    other = app_client(other_user)
    resp = other.post(f"/transcripts/{transcript.id}/translate", json={"target_language": "es"})
    assert resp.status_code == 403


def test_reindex_transcript_enqueues_job(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)

    resp = auth_client.post(f"/transcripts/{transcript.id}/reindex")

    assert resp.status_code == 200
    job_id = resp.json()["job_id"]
    job = db_session.get(ProcessingJob, job_id)
    assert job is not None
    assert job.type is JobType.GENERATE_EMBEDDINGS
    assert job.status is JobStatus.PENDING
    assert job.result == {"transcript_id": str(transcript.id), "force": True}


def test_reindex_transcript_non_member_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    _video, transcript = _seed_transcript(db_session, user)

    other = app_client(other_user)
    resp = other.post(f"/transcripts/{transcript.id}/reindex")
    assert resp.status_code == 403


def test_reindex_transcript_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    video, transcript = _seed_transcript(db_session, user)
    db_session.add(
        ProjectMembership(
            project_id=video.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()

    other = app_client(other_user)
    resp = other.post(f"/transcripts/{transcript.id}/reindex")
    assert resp.status_code == 403


def test_reassign_segment_speaker(auth_client: TestClient, db_session: Session, user: User) -> None:
    video, transcript = _seed_transcript(db_session, user)
    segment = (
        db_session.execute(
            select(TranscriptSegment)
            .where(TranscriptSegment.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position)
        )
        .scalars()
        .first()
    )
    assert segment is not None
    speakers = list(
        db_session.execute(
            select(Speaker)
            .where(Speaker.video_id == video.id)
            .order_by(Speaker.provider_identifier)
        )
        .scalars()
        .all()
    )
    other_speaker = next(s for s in speakers if s.id != segment.speaker_id)

    resp = auth_client.patch(f"/segments/{segment.id}", json={"speaker_id": str(other_speaker.id)})

    assert resp.status_code == 200
    assert resp.json()["speaker_id"] == str(other_speaker.id)
    persisted = db_session.get(TranscriptSegment, segment.id)
    assert persisted is not None
    assert persisted.speaker_id == other_speaker.id


def test_reassign_segment_speaker_to_unattributed(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    segment = (
        db_session.execute(
            select(TranscriptSegment)
            .where(TranscriptSegment.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position)
        )
        .scalars()
        .first()
    )
    assert segment is not None

    resp = auth_client.patch(f"/segments/{segment.id}", json={"speaker_id": None})

    assert resp.status_code == 200
    assert resp.json()["speaker_id"] is None


def test_reassign_segment_speaker_from_another_video_rejected(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    video, transcript = _seed_transcript(db_session, user)
    other_video, _other_transcript = _seed_transcript(db_session, user)
    segment = (
        db_session.execute(
            select(TranscriptSegment)
            .where(TranscriptSegment.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position)
        )
        .scalars()
        .first()
    )
    assert segment is not None
    foreign_speaker = (
        db_session.execute(select(Speaker).where(Speaker.video_id == other_video.id))
        .scalars()
        .first()
    )
    assert foreign_speaker is not None

    resp = auth_client.patch(
        f"/segments/{segment.id}", json={"speaker_id": str(foreign_speaker.id)}
    )

    assert resp.status_code == 400
    assert video.id != other_video.id


def test_reassign_segment_speaker_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    video, transcript = _seed_transcript(db_session, user)
    db_session.add(
        ProjectMembership(
            project_id=video.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()
    segment = (
        db_session.execute(
            select(TranscriptSegment)
            .where(TranscriptSegment.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position)
        )
        .scalars()
        .first()
    )
    assert segment is not None

    other = app_client(other_user)
    resp = other.patch(f"/segments/{segment.id}", json={"speaker_id": None})
    assert resp.status_code == 403


def test_create_translation_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    video, transcript = _seed_transcript(db_session, user)
    db_session.add(
        ProjectMembership(
            project_id=video.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()

    other = app_client(other_user)
    resp = other.post(f"/transcripts/{transcript.id}/translate", json={"target_language": "es"})
    assert resp.status_code == 403


# --- Segment split / merge ---


def _ordered_segments(db: Session, transcript: Transcript) -> list[TranscriptSegment]:
    return list(
        db.execute(
            select(TranscriptSegment)
            .where(TranscriptSegment.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position)
        ).scalars()
    )


def _ordered_tokens(db: Session, segment: TranscriptSegment) -> list[TranscriptToken]:
    return list(
        db.execute(
            select(TranscriptToken)
            .where(TranscriptToken.segment_id == segment.id)
            .order_by(TranscriptToken.position)
        ).scalars()
    )


def _pending_reembed(db: Session, transcript: Transcript) -> bool:
    return (
        db.execute(
            select(ProcessingJob).where(
                ProcessingJob.type == JobType.GENERATE_EMBEDDINGS,
                ProcessingJob.status == JobStatus.PENDING,
                ProcessingJob.result["transcript_id"].astext == str(transcript.id),
            )
        ).scalar_one_or_none()
        is not None
    )


def test_split_segment_then_transcript_shows_two_segments(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    segment = _ordered_segments(db_session, transcript)[1]
    tokens = _ordered_tokens(db_session, segment)

    resp = auth_client.post(f"/segments/{segment.id}/split", json={"token_id": str(tokens[1].id)})

    assert resp.status_code == 200
    halves = resp.json()
    assert [h["id"] for h in halves][0] == str(segment.id)
    assert halves[1]["speaker_id"] == halves[0]["speaker_id"]
    body = auth_client.get(f"/transcripts/{transcript.id}").json()
    assert [[t["text"] for t in s["tokens"]] for s in body["segments"]][1:] == [
        ["How"],
        ["are", "you?"],
    ]
    assert _pending_reembed(db_session, transcript)


def test_split_segment_unknown_token_404(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    segment = _ordered_segments(db_session, transcript)[1]

    resp = auth_client.post(
        f"/segments/{segment.id}/split",
        json={"token_id": "00000000-0000-0000-0000-000000000000"},
    )

    assert resp.status_code == 404


def test_split_segment_at_first_word_400(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    segment = _ordered_segments(db_session, transcript)[1]
    first = _ordered_tokens(db_session, segment)[0]

    resp = auth_client.post(f"/segments/{segment.id}/split", json={"token_id": str(first.id)})

    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "SEGMENT_SPLIT_INVALID"


def test_merge_segments(auth_client: TestClient, db_session: Session, user: User) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    first, second = _ordered_segments(db_session, transcript)

    resp = auth_client.post(
        "/segments/merge", json={"segment_ids": [str(first.id), str(second.id)]}
    )

    assert resp.status_code == 200
    assert resp.json()["id"] == str(first.id)
    body = auth_client.get(f"/transcripts/{transcript.id}").json()
    assert [[t["text"] for t in s["tokens"]] for s in body["segments"]] == [
        ["Hello", "there.", "How", "are", "you?"]
    ]
    assert _pending_reembed(db_session, transcript)


def test_merge_segments_reversed_400(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    first, second = _ordered_segments(db_session, transcript)

    resp = auth_client.post(
        "/segments/merge", json={"segment_ids": [str(second.id), str(first.id)]}
    )

    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "SEGMENT_MERGE_INVALID"


def test_segment_split_and_merge_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    video, transcript = _seed_transcript(db_session, user)
    db_session.add(
        ProjectMembership(
            project_id=video.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()
    first, second = _ordered_segments(db_session, transcript)
    other = app_client(other_user)

    split = other.post(
        f"/segments/{second.id}/split",
        json={"token_id": str(_ordered_tokens(db_session, second)[1].id)},
    )
    merge = other.post("/segments/merge", json={"segment_ids": [str(first.id), str(second.id)]})

    assert split.status_code == 403
    assert merge.status_code == 403


def test_split_segment_can_start_a_paragraph(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    segment = _ordered_segments(db_session, transcript)[1]
    tokens = _ordered_tokens(db_session, segment)

    resp = auth_client.post(
        f"/segments/{segment.id}/split",
        json={"token_id": str(tokens[1].id), "starts_paragraph": True},
    )

    assert [h["starts_paragraph"] for h in resp.json()] == [False, True]
    body = auth_client.get(f"/transcripts/{transcript.id}").json()
    assert [s["starts_paragraph"] for s in body["segments"]] == [False, False, True]


def test_patch_segment_paragraph_flag_leaves_speaker_alone(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    segment = _ordered_segments(db_session, transcript)[1]
    speaker_id = segment.speaker_id

    on = auth_client.patch(f"/segments/{segment.id}", json={"starts_paragraph": True})
    assert on.status_code == 200
    assert on.json()["starts_paragraph"] is True
    assert on.json()["speaker_id"] == (str(speaker_id) if speaker_id else None)

    off = auth_client.patch(f"/segments/{segment.id}", json={"starts_paragraph": False})
    assert off.json()["starts_paragraph"] is False


def test_patch_segment_speaker_leaves_paragraph_flag_alone(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    segment = _ordered_segments(db_session, transcript)[1]
    auth_client.patch(f"/segments/{segment.id}", json={"starts_paragraph": True})

    resp = auth_client.patch(f"/segments/{segment.id}", json={"speaker_id": None})

    assert resp.json()["speaker_id"] is None
    assert resp.json()["starts_paragraph"] is True


def test_patch_segment_rejects_null_paragraph_flag(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    _video, transcript = _seed_transcript(db_session, user)
    segment = _ordered_segments(db_session, transcript)[1]

    resp = auth_client.patch(f"/segments/{segment.id}", json={"starts_paragraph": None})

    assert resp.status_code == 400
