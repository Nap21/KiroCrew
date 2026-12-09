"""The project-settings hold for a Claude session envelope Crew did not build.

A Claude session's own ``session/new`` carries the hold in its envelope
(``client_claude_session._claude_session_meta``). An auxiliary request -- the
model-entitlement probe of the shared runtime or of a throwaway client -- opens a
session in the same folder with no ``settingSources``, and Claude Code
then loads every setting source, a held file's ``SessionStart`` hook included. This
module gives a request with no ``settingSources`` the ones the folder's hold sets,
or refuses it on an adapter too old to honour them. A request that already names
``settingSources`` is left as it is: its session decided its own hold. A session
whose folder holds nothing gets no change.
"""

from __future__ import annotations

from typing import Any

from kiro_crew.agent_sdk.backends import ACP_BACKENDS_SEED_LOCAL_SETTINGS


class ClaudeAuxSettingsUnroutable(RuntimeError):
    """An auxiliary Claude request would load held project settings on an old adapter."""


def _apply(params: dict[str, Any], agent_version: str | None) -> dict[str, Any]:
    from kiro_crew.acp.client_claude_session import _claude_adapter_honours_setting_sources
    from kiro_crew.agent_sdk.claude_project_settings_gate import carry_held_rules, folder_hold

    hold = folder_hold(params["cwd"])
    if not hold.tiers:
        return params
    if agent_version is not None and not _claude_adapter_honours_setting_sources(agent_version):
        raise ClaudeAuxSettingsUnroutable(
            "the folder's Claude settings are held and this adapter cannot leave them out"
        )
    meta = dict(params.get("_meta") or {})
    claude_code = dict(meta.get("claudeCode") or {})
    options = dict(claude_code.get("options") or {})
    options["settingSources"] = hold.setting_sources()
    if hold.restrictions or hold.switches:
        from kiro_crew.acp.harness.claude import name_settings_delivery

        # The held tier's own restrictions still apply, as in a chat session, and the
        # grown settings name their delivery again: past the argv budget the
        # adapter's own (stdin) delivery stands.
        options["settings"] = carry_held_rules(options.get("settings"), hold)
        name_settings_delivery(options)
    claude_code["options"] = options
    meta["claudeCode"] = claude_code
    return {**params, "_meta": meta}


def aux_claude_settings(
    backend: str, params: dict[str, Any], *, agent_version: str | None = None
) -> dict[str, Any]:
    """*params* with the folder's project-settings hold, when it is a bare Claude request.

    *agent_version* is the adapter's reported version, when the caller has one; below
    the ``settingSources`` floor a held folder's request is refused, and so is one
    whose adapter reported no version (``""``): unknown reads as below the floor.
    ``None`` means the caller has no handshake to read it from. Blocking: it runs
    inside ``project_mcp_holds.hold_session_params``'s thread, so a session on another
    backend never reaches it.
    """
    if backend not in ACP_BACKENDS_SEED_LOCAL_SETTINGS or not params.get("cwd"):
        return params
    options = ((params.get("_meta") or {}).get("claudeCode") or {}).get("options") or {}
    if "settingSources" in options:
        return params
    return _apply(params, agent_version)
