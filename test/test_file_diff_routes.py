"""The ``/api/file-diff/*`` routes, and the owner/OFF rule on ``/api/file-read`` and ``/api/file-diff``.

The owner with their credential-redaction switch OFF gets NO redaction pass on any
of these routes; every other requester keeps the unconditional pass. Jobs run
synchronously here (``_sync_jobs``), so no case depends on a worker thread's timing.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import urlencode

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer, make_mocked_request
from dashboard_owner_helpers import as_owner
from push_guard_helpers import _fixture_git_env

from kiro_crew.dashboard.file_diff import engine, formats
from kiro_crew.dashboard.file_diff import handlers as routes
from kiro_crew.dashboard.handlers import files as files_mod
from kiro_crew.security import redact as bare_redact
from kiro_crew.testing.synthetic_credentials import github_classic
from kiro_crew.testing.wait import FALLBACK_TIMEOUT_SECS

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git not available")

SECRET = github_classic(seed=911)


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(
        ["git", *args],
        cwd=cwd,
        env=_fixture_git_env(),
        capture_output=True,
        check=True,
        timeout=FALLBACK_TIMEOUT_SECS,
    )


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    root = tmp_path / "repo"
    root.mkdir()
    _git(root, "init")
    _git(root, "config", "user.email", "t@example.test")
    _git(root, "config", "user.name", "T")
    return root


def _commit(repo: Path, name: str, data: bytes) -> Path:
    f = repo / name
    f.write_bytes(data)
    _git(repo, "add", name)
    _git(repo, "commit", "-m", "c")
    return f


@pytest.fixture(autouse=True)
def _sync_jobs(_floor_monkeypatch):
    """Each job computes in the request's own call, finished before ``wait``."""

    def submit(req):
        job = engine.Job()
        job.future.set_result(engine.compute(req, job))
        return job

    _floor_monkeypatch.setattr(engine, "submit", submit)
    _floor_monkeypatch.setattr(files_mod, "_sel", lambda: MagicMock())


@pytest.fixture
def owner_off(monkeypatch):
    """The owner with the switch OFF: any redaction call fails the test."""
    monkeypatch.setattr(
        files_mod, "_owner_view_bypasses_credential_pass", AsyncMock(return_value=True)
    )
    boom = MagicMock(side_effect=AssertionError("a redaction pass ran"))
    monkeypatch.setattr(files_mod, "redact", boom)
    monkeypatch.setattr(files_mod, "redact_owner_view_via_context", boom)
    return boom


@pytest.fixture
def redacted_audience(monkeypatch):
    monkeypatch.setattr(
        files_mod, "_owner_view_bypasses_credential_pass", AsyncMock(return_value=False)
    )
    spy = MagicMock(side_effect=bare_redact)
    monkeypatch.setattr(files_mod, "redact", spy)
    return spy


def _req(url: str, /, **query: str):
    req = make_mocked_request("GET", url + "?" + urlencode(query), app=as_owner(web.Application()))
    req["user"] = "local-app"
    req["app"] = ""
    return req


async def _json(handler, url: str, /, **query: str) -> tuple[int, dict]:
    resp = await handler(_req(url, **query))
    return resp.status, json.loads(resp.body)


async def _summary(**query: str) -> tuple[int, dict]:
    return await _json(routes.api_file_diff_summary, "/api/file-diff/summary", **query)


# ── the owner/OFF rule ────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_owner_off_summary_runs_no_redaction(repo, owner_off):
    f = _commit(repo, "c.txt", b"k = x\n")
    f.write_bytes(f"k = {SECRET}\n".encode())
    status, body = await _summary(path=str(f))
    assert status == 200 and body["status"] == "modified"
    assert body["redacted"] is False
    assert SECRET in body["small"]["current"]
    owner_off.assert_not_called()


@pytest.mark.asyncio
async def test_another_audience_is_still_redacted(repo, redacted_audience):
    f = _commit(repo, "c.txt", b"k = x\n")
    f.write_bytes(f"k = {SECRET}\n".encode())
    status, body = await _summary(path=str(f))
    assert status == 200 and body["redacted"] is True
    assert SECRET not in json.dumps(body)
    redacted_audience.assert_called()


@pytest.mark.asyncio
async def test_owner_off_file_read_runs_no_redaction(tmp_path, owner_off):
    from kiro_crew.dashboard.handlers import api_file_read

    f = tmp_path / "secret.txt"
    # Bytes, so Windows text mode adds no carriage return to compare against.
    f.write_bytes(f"token {SECRET}\n".encode())
    resp = await api_file_read(_req("/api/file-read", path=str(f)))
    assert resp.status == 200
    assert resp.text == f"token {SECRET}\n"
    assert "X-Redacted" not in resp.headers
    owner_off.assert_not_called()


@pytest.mark.asyncio
async def test_non_owner_file_read_is_still_redacted(tmp_path, redacted_audience):
    from kiro_crew.dashboard.handlers import api_file_read

    f = tmp_path / "secret.txt"
    f.write_text(f"token {SECRET}\n")
    resp = await api_file_read(_req("/api/file-read", path=str(f)))
    assert SECRET not in resp.text
    assert resp.headers.get("X-Redacted") == "true"


@pytest.mark.asyncio
async def test_owner_off_old_file_diff_runs_no_redaction(repo, owner_off):
    from kiro_crew.dashboard.handlers import api_file_diff

    f = _commit(repo, "c.txt", f"k = {SECRET}\nkeep\n".encode())
    f.write_bytes(f"k = {SECRET}\nchanged\n".encode())
    status, body = await _json(api_file_diff, "/api/file-diff", path=str(f))
    assert body["status"] == "modified"
    assert SECRET in body["original"]
    assert "+changed" in body["diff"]
    owner_off.assert_not_called()


@pytest.mark.asyncio
async def test_old_file_diff_over_the_pair_budget_names_the_paged_diff(repo, owner_off):
    from kiro_crew.dashboard.handlers import api_file_diff

    rows = [f"row {i}" for i in range(1000)]
    f = _commit(repo, "big.txt", ("\n".join(rows) + "\n").encode())
    rows[500] = "row 500 edited"
    f.write_bytes(("\n".join(rows) + "\n").encode())

    status, body = await _json(api_file_diff, "/api/file-diff", path=str(f))

    assert status == 200
    assert (body["status"], body["reason"], body["diff"], body["original"]) == (
        "error",
        "too_large",
        "",
        "",
    )
    assert len(body["diff_id"]) == 64
    _, page = await _json(
        routes.api_file_diff_hunks, "/api/file-diff/hunks", diff_id=body["diff_id"]
    )
    assert page["total"] == 1 and "+row 500 edited" in page["hunks"][0]["patch"]


# ── the routes ────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_hunks_and_lines_pages(repo, owner_off):
    rows = [f"r{i}" for i in range(600)]
    f = _commit(repo, "p.txt", ("\n".join(rows) + "\n").encode())
    rows[100] = "R100"
    rows[500] = "R500"
    f.write_bytes(("\n".join(rows) + "\n").encode())
    _, s = await _summary(path=str(f))
    assert "small" not in s and s["stats"]["hunks"] == 2

    status, page = await _json(
        routes.api_file_diff_hunks,
        "/api/file-diff/hunks",
        diff_id=s["diff_id"],
        start="1",
        count="1",
    )
    assert status == 200 and page["total"] == 2
    assert page["hunks"][0]["index"] == 1 and "+R500" in page["hunks"][0]["patch"]

    status, lines = await _json(
        routes.api_file_diff_lines,
        "/api/file-diff/lines",
        diff_id=s["diff_id"],
        side="old",
        start="104",
        count="3",
    )
    assert status == 200
    assert lines == {"start": 104, "lines": ["r103", "r104", "r105"], "total_lines": 600}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "route,query,code",
    [
        ("hunks", {"count": "201"}, "invalid_page"),
        ("hunks", {"start": "-1"}, "invalid_page"),
        ("lines", {"side": "old", "count": "2001"}, "invalid_page"),
        ("lines", {"side": "both"}, "invalid_side"),
        ("lines", {"side": "new", "start": "0"}, "invalid_page"),
    ],
)
async def test_page_bounds(repo, owner_off, route, query, code):
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")
    _, s = await _summary(path=str(f))
    handler = routes.api_file_diff_hunks if route == "hunks" else routes.api_file_diff_lines
    status, body = await _json(handler, f"/api/file-diff/{route}", diff_id=s["diff_id"], **query)
    assert (status, body["code"]) == (400, code)


@pytest.mark.asyncio
async def test_an_unknown_or_malformed_diff_id(owner_off):
    status, body = await _json(routes.api_file_diff_hunks, "/api/file-diff/hunks", diff_id="0" * 64)
    assert (status, body["code"]) == (404, "diff_expired")
    status, body = await _json(routes.api_file_diff_hunks, "/api/file-diff/hunks", diff_id="../x")
    assert (status, body["code"]) == (400, "invalid_diff_id")


@pytest.mark.asyncio
async def test_an_unredacted_diff_is_not_paged_to_a_request_that_needs_redaction(
    repo, owner_off, monkeypatch
):
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")
    _, s = await _summary(path=str(f))
    monkeypatch.setattr(
        files_mod, "_owner_view_bypasses_credential_pass", AsyncMock(return_value=False)
    )
    status, body = await _json(
        routes.api_file_diff_hunks, "/api/file-diff/hunks", diff_id=s["diff_id"]
    )
    assert (status, body["code"]) == (404, "diff_expired")


@pytest.mark.asyncio
async def test_a_sensitive_path_is_403(repo, owner_off, monkeypatch):
    f = _commit(repo, "a.txt", b"a\n")
    monkeypatch.setattr(files_mod, "is_sensitive_path", lambda p: True)
    status, body = await _summary(path=str(f))
    assert (status, body) == (403, {"error": "Access denied", "code": "access_denied"})


@pytest.mark.asyncio
async def test_a_link_to_a_sensitive_file_is_403(repo, owner_off, monkeypatch):
    target = _commit(repo, "inner.txt", b"a\n")
    link = repo / "outer.txt"
    # A file link needs a real symlink: listed in test/requires-real-symlinks.txt.
    link.symlink_to(target)
    real = files_mod.is_sensitive_path
    monkeypatch.setattr(files_mod, "is_sensitive_path", lambda p: p == str(target) or real(p))
    status, _ = await _summary(path=str(link))
    assert status == 403


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "query,status,code",
    [
        ({"path": "relative.txt"}, 400, "path_required"),
        ({"path": "/x", "base": "tip"}, 400, "invalid_base"),
        ({"path": "/x", "view": "zip"}, 400, "invalid_view"),
    ],
)
async def test_summary_argument_errors(owner_off, query, status, code):
    got, body = await _summary(**query)
    assert (got, body["code"]) == (status, code)


@pytest.mark.asyncio
async def test_an_option_shaped_ref_is_base_missing(repo, owner_off):
    f = _commit(repo, "a.txt", b"a\n")
    status, body = await _summary(path=str(f), base="ref:--output=/tmp/pwn")
    assert (status, body["reason"]) == (200, "base_missing")


@pytest.mark.asyncio
async def test_a_still_running_job_answers_computing(repo, owner_off, monkeypatch):
    f = _commit(repo, "a.txt", b"a\n")
    monkeypatch.setattr(engine, "wait", AsyncMock(return_value=None))
    status, body = await _summary(path=str(f))
    assert (status, body["status"]) == (200, "computing")


@pytest.mark.asyncio
async def test_the_owner_gate_refuses_before_any_work(repo, monkeypatch):
    f = _commit(repo, "a.txt", b"a\n")
    refused = web.json_response({"error": "owner only", "code": "owner_only"}, status=403)
    monkeypatch.setattr(
        files_mod, "require_owner_dashboard_request", AsyncMock(return_value=refused)
    )
    monkeypatch.setattr(engine, "submit", MagicMock(side_effect=AssertionError("computed")))
    for handler, url in (
        (routes.api_file_diff_summary, "/api/file-diff/summary"),
        (routes.api_file_diff_hunks, "/api/file-diff/hunks"),
        (routes.api_file_diff_lines, "/api/file-diff/lines"),
        (routes.api_file_diff_blob, "/api/file-diff/blob"),
    ):
        resp = await handler(_req(url, path=str(f), diff_id="0" * 64))
        assert resp.status == 403


@pytest.mark.asyncio
async def test_a_snapshot_base_without_a_slot_is_refused(repo, owner_off):
    f = _commit(repo, "a.txt", b"a\n")
    status, body = await _summary(path=str(f), base="snapshot")
    assert (status, body["code"]) == (400, "slot_required")


@pytest.mark.asyncio
async def test_a_media_side_is_served_with_range(repo, owner_off, monkeypatch):
    png = b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 4
    f = _commit(repo, "pic.png", png)
    f.write_bytes(png[::-1])
    monkeypatch.setattr(formats, "detect_kind", lambda path, head: "image")
    monkeypatch.setattr(formats, "available_views", lambda kind: ["media"])
    _, s = await _summary(path=str(f))
    assert s["view"] == "media" and s["stats"]["hunks"] == 0

    app = as_owner(web.Application())
    app.router.add_get("/api/file-diff/blob", routes.api_file_diff_blob)
    async with TestClient(TestServer(app, host="127.0.0.1", port=0)) as client:
        full = await client.get(
            "/api/file-diff/blob", params={"diff_id": s["diff_id"], "side": "old"}
        )
        assert full.status == 200
        assert await full.read() == png
        assert full.headers["Content-Type"] == "image/png"
        assert full.headers["X-Content-Type-Options"] == "nosniff"
        part = await client.get(
            "/api/file-diff/blob",
            params={"diff_id": s["diff_id"], "side": "new"},
            headers={"Range": "bytes=0-7"},
        )
        assert part.status == 206
        assert await part.read() == png[::-1][:8]
        text_side = await client.get(
            "/api/file-diff/blob", params={"diff_id": "0" * 64, "side": "new"}
        )
        assert text_side.status == 404
