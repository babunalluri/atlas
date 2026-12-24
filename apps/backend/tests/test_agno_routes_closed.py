"""Agno's own routes are never served.

AgentOS brings routes such as /user_memory_stats, /optimize-memories,
/components and the /workflows/ws WebSocket. They read Agno's tables, which
hold every organization's rows, and trust the caller's user_id, so a member
of one organization could read or rewrite another's memories. Atlas serves
only its own, organization-scoped routes.
"""

from starlette.routing import Mount

from app.main import app


def _routes(routes, prefix=""):
    for route in routes:
        if isinstance(route, Mount):
            yield from _routes(route.routes, prefix + route.path)
        else:
            yield prefix + route.path, route


def test_no_agno_route_is_served():
    served = [
        path
        for path, route in _routes(app.routes)
        if getattr(getattr(route, "endpoint", None), "__module__", "").startswith("agno.")
    ]
    assert served == []


def test_cross_tenant_agno_paths_are_gone():
    paths = {path for path, _ in _routes(app.routes)}
    for path in (
        "/user_memory_stats",
        "/memory_topics",
        "/optimize-memories",
        "/trace_session_stats",
        "/components",
        "/eval-runs",
        "/registry",
        "/config",
        "/workflows/ws",
        "/agents/{agent_id}/runs",
        "/databases/all/migrate",
    ):
        assert path not in paths, path
    # Atlas's own routes are untouched.
    assert "/health" in paths
    assert "/v1/teams/tenant-team/runs" in paths or any(p.startswith("/v1/") for p in paths)


async def test_agno_paths_answer_not_found(client):
    for path in ("/user_memory_stats", "/trace_session_stats", "/config", "/components"):
        response = await client.get(path)
        assert response.status_code in {401, 404}, (path, response.status_code)
