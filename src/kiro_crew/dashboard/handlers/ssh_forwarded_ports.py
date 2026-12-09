"""The machine owner's loopback tunnel-port list, over HTTP.

``POST /api/security/denied-commands/ssh-forwarded-ports`` (``{"port": N}``) lists a
port and ``DELETE /api/security/denied-commands/ssh-forwarded-ports/{port}`` stops
listing it; both answer the denied-commands snapshot, which carries the list as
``ssh_forwarded_ports``. The list is ``security.ssh_forwarded_ports.PORTS_KEY`` in the
keystone ``denied_commands.json``, written through the same endorsing writer as every
Settings > Security change.

A listed port lets an ssh to a loopback address through ``sandbox-escape-ssh-self``,
so only the MACHINE OWNER's own dashboard session writes it: the owner gate first,
then :func:`is_host_owner_dashboard_request`, which refuses an app token, an
``X-Internal-Secret`` caller (an MCP server or a cron) and a Shared Crew teammate, and
a request the instance pane relayed. There is no MCP tool for it. The Settings review
of a hand-edited ``denied_commands.json`` asks the same check
(:func:`may_change_ports`) before it applies an edit that changes the list.
"""

from __future__ import annotations

from aiohttp import web

from kiro_crew.config.loader import ConfigWriteRefused
from kiro_crew.dashboard.handlers.security_audit import _audit

_OP_ADD = "security.ssh_forwarded_ports.add"
_OP_REMOVE = "security.ssh_forwarded_ports.remove"


OWNER_ONLY_ERROR = "only the machine's owner can change this list"


class PortsOwnerOnly(ConfigWriteRefused):
    """A ``denied_commands.json`` write that changes the list, by someone else."""

    def __init__(self) -> None:
        super().__init__(OWNER_ONLY_ERROR)


def may_change_ports(request: web.Request) -> bool:
    """Whether *request*, already past the owner gate, may change the list.

    The machine owner's own dashboard session, not relayed by the instance pane. Any
    error reads as no.
    """
    from kiro_crew.dashboard.handlers.source_providers import is_host_owner_dashboard_request
    from kiro_crew.dashboard.instance_pane_marker import relayed_by_pane

    try:
        return is_host_owner_dashboard_request(request) and not relayed_by_pane(request)
    except Exception:
        return False


def changes_ports(endorsed: dict, edited: dict) -> bool:
    """Whether *edited* changes the list's key against *endorsed* (presence included)."""
    from kiro_crew.security.ssh_forwarded_ports import PORTS_KEY
    from kiro_crew.user_json import strict_json_equal

    if (PORTS_KEY in endorsed) != (PORTS_KEY in edited):
        return True
    return not strict_json_equal(endorsed.get(PORTS_KEY), edited.get(PORTS_KEY))


def owner_only_response(request: web.Request, op: str) -> web.Response:
    """The 403 every writer of the list answers a caller who is not the machine owner."""
    _audit(request, operation=op, outcome="denied", resources="not_host_owner")
    return web.json_response({"error": OWNER_ONLY_ERROR, "code": "owner_only"}, status=403)


async def _host_owner_refusal(request: web.Request, op: str) -> web.Response | None:
    from kiro_crew.dashboard.handlers._shared import require_owner_dashboard_request

    denied = await require_owner_dashboard_request(request, op)
    if denied is not None:
        return denied
    if may_change_ports(request):
        return None
    return owner_only_response(request, op)


async def _change(request: web.Request, op: str, raw: object, add: bool) -> web.Response:
    from kiro_crew.dashboard.handlers.security import _apply_mutation, _snapshot_response
    from kiro_crew.security.ssh_forwarded_ports import PORTS_KEY, parse_port, ports_from_state

    try:
        port = parse_port(raw)
    except ValueError as exc:
        _audit(request, operation=op, outcome="denied", resources="invalid_port")
        return web.json_response({"error": str(exc), "code": "invalid_port"}, status=400)

    def _mutate(denied: dict) -> None:
        current = set(ports_from_state(denied))
        if add:
            current.add(port)
        else:
            current.discard(port)
        denied[PORTS_KEY] = sorted(current)

    err = await _apply_mutation(request, op, _mutate)
    if err is not None:
        return err
    _audit(request, operation=op, outcome="ok", resources=str(port))
    return await _snapshot_response()


async def api_ssh_forwarded_port_add(request: web.Request) -> web.Response:
    """POST /api/security/denied-commands/ssh-forwarded-ports, ``{"port": N}``."""
    refused = await _host_owner_refusal(request, _OP_ADD)
    if refused is not None:
        return refused
    try:
        body = await request.json()
    except Exception:
        _audit(request, operation=_OP_ADD, outcome="denied", resources="invalid_json")
        return web.json_response({"error": "invalid JSON", "code": "invalid_json"}, status=400)
    raw = body.get("port") if isinstance(body, dict) else None
    return await _change(request, _OP_ADD, raw, add=True)


async def api_ssh_forwarded_port_remove(request: web.Request) -> web.Response:
    """DELETE /api/security/denied-commands/ssh-forwarded-ports/{port}."""
    refused = await _host_owner_refusal(request, _OP_REMOVE)
    if refused is not None:
        return refused
    return await _change(request, _OP_REMOVE, request.match_info["port"], add=False)
