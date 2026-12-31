from collections.abc import Iterator

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings

# The API connects through Supabase's transaction pooler (port 6543), which
# hands each transaction to whichever server connection is free. psycopg
# prepares a statement on its connection once it has run a few times, and a
# later transaction landing on another server connection then fails with
# "prepared statement does not exist" — a random 500 under parallel requests.
# `prepare_threshold=None` turns preparing off; against a direct Postgres
# connection (local dev, tests) it only costs a little re-planning.
engine = create_engine(
    get_settings().database_url,
    pool_pre_ping=True,
    connect_args={"prepare_threshold": None},
)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

# The worker connects over the direct/session connection (port 5432), which
# supports the session-scoped locking (FOR UPDATE SKIP LOCKED) the queue needs.
worker_engine = create_engine(get_settings().database_url_worker, pool_pre_ping=True)
WorkerSessionLocal = sessionmaker(bind=worker_engine, autoflush=False, expire_on_commit=False)


def get_db() -> Iterator[Session]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
