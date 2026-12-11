#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""The `crowd` fixture's seed step (card LS1; bin/fixtures/local/crowd.toml,
plan internal design notes "Snapshots and instant reset").

bin/local-smoke.py runs it once, when it builds the crowd snapshot, on a
fresh stack with the standard cast already signed in:

  1. adds the provider's crowd to the fake through its control plane
     (POST /__fake/seed: the accounts and their sharing, _local_crowd.py
     fake_seed_body);
  2. signs in the crowd's Optical members headlessly (never a browser) and
     checks each one's whoami, so the snapshot holds their users,
     identity_tokens and calendar_sync rows. Their tokens are thrown away:
     many-accounts.py signs them in again on every run.

SMOKE_TARGET=local only. Usage (as the fixture names it):
  uv run bin/local-crowd-seed.py --provider google
"""
from __future__ import annotations

import argparse
import importlib.util
import os
import sys
from pathlib import Path
from typing import Mapping

import httpx

BIN = Path(__file__).resolve().parent


def _load(name: str, path: Path):
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, str(path))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_smoke_lib = _load("_smoke_lib", BIN / "_smoke_lib.py")
_local_crowd = _load("_local_crowd", BIN / "_local_crowd.py")


def require_local_target(environ: Mapping[str, str] | None = None) -> None:
    env = os.environ if environ is None else environ
    if env.get("SMOKE_TARGET") != _smoke_lib.SMOKE_TARGET_LOCAL or not _smoke_lib.is_local_target(env):
        raise SystemExit("REFUSING TO RUN: local-crowd-seed.py seeds the local e2e stack's fake only; "
                         "bin/local-smoke.py runs it (SMOKE_TARGET=local) when it builds the crowd fixture.")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Seed the crowd fixture (SMOKE_TARGET=local only).")
    p.add_argument("--provider", choices=list(_local_crowd.PROVIDERS), required=True)
    args = p.parse_args(argv)
    require_local_target()
    url = _smoke_lib.req("SCHEDULER_URL").rstrip("/")
    upstream = _smoke_lib.local_upstream_origin()
    crowd = _local_crowd.load_crowd(args.provider)
    body = _local_crowd.fake_seed_body(crowd, args.provider, _local_crowd.load_cast())
    with httpx.Client(timeout=60.0) as http:
        r = http.post(f"{upstream}/__fake/seed", json=body)
        if r.status_code != 200:
            print(f"crowd seed: the fake refused the seed ({r.status_code}): {r.text[:400]}", file=sys.stderr)
            return 1
        for address in crowd.signed_in:
            bearer, _refresh = _local_crowd.headless_mint(url, args.provider, address, client=http)
            who = http.get(f"{url}/v1/whoami", headers={"Authorization": f"Bearer {bearer}"})
            got = (who.json() if who.status_code == 200 else {}).get("email")
            if who.status_code != 200 or str(got).casefold() != address.casefold():
                print(f"crowd seed: {address} signed in as {got!r} ({who.status_code})", file=sys.stderr)
                return 1
        print(f"crowd seed: {len(crowd.everyone)} {args.provider} accounts in the fake, "
              f"{len(crowd.signed_in)} signed in", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
