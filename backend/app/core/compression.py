"""Gzip for JSON API responses only.

A full transcript is ~2.5 MB of JSON at 10k words (about 0.34 MB gzipped), and
the frontend refetches it after edits. Starlette's ``GZipMiddleware`` would
also compress media — video streamed with HTTP Range requests (seeking breaks
if the body is re-encoded), thumbnails, export downloads — so this variant
leaves every non-JSON response untouched.
"""

from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipResponder, IdentityResponder
from starlette.types import ASGIApp, Message, Receive, Scope, Send

COMPRESSIBLE_CONTENT_TYPE = "application/json"


class _JSONOnlyGZipResponder(GZipResponder):
    async def send_with_compression(self, message: Message) -> None:
        await super().send_with_compression(message)
        if message["type"] == "http.response.start":
            content_type = Headers(raw=message["headers"]).get("content-type", "")
            if not content_type.startswith(COMPRESSIBLE_CONTENT_TYPE):
                # Same path Starlette uses for text/event-stream: pass through.
                self.content_type_is_excluded = True


class JSONGZipMiddleware:
    def __init__(self, app: ASGIApp, minimum_size: int = 1000, compresslevel: int = 6) -> None:
        self.app = app
        self.minimum_size = minimum_size
        self.compresslevel = compresslevel

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or "gzip" not in Headers(scope=scope).get("accept-encoding", ""):
            await self.app(scope, receive, send)
            return
        responder: IdentityResponder = _JSONOnlyGZipResponder(
            self.app, self.minimum_size, compresslevel=self.compresslevel
        )
        await responder(scope, receive, send)
