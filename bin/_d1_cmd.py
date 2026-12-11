"""The one `wrangler d1 execute` command builder every bin/ script shares.

Stdlib only, no third-party imports, so the operator CLI (bin/optical-admin.py,
PEP 723 with no dependencies) and the smoke lib (bin/_smoke_lib.py, which
re-exports it and decides the target) build the same command. Run it from
worker/, where wrangler.toml lives.

Remote (a deployed D1): `--remote`, plus `--env E` unless E is None (prod is
the top-level config). Local (the local e2e stack, internal design notes
internal design notes): `--local --persist-to <state> --env <block>`,
where <block> is the wrangler.toml env block the launcher runs, because the
local sqlite file is keyed by that block's D1 binding. Which of the two a
smoke harness may build is decided by _smoke_lib's target guards, not here.
"""
from __future__ import annotations

from pathlib import Path


def d1_execute_cmd(sql: str, *, wrangler_env: str | None, persist_to: Path | None = None) -> list[str]:
    head = ["npx", "wrangler", "d1", "execute", "DB"]
    tail = ["--json", "--command", sql]
    if persist_to is not None:
        if not wrangler_env:
            raise ValueError("a local D1 command needs the env block the local worker runs")
        return head + ["--local", "--persist-to", str(persist_to), "--env", wrangler_env] + tail
    return head + ["--remote"] + (["--env", wrangler_env] if wrangler_env else []) + tail
