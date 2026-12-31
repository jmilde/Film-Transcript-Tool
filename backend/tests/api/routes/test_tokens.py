from collections.abc import Callable

import pytest
from app.models.folder import Folder
from app.models.membership import MembershipRole, ProjectMembership
from app.models.project import Project
from app.models.transcript import Transcript, TranscriptSegment, TranscriptToken
from app.models.user import User
from app.models.video import Video
from app.services.transcripts import create_transcript_from_normalized
from app.transcription.normalize import normalize
from fastapi.testclient import TestClient
from sqlalchemy import event, select
from sqlalchemy.orm import Session

from tests.transcription.deepgram_fixture import load_deepgram_sample


def _seed(db: Session, user: User) -> Transcript:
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
    return transcript


def _segment_tokens(
    db: Session, transcript: Transcript, segment_index: int
) -> list[TranscriptToken]:
    segments = (
        db.execute(
            select(TranscriptSegment)
            .where(TranscriptSegment.transcript_id == transcript.id)
            .order_by(TranscriptSegment.position)
        )
        .scalars()
        .all()
    )
    segment = segments[segment_index]
    return list(
        db.execute(
            select(TranscriptToken)
            .where(
                TranscriptToken.segment_id == segment.id,
                TranscriptToken.is_deleted.is_(False),
            )
            .order_by(TranscriptToken.position)
        )
        .scalars()
        .all()
    )


def _transcript_texts(client: TestClient, transcript: Transcript) -> list[str]:
    body = client.get(f"/transcripts/{transcript.id}").json()
    return [t["text"] for seg in body["segments"] for t in seg["tokens"]]


def test_edit_token(auth_client: TestClient, db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    token = _segment_tokens(db_session, transcript, 0)[0]

    resp = auth_client.patch(f"/tokens/{token.id}", json={"edited_text": "Hi"})

    assert resp.status_code == 200
    body = resp.json()
    assert body["edited_text"] == "Hi"
    assert body["original_text"] == "Hello"
    assert body["text"] == "Hi"
    # Display in the full transcript reflects the edit.
    assert "Hi" in _transcript_texts(auth_client, transcript)
    assert "Hello" not in _transcript_texts(auth_client, transcript)


def test_highlight_token(auth_client: TestClient, db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    token = _segment_tokens(db_session, transcript, 0)[0]

    resp = auth_client.patch(f"/tokens/{token.id}/highlight", json={"is_highlighted": True})

    assert resp.status_code == 200
    body = resp.json()
    assert body["is_highlighted"] is True
    # A display-only flag — the transcript's displayed text is unaffected.
    assert "Hello" in _transcript_texts(auth_client, transcript)

    unhighlight = auth_client.patch(f"/tokens/{token.id}/highlight", json={"is_highlighted": False})
    assert unhighlight.status_code == 200
    assert unhighlight.json()["is_highlighted"] is False


def test_highlight_token_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    transcript = _seed(db_session, user)
    token = _segment_tokens(db_session, transcript, 0)[0]
    db_session.add(
        ProjectMembership(
            project_id=transcript.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()

    other = app_client(other_user)
    resp = other.patch(f"/tokens/{token.id}/highlight", json={"is_highlighted": True})
    assert resp.status_code == 403


def test_delete_token_excluded_from_transcript(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    token = _segment_tokens(db_session, transcript, 0)[0]

    resp = auth_client.delete(f"/tokens/{token.id}")

    assert resp.status_code == 200
    assert "Hello" not in _transcript_texts(auth_client, transcript)
    # Still physically present, just flagged.
    persisted = db_session.get(TranscriptToken, token.id)
    assert persisted is not None
    assert persisted.is_deleted is True


def test_merge_tokens(auth_client: TestClient, db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    tokens = _segment_tokens(db_session, transcript, 1)  # How / are / you?

    resp = auth_client.post(
        "/tokens/merge",
        json={
            "tokens": [
                {"token_id": str(tokens[0].id)},
                {"token_id": str(tokens[1].id)},
            ],
            "text": "How are",
        },
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["text"] == "How are"
    assert body["start_time"] == 1.2
    assert body["end_time"] == 1.6
    texts = _transcript_texts(auth_client, transcript)
    assert "How are" in texts
    assert texts == ["Hello", "there.", "How are", "you?"]


def test_merge_tokens_across_segments_rejected(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    seg0 = _segment_tokens(db_session, transcript, 0)[-1]
    seg1 = _segment_tokens(db_session, transcript, 1)[0]

    resp = auth_client.post(
        "/tokens/merge",
        json={
            "tokens": [
                {"token_id": str(seg0.id)},
                {"token_id": str(seg1.id)},
            ],
            "text": "there. How",
        },
    )

    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "TOKEN_MERGE_CROSS_SEGMENT"


def test_split_token(auth_client: TestClient, db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    token = _segment_tokens(db_session, transcript, 1)[2]  # "you?"

    resp = auth_client.post(
        f"/tokens/{token.id}/split",
        json={"tokens": [{"text": "you"}, {"text": "?"}]},
    )

    assert resp.status_code == 200
    body = resp.json()
    assert [t["text"] for t in body] == ["you", "?"]
    assert body[0]["start_time"] == 1.6
    assert body[1]["end_time"] == 1.9
    texts = _transcript_texts(auth_client, transcript)
    assert texts == ["Hello", "there.", "How", "are", "you", "?"]


def test_edit_token_non_member_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    transcript = _seed(db_session, user)
    token = _segment_tokens(db_session, transcript, 0)[0]

    other = app_client(other_user)
    resp = other.patch(f"/tokens/{token.id}", json={"edited_text": "Hi"})
    assert resp.status_code == 403


def test_edit_token_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    transcript = _seed(db_session, user)
    token = _segment_tokens(db_session, transcript, 0)[0]
    db_session.add(
        ProjectMembership(
            project_id=transcript.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()

    other = app_client(other_user)
    resp = other.patch(f"/tokens/{token.id}", json={"edited_text": "Hi"})
    assert resp.status_code == 403


def test_merge_tokens_non_member_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    transcript = _seed(db_session, user)
    tokens = _segment_tokens(db_session, transcript, 1)

    other = app_client(other_user)
    resp = other.post(
        "/tokens/merge",
        json={
            "tokens": [
                {"token_id": str(tokens[0].id)},
                {"token_id": str(tokens[1].id)},
            ],
            "text": "How are",
        },
    )
    assert resp.status_code == 403


def test_replace_range_across_segments(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    first = _segment_tokens(db_session, transcript, 0)
    second = _segment_tokens(db_session, transcript, 1)

    resp = auth_client.post(
        "/tokens/replace",
        json={
            "start_token_id": str(first[1].id),
            "end_token_id": str(second[0].id),
            "text": "there, how",
        },
    )

    assert resp.status_code == 200
    assert [t["text"] for t in resp.json()] == ["there,", "how"]
    # Same word count: both edited in place, keeping their ids.
    assert [t["id"] for t in resp.json()] == [str(first[1].id), str(second[0].id)]
    assert [t["timing_source"] for t in resp.json()] == ["source", "source"]
    assert _transcript_texts(auth_client, transcript) == ["Hello", "there,", "how", "are", "you?"]


def test_replace_range_unknown_token_404(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    first = _segment_tokens(db_session, transcript, 0)

    resp = auth_client.post(
        "/tokens/replace",
        json={
            "start_token_id": str(first[0].id),
            "end_token_id": "00000000-0000-0000-0000-000000000000",
            "text": "x",
        },
    )

    assert resp.status_code == 404


def test_replace_range_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    transcript = _seed(db_session, user)
    db_session.add(
        ProjectMembership(
            project_id=transcript.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()
    first = _segment_tokens(db_session, transcript, 0)

    resp = app_client(other_user).post(
        "/tokens/replace",
        json={"start_token_id": str(first[0].id), "end_token_id": str(first[1].id), "text": "x"},
    )

    assert resp.status_code == 403


def test_set_token_timing(auth_client: TestClient, db_session: Session, user: User) -> None:
    transcript = _seed(db_session, user)
    there = _segment_tokens(db_session, transcript, 0)[1]

    resp = auth_client.patch(f"/tokens/{there.id}/timing", json={"start_time": 0.5})

    assert resp.status_code == 200
    [body] = resp.json()
    assert body["id"] == str(there.id)
    assert (body["start_time"], body["end_time"]) == pytest.approx((0.5, 0.9))
    assert body["timing_source"] == "manual"


def test_set_token_timing_end_before_start_400(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    there = _segment_tokens(db_session, transcript, 0)[1]

    resp = auth_client.patch(
        f"/tokens/{there.id}/timing", json={"start_time": 2.0, "end_time": 1.0}
    )

    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "TOKEN_TIMING_INVALID"


def test_set_token_timing_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    transcript = _seed(db_session, user)
    db_session.add(
        ProjectMembership(
            project_id=transcript.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()
    there = _segment_tokens(db_session, transcript, 0)[1]

    resp = app_client(other_user).patch(f"/tokens/{there.id}/timing", json={"start_time": 0.5})

    assert resp.status_code == 403


def _highlights(client: TestClient, transcript: Transcript) -> list[bool]:
    body = client.get(f"/transcripts/{transcript.id}").json()
    return [t["is_highlighted"] for seg in body["segments"] for t in seg["tokens"]]


def test_highlight_range_across_segments(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    first = _segment_tokens(db_session, transcript, 0)
    second = _segment_tokens(db_session, transcript, 1)
    # A deleted word inside the range stays as it is.
    auth_client.delete(f"/tokens/{second[0].id}")

    resp = auth_client.post(
        "/tokens/highlight",
        json={
            "start_token_id": str(first[1].id),
            "end_token_id": str(second[1].id),
            "is_highlighted": True,
        },
    )

    assert resp.status_code == 200
    assert [t["id"] for t in resp.json()] == [str(first[1].id), str(second[1].id)]
    assert all(t["is_highlighted"] for t in resp.json())
    # "Hello" [there, ×how] are you? — only the visible range changed.
    assert _highlights(auth_client, transcript) == [False, True, True, False]

    clear = auth_client.post(
        "/tokens/highlight",
        json={
            "start_token_id": str(first[0].id),
            "end_token_id": str(second[2].id),
            "is_highlighted": False,
        },
    )
    assert clear.status_code == 200
    assert _highlights(auth_client, transcript) == [False, False, False, False]


def test_highlight_range_end_before_start_400(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    transcript = _seed(db_session, user)
    first = _segment_tokens(db_session, transcript, 0)

    resp = auth_client.post(
        "/tokens/highlight",
        json={
            "start_token_id": str(first[1].id),
            "end_token_id": str(first[0].id),
            "is_highlighted": True,
        },
    )

    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "TOKEN_RANGE_INVALID"
    assert _highlights(auth_client, transcript) == [False, False, False, False, False]


def test_highlight_range_viewer_forbidden(
    app_client: Callable[[User], TestClient],
    db_session: Session,
    user: User,
    other_user: User,
) -> None:
    transcript = _seed(db_session, user)
    db_session.add(
        ProjectMembership(
            project_id=transcript.project_id, user_id=other_user.id, role=MembershipRole.VIEWER
        )
    )
    db_session.flush()
    first = _segment_tokens(db_session, transcript, 0)

    resp = app_client(other_user).post(
        "/tokens/highlight",
        json={
            "start_token_id": str(first[0].id),
            "end_token_id": str(first[1].id),
            "is_highlighted": True,
        },
    )

    assert resp.status_code == 403


def test_replace_range_query_count_does_not_grow_with_words(
    auth_client: TestClient, db_session: Session, user: User
) -> None:
    # A single-speaker transcript is one editor paragraph, so a save can
    # return thousands of words. Answering must not cost a query per word.
    transcript = _seed(db_session, user)
    first = _segment_tokens(db_session, transcript, 0)
    second = _segment_tokens(db_session, transcript, 1)
    words = " ".join(f"word{i}" for i in range(200))
    statements = 0

    def count(*_args: object) -> None:
        nonlocal statements
        statements += 1

    # As the app's sessions are (`SessionLocal`); the fixture's default would
    # reload every token after the commit and hide what the route does.
    db_session.expire_on_commit = False
    connection = db_session.connection()
    event.listen(connection, "after_cursor_execute", count)
    try:
        resp = auth_client.post(
            "/tokens/replace",
            json={
                "start_token_id": str(first[0].id),
                "end_token_id": str(second[-1].id),
                "text": words,
            },
        )
    finally:
        event.remove(connection, "after_cursor_execute", count)

    assert resp.status_code == 200
    assert len(resp.json()) == 200
    assert statements < 50
