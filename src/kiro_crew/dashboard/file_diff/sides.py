"""Stage the two sides of one diff as raw files: the base and the file itself.

A base is ``head`` (the file at git ``HEAD``), ``index`` (its staged copy),
``ref:<rev>`` (the file at a commit) or ``snapshot`` (the newest change a chat's
transcript records). Every side is copied into the diff's private staging
directory, hashed on the way, before anything reads it again, so a file that
changes mid-computation cannot give the two halves of one diff different
contents.

Git runs with the dashboard's hardened argv (``-c diff.textconv=``,
``core.attributesFile=/dev/null``, ``core.fsmonitor=``, ``--no-textconv``) and
``git_command_env()``. A repository whose own config names a program a read
could execute (``repo_exec_driver_reason``) is refused before the first read,
with reason ``unsafe_repo_driver``. The working file is opened only through
the checked no-follow open (``_open_checked_file``).
"""

from __future__ import annotations

import hashlib
import os
import re
import subprocess
import time
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from kiro_crew.dashboard.file_diff import safe_open
from kiro_crew.git_worktree_scope import git_path_output

#: The largest side the engine reads, in bytes: memory and disk protection only.
HARD_CAP_BYTES = 2 * 1024 * 1024 * 1024
_COPY_CHUNK = 1 << 20

#: The prefix every git call carries.
GIT_HARDENED: tuple[str, ...] = (
    "git",
    "-c",
    "diff.textconv=",
    "-c",
    "core.attributesFile=/dev/null",
    "-c",
    "core.fsmonitor=",
)

#: A ``ref:<rev>`` revision: what a branch, tag, commit or ``HEAD~2`` is spelled
#: with. Never a leading ``-``, so it cannot be read as an option.
_REV_RE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_./@{}~^+-]{0,254}")
_OID_RE = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")


class DiffRefusal(Exception):
    """A diff that cannot be computed, with the ``FileDiffReason`` the viewer shows."""

    def __init__(self, reason: str, detail: str = "", *, http_status: int = 200) -> None:
        super().__init__(reason)
        self.reason = reason
        self.detail = detail
        self.http_status = http_status


@dataclass
class Side:
    """One staged side. ``raw`` is None when the side does not exist or is over the cap."""

    exists: bool
    raw: Path | None
    size: int
    sha256: str
    over_cap: bool = False


def _files() -> Any:
    from kiro_crew.dashboard.handlers import files

    return files


def remaining(deadline: float) -> float:
    """Seconds left before *deadline*; refuses with ``timeout`` once none are."""
    left = deadline - time.monotonic()
    if left <= 0:
        raise DiffRefusal("timeout")
    return left


def git_env() -> dict[str, str]:
    """The environment every git call of the engine runs with."""
    return {**_files().git_command_env(), "GIT_ATTR_NOSYSTEM": "1"}


def run_git(
    args: list[str], *, cwd: str, env: Mapping[str, str], deadline: float, **kwargs: Any
) -> subprocess.CompletedProcess[Any]:
    """One hardened git call, bounded by *deadline*: ``timeout`` once it passes."""
    try:
        return _files().platform_compat.run_killing_tree_on_timeout(
            [*GIT_HARDENED, *args],
            cwd=cwd,
            env=dict(env),
            timeout=remaining(deadline),
            **kwargs,
        )
    except subprocess.TimeoutExpired as exc:
        raise DiffRefusal("timeout") from exc
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise DiffRefusal("not_git", "git_unavailable") from exc


def _git_text(
    args: list[str], *, cwd: str, env: Mapping[str, str], deadline: float, path: bool = False
) -> tuple[int, str]:
    """git's exit code and its answer; a *path* answer keeps its own whitespace.

    An object id, type or size is stripped. A path (``--show-toplevel``) loses
    only git's line terminator, since a folder name may begin or end in a space.
    """
    r = run_git(
        args,
        cwd=cwd,
        env=env,
        deadline=deadline,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    out = r.stdout or ""
    return r.returncode, (git_path_output(out) if path else out.strip())


@dataclass(frozen=True)
class Repo:
    """The work tree the file is in, as git discovered it from the file's folder."""

    cwd: str
    rel: str


def _nearest_existing_dir(path: str) -> str:
    """The closest ancestor directory of *path* that exists now.

    A file deleted together with its folder still has a committed side, so git
    is asked from the first folder above it that is still there.
    """
    cwd = os.path.dirname(path)
    while not os.path.isdir(cwd):
        parent = os.path.dirname(cwd)
        if parent == cwd:
            break
        cwd = parent
    return cwd


def repo_of(path: str, *, env: Mapping[str, str], deadline: float) -> Repo:
    """The repository *path* belongs to; refuses with ``not_git`` or ``unsafe_repo_driver``.

    Discovery starts at the nearest folder that exists (:func:`_nearest_existing_dir`);
    the path git reads stays *path* relative to the work tree. git prints its
    toplevel resolved, so the relative path is taken from the resolved folder
    plus the part of *path* below it: a folder reached through a link still
    names the file inside the repository. The tail is not resolved; a link
    there is the open's to refuse.
    """
    cwd = _nearest_existing_dir(path)
    rc, top = _git_text(
        ["rev-parse", "--show-toplevel"], cwd=cwd, env=env, deadline=deadline, path=True
    )
    if rc != 0 or not top:
        raise DiffRefusal("not_git")
    reason = _files().repo_exec_driver_reason(cwd, git="git")
    if reason:
        raise DiffRefusal("unsafe_repo_driver", reason)
    resolved = os.path.join(os.path.realpath(cwd), os.path.relpath(path, cwd))
    # Revision paths take forward slashes only.
    rel = os.path.relpath(resolved, os.path.realpath(top)).replace(os.sep, "/")
    return Repo(cwd=cwd, rel=rel)


def resolve_ref(rev: str, repo: Repo, *, env: Mapping[str, str], deadline: float) -> str:
    """The commit id *rev* names. Refuses an option-shaped or unknown one with ``base_missing``."""
    if not _REV_RE.fullmatch(rev) or ".." in rev:
        raise DiffRefusal("base_missing", "invalid_ref")
    rc, oid = _git_text(
        ["rev-parse", "--verify", "--quiet", "--end-of-options", f"{rev}^{{commit}}"],
        cwd=repo.cwd,
        env=env,
        deadline=deadline,
    )
    if rc != 0 or not _OID_RE.fullmatch(oid):
        raise DiffRefusal("base_missing", "unknown_ref")
    return oid


class _Sink:
    """Copy bytes into *dst* (or nowhere, past the cap) while hashing them."""

    def __init__(self, dst: Path | None) -> None:
        self.hash = hashlib.sha256()
        self.size = 0
        self._fh = safe_open.open_write(dst) if dst is not None else None

    def write(self, data: bytes) -> None:
        self.hash.update(data)
        self.size += len(data)
        if self._fh is not None:
            self._fh.write(data)

    def close(self) -> None:
        if self._fh is not None:
            self._fh.close()


def _copy_fd(src: Any, dst: Path | None, *, deadline: float) -> tuple[int, str]:
    sink = _Sink(dst)
    try:
        while True:
            remaining(deadline)
            data = src.read(_COPY_CHUNK)
            if not data:
                break
            sink.write(data)
    finally:
        sink.close()
    return sink.size, sink.hash.hexdigest()


def stage_working(path: str, dst: Path, *, deadline: float) -> Side:
    """The file on disk, copied to *dst* through the checked no-follow open.

    A missing file is a side that does not exist. A sensitive path refuses with
    HTTP 403; a symlink swapped in after the path was checked, a held or an
    unreadable file refuse with ``unreadable``.
    """
    files = _files()
    checked = files._open_checked_file(path, tool_name="file_diff", log_open_failure=False)
    if isinstance(checked, files._OpenDenied):
        if checked.code == "not_found":
            return Side(exists=False, raw=None, size=0, sha256="")
        if checked.code == "sensitive_path":
            raise DiffRefusal("unreadable", "sensitive_path", http_status=403)
        raise DiffRefusal("unreadable", checked.code)
    with checked.file as fh:
        over = checked.size > HARD_CAP_BYTES
        size, sha = _copy_fd(fh, None if over else dst, deadline=deadline)
    over = over or size > HARD_CAP_BYTES
    return Side(exists=True, raw=None if over else dst, size=size, sha256=sha, over_cap=over)


def stage_git(spec: str, repo: Repo, dst: Path, *, env: Mapping[str, str], deadline: float) -> Side:
    """The blob *spec* (``HEAD:<rel>``, ``:<rel>``, ``<oid>:<rel>``) names, copied to *dst*.

    A spec that names no blob (the file is not in that commit or the index, or a
    repository with no commit yet) is a side that does not exist.
    """
    # ``<rev>:<path>^{blob}`` would read ``^{blob}`` as part of the path, so the
    # object's type is asked for separately.
    rc, oid = _git_text(
        ["rev-parse", "--verify", "--quiet", "--end-of-options", spec],
        cwd=repo.cwd,
        env=env,
        deadline=deadline,
    )
    if rc != 0 or not _OID_RE.fullmatch(oid):
        return Side(exists=False, raw=None, size=0, sha256="")
    rc, obj_type = _git_text(["cat-file", "-t", oid], cwd=repo.cwd, env=env, deadline=deadline)
    if rc != 0 or obj_type != "blob":
        return Side(exists=False, raw=None, size=0, sha256="")
    rc, size_text = _git_text(["cat-file", "-s", oid], cwd=repo.cwd, env=env, deadline=deadline)
    if rc == 0 and size_text.isdigit() and int(size_text) > HARD_CAP_BYTES:
        # Not read at all: the git object id is no SHA-256 of the bytes.
        return Side(exists=True, raw=None, size=int(size_text), sha256="", over_cap=True)
    with safe_open.open_write(dst) as fh:
        r = run_git(
            ["show", "--no-textconv", oid],
            cwd=repo.cwd,
            env=env,
            deadline=deadline,
            stdout=fh,
            stderr=subprocess.DEVNULL,
        )
    if r.returncode != 0:
        raise DiffRefusal("unreadable", "git_show_failed")
    with safe_open.open_read(dst) as fh:
        size, sha = _copy_fd(fh, None, deadline=deadline)
    return Side(exists=True, raw=dst, size=size, sha256=sha)


def stage_text(text: str, dst: Path) -> Side:
    """A side the transcript holds inline."""
    data = text.encode("utf-8", errors="surrogatepass")
    safe_open.write_bytes(dst, data)
    return Side(exists=bool(data), raw=dst, size=len(data), sha256=hashlib.sha256(data).hexdigest())


#: ``session_files.snapshot_sides`` reasons that mean the change has no whole
#: sides to diff; ``snapshot_expired`` is told apart so the viewer can say so.
_SNAPSHOT_BASE_MISSING = frozenset({"not_edited", "still_changing", "no_snapshot"})


def _stage_snapshot_file(value: Path | str | None, dst: Path, *, deadline: float) -> Side:
    """One side ``snapshot_sides`` answered: a stored side on disk, the record's
    whole inline text, or None (absent).

    Inline text is written straight into this diff's staging directory. A stored blob is opened without following a link and must be a regular,
    single-link file, the shape ``blob_store.open_blob`` checked by name; anything
    else, or a blob pruned since, reads as expired.
    """
    if value is None:
        return Side(exists=False, raw=None, size=0, sha256="")
    if isinstance(value, str):
        return stage_text(value, dst)
    try:
        fh = safe_open.open_read(value, single_link=True)
    except OSError as exc:
        raise DiffRefusal("snapshot_expired") from exc
    with fh:
        size, sha = _copy_fd(fh, dst, deadline=deadline)
    return Side(exists=True, raw=dst, size=size, sha256=sha)


def stage_snapshot(
    change: Mapping[str, Any], staging: Path, *, deadline: float
) -> tuple[Side, Side]:
    """``(before, after)`` of one recorded change, through ``session_files.snapshot_sides``.

    *change* locates the change: ``slot_key``, ``path`` and the dashboard
    ``state``. That helper owns how a recorded change maps to its whole sides
    (the record's own pair or the ``blob_store`` copies) and answers
    ``(before, after, reason)``; any reason but ``ok`` refuses the diff.
    """
    from kiro_crew.dashboard import session_files

    before, after, reason = session_files.snapshot_sides(
        str(change.get("slot_key", "")), str(change.get("path", "")), state=change["state"]
    )
    if reason == "snapshot_expired":
        raise DiffRefusal("snapshot_expired")
    if reason != "ok":
        raise DiffRefusal("base_missing", reason if reason in _SNAPSHOT_BASE_MISSING else "")
    old = _stage_snapshot_file(before, staging / "old.raw", deadline=deadline)
    new = _stage_snapshot_file(after, staging / "new.raw", deadline=deadline)
    return old, new
