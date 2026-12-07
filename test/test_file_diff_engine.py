"""The file diff engine (``dashboard/file_diff``): sides, redaction, git, index, cache, jobs.

Every case runs ``engine.compute`` synchronously in the test's own thread against a
throwaway git repository under ``tmp_path``; the cache lives under the per-test
``KIROCREW_HOME`` the conftest floor pins.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import shutil
import subprocess
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from push_guard_helpers import _fixture_git_env

from kiro_crew.dashboard.file_diff import cache, engine, pair_budget, redact_stream, sides
from kiro_crew.dashboard.handlers import files as files_mod
from kiro_crew.security import redact
from kiro_crew.testing.synthetic_credentials import github_classic
from kiro_crew.testing.wait import FALLBACK_TIMEOUT_SECS

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git not available")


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


def _req(path: Path, **kw) -> engine.DiffRequest:
    return engine.DiffRequest(path=str(path), **kw)


def test_a_small_modified_file_carries_both_texts(repo: Path) -> None:
    f = _commit(repo, "a.txt", b"one\ntwo\nthree\n")
    f.write_bytes(b"one\nTWO\nthree\n")

    s = engine.compute(_req(f))

    assert s["status"] == "modified"
    assert s["redacted"] is False
    assert s["stats"] == {"additions": 1, "deletions": 1, "hunks": 1}
    assert s["small"] == {"original": "one\ntwo\nthree\n", "current": "one\nTWO\nthree\n"}
    assert s["old"]["lines"] == 3 and s["new"]["lines"] == 3
    assert cache.entry(s["diff_id"]) is not None


def test_an_unchanged_file_is_clean_with_no_hunks(repo: Path) -> None:
    f = _commit(repo, "a.txt", b"same\n")
    s = engine.compute(_req(f))
    assert s["status"] == "clean"
    assert s["stats"]["hunks"] == 0


def test_an_untracked_file_is_all_added(repo: Path) -> None:
    _commit(repo, "seed.txt", b"x\n")
    f = repo / "new.txt"
    f.write_bytes(b"a\nb\n")
    s = engine.compute(_req(f))
    assert s["status"] == "untracked"
    assert s["old"]["exists"] is False
    assert s["stats"]["additions"] == 2


def test_a_40_mb_file_diffs_whole_with_every_hunk(repo: Path) -> None:
    """No size cap below the 2 GiB hard ceiling: every changed line is a hunk."""
    count, stride = 840_000, 10_000
    lines = [b"line %07d some payload text to make it long enough\n" % i for i in range(count)]
    old = b"".join(lines)
    assert len(old) > 40 * 2**20
    f = _commit(repo, "big.txt", old)
    for i in range(0, count, stride):
        lines[i] = b"line %07d CHANGED\n" % i
    f.write_bytes(b"".join(lines))

    s = engine.compute(_req(f))

    assert s["status"] == "modified", s
    assert s["stats"]["hunks"] == count // stride
    assert s["stats"]["additions"] == s["stats"]["deletions"] == count // stride
    assert "small" not in s
    page = engine.hunks_page(s["diff_id"], 83, 5)
    assert page is not None and page["total"] == 84
    assert [h["index"] for h in page["hunks"]] == [83]
    assert "+line 0830000 CHANGED" in page["hunks"][0]["patch"]
    tail = engine.lines_page(s["diff_id"], "old", count - 1, 10)
    assert tail is not None
    assert tail["lines"] == [
        "line %07d some payload text to make it long enough" % i for i in (count - 2, count - 1)
    ]
    assert tail["total_lines"] == count


def test_hunk_and_line_pages(repo: Path) -> None:
    rows = [f"r{i}" for i in range(1000)]
    f = _commit(repo, "p.txt", ("\n".join(rows) + "\n").encode())
    for i in (10, 300, 600, 900):
        rows[i] = f"R{i}"
    f.write_bytes(("\n".join(rows) + "\n").encode())
    s = engine.compute(_req(f))
    diff_id = s["diff_id"]

    first = engine.hunks_page(diff_id, 0, 2)
    rest = engine.hunks_page(diff_id, 2, 200)
    assert first is not None and rest is not None
    assert first["total"] == rest["total"] == 4
    hunks = first["hunks"] + rest["hunks"]
    assert [h["index"] for h in hunks] == [0, 1, 2, 3]
    assert hunks[1]["header"].startswith("@@ -298,7 +298,7 @@")
    assert hunks[1]["old_start"] == 298 and hunks[1]["old_lines"] == 7
    assert hunks[1]["patch"].split("\n")[0] == hunks[1]["header"]
    assert engine.hunks_page(diff_id, 50, 10) == {"hunks": [], "total": 4}

    # Across an index checkpoint (every 256 lines) and to the end.
    page = engine.lines_page(diff_id, "new", 250, 20)
    assert page is not None
    assert page["lines"] == [f"r{i}" for i in range(249, 269)]
    assert engine.lines_page(diff_id, "new", 999, 50)["lines"] == ["r998", "r999"]
    assert engine.lines_page(diff_id, "new", 2000, 5)["lines"] == []
    assert engine.lines_page(diff_id, "sideways", 1, 5) is None
    assert engine.lines_page("0" * 64, "new", 1, 5) is None


def test_a_repeat_request_is_a_cache_hit(repo: Path, monkeypatch) -> None:
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")
    first = engine.compute(_req(f))
    calls = MagicMock(side_effect=AssertionError("git diff ran again"))
    monkeypatch.setattr(engine, "_git_diff", calls)
    assert engine.compute(_req(f)) == first


def test_past_the_deadline_the_reason_is_timeout(repo: Path, monkeypatch) -> None:
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")
    past = -1.0  # an already-past deadline forces the timeout path, nothing waits
    monkeypatch.setattr(engine, "deadline_secs", lambda size: past)  # flake-ok: past instant
    s = engine.compute(_req(f))
    assert (s["status"], s["reason"]) == ("error", "timeout")
    assert s["diff_id"] == "" or cache.entry(s["diff_id"]) is None


def test_a_redaction_that_runs_out_of_time_is_timeout(repo: Path, monkeypatch) -> None:
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")

    def slow(*_a, **_k):
        raise redact_stream.RedactionTimeout()

    monkeypatch.setattr(redact_stream, "redact_file", slow)
    s = engine.compute(_req(f, redactor=redact))
    assert s["reason"] == "timeout"


def test_a_repo_named_filter_driver_is_refused_before_any_read(repo: Path, monkeypatch) -> None:
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")
    _git(repo, "config", "filter.planted.clean", "cat")
    opened = MagicMock(side_effect=AssertionError("working file opened"))
    monkeypatch.setattr(files_mod, "_open_checked_file", opened)

    s = engine.compute(_req(f))

    assert (s["status"], s["reason"]) == ("error", "unsafe_repo_driver")
    assert s["reason_detail"]


def test_outside_a_repository_is_not_git(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    d = tmp_path / "plain"
    d.mkdir()
    f = d / "a.txt"
    f.write_text("x")
    s = engine.compute(_req(f))
    assert (s["status"], s["reason"]) == ("not_git", "not_git")


@pytest.mark.parametrize(
    "rev", ["--output=/tmp/x", "-p", "a..b", "HEAD:secret", "x y", "", "@{-1}\n"]
)
def test_an_option_shaped_or_odd_ref_is_refused(repo: Path, rev: str) -> None:
    _commit(repo, "a.txt", b"a\n")
    r = sides.Repo(cwd=str(repo), rel="a.txt")
    with pytest.raises(sides.DiffRefusal) as raised:
        env = sides.git_env()
        sides.resolve_ref(rev, r, env=env, deadline=1e18)  # flake-ok: no deadline
    assert raised.value.reason == "base_missing"


def test_a_ref_base_diffs_against_that_commit(repo: Path) -> None:
    f = _commit(repo, "a.txt", b"v1\n")
    _git(repo, "tag", "first")
    f.write_bytes(b"v2\n")
    _git(repo, "commit", "-am", "two")
    f.write_bytes(b"v3\n")

    s = engine.compute(_req(f, base="ref:first"))
    assert s["small"] == {"original": "v1\n", "current": "v3\n"}
    bad = engine.compute(_req(f, base="ref:--output=/tmp/pwn"))
    assert bad["reason"] == "base_missing"
    unknown = engine.compute(_req(f, base="ref:no-such-tag"))
    assert unknown["reason"] == "base_missing"


def test_the_index_base_diffs_against_the_staged_copy(repo: Path) -> None:
    f = _commit(repo, "a.txt", b"v1\n")
    f.write_bytes(b"v2\n")
    _git(repo, "add", "a.txt")
    f.write_bytes(b"v3\n")
    s = engine.compute(_req(f, base="index"))
    assert s["small"] == {"original": "v2\n", "current": "v3\n"}


def test_a_link_swapped_in_after_the_check_is_refused(repo: Path, monkeypatch) -> None:
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")
    denied = files_mod._OpenDenied("symlink_refused", str(f))
    monkeypatch.setattr(files_mod, "_open_checked_file", lambda *a, **k: denied)
    s = engine.compute(_req(f))
    assert (s["reason"], s["reason_detail"]) == ("unreadable", "symlink_refused")


def test_a_real_symlink_is_never_followed_by_the_open(repo: Path) -> None:
    target = _commit(repo, "t.txt", b"t\n")
    link = repo / "l.txt"
    # A file link needs a real symlink: listed in test/requires-real-symlinks.txt.
    link.symlink_to(target)
    # The no-follow open the working side is read through refuses a link it is handed.
    with pytest.raises(OSError):
        files_mod._open_rb_nofollow(str(link))


def test_a_sensitive_path_is_refused_with_403(repo: Path, monkeypatch) -> None:
    f = _commit(repo, "a.txt", b"a\n")
    monkeypatch.setattr(files_mod, "is_sensitive_path", lambda p: True)
    s = engine.compute(_req(f))
    assert (s["reason"], s.get("_http_status")) == ("unreadable", 403)


def test_a_failed_normalize_never_reaches_git(repo: Path, monkeypatch) -> None:
    from kiro_crew.dashboard.file_diff import formats

    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")
    seen: list[Path] = []

    def fail(kind, view, src, dst, *, deadline):
        dst.write_text("partial")
        seen.append(dst)
        return formats.NormalizeResult(ok=False, reason="unsupported")

    monkeypatch.setattr(formats, "normalize_to_file", fail)
    monkeypatch.setattr(engine, "_git_diff", MagicMock(side_effect=AssertionError("diffed")))
    s = engine.compute(_req(f))
    assert s["reason"] == "unsupported"
    assert seen and not seen[0].exists()


def test_the_owner_off_audience_runs_no_redaction(repo: Path, monkeypatch) -> None:
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"token " + github_classic(seed=901).encode() + b"\n")
    spy = MagicMock(side_effect=AssertionError("redaction ran"))
    monkeypatch.setattr(redact_stream, "redact_file", spy)
    s = engine.compute(_req(f, redactor=None))
    spy.assert_not_called()
    assert s["redacted"] is False
    assert github_classic(seed=901) in s["small"]["current"]


def test_a_non_owner_audience_is_redacted_whole_across_a_chunk_boundary(
    repo: Path, monkeypatch
) -> None:
    secret = github_classic(seed=902)
    pad = "a" * 1000 + " "
    f = _commit(repo, "a.txt", (pad + "x\n").encode())
    f.write_bytes((pad + secret + "\n").encode())
    real = redact_stream.redact_file
    # Chunks of 1010 characters put the chunk edge inside the token.
    monkeypatch.setattr(
        redact_stream,
        "redact_file",
        lambda src, dst, redactor, *, deadline: real(  # flake-ok: forwards the deadline
            src, dst, redactor, deadline=deadline, chunk_chars=1010
        ),
    )

    s = engine.compute(_req(f, redactor=redact))

    assert s["redacted"] is True
    served = repr(s) + repr(engine.hunks_page(s["diff_id"], 0, 10))
    for i in range(len(secret) - 8):
        assert secret[i : i + 8] not in served
    assert "[REDACTED" in s["small"]["current"]


def _hex_dump_bytes(diff_id: str) -> bytes:
    """The bytes the added lines of a hex diff spell out, rows joined in order."""
    page = engine.hunks_page(diff_id, 0, 50)
    rows = [
        line[1:].split("  ")[1]
        for h in page["hunks"]
        for line in h["patch"].splitlines()
        if line.startswith("+") and not line.startswith("+++")
    ]
    return bytes.fromhex(" ".join(rows))


def test_a_hex_view_masks_a_plaintext_credential_inside_a_binary_file(repo: Path) -> None:
    # A binary file holding a token: the hex dump spreads it over digits and a
    # split ASCII column, so the credential pass must run on the bytes first.
    secret = github_classic(seed=904)
    head = b"\x00\x01\x02BIN" + bytes(range(7, 40))
    f = _commit(repo, "a.db", head + b"\n")
    f.write_bytes(head + b"Authorization: token " + secret.encode() + b"\n\xff\xfe")

    s = engine.compute(_req(f, redactor=redact, view="hex"))

    assert s["view"] == "hex" and s["redacted"] is True
    shown = _hex_dump_bytes(s["diff_id"])
    for i in range(len(secret) - 8):
        assert secret[i : i + 8].encode() not in shown
    assert b"[REDA" in shown
    assert shown.endswith(b"\n\xff\xfe")  # the bytes around the mask are kept


def test_a_hex_view_refuses_a_utf16_credential_inside_a_binary_file(repo: Path) -> None:
    # A UTF-16LE string reads as characters split by NUL bytes, which the
    # Latin-1 byte pass cannot match: the side is refused instead of dumped.
    secret = github_classic(seed=907)
    head = b"\x00\x01\x02BIN" + bytes(range(7, 40))
    f = _commit(repo, "a.exe", head + b"\n")
    wide = f"Authorization: token {secret}".encode("utf-16-le")
    f.write_bytes(head + wide + b"\n")

    s = engine.compute(_req(f, redactor=redact, view="hex"))

    assert (s["status"], s.get("reason"), s.get("reason_detail")) == (
        "error",
        "unsupported",
        "wide_credential_detected",
    ), s
    owner = engine.compute(_req(f, redactor=None, view="hex"))
    assert owner["redacted"] is False and owner.get("reason") is None
    assert _hex_dump_bytes(owner["diff_id"]).endswith(wide + b"\n")


def test_the_owner_off_hex_view_shows_the_bytes_unchanged(repo: Path) -> None:
    secret = github_classic(seed=905)
    f = _commit(repo, "a.db", b"\x00\x01head\n")
    body = b"\x00\x01head\ntoken " + secret.encode() + b"\n"
    f.write_bytes(body)
    s = engine.compute(_req(f, redactor=None, view="hex"))
    assert s["redacted"] is False
    assert _hex_dump_bytes(s["diff_id"]) == body


_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + bytes(17)


def test_a_redacted_media_diff_refuses_a_text_side_under_a_media_name(repo: Path) -> None:
    # The kind comes from the new side; the old side is text with a credential,
    # which ``/blob`` would serve as it is.
    secret = github_classic(seed=906)
    f = _commit(repo, "notes.png", f'db_password = "{secret}"\n'.encode())
    f.write_bytes(_PNG)

    s = engine.compute(_req(f, redactor=redact))

    assert (s["status"], s["reason"]) == ("error", "unsupported")
    assert s["reason_detail"] == "media_kind_mismatch"
    assert engine.media_side(s["diff_id"], "old") is None


def test_a_redacted_media_diff_refuses_a_side_carrying_a_credential(repo: Path) -> None:
    secret = github_classic(seed=907)
    f = _commit(repo, "a.png", _PNG)
    f.write_bytes(_PNG + b"tEXtComment\x00token " + secret.encode())
    s = engine.compute(_req(f, redactor=redact))
    assert (s["status"], s["reason"]) == ("error", "unsupported")
    assert engine.media_side(s["diff_id"], "new") is None


def _flate_pdf(text: str) -> bytes:
    import zlib

    from pdf_test_helpers import make_pdf

    stream = ("BT /F1 12 Tf 72 700 Td (%s) Tj ET" % text).encode("ascii")
    return make_pdf(zlib.compress(stream), compressed=True)


def test_a_redacted_pdf_media_diff_refuses_a_credential_in_compressed_text(repo: Path) -> None:
    from kiro_crew.pdf_extract import pdfplumber_available

    if not pdfplumber_available():
        pytest.skip("pdfplumber is not installed")
    # The token sits in a Flate stream: no byte scan reads it, the renderer shows it.
    secret = github_classic(seed=908)
    f = _commit(repo, "a.pdf", _flate_pdf("Quarterly notes"))
    f.write_bytes(_flate_pdf("token " + secret))

    s = engine.compute(_req(f, redactor=redact, view="media"))

    assert (s["status"], s["reason"], s["reason_detail"]) == (
        "error",
        "unsupported",
        "media_credential_detected",
    )
    assert engine.media_side(s["diff_id"], "new") is None
    owner = engine.compute(_req(f, redactor=None, view="media"))
    assert owner["view"] == "media" and engine.media_side(owner["diff_id"], "new") is not None


def test_a_clean_pdf_media_diff_is_served_to_a_redacted_audience(repo: Path) -> None:
    from kiro_crew.pdf_extract import pdfplumber_available

    if not pdfplumber_available():
        pytest.skip("pdfplumber is not installed")
    f = _commit(repo, "a.pdf", _flate_pdf("Quarterly notes"))
    f.write_bytes(_flate_pdf("Quarterly notes, revised"))
    s = engine.compute(_req(f, redactor=redact, view="media"))
    assert s["view"] == "media" and s["status"] == "modified"


def test_an_empty_side_does_not_refuse_a_redacted_media_diff(repo: Path) -> None:
    # An empty side is the empty text, so it has no kind to mismatch.
    f = _commit(repo, "logo.png", b"")
    f.write_bytes(_PNG)
    s = engine.compute(_req(f, redactor=redact))
    assert s["view"] == "media" and s["status"] == "modified"


def test_clean_media_is_served_to_a_redacted_audience_and_anything_to_the_owner(repo: Path) -> None:
    f = _commit(repo, "a.png", _PNG)
    f.write_bytes(_PNG + b"\x00more")
    masked = engine.compute(_req(f, redactor=redact))
    assert masked["view"] == "media" and masked["status"] == "modified"
    assert engine.media_side(masked["diff_id"], "new") is not None
    g = _commit(repo, "notes.png", b'db_password = "x"\n')
    g.write_bytes(_PNG)
    owner = engine.compute(_req(g, redactor=None))
    assert owner["view"] == "media" and engine.media_side(owner["diff_id"], "old") is not None


def test_the_stream_redactor_masks_a_token_split_by_any_chunk_edge(tmp_path: Path) -> None:
    secret = github_classic(seed=903)
    text = "head line\n" + "pad " * 50 + secret + " tail\n"
    src, dst = tmp_path / "s", tmp_path / "d"
    src.write_text(text)
    start = text.index(secret)
    for edge in range(start + 1, start + len(secret)):
        # A deadline far ahead on the monotonic clock: the pass never times out here.
        far = 1e18
        opts = {"deadline": far, "chunk_chars": edge}
        redact_stream.redact_file(src, dst, redact, **opts)
        out = dst.read_text()
        assert secret[:12] not in out and secret[-12:] not in out, edge
        assert out == redact(text)


def test_the_redaction_mode_keys_the_cache(repo: Path) -> None:
    f = _commit(repo, "a.txt", b"a\n")
    f.write_bytes(b"b\n")
    raw = engine.compute(_req(f))
    masked = engine.compute(_req(f, redactor=redact))
    assert raw["diff_id"] != masked["diff_id"]
    assert engine.entry_mode(raw["diff_id"]) == engine.REDACTION_NONE
    assert engine.entry_mode(masked["diff_id"]) == engine.REDACTION_CREDENTIALS


def test_a_snapshot_base_with_no_whole_sides_is_base_missing(tmp_path: Path, monkeypatch) -> None:
    from kiro_crew.dashboard import session_files

    calls: list[tuple] = []

    def no_snapshot(slot_key, path, *, state):
        calls.append((slot_key, path, state))
        return None, None, "no_snapshot"

    monkeypatch.setattr(session_files, "snapshot_sides", no_snapshot)
    located = {"slot_key": "slot-1", "path": str(tmp_path / "a.txt"), "state": "STATE"}
    s = engine.compute(_req(tmp_path / "a.txt", base="snapshot", change=located))
    assert (s["reason"], s["reason_detail"]) == ("base_missing", "no_snapshot")
    assert calls == [("slot-1", str(tmp_path / "a.txt"), "STATE")]


def test_a_snapshot_base_reads_the_sides_the_helper_names(tmp_path: Path, monkeypatch) -> None:
    from kiro_crew.dashboard import session_files

    before = tmp_path / "stored-before"
    before.write_text("old body\n")
    after = tmp_path / "stored-after"
    after.write_text("new body\n")
    monkeypatch.setattr(
        session_files, "snapshot_sides", lambda slot_key, path, *, state: (before, after, "ok")
    )
    located = {"slot_key": "s", "path": str(tmp_path / "a.txt"), "state": None}
    s = engine.compute(_req(tmp_path / "a.txt", base="snapshot", change=located))
    assert s["status"] == "modified"
    assert s["small"] == {"original": "old body\n", "current": "new body\n"}

    monkeypatch.setattr(
        session_files,
        "snapshot_sides",
        lambda slot_key, path, *, state: (None, None, "snapshot_expired"),
    )
    located = {"slot_key": "s", "path": str(tmp_path / "b.txt"), "state": None}
    assert engine.compute(_req(tmp_path / "b.txt", base="snapshot", change=located))["reason"] == (
        "snapshot_expired"
    )


def test_a_snapshot_base_diffs_a_whole_inline_pair_given_as_text(
    tmp_path: Path, monkeypatch
) -> None:
    from kiro_crew.dashboard import session_files

    monkeypatch.setattr(
        session_files, "snapshot_sides", lambda slot_key, path, *, state: ("a\n", "b\n", "ok")
    )
    located = {"slot_key": "s", "path": str(tmp_path / "c.txt"), "state": None}
    s = engine.compute(_req(tmp_path / "c.txt", base="snapshot", change=located))
    assert s["status"] == "modified"
    assert s["small"] == {"original": "a\n", "current": "b\n"}


def test_a_side_over_the_hard_cap_is_too_large_unread(repo: Path, monkeypatch) -> None:
    f = _commit(repo, "a.txt", b"0123456789\n")
    f.write_bytes(b"abcdefghij\n")
    monkeypatch.setattr(sides, "HARD_CAP_BYTES", 4)
    s = engine.compute(_req(f))
    assert s["reason"] == "too_large"
    assert s["new"]["size"] == 11 and s["new"]["sha256"]
    assert cache.entry(s["diff_id"]) is None


def test_eviction_drops_the_least_recently_read_first(repo: Path) -> None:
    ids = []
    for i in range(3):
        f = _commit(repo, f"f{i}.txt", b"a\n")
        f.write_bytes(b"b%d\n" % i)
        ids.append(engine.compute(_req(f))["diff_id"])
    import os

    for n, diff_id in enumerate(ids):
        os.utime(cache.root() / diff_id, (1000 + n, 1000 + n))
    one = sum(p.stat().st_size for p in (cache.root() / ids[2]).iterdir())
    cache.evict(keep=ids[2], budget=one * 2)
    assert cache.entry(ids[0]) is None
    assert cache.entry(ids[2]) is not None


def test_the_pair_budget_matches_the_panel() -> None:
    assert pair_budget.within_pair_budget("a\n" * 399, "")
    assert not pair_budget.within_pair_budget("a\n" * 400 + "b", "")
    assert not pair_budget.within_pair_budget("x" * (64 * 1024), "y" * (64 * 1024 + 1))
    # An astral character is two code units, as JavaScript's length counts it.
    assert pair_budget.code_units("\U0001f600") == 2


def test_the_deadline_scales_with_size_and_is_capped() -> None:
    assert engine.deadline_secs(0) == 10.0
    assert engine.deadline_secs(20 * 2**20) == 30.0
    assert engine.deadline_secs(10 * 2**30) == 600.0


def test_identical_requests_share_one_job(monkeypatch) -> None:
    submitted: list[object] = []

    class _Pool:
        def submit(self, fn, *args):
            submitted.append(args)

    monkeypatch.setattr(engine, "_pool", lambda: _Pool())
    monkeypatch.setattr(engine, "_jobs", {})
    req = engine.DiffRequest(path="/x/a.txt", identity="1")
    assert engine.submit(req) is engine.submit(req)
    assert len(submitted) == 1
    other = engine.DiffRequest(path="/x/a.txt", identity="2")
    assert engine.submit(other) is not engine.submit(req)


def test_a_failure_that_ends_between_polls_reaches_the_next_poll(monkeypatch) -> None:
    submitted: list[object] = []

    class _Pool:
        def submit(self, fn, *args):
            submitted.append(args)

    monkeypatch.setattr(engine, "_pool", lambda: _Pool())
    monkeypatch.setattr(engine, "_jobs", {})
    req = engine.DiffRequest(path="/x/a.txt", identity="1")
    failure = {"status": "error", "reason": "timeout"}

    async def go():
        job = engine.submit(req)
        assert await engine.wait(job, 0.01) is None  # the first poll answers computing
        # The job fails before the client's next poll; no clock is read, so the
        # finish time sits inside the finished-job window whatever "now" is.
        job.finished_at = float("inf")
        job.future.set_result(failure)
        polled = engine.submit(req)
        assert polled is job
        assert await engine.wait(polled, 5) == failure
        # Once a poll has carried the failure, the viewer's retry computes again.
        retried = engine.submit(req)
        assert retried is not job
        return len(submitted)

    assert asyncio.run(go()) == 2


def test_a_wait_that_gives_up_leaves_the_job_running() -> None:
    job = engine.Job()

    async def go():
        assert await engine.wait(job, 0.01) is None
        job.future.set_result({"status": "clean"})
        return await engine.wait(job, 5)

    assert asyncio.run(go()) == {"status": "clean"}
    assert isinstance(job.future, concurrent.futures.Future)
