"""Dashboard handler for the owner's per-folder project-hooks choice.

``PUT /api/project-hooks/consent``
``{"folder": str, "enabled": bool, "tier"?: str, "prints"?: dict, "fingerprint"?: str,
"chat"?: str}`` records,
for the card's own tier, whether a KAS session in *folder* runs a folder agent's own
``hooks`` and the folder's hook files (``kas``) or a Claude session loads the folder's
own ``.claude`` settings files (``claude``) (``kiro_crew.project_hooks_consent``); with
no ``tier`` it records ``kas`` only, so a dashboard that sends none never says yes to
Claude settings it did not show. Only ``kirocrew project-settings`` records every tier,
through ``set_choice`` directly. A yes on one tier never covers the other's files. A Claude
turn-on also sends ``"prints"``, the digests its row showed, and is refused (409) once
the files differ. A KAS Turn on that sends the row's ``"fingerprint"`` saves nothing
(409) when the folder's hooks changed after the row was drawn. ``"chat"`` names the
row's own chat. ``GET /api/project-hooks/consent?folder=``
reads one folder's current state back, read-only. Both are OWNER-gated, the same
gate the other consent records use: a Slack-allow-listed non-owner authenticates
with ``app == ""`` too, and the owner predicate refuses them. Every change is
SEL-audited, and so is a refused read.

Known limit, as for the other owner switches: the owner gate is an identity check,
not proof that a human clicked.
"""

from __future__ import annotations

import asyncio
import functools
import logging
import os
from pathlib import Path
from typing import TypeGuard

from aiohttp import web

from kiro_crew import project_hooks_consent
from kiro_crew.dashboard.handlers._shared import _owner_denial_response
from kiro_crew.dashboard.handlers.source_providers import is_owner_dashboard_request

logger = logging.getLogger(__name__)

_CODE_OWNER_REQUIRED = "dashboard_owner_required"
_CODE_INVALID_JSON = "invalid_json"
_CODE_INVALID_BODY = "project_hooks_consent_invalid_body"
_CODE_WRITE_FAILED = "project_hooks_consent_write_failed"
_CODE_STORE_FULL = "project_hooks_consent_store_full"
_CODE_RECORD_UNREADABLE = "project_hooks_consent_record_unreadable"
_CODE_HOOKS_CHANGED = "project_hooks_consent_changed"
_CODE_STALE = "project_hooks_consent_stale"

#: The longest folder path accepted, so a request cannot grow the record unbounded.
_MAX_FOLDER_CHARS = 4096


def _audit(*, caller: str, outcome: str, detail: str = "") -> None:
    """Record a change or a refusal in the SEL. Never raises."""
    try:
        from kiro_crew.sel import sel

        sel().log_api_access(
            caller=caller,
            operation=f"project_hooks_consent.{outcome}",
            outcome=outcome,
            source="project-hooks-consent",
            resources=detail[:200],
        )
    except Exception:  # noqa: BLE001 - an audit failure must not break the request
        logger.debug("could not write the project-hooks consent audit event", exc_info=True)


def _folder_param_ok(folder: object) -> TypeGuard[str]:
    """The PUT's own folder check: a non-empty absolute path within the length bound."""
    return (
        isinstance(folder, str)
        and bool(folder)
        and len(folder) <= _MAX_FOLDER_CHARS
        and os.path.isabs(folder)
    )


def _prints_ok(prints: object) -> TypeGuard[dict[str, str]]:
    """A ``prints`` body field: ``{settings file name: digest}``, as the row's meta has it."""
    return (
        isinstance(prints, dict)
        and len(prints) <= len(project_hooks_consent.CLAUDE_SETTINGS_FILES)
        and all(
            k in project_hooks_consent.CLAUDE_SETTINGS_FILES and isinstance(v, str) and len(v) <= 64
            for k, v in prints.items()
        )
    )


#: ``?tier=`` of the read-back: what the card's row is about. ``kas`` (the default) is
#: a KAS folder agent's own hooks; ``claude`` is the folder's own Claude Code settings.
_TIERS = frozenset({"kas", "claude"})


def _claude_settings_load(folder: str, files: frozenset[str] | None = None) -> bool:
    """Whether *folder*'s Claude settings files load: none of its own is held.

    *files* are the names the card's row listed; only those count then, so a
    repository root's row drawn for a sub-folder session (its ``settings.local.json``
    alone) is not turned off by the root's own ``settings.json``, and a file held
    since the yes still reads as off.
    """
    from kiro_crew.agent_sdk.claude_project_settings_gate import folder_hold

    key = project_hooks_consent.folder_key(folder)
    return not any(
        project_hooks_consent.folder_key(f.folder) == key
        and (files is None or Path(f.path).name in files)
        for f in folder_hold(folder).files
    )


def _files_param(raw: str | None) -> frozenset[str] | None:
    """``?files=`` as a set of settings file names; ``None`` when absent. Raises
    ``ValueError`` for a name that is not a Claude settings file."""
    if raw is None:
        return None
    names = frozenset(n for n in raw.split(",") if n)
    if not names or not names <= frozenset(project_hooks_consent.CLAUDE_SETTINGS_FILES):
        raise ValueError("files must name Claude settings files")
    return names


def _folder_state(
    folder: str, tier: str = "kas", files: frozenset[str] | None = None
) -> dict | None:
    """``{"state", "enabled", "blocked", "record_blocked"}`` for one folder, or ``None``
    when it is not a directory.

    ``state`` is the owner's Crew choice (``on``, ``off``, or ``unset``; a record
    that cannot be read is ``off``). ``enabled`` is whether *tier*'s part runs now:
    for ``kas`` a folder agent's own hooks and hook files (kiro-cli's trust included),
    for ``claude`` the folder's own Claude Code settings files (true when none is
    held; with *files*, none of those is held). ``blocked`` (``kas`` only): the folder is turned on but a hook file could
    not be read, so its tool calls are refused (``project_hooks_consent.folder_gate_state``,
    the one read the notice row and the gate's decision share). ``record_blocked``: the
    block is Crew's own record of choices, which no click can save past, so the card
    offers none. Each card reads its own tier, so one tier never shows the other's
    state. Only these values: no other folder, path or record content. Read-only, and any
    failure reads as off.
    """
    if project_hooks_consent.folder_key(folder) is None:
        return None
    try:
        gate = project_hooks_consent.folder_gate_state(folder)
        claude_enabled = _claude_settings_load(folder, files) if tier == "claude" else None
    except Exception:  # noqa: BLE001 - fail closed: an unread state is off
        logger.debug("could not read the project-hooks choice", exc_info=True)
        return {"state": "off", "enabled": False, "blocked": False, "record_blocked": False}
    if gate is None:
        return None
    choice, enabled, blocked = gate.choice, gate.enabled, gate.blocked_path is not None
    if claude_enabled is not None:
        enabled, blocked = claude_enabled, False
    if choice is None:
        state = "unset"
    elif choice == project_hooks_consent.ON:
        state = "on"
    else:  # OFF, or UNREADABLE
        state = "off"
    record_blocked = gate.blocked_path == project_hooks_consent.CONSENT_RECORD
    return {
        "state": state,
        "enabled": bool(enabled),
        "blocked": blocked,
        "record_blocked": record_blocked,
    }


async def api_project_hooks_consent_get(request: web.Request) -> web.Response:
    """GET /api/project-hooks/consent?folder= -- one folder's current choice, read-only.

    Same owner gate and folder check as the PUT, so the notice card can show the
    real state after a reload instead of the state its old transcript row recorded.
    """
    if not is_owner_dashboard_request(request):
        caller = str(request.get("user") or "anonymous")
        await asyncio.to_thread(_audit, caller=caller, outcome="denied", detail="non-owner read")
        return _owner_denial_response(request, "dashboard owner required", _CODE_OWNER_REQUIRED)
    folder = request.query.get("folder")
    tier = request.query.get("tier") or "kas"
    try:
        files = _files_param(request.query.get("files"))
    except ValueError:
        files, tier = None, ""
    if not _folder_param_ok(folder) or tier not in _TIERS:
        return web.json_response(
            {
                "error": "folder must be an absolute path, tier kas or claude, and files "
                "Claude settings file names",
                "code": _CODE_INVALID_BODY,
            },
            status=400,
        )
    found = await asyncio.to_thread(_folder_state, folder, tier, files)
    if found is None:
        return web.json_response(
            {"error": "folder is not an existing directory", "code": _CODE_INVALID_BODY}, status=400
        )
    # Per-folder and owner-only: never stored by a cache another viewer could read.
    return web.json_response(found, headers={"Cache-Control": "no-store"})


async def api_project_hooks_consent_put(request: web.Request) -> web.Response:
    """PUT /api/project-hooks/consent -- record ``on`` or ``off`` for one folder."""
    caller = str(request.get("user") or "anonymous")
    if not is_owner_dashboard_request(request):
        await asyncio.to_thread(_audit, caller=caller, outcome="denied", detail="non-owner caller")
        return _owner_denial_response(request, "dashboard owner required", _CODE_OWNER_REQUIRED)
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "invalid JSON", "code": _CODE_INVALID_JSON}, status=400)
    folder = body.get("folder") if isinstance(body, dict) else None
    enabled = body.get("enabled") if isinstance(body, dict) else None
    tier = body.get("tier", "kas") if isinstance(body, dict) else None
    shown = body.get("prints") if isinstance(body, dict) else None
    fingerprint = body.get("fingerprint") if isinstance(body, dict) else None
    # A Claude Turn on names the digests its row showed; it covers only those bytes.
    needs_prints = tier == "claude" and enabled is True
    if (
        not isinstance(enabled, bool)
        or not _folder_param_ok(folder)
        or not (isinstance(tier, str) and tier in _TIERS)
        or (needs_prints and not _prints_ok(shown))
        or not (fingerprint is None or isinstance(fingerprint, str))
    ):
        return web.json_response(
            {
                "error": "folder must be an absolute path, enabled a boolean, tier kas or "
                "claude, and a Claude turn-on must name the prints its row showed",
                "code": _CODE_INVALID_BODY,
            },
            status=400,
        )
    try:
        key = await asyncio.to_thread(
            functools.partial(
                project_hooks_consent.set_choice,
                folder,
                enabled,
                tier,
                shown=fingerprint,
                shown_claude_prints=shown if needs_prints else None,
            )
        )
    except project_hooks_consent.ChoiceStale as exc:
        return web.json_response({"error": str(exc), "code": _CODE_STALE}, status=409)
    except ValueError:
        return web.json_response(
            {"error": "folder is not an existing directory", "code": _CODE_INVALID_BODY}, status=400
        )
    except project_hooks_consent.StoreFull as exc:
        return web.json_response({"error": str(exc), "code": _CODE_STORE_FULL}, status=409)
    except project_hooks_consent.HooksChanged as exc:
        # The folder's hooks changed after the row was drawn: nothing was saved,
        # and the chat's next turn lists the hooks again.
        _note_click(request, body.get("chat"), folder, enabled, refused=True)
        return web.json_response({"error": str(exc), "code": _CODE_HOOKS_CHANGED}, status=409)
    except project_hooks_consent.StoreUnreadable:
        # The record of choices does not read, so nothing can be saved into it
        # until it is deleted; the row says so and offers no click.
        return web.json_response(
            {
                "error": "the record of project-hook choices cannot be read; delete it to start over",
                "code": _CODE_RECORD_UNREADABLE,
            },
            status=409,
        )
    except OSError as exc:
        logger.error("could not record the project-hooks choice: %s", type(exc).__name__)
        return web.json_response(
            {"error": "could not record the choice", "code": _CODE_WRITE_FAILED}, status=500
        )
    await asyncio.to_thread(
        _audit,
        caller=caller,
        outcome="enabled" if enabled else "disabled",
        detail=f"{tier or 'all'} {key}",
    )
    _note_click(request, body.get("chat"), folder, enabled)
    return web.json_response({"ok": True, "enabled": enabled})


def _note_click(
    request: web.Request, chat: object, folder: str, enabled: bool, *, refused: bool = False
) -> None:
    """Tell the chat whose card was clicked that its card shows the result, or, for
    a refused Turn on (*refused*), that its next turn draws the row again.

    *chat* is the row's own ``project_hooks_chat``. It selects whose "last shown"
    value is set and nothing else: the choice was already recorded above for the
    owner, and this decides no hook. It takes only the owner's own dashboard chat
    (no creator recorded, as a cron, a session tool or a person's shared chat has)
    that already showed this folder's row; anything else is ignored, and that chat's
    next turn shows the new state as a row, which is the fallback.
    """
    if not isinstance(chat, str) or not chat or len(chat) > _MAX_FOLDER_CHARS:
        return
    try:
        from kiro_crew.dashboard.project_hooks_last_shown import note_project_hooks_click

        slot = request.app["state"]._slots.get(chat)
        if slot is None:
            return
        if getattr(slot, "_created_by", "") or getattr(slot, "_saved_created_by", ""):
            return
        note_project_hooks_click(slot, folder, enabled, refused=refused)
    except Exception:  # noqa: BLE001 - a missed note costs one repeated row, never the save
        logger.debug("could not note the project-hooks click on its chat", exc_info=True)
