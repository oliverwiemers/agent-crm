#!/usr/bin/env python3
"""Build the schema v3 and v4 fixture databases for `crm migrate` from git history.

The fixtures under tests/fixtures/ are made by the released crm of each schema version, not by
hand-written DDL: `git show <commit>:crm` and `git show <commit>:demo.json` go into a temp tree,
that crm is loaded as a module, and its own `init` and write commands build the file. `db_id`
(uuid4) and every timestamp (`now_utc`) are pinned so a rebuild is logically identical; the
regenerate test (tests/test_crm.py MigrateFixturesTest) compares `logical_dump` of a rebuild with
the committed files. Demo data only.

Usage:
    python3 tests/make_fixtures.py            # rewrite tests/fixtures/*.db
    python3 tests/make_fixtures.py --out DIR  # write into DIR instead (DIR must exist)
"""
from __future__ import annotations

import argparse
import contextlib
from datetime import datetime, timedelta, timezone
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from types import ModuleType, SimpleNamespace
from typing import Any, Dict, List, Sequence, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = REPO_ROOT / "tests" / "fixtures"

# Released crm per schema version: v3 = hash-chained audit (e47e01f), v4 = tiers (b5e6474).
SOURCE_COMMITS: Dict[int, str] = {3: "e47e01f", 4: "b5e6474"}
BASE_TS = datetime(2026, 1, 5, 9, 0, 0, tzinfo=timezone.utc)

# (version, mode) -> (db_id, write commands run after init). Each fixture uses its own db_id.
WRITES_V3: List[List[str]] = [
    ["contact", "add", "--kind", "person", "--name", "Mira Fixture", "--email", "mira@example.com"],
    ["contact", "add", "--kind", "organization", "--name", "Fixture Org"],
    ["note", "add", "--contact", "1", "--channel", "call", "--body", "Fixture call note"],
    ["followup", "add", "--contact", "1", "--summary", "Send fixture deck", "--due", "2026-01-12"],
    ["followup", "add", "--contact", "2", "--summary", "Fixture renewal", "--due", "2026-01-20"],
    ["followup", "close", "1"],
]
WRITES_V4: List[List[str]] = [
    ["tier", "add", "--name", "vip", "--cadence-days", "7"],
    ["tier", "add", "--name", "quarterly", "--cadence-days", "90"],
    *WRITES_V3,
    ["contact", "tier", "1", "--tier", "vip"],
    ["contact", "tier", "2", "--tier", "quarterly"],
    ["contact", "tier", "2", "--clear"],
    ["tier", "set", "--name", "vip", "--cadence-days", "14"],
]
FIXTURES: Dict[Tuple[int, str], Tuple[str, List[List[str]]]] = {
    (3, "demo"): ("3d" * 16, WRITES_V3),
    (3, "real"): ("3e" * 16, WRITES_V3),
    (4, "demo"): ("4d" * 16, WRITES_V4),
    (4, "real"): ("4e" * 16, WRITES_V4),
}


def fixture_name(version: int, mode: str) -> str:
    return f"v{version}-{mode}.db"


def _git_show(commit: str, path: str) -> bytes:
    return subprocess.run(
        ["git", "-C", str(REPO_ROOT), "show", f"{commit}:{path}"],
        check=True, capture_output=True,
    ).stdout


def history_available() -> bool:
    """True when the source commits are reachable (CI checks out with fetch-depth 0; shallow clones are not)."""
    for commit in SOURCE_COMMITS.values():
        proc = subprocess.run(
            ["git", "-C", str(REPO_ROOT), "cat-file", "-e", f"{commit}^{{commit}}"],
            capture_output=True,
        )
        if proc.returncode != 0:
            return False
    return True


def _load_old_crm(tree: Path, version: int) -> ModuleType:
    name = f"_agent_crm_fixture_v{version}_{os.getpid()}"
    loader = importlib.machinery.SourceFileLoader(name, str(tree / "crm"))
    spec = importlib.util.spec_from_loader(name, loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod  # dataclasses resolve annotations through sys.modules
    loader.exec_module(mod)
    return mod


def _run(mod: ModuleType, db_path: Path, argv: Sequence[str]) -> Dict[str, Any]:
    saved = {k: os.environ.get(k) for k in ("AGENT_CRM_DB", "AGENT_CRM_ACTOR", "AGENT_CRM_EXPECT_MODE")}
    os.environ["AGENT_CRM_DB"] = str(db_path)
    os.environ["AGENT_CRM_ACTOR"] = "fixture-agent"
    os.environ.pop("AGENT_CRM_EXPECT_MODE", None)
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            rc = mod.main(list(argv))
    finally:
        for key, val in saved.items():
            if val is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = val
    payload = json.loads(out.getvalue())
    if rc != 0 or payload.get("ok") is not True:
        raise RuntimeError(f"old crm {list(argv)} failed: {payload}")
    return payload


def build_fixture(version: int, mode: str, out_path: Path) -> None:
    db_id, writes = FIXTURES[(version, mode)]
    commit = SOURCE_COMMITS[version]
    with tempfile.TemporaryDirectory(prefix="agent-crm-fixture.") as tmp:
        tree = Path(tmp) / "tree"
        work = Path(tmp) / "work"
        tree.mkdir()
        work.mkdir()
        (tree / "crm").write_bytes(_git_show(commit, "crm"))
        (tree / "demo.json").write_bytes(_git_show(commit, "demo.json"))
        mod = _load_old_crm(tree, version)
        if mod.SCHEMA_VERSION != version:
            raise RuntimeError(f"{commit}:crm is schema v{mod.SCHEMA_VERSION}, expected v{version}")
        clock = [0]

        def fixed_now() -> str:
            clock[0] += 1
            return (BASE_TS + timedelta(minutes=clock[0])).strftime("%Y-%m-%dT%H:%M:%SZ")

        mod.now_utc = fixed_now
        mod.uuid = SimpleNamespace(uuid4=lambda: SimpleNamespace(hex=db_id))
        db_path = work / fixture_name(version, mode)
        _run(mod, db_path, ["init", "--mode", mode])
        for argv in writes:
            _run(mod, db_path, argv)
        status = _run(mod, db_path, ["status"])["data"]
        if (status["kind"], status["schema_version"], status["db_id"]) != ("current", version, db_id):
            raise RuntimeError(f"unexpected fixture status: {status}")
        shutil.copyfile(db_path, out_path)
        os.chmod(out_path, 0o644)


def logical_dump(path: Path) -> Dict[str, Any]:
    """Schema objects with their exact SQL, plus every table's rows with SQLite storage types."""
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    conn.text_factory = bytes
    try:
        objects = conn.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE substr(name,1,7) <> 'sqlite_' ORDER BY type, name"
        ).fetchall()
        tables = [o[1].decode() for o in objects if o[0] == b"table"]
        rows: Dict[str, List[Tuple[Any, ...]]] = {}
        for table in tables:
            cols = [r[1].decode() for r in conn.execute(f"PRAGMA table_info({table})").fetchall()]
            select = ", ".join(f"{c}, typeof({c})" for c in cols)
            rows[table] = conn.execute(f"SELECT {select} FROM {table} ORDER BY rowid").fetchall()
        return {"objects": objects, "rows": rows}
    finally:
        conn.close()


def build_all(out_dir: Path) -> List[Path]:
    written = []
    for version, mode in FIXTURES:
        out_path = out_dir / fixture_name(version, mode)
        if out_path.exists():
            out_path.unlink()
        build_fixture(version, mode, out_path)
        written.append(out_path)
    return written


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=FIXTURES_DIR)
    args = parser.parse_args(argv)
    if not history_available():
        print("FAIL: source commits not in git history (shallow clone?): " + ", ".join(SOURCE_COMMITS.values()), file=sys.stderr)
        return 1
    args.out.mkdir(parents=True, exist_ok=True)
    for path in build_all(args.out):
        print(f"wrote {path} ({path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
