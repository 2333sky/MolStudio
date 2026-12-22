"""Optional loopback MCP HTTP transport for pi-science. Run with uvicorn."""
import hmac

from starlette.responses import JSONResponse

from agent import mcp
from credentials import token

transport = mcp.streamable_http_app()
expected = ("Bearer " + token()).encode()


async def app(scope, receive, send):
    if scope["type"] == "http":
        supplied = dict(scope["headers"]).get(b"authorization", b"")
        if not hmac.compare_digest(expected, supplied):
            response = JSONResponse({"detail": "Unauthorized"}, 401,
                                    headers={"WWW-Authenticate": "Bearer"})
            return await response(scope, receive, send)
    await transport(scope, receive, send)
