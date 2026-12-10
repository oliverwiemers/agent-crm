from __future__ import annotations

from datetime import datetime, timezone
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock


REPO_ROOT = Path(__file__).resolve().parent.parent
CRM_BIN = REPO_ROOT / "crm"
DEMO_JSON = REPO_ROOT / "demo.json"
UTC_TS_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")
PERF_CI_SKIP_REASON = (
    "absolute-timing perf test; skipped on shared CI runners, enforced in the local gate"
)
PERF_TIMING_TESTS = (
    "test_r2_append_audit_perf_median_under_1ms",
    "test_r3_verify_10k_entries_perf_under_2s",
    "test_r5_backup_10k_contacts_perf_under_1s",
)


def skip_perf_on_ci(fn):
    """Skip absolute-timing perf tests on shared CI runners when CI is non-empty."""
    return unittest.skipIf(bool(os.environ.get("CI")), PERF_CI_SKIP_REASON)(fn)


DATA_TRIGGER_TABLES = ("contacts", "notes", "followups", "tiers")


class around_data_triggers:
    """Fixture connection for direct edits that bypass the schema v5 data triggers.

    Drops the triggers on contacts/notes/followups/tiers, yields a plain sqlite3 connection inside one
    transaction, then recreates the triggers with their exact SQL and commits, so the file still
    classifies as `current`. Works on every Python (Connection.setconfig needs 3.12+).
    """

    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        self.conn: sqlite3.Connection | None = None
        self.saved: list = []

    def __enter__(self) -> sqlite3.Connection:
        self.conn = sqlite3.connect(self.db_path, isolation_level=None)
        self.conn.execute("BEGIN IMMEDIATE")
        marks = ", ".join("?" for _ in DATA_TRIGGER_TABLES)
        self.saved = self.conn.execute(
            f"SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ({marks})",
            DATA_TRIGGER_TABLES,
        ).fetchall()
        for name, _ in self.saved:
            self.conn.execute(f"DROP TRIGGER {name}")
        return self.conn

    def __exit__(self, exc_type, exc, tb) -> None:
        assert self.conn is not None
        try:
            if exc_type is None:
                for _, sql in self.saved:
                    self.conn.execute(sql)
                self.conn.execute("COMMIT")
            else:
                self.conn.execute("ROLLBACK")
        finally:
            self.conn.close()


def audited_contact_add(crm_mod, conn, name, email, ts, actor="writer") -> dict:
    """Schema v5 fixture write: dense id plus its audit licence, via crm's audited_write (caller owns the transaction)."""
    cid = crm_mod.next_id(conn, "contacts")
    contact = {"id": cid, "kind": "person", "name": name, "email": email, "created_at": ts, "tier": None}
    crm_mod.audited_write(
        conn, actor,
        crm_mod.AuditDraft("contact.add", "contact", cid, contact, ts),
        crm_mod.DataStatement(
            "INSERT INTO contacts (id, kind, name, email, created_at) VALUES (?, ?, ?, ?, ?)",
            (cid, "person", name, email, ts),
        ),
    )
    return contact


def audited_note_add(crm_mod, conn, contact_id, channel, body, ts, actor="writer") -> dict:
    nid = crm_mod.next_id(conn, "notes")
    note = {"id": nid, "contact_id": contact_id, "channel": channel, "body": body, "created_at": ts}
    crm_mod.audited_write(
        conn, actor,
        crm_mod.AuditDraft("note.add", "note", nid, note, ts),
        crm_mod.DataStatement(
            "INSERT INTO notes (id, contact_id, channel, body, created_at) VALUES (?, ?, ?, ?, ?)",
            (nid, contact_id, channel, body, ts),
        ),
    )
    return note


class CrmCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "crm.db")

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def build_env(
        self,
        env_extra: dict | None = None,
        clear_actor: bool = True,
        db_path: str | None = None,
    ) -> dict:
        env = os.environ.copy()
        env["AGENT_CRM_DB"] = db_path or self.db_path
        env.pop("AGENT_CRM_EXPECT_MODE", None)
        if clear_actor:
            env.pop("AGENT_CRM_ACTOR", None)
        if env_extra:
            for key, value in env_extra.items():
                if value is None:
                    env.pop(key, None)
                else:
                    env[key] = value
        return env

    def parse_single_json_stdout(self, raw_stdout: str, stderr: str) -> dict:
        lines = [line for line in raw_stdout.splitlines() if line.strip()]
        self.assertEqual(
            len(lines),
            1,
            f"Expected single JSON object on stdout, got: {raw_stdout!r} (stderr={stderr!r})",
        )
        payload = json.loads(raw_stdout)
        self.assertIsInstance(payload, dict)
        json.dumps(payload, ensure_ascii=False).encode("utf-8")
        return payload

    def run_crm(
        self,
        *args: str,
        env_extra: dict | None = None,
        cwd: str | None = None,
        crm_bin: Path = CRM_BIN,
        clear_actor: bool = True,
        db_path: str | None = None,
    ) -> tuple[int, dict, str]:
        env = self.build_env(env_extra=env_extra, clear_actor=clear_actor, db_path=db_path)
        proc = subprocess.run(
            [sys.executable, str(crm_bin), *args],
            capture_output=True,
            text=True,
            env=env,
            cwd=cwd or str(REPO_ROOT),
        )
        payload = self.parse_single_json_stdout(proc.stdout, proc.stderr)
        return proc.returncode, payload, proc.stdout

    def init_db(self, db_path: str | None = None) -> dict:
        code, payload, _ = self.run_crm("init", db_path=db_path)
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        return payload["data"]

    def assert_utc_timestamp(self, value: object) -> None:
        self.assertIsInstance(value, str)
        self.assertRegex(value, UTC_TS_RE)

    def create_contact(self, name: str = "Test Contact", kind: str = "person", actor: str = "fixture") -> dict:
        code, res, _ = self.run_crm(
            "contact", "add", "--kind", kind, "--name", name, "--actor", actor,
        )
        self.assertEqual(code, 0)
        return res["data"]["contact"]

    def create_followup(
        self, contact_id: int, summary: str, due: str, actor: str = "fixture",
    ) -> dict:
        code, res, _ = self.run_crm(
            "followup", "add",
            "--contact", str(contact_id),
            "--summary", summary,
            "--due", due,
            "--actor", actor,
        )
        self.assertEqual(code, 0)
        return res["data"]["followup"]

    def test_help_prints_plain_text_and_exits_zero(self) -> None:
        for flag in ("--help", "-h"):
            proc = subprocess.run(
                [sys.executable, str(CRM_BIN), flag],
                capture_output=True,
                text=True,
                cwd=str(REPO_ROOT),
            )
            self.assertEqual(proc.returncode, 0)
            self.assertIn("Usage:", proc.stdout)
            with self.assertRaises(json.JSONDecodeError):
                json.loads(proc.stdout)

        for argv, expected in (
            (("contact", "--help"), "contact list"),
            (("note", "--help"), "note add"),
            (("followup", "-h"), "followup due"),
            (("contact", "add", "--help"), "contact add"),
        ):
            proc = subprocess.run(
                [sys.executable, str(CRM_BIN), *argv],
                capture_output=True,
                text=True,
                cwd=str(REPO_ROOT),
            )
            self.assertEqual(proc.returncode, 0, f"argv={argv}")
            self.assertIn(expected, proc.stdout)
            with self.assertRaises(json.JSONDecodeError):
                json.loads(proc.stdout)

    def test_init_idempotency_and_zero_byte_handling(self) -> None:
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        Path(self.db_path).write_bytes(b"")

        code, first, _ = self.run_crm("init")
        self.assertEqual(code, 0)
        self.assertEqual(first["command"], "init")
        self.assertTrue(first["ok"])
        self.assertEqual(
            first["data"],
            {
                "db_path": os.path.abspath(self.db_path),
                "created": True,
                "contacts": len(seed["contacts"]),
                "notes": len(seed["notes"]),
                "followups": len(seed["followups"]),
                "tiers": len(seed["tiers"]),
                "audit_entries": 0,
            },
        )

        self.create_contact(name="Grace Hopper", actor="seed-checker")

        code, second, _ = self.run_crm("init")
        self.assertEqual(code, 0)
        self.assertTrue(second["ok"])
        self.assertFalse(second["data"]["created"])
        self.assertEqual(second["data"]["contacts"], len(seed["contacts"]) + 1)
        self.assertEqual(second["data"]["audit_entries"], 1)

    def test_init_creates_missing_parent_directories_and_relative_env_path(self) -> None:
        rel_db = os.path.join("nested", "dir", "custom.db")
        code, payload, _ = self.run_crm(
            "init",
            env_extra={"AGENT_CRM_DB": rel_db},
            cwd=self.tmpdir.name,
        )
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        expected_path = os.path.realpath(os.path.join(self.tmpdir.name, rel_db))
        self.assertEqual(os.path.realpath(payload["data"]["db_path"]), expected_path)
        self.assertTrue(os.path.exists(expected_path))

    def test_reset_creates_absent_db_and_parent_dirs(self) -> None:
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        nested_db = os.path.join(self.tmpdir.name, "fresh", "crm.db")
        code, payload, _ = self.run_crm(
            "reset",
            "--yes",
            "--actor",
            "bootstrap-agent",
            env_extra={"AGENT_CRM_DB": nested_db},
        )
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["data"]["contacts"], len(seed["contacts"]))
        self.assertEqual(payload["data"]["audit_entries"], 1)
        self.assertEqual(payload["data"]["audit_id"], 1)
        self.assertTrue(os.path.exists(nested_db))

    def test_full_crm_loop_and_audit_trail(self) -> None:
        self.init_db()
        env = {"AGENT_CRM_ACTOR": "outreach-agent"}

        # 1. Add a contact (with surrounding whitespace to verify trimming).
        code, c_res, _ = self.run_crm(
            "contact", "add",
            "--kind", "person",
            "--name", "  Ada Lovelace  ",
            "--email", "  ada@example.com  ",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(c_res["command"], "contact.add")
        contact = c_res["data"]["contact"]
        contact_id = contact["id"]
        self.assertEqual(contact["kind"], "person")
        self.assertEqual(contact["name"], "Ada Lovelace")
        self.assertEqual(contact["email"], "ada@example.com")
        self.assert_utc_timestamp(contact["created_at"])
        self.assertEqual(c_res["data"]["audit_id"], 1)

        # 2. Log notes (explicit channel + default channel).
        code, n_res, _ = self.run_crm(
            "note", "add",
            "--contact", str(contact_id),
            "--channel", "email",
            "--body", "Sent v1 project scope.",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(n_res["command"], "note.add")
        note1 = n_res["data"]["note"]
        self.assertEqual(note1["channel"], "email")
        self.assertEqual(note1["body"], "Sent v1 project scope.")
        self.assert_utc_timestamp(note1["created_at"])
        self.assertEqual(n_res["data"]["audit_id"], 2)

        code, n2_res, _ = self.run_crm(
            "note", "add",
            "--contact", str(contact_id),
            "--body", "Default channel check.",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        note2 = n2_res["data"]["note"]
        self.assertEqual(note2["channel"], "note")
        self.assertEqual(note2["body"], "Default channel check.")
        self.assert_utc_timestamp(note2["created_at"])

        # 3. Add follow-ups: one past-due (date-only) and one far-future.
        code, f_res, _ = self.run_crm(
            "followup", "add",
            "--contact", str(contact_id),
            "--summary", "Review scope reply",
            "--due", "2026-01-15",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(f_res["command"], "followup.add")
        followup = f_res["data"]["followup"]
        followup_id = followup["id"]
        self.assertEqual(followup["due_at"], "2026-01-15T00:00:00Z")
        self.assertEqual(followup["status"], "open")
        self.assert_utc_timestamp(followup["created_at"])
        self.assertIsNone(followup["closed_at"])

        future_followup = self.create_followup(
            contact_id, "Far future check-in", "2099-01-01T00:00:00Z", actor="outreach-agent",
        )

        # 4a. List due follow-ups using default "now" (no --as-of).
        code, due_now, _ = self.run_crm("followup", "due")
        self.assertEqual(code, 0)
        self.assertEqual(due_now["command"], "followup.due")
        self.assert_utc_timestamp(due_now["data"]["as_of"])
        due_now_ids = [item["id"] for item in due_now["data"]["followups"]]
        self.assertIn(followup_id, due_now_ids)
        self.assertNotIn(future_followup["id"], due_now_ids)
        for item in due_now["data"]["followups"]:
            self.assertEqual(item["status"], "open")
            self.assertLessEqual(item["due_at"], due_now["data"]["as_of"])

        # 4b. List due follow-ups with explicit --as-of and inspect contact.
        code, due_res, _ = self.run_crm("followup", "due", "--as-of", "2026-01-15")
        self.assertEqual(code, 0)
        self.assertEqual(due_res["data"]["as_of"], "2026-01-15T23:59:59Z")
        matching = [item for item in due_res["data"]["followups"] if item["id"] == followup_id]
        self.assertEqual(len(matching), 1)
        self.assertEqual(
            matching[0]["contact"],
            {"id": contact_id, "kind": "person", "name": "Ada Lovelace"},
        )

        code, show_res, _ = self.run_crm("contact", "show", str(contact_id))
        self.assertEqual(code, 0)
        self.assertEqual(show_res["command"], "contact.show")
        self.assertEqual(show_res["data"]["contact"], contact)
        self.assertEqual([n["id"] for n in show_res["data"]["notes"]], [note1["id"], note2["id"]])
        self.assertEqual([f["id"] for f in show_res["data"]["followups"]], [followup_id, future_followup["id"]])

        # 5. Close the follow-up with --actor overriding AGENT_CRM_ACTOR.
        code, close_res, _ = self.run_crm(
            "followup", "close", str(followup_id), "--actor", "triage-agent", env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(close_res["command"], "followup.close")
        closed = close_res["data"]["followup"]
        self.assertEqual(closed["status"], "closed")
        self.assert_utc_timestamp(closed["closed_at"])

        # Closed follow-up no longer appears in due list.
        code, due_after, _ = self.run_crm("followup", "due", "--as-of", "2026-01-15")
        self.assertEqual(code, 0)
        self.assertNotIn(followup_id, [item["id"] for item in due_after["data"]["followups"]])

        # Verify audit trail newest first, timestamps, and exact change shapes for every action.
        code, audit_res, _ = self.run_crm("audit")
        self.assertEqual(code, 0)
        entries = audit_res["data"]["entries"]
        self.assertEqual(len(entries), 6)
        self.assertEqual([e["id"] for e in entries], [6, 5, 4, 3, 2, 1])
        for entry in entries:
            self.assert_utc_timestamp(entry["created_at"])

        expected_entries = [
            (
                "triage-agent", "followup.close", "followup", followup_id,
                {"status": {"from": "open", "to": "closed"}, "closed_at": {"from": None, "to": closed["closed_at"]}},
            ),
            ("outreach-agent", "followup.add", "followup", future_followup["id"], future_followup),
            ("outreach-agent", "followup.add", "followup", followup_id, followup),
            ("outreach-agent", "note.add", "note", note2["id"], note2),
            ("outreach-agent", "note.add", "note", note1["id"], note1),
            ("outreach-agent", "contact.add", "contact", contact_id, contact),
        ]
        for entry, (actor, action, entity_type, entity_id, changes) in zip(entries, expected_entries):
            self.assertEqual(entry["actor"], actor)
            self.assertEqual(entry["action"], action)
            self.assertEqual(entry["entity_type"], entity_type)
            self.assertEqual(entry["entity_id"], entity_id)
            self.assertEqual(entry["changes"], changes)

        # Verify --by and --limit filters on audit.
        code, by_res, _ = self.run_crm("audit", "--by", "  triage-agent  ", "--limit", "5")
        self.assertEqual(code, 0)
        self.assertEqual(len(by_res["data"]["entries"]), 1)
        self.assertEqual(by_res["data"]["entries"][0]["id"], entries[0]["id"])

        code, lim_res, _ = self.run_crm("audit", "--limit", "2")
        self.assertEqual(code, 0)
        self.assertEqual([e["id"] for e in lim_res["data"]["entries"]], [6, 5])

    def test_contact_list_filtering_ordering_and_duplicates(self) -> None:
        self.init_db()
        env = {"AGENT_CRM_ACTOR": "tester"}

        # Duplicates allowed, email defaults to null.
        for _ in range(2):
            code, res, _ = self.run_crm(
                "contact", "add", "--kind", "organization", "--name", "100% Real_Corp", env_extra=env,
            )
            self.assertEqual(code, 0)
            self.assertIsNone(res["data"]["contact"]["email"])

        # Case-insensitive substring match treats % and _ as literal characters.
        code, res, _ = self.run_crm("contact", "list", "--name", "100% real_")
        self.assertEqual(code, 0)
        contacts = res["data"]["contacts"]
        self.assertEqual(len(contacts), 2)
        self.assertLess(contacts[0]["id"], contacts[1]["id"])

        # --limit caps results in ascending id order, independent of seed IDs.
        code, all_res, _ = self.run_crm("contact", "list", "--limit", "500")
        self.assertEqual(code, 0)
        all_ids = [c["id"] for c in all_res["data"]["contacts"]]
        self.assertEqual(all_ids, sorted(all_ids))
        self.assertGreaterEqual(len(all_ids), 2)

        code, lim, _ = self.run_crm("contact", "list", "--limit", "2")
        self.assertEqual(code, 0)
        self.assertEqual([c["id"] for c in lim["data"]["contacts"]], all_ids[:2])

    def test_due_ordering_ties_and_as_of_boundaries(self) -> None:
        self.init_db()
        contact = self.create_contact(name="Ordering Fixture", actor="planner")
        cid = contact["id"]

        # Add follow-ups with out-of-order due times and identical due_at ties on a fresh contact.
        specs = [
            ("Later same day", "2026-06-10T23:59:59Z"),
            ("Next second", "2026-06-11T00:00:00Z"),
            ("Tie A", "2026-06-10T12:00:00Z"),
            ("Tie B", "2026-06-10T12:00:00Z"),
            ("Date only midnight", "2026-06-10"),
        ]
        created_ids = {
            summary: self.create_followup(cid, summary, due, actor="planner")["id"]
            for summary, due in specs
        }

        # Date-only --as-of evaluates as 23:59:59Z, including Later same day, excluding Next second.
        code, due_res, _ = self.run_crm("followup", "due", "--as-of", "2026-06-10")
        self.assertEqual(code, 0)
        self.assertEqual(due_res["data"]["as_of"], "2026-06-10T23:59:59Z")
        all_due = due_res["data"]["followups"]
        self.assertEqual(
            [(f["due_at"], f["id"]) for f in all_due],
            sorted((f["due_at"], f["id"]) for f in all_due),
        )

        contact_due_ids = [f["id"] for f in all_due if f["contact_id"] == cid]
        self.assertEqual(
            contact_due_ids,
            [
                created_ids["Date only midnight"],
                created_ids["Tie A"],
                created_ids["Tie B"],
                created_ids["Later same day"],
            ],
        )
        self.assertNotIn(created_ids["Next second"], [f["id"] for f in all_due])

        # Contact show orders this contact's follow-ups by due_at then id ascending.
        code, show_res, _ = self.run_crm("contact", "show", str(cid))
        self.assertEqual(code, 0)
        show_ids = [f["id"] for f in show_res["data"]["followups"]]
        self.assertEqual(
            show_ids,
            [
                created_ids["Date only midnight"],
                created_ids["Tie A"],
                created_ids["Tie B"],
                created_ids["Later same day"],
                created_ids["Next second"],
            ],
        )

    def test_reset_guard_and_wipe_behavior(self) -> None:
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        self.init_db()

        # Missing --yes returns invalid_args (even without actor).
        code, err, _ = self.run_crm("reset")
        self.assertEqual(code, 2)
        self.assertFalse(err["ok"])
        self.assertEqual(err["command"], "reset")
        self.assertEqual(err["error"]["code"], "invalid_args")

        # Abbreviated --y returns invalid_args.
        code, err, _ = self.run_crm("reset", "--y", "--actor", "ops")
        self.assertEqual(code, 2)
        self.assertEqual(err["error"]["code"], "invalid_args")

        # --yes without actor returns missing_actor.
        code, err, _ = self.run_crm("reset", "--yes")
        self.assertEqual(code, 2)
        self.assertEqual(err["command"], "reset")
        self.assertEqual(err["error"]["code"], "missing_actor")

        # Mutate DB before resetting.
        self.create_contact(name="Temporary Contact", actor="temp-agent")

        code, res, _ = self.run_crm("reset", "--yes", "--actor", "triage-agent")
        self.assertEqual(code, 0)
        self.assertTrue(res["ok"])
        self.assertEqual(res["command"], "reset")
        self.assertEqual(
            res["data"],
            {
                "db_path": os.path.abspath(self.db_path),
                "contacts": len(seed["contacts"]),
                "notes": len(seed["notes"]),
                "followups": len(seed["followups"]),
                "tiers": len(seed["tiers"]),
                "audit_entries": 1,
                "audit_id": 1,
            },
        )

        # Prior contacts and audit entries are gone; only the single reset entry remains.
        code, audit_res, _ = self.run_crm("audit")
        self.assertEqual(code, 0)
        entries = audit_res["data"]["entries"]
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["actor"], "triage-agent")
        self.assertEqual(entries[0]["action"], "reset")
        self.assertEqual(entries[0]["entity_type"], "database")
        self.assertIsNone(entries[0]["entity_id"])
        self.assert_utc_timestamp(entries[0]["created_at"])
        self.assertEqual(
            entries[0]["changes"],
            {
                "contacts": len(seed["contacts"]),
                "notes": len(seed["notes"]),
                "followups": len(seed["followups"]),
                "tiers": len(seed["tiers"]),
            },
        )

    def test_error_envelopes_exit_codes_and_precedence(self) -> None:
        # Missing / unknown subcommands -> command: null, invalid_args, exit 2.
        for argv in ((), ("unknown",), ("contact",), ("contact", "delete", "1"), ("--actor", "a", "init")):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 2, f"argv={argv}")
            self.assertFalse(err["ok"])
            self.assertIsNone(err["command"])
            self.assertEqual(err["error"]["code"], "invalid_args")

        # Precedence 1 vs 2: invalid_args beats missing_actor.
        code, err, _ = self.run_crm("contact", "add", "--kind", "person", "--name", "   ")
        self.assertEqual(code, 2)
        self.assertEqual(err["command"], "contact.add")
        self.assertEqual(err["error"]["code"], "invalid_args")

        # Precedence 2 vs 3: missing_actor beats db_error (DB does not exist yet) across write commands.
        for argv, expected_cmd in (
            (("contact", "add", "--kind", "person", "--name", "Ada"), "contact.add"),
            (("note", "add", "--contact", "1", "--body", "hi"), "note.add"),
            (("followup", "add", "--contact", "1", "--summary", "hi", "--due", "2026-12-07"), "followup.add"),
            (("followup", "close", "1"), "followup.close"),
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 2, f"argv={argv}")
            self.assertEqual(err["command"], expected_cmd)
            self.assertEqual(err["error"]["code"], "missing_actor")

            # Explicitly empty --actor returns missing_actor without falling back to AGENT_CRM_ACTOR.
            code, err, _ = self.run_crm(
                *argv, "--actor", "   ",
                env_extra={"AGENT_CRM_ACTOR": "fallback-agent"},
            )
            self.assertEqual(code, 2, f"empty --actor argv={argv}")
            self.assertEqual(err["command"], expected_cmd)
            self.assertEqual(err["error"]["code"], "missing_actor")

        # Precedence 3 vs 5: db_error (absent DB) beats not_found / already_closed (including oversized IDs).
        for missing_id in ("999", "99999999999999999999999", "9" * 5000):
            code, err, _ = self.run_crm("contact", "show", missing_id)
            self.assertEqual(code, 1)
            self.assertEqual(err["command"], "contact.show")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertFalse(os.path.exists(self.db_path))

        code, err, _ = self.run_crm("followup", "close", "1", "--actor", "a")
        self.assertEqual(code, 1)
        self.assertEqual(err["command"], "followup.close")
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertFalse(os.path.exists(self.db_path))

        # Initialize DB for remaining error checks.
        self.init_db()

        # Abbreviated and undocumented flag syntax rejected.
        for argv in (
            ("contact", "list", "--lim", "5"),
            ("contact", "add", "--kind=person", "--name=eq", "--actor=a"),
            ("contact", "show", "--", "1"),
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 2, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "invalid_args")

        # Read commands and init reject --actor, ignore AGENT_CRM_ACTOR.
        for argv in (
            ("init", "--actor", "a"),
            ("status", "--actor", "a"),
            ("contact", "list", "--actor", "a"),
            ("contact", "show", "1", "--actor", "a"),
            ("followup", "due", "--actor", "a"),
            ("audit", "--actor", "a"),
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 2, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "invalid_args")

        code, res, _ = self.run_crm("contact", "list", env_extra={"AGENT_CRM_ACTOR": "   "})
        self.assertEqual(code, 0)
        self.assertTrue(res["ok"])

        # Non-UTF-8 argv bytes and env actor return invalid_args (exit 2) with strict JSON (no lone surrogates).
        bad_utf8 = os.fsdecode(b"\xff")
        for argv, extra in (
            ((bad_utf8,), None),
            (("contact", bad_utf8), None),
            (("init", f"--{bad_utf8}"), None),
            (("init", bad_utf8), None),
            (("contact", "add", "--kind", "person", "--name", bad_utf8, "--actor", "a"), None),
            (("contact", "add", "--kind", "person", "--name", "Ada", "--actor", bad_utf8), None),
            (("contact", "add", "--kind", "person", "--name", "Ada"), {"AGENT_CRM_ACTOR": bad_utf8}),
        ):
            code, err, raw_stdout = self.run_crm(*argv, env_extra=extra)
            self.assertEqual(code, 2, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "invalid_args")
            self.assertNotIn("\\udc", raw_stdout.lower())

        # Invalid IDs across every ID entry point.
        for bad_id in ("", "0", "0" * 5000, "-1", "+1", "1.5", "abc"):
            for argv in (
                ("contact", "show", bad_id),
                ("note", "add", "--contact", bad_id, "--body", "hi", "--actor", "a"),
                ("followup", "add", "--contact", bad_id, "--summary", "hi", "--due", "2026-12-07", "--actor", "a"),
                ("followup", "close", bad_id, "--actor", "a"),
            ):
                code, err, _ = self.run_crm(*argv)
                self.assertEqual(code, 2, f"argv={argv}")
                self.assertEqual(err["error"]["code"], "invalid_args")

        # --limit boundaries (1 and 500 accepted; bad values rejected on both contact list and audit).
        for cmd in (("contact", "list"), ("audit",)):
            for ok_limit in ("1", "500"):
                code, res, _ = self.run_crm(*cmd, "--limit", ok_limit)
                self.assertEqual(code, 0, f"cmd={cmd}, limit={ok_limit}")
                self.assertTrue(res["ok"])
            for bad_limit in ("0", "0" * 5000, "501", "9" * 5000, "-1", "abc", ""):
                code, err, _ = self.run_crm(*cmd, "--limit", bad_limit)
                self.assertEqual(code, 2, f"cmd={cmd}, bad_limit={bad_limit!r}")
                self.assertEqual(err["error"]["code"], "invalid_args")

        # Invalid timestamps on both --as-of and --due.
        for bad_ts in (
            "2026-12-07t12:00:00Z",
            "2026-12-07T12:00:00z",
            "2026-12-07T12:00:00+00:00",
            "2026-12-07T12:00:00.000Z",
            "2026-02-29",
            "2026-13-01",
            "not-a-date",
        ):
            for argv in (
                ("followup", "due", "--as-of", bad_ts),
                ("followup", "add", "--contact", "1", "--summary", "hi", "--due", bad_ts, "--actor", "a"),
            ):
                code, err, _ = self.run_crm(*argv)
                self.assertEqual(code, 2, f"argv={argv}")
                self.assertEqual(err["error"]["code"], "invalid_args")

        # Empty text flags return invalid_args.
        for argv in (
            ("contact", "add", "--kind", "person", "--name", "Ada", "--email", "  ", "--actor", "a"),
            ("contact", "list", "--name", ""),
            ("note", "add", "--contact", "1", "--body", "   ", "--actor", "a"),
            ("followup", "add", "--contact", "1", "--summary", "", "--due", "2026-12-07", "--actor", "a"),
            ("audit", "--by", "   "),
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 2, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "invalid_args")

        # Build self-contained fixture for already_closed without relying on demo.json rows.
        fixture_contact = self.create_contact(name="Close Fixture", actor="setup")
        fixture_followup = self.create_followup(
            fixture_contact["id"], "Close twice test", "2026-12-07", actor="setup",
        )
        code, _, _ = self.run_crm("followup", "close", str(fixture_followup["id"]), "--actor", "setup")
        self.assertEqual(code, 0)

        code, audit_before, _ = self.run_crm("audit", "--limit", "500")
        self.assertEqual(code, 0)
        count_before = len(audit_before["data"]["entries"])

        # not_found (exit 1), including IDs exceeding signed 64-bit SQLite INTEGER and 4300-digit int limit.
        for missing_id in ("9999", "9223372036854775808", "99999999999999999999999", "9" * 5000):
            for argv in (
                ("contact", "show", missing_id),
                ("note", "add", "--contact", missing_id, "--body", "hi", "--actor", "a"),
                ("followup", "add", "--contact", missing_id, "--summary", "hi", "--due", "2026-12-07", "--actor", "a"),
                ("followup", "close", missing_id, "--actor", "a"),
            ):
                code, err, _ = self.run_crm(*argv)
                self.assertEqual(code, 1, f"argv={argv}")
                self.assertEqual(err["error"]["code"], "not_found")

        # already_closed (exit 1) when closing the already-closed fixture follow-up.
        code, err, _ = self.run_crm("followup", "close", str(fixture_followup["id"]), "--actor", "a")
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "already_closed")

        # Precedence 3 vs 5: db_error beats already_closed even when the closed row exists in a damaged DB.
        damaged_closed_db = os.path.join(self.tmpdir.name, "damaged_closed.db")
        shutil.copy2(self.db_path, damaged_closed_db)
        dconn = sqlite3.connect(damaged_closed_db)
        try:
            dconn.execute("DROP TRIGGER audit_entries_no_delete")
            dconn.commit()
        finally:
            dconn.close()
        code, err, _ = self.run_crm(
            "followup", "close", str(fixture_followup["id"]), "--actor", "a",
            db_path=damaged_closed_db,
        )
        self.assertEqual(code, 1)
        self.assertEqual(err["command"], "followup.close")
        self.assertEqual(err["error"]["code"], "db_error")

        # Confirm failed writes created zero additional audit entries.
        code, audit_after, _ = self.run_crm("audit", "--limit", "500")
        self.assertEqual(code, 0)
        self.assertEqual(len(audit_after["data"]["entries"]), count_before)

    def test_non_agent_crm_target_file_is_never_modified(self) -> None:
        # 1. Plain non-SQLite file.
        original_bytes = b"not a sqlite file\n"
        Path(self.db_path).write_bytes(original_bytes)

        for argv in (("init",), ("reset", "--yes", "--actor", "ops"), ("contact", "list")):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertEqual(Path(self.db_path).read_bytes(), original_bytes)

        # 2. Valid SQLite DB missing agent-crm tables (with unrelated table).
        os.unlink(self.db_path)
        conn = sqlite3.connect(self.db_path)
        conn.execute("CREATE TABLE unrelated (x INTEGER)")
        conn.commit()
        conn.close()
        before_bytes = Path(self.db_path).read_bytes()

        for argv in (("init",), ("reset", "--yes", "--actor", "ops"), ("audit",)):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertEqual(Path(self.db_path).read_bytes(), before_bytes)

        # 3. Non-empty valid SQLite DB with zero tables (table created then dropped).
        os.unlink(self.db_path)
        conn = sqlite3.connect(self.db_path)
        conn.execute("CREATE TABLE tmp (x INTEGER)")
        conn.execute("DROP TABLE tmp")
        conn.commit()
        conn.close()
        empty_db_bytes = Path(self.db_path).read_bytes()
        self.assertGreater(len(empty_db_bytes), 0)

        for argv in (("init",), ("reset", "--yes", "--actor", "ops"), ("contact", "list")):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertEqual(Path(self.db_path).read_bytes(), empty_db_bytes)

    def test_missing_or_invalid_demo_json_returns_db_error(self) -> None:
        copy_dir = Path(self.tmpdir.name) / "isolated-repo"
        copy_dir.mkdir()
        copied_crm = copy_dir / "crm"
        shutil.copy2(CRM_BIN, copied_crm)

        # Missing demo.json -> db_error, DB file not created.
        code, err, _ = self.run_crm("init", crm_bin=copied_crm)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertFalse(os.path.exists(self.db_path))

        # Invalid JSON in demo.json -> db_error, DB file not created.
        (copy_dir / "demo.json").write_text("{not valid json", encoding="utf-8")
        code, err, _ = self.run_crm("init", crm_bin=copied_crm)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertFalse(os.path.exists(self.db_path))

        # Schema-violating demo.json (bad FK) -> atomic rollback, no partial DB left behind.
        bad_seed = {
            "contacts": [
                {"id": 1, "kind": "person", "name": "Valid", "email": None, "created_at": "2025-01-01T00:00:00Z"},
            ],
            "notes": [
                {"id": 1, "contact_id": 9999, "channel": "note", "body": "Orphan", "created_at": "2025-01-01T00:00:00Z"},
            ],
            "followups": [],
        }
        (copy_dir / "demo.json").write_text(json.dumps(bad_seed), encoding="utf-8")
        code, err, _ = self.run_crm("init", crm_bin=copied_crm)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertFalse(os.path.exists(self.db_path))

        # Non-UTF-8 bytes in demo.json -> db_error, DB not created (and reset preserves existing DB).
        (copy_dir / "demo.json").write_bytes(b"\xff")
        code, err, _ = self.run_crm("init", crm_bin=copied_crm)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertFalse(os.path.exists(self.db_path))

        self.init_db()
        before_bytes = Path(self.db_path).read_bytes()
        code, err, _ = self.run_crm("reset", "--yes", "--actor", "ops", crm_bin=copied_crm)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertEqual(Path(self.db_path).read_bytes(), before_bytes)

        # Oversized integer ID in demo.json -> OverflowError mapped to db_error, DB preserved.
        overflow_seed = {
            "contacts": [
                {"id": 99999999999999999999, "kind": "person", "name": "Big", "email": None, "created_at": "2025-01-01T00:00:00Z"},
            ],
            "notes": [],
            "followups": [],
        }
        (copy_dir / "demo.json").write_text(json.dumps(overflow_seed), encoding="utf-8")
        code, err, _ = self.run_crm("reset", "--yes", "--actor", "ops", crm_bin=copied_crm)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertEqual(Path(self.db_path).read_bytes(), before_bytes)

        # Corrupted JSON in audit_entries.changes -> audit exits 0 with changes=null and undecodable=true (no traceback).
        crm_mod = self._load_crm_module()
        conn = sqlite3.connect(self.db_path)
        db_id = conn.execute("SELECT db_id FROM crm_meta").fetchone()[0]
        gen = crm_mod.genesis_hash(db_id, "demo")
        bad_changes = "{bad-json"
        c_hash = crm_mod.changes_digest(bad_changes)
        ts = "2025-01-01T00:00:00Z"
        r_hash = crm_mod.audit_hash(
            gen,
            crm_mod.AuditRow(1, "corrupt", "reset", "database", None, c_hash, ts),
        )
        conn.execute(
            "INSERT INTO audit_entries "
            "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
            "VALUES (1, 'corrupt', 'reset', 'database', NULL, ?, ?, ?, ?, ?)",
            (bad_changes, ts, c_hash, gen, r_hash),
        )
        conn.commit()
        conn.close()
        code, res, _ = self.run_crm("audit")
        self.assertEqual(code, 0)
        self.assertEqual(res["command"], "audit")
        self.assertEqual(len(res["data"]["entries"]), 1)
        self.assertIsNone(res["data"]["entries"][0]["changes"])
        self.assertTrue(res["data"]["entries"][0]["undecodable"])

    def test_hot_journal_recovery_on_all_commands(self) -> None:
        base_db = os.path.join(self.tmpdir.name, "hot_base.db")
        init_data = self.init_db(db_path=base_db)
        initial_contacts = init_data["contacts"]

        # Spawn a writer that spills dirty pages in an uncommitted transaction, then SIGKILL it.
        writer_code = (
            "import sqlite3, sys\n"
            "conn = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
            "conn.execute('PRAGMA cache_size = 10')\n"
            "conn.execute('PRAGMA cache_spill = 10')\n"
            "conn.execute('BEGIN IMMEDIATE')\n"
            # Uncommitted and rolled back by recovery: drop the v5 data triggers inside the same transaction.
            "for (name,) in conn.execute(\"SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'contacts'\").fetchall():\n"
            "    conn.execute(f'DROP TRIGGER {name}')\n"
            "for i in range(1, 200):\n"
            "    conn.execute("
            "        'INSERT INTO contacts (kind, name, email, created_at) VALUES (?, ?, ?, ?)',"
            "        ('person', f'Crashed {i} ' + 'x' * 500, None, '2026-01-01T00:00:00Z')"
            "    )\n"
            "print('READY', flush=True)\n"
            "sys.stdin.read()\n"
        )
        with subprocess.Popen(
            [sys.executable, "-c", writer_code, base_db],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        ) as proc:
            assert proc.stdout is not None
            self.assertEqual(proc.stdout.readline().strip(), "READY")
            proc.kill()
            proc.wait()

        base_journal = base_db + "-journal"
        self.assertTrue(os.path.exists(base_journal))
        self.assertGreater(os.path.getsize(base_journal), 0)

        # Confirm the fixture is a genuine hot journal that bricks a read-only connection.
        ro_conn = sqlite3.connect(Path(base_db).as_uri() + "?mode=ro", uri=True, isolation_level=None)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                ro_conn.execute("SELECT COUNT(*) FROM contacts").fetchall()
        finally:
            ro_conn.close()

        commands = [
            ("contact", "list", "--limit", "500"),
            ("audit",),
            ("status",),
            ("init",),
            ("contact", "add", "--kind", "person", "--name", "After Crash", "--actor", "recovery"),
            ("reset", "--yes", "--actor", "recovery"),
        ]
        for idx, argv in enumerate(commands):
            case_db = os.path.join(self.tmpdir.name, f"hot_case_{idx}.db")
            shutil.copy2(base_db, case_db)
            shutil.copy2(base_journal, case_db + "-journal")

            code, payload, _ = self.run_crm(*argv, db_path=case_db)
            self.assertEqual(code, 0, f"argv={argv} payload={payload}")
            self.assertTrue(payload["ok"])
            self.assertFalse(os.path.exists(case_db + "-journal"), f"journal not cleared for {argv}")

            # Crashed uncommitted inserts must be rolled back.
            if argv[0] == "contact" and argv[1] == "list":
                self.assertEqual(len(payload["data"]["contacts"]), initial_contacts)
            elif argv[0] == "status":
                self.assertEqual(payload["data"]["kind"], "current")
                self.assertEqual(payload["data"]["contacts"], initial_contacts)
            elif argv[0] == "init":
                self.assertFalse(payload["data"]["created"])
                self.assertEqual(payload["data"]["contacts"], initial_contacts)

    def test_concurrent_init_creates_once_without_clobbering(self) -> None:
        for attempt in range(3):
            race_db = os.path.join(self.tmpdir.name, f"race_{attempt}.db")
            env = self.build_env(db_path=race_db)
            p1 = subprocess.Popen(
                [sys.executable, str(CRM_BIN), "init"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env,
            )
            p2 = subprocess.Popen(
                [sys.executable, str(CRM_BIN), "init"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env,
            )
            out1, err1 = p1.communicate(timeout=15)
            out2, err2 = p2.communicate(timeout=15)

            self.assertEqual(p1.returncode, 0, f"p1 failed: {out1} {err1}")
            self.assertEqual(p2.returncode, 0, f"p2 failed: {out2} {err2}")
            r1 = self.parse_single_json_stdout(out1, err1)
            r2 = self.parse_single_json_stdout(out2, err2)
            self.assertEqual(sorted([r1["data"]["created"], r2["data"]["created"]]), [False, True])

    def test_write_and_audit_atomicity(self) -> None:
        self.init_db()
        contact = self.create_contact(name="Atomicity Target", actor="setup")
        followup = self.create_followup(contact["id"], "Stay open on rollback", "2026-12-07", actor="setup")

        def table_snapshot() -> tuple[int, int, int, int, str]:
            conn = sqlite3.connect(self.db_path)
            try:
                counts = tuple(
                    conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                    for t in ("contacts", "notes", "followups", "audit_entries")
                )
                status = conn.execute("SELECT status FROM followups WHERE id = ?", (followup["id"],)).fetchone()[0]
                return (*counts, status)
            finally:
                conn.close()

        before = table_snapshot()

        # Force every audit insert to fail inside the transaction.
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "CREATE TRIGGER fail_audit BEFORE INSERT ON audit_entries "
            "BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END"
        )
        conn.commit()
        conn.close()

        write_cmds = [
            ("contact", "add", "--kind", "person", "--name", "Should Rollback", "--actor", "a"),
            ("note", "add", "--contact", str(contact["id"]), "--body", "Should Rollback", "--actor", "a"),
            ("followup", "add", "--contact", str(contact["id"]), "--summary", "Should Rollback", "--due", "2026-12-07", "--actor", "a"),
            ("followup", "close", str(followup["id"]), "--actor", "a"),
            ("reset", "--yes", "--actor", "a"),
        ]
        for argv in write_cmds:
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertEqual(table_snapshot(), before, f"partial write leaked for argv={argv}")

    def test_busy_timeout_returns_db_error(self) -> None:
        self.init_db()
        lock_conn = sqlite3.connect(self.db_path, isolation_level=None)
        try:
            lock_conn.execute("BEGIN IMMEDIATE")
            start = time.monotonic()
            code, err, _ = self.run_crm(
                "contact", "add", "--kind", "person", "--name", "Blocked Write", "--actor", "a",
            )
            elapsed = time.monotonic() - start
        finally:
            try:
                lock_conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            lock_conn.close()

        self.assertEqual(code, 1)
        self.assertEqual(err["command"], "contact.add")
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertGreaterEqual(elapsed, 4.5)

    def _load_crm_module(self):
        name = "_crm_r1_test_mod"
        loader = importlib.machinery.SourceFileLoader(name, str(CRM_BIN))
        spec = importlib.util.spec_from_loader(name, loader)
        assert spec is not None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        loader.exec_module(mod)
        return mod

    def _create_legacy_v1_db(self, db_path: str) -> None:
        conn = sqlite3.connect(db_path)
        conn.executescript(
            """
            CREATE TABLE contacts (
                id INTEGER PRIMARY KEY,
                kind TEXT NOT NULL CHECK (kind IN ('person', 'organization')),
                name TEXT NOT NULL,
                email TEXT,
                created_at TEXT NOT NULL
            );
            CREATE TABLE notes (
                id INTEGER PRIMARY KEY,
                contact_id INTEGER NOT NULL REFERENCES contacts(id),
                channel TEXT NOT NULL CHECK (channel IN ('note', 'call', 'email', 'meeting')),
                body TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE followups (
                id INTEGER PRIMARY KEY,
                contact_id INTEGER NOT NULL REFERENCES contacts(id),
                summary TEXT NOT NULL,
                due_at TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
                created_at TEXT NOT NULL,
                closed_at TEXT,
                CHECK ((status = 'open' AND closed_at IS NULL) OR (status = 'closed' AND closed_at IS NOT NULL))
            );
            CREATE TABLE audit_entries (
                id INTEGER PRIMARY KEY,
                actor TEXT NOT NULL,
                action TEXT NOT NULL CHECK (action IN ('contact.add', 'note.add', 'followup.add', 'followup.close', 'reset')),
                entity_type TEXT NOT NULL CHECK (entity_type IN ('contact', 'note', 'followup', 'database')),
                entity_id INTEGER,
                changes TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            INSERT INTO contacts (id, kind, name, email, created_at)
            VALUES (1, 'person', 'Legacy User', 'legacy@example.com', '2025-01-01T00:00:00Z');
            """
        )
        conn.commit()
        conn.close()

    def _create_v2_db_with_mode(
        self, db_path: str, mode: str, db_id: str = "a" * 32
    ) -> None:
        conn = sqlite3.connect(db_path)
        try:
            conn.executescript(
                f"""
                CREATE TABLE contacts (
                    id INTEGER PRIMARY KEY,
                    kind TEXT NOT NULL CHECK (kind IN ('person', 'organization')),
                    name TEXT NOT NULL,
                    email TEXT,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE notes (
                    id INTEGER PRIMARY KEY,
                    contact_id INTEGER NOT NULL REFERENCES contacts(id),
                    channel TEXT NOT NULL CHECK (channel IN ('note', 'call', 'email', 'meeting')),
                    body TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE followups (
                    id INTEGER PRIMARY KEY,
                    contact_id INTEGER NOT NULL REFERENCES contacts(id),
                    summary TEXT NOT NULL,
                    due_at TEXT NOT NULL,
                    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
                    created_at TEXT NOT NULL,
                    closed_at TEXT,
                    CHECK ((status = 'open' AND closed_at IS NULL) OR (status = 'closed' AND closed_at IS NOT NULL))
                );
                CREATE TABLE audit_entries (
                    id INTEGER PRIMARY KEY,
                    actor TEXT NOT NULL,
                    action TEXT NOT NULL CHECK (action IN ('contact.add', 'note.add', 'followup.add', 'followup.close', 'reset')),
                    entity_type TEXT NOT NULL CHECK (entity_type IN ('contact', 'note', 'followup', 'database')),
                    entity_id INTEGER,
                    changes TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE crm_meta (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    schema_version INTEGER NOT NULL CHECK (typeof(schema_version) = 'integer' AND schema_version >= 1),
                    mode TEXT NOT NULL CHECK (typeof(mode) = 'text' AND mode IN ('demo', 'real')),
                    db_id TEXT NOT NULL CHECK (typeof(db_id) = 'text' AND length(db_id) = 32 AND db_id NOT GLOB '*[^0-9a-f]*'),
                    created_at TEXT NOT NULL CHECK (typeof(created_at) = 'text' AND length(created_at) > 0)
                );
                CREATE TRIGGER crm_meta_no_second_insert
                BEFORE INSERT ON crm_meta
                WHEN (SELECT COUNT(*) FROM crm_meta) >= 1
                BEGIN
                    SELECT RAISE(ABORT, 'crm_meta already initialized');
                END;
                CREATE TRIGGER crm_meta_immutable
                BEFORE UPDATE ON crm_meta
                WHEN NEW.id IS NOT OLD.id
                    OR NEW.mode IS NOT OLD.mode
                    OR NEW.db_id IS NOT OLD.db_id
                    OR NEW.created_at IS NOT OLD.created_at
                BEGIN
                    SELECT RAISE(ABORT, 'crm_meta mode, db_id, id, and created_at are immutable');
                END;
                CREATE TRIGGER crm_meta_no_delete
                BEFORE DELETE ON crm_meta
                BEGIN
                    SELECT RAISE(ABORT, 'crm_meta cannot be deleted');
                END;
                INSERT INTO crm_meta (id, schema_version, mode, db_id, created_at)
                VALUES (1, 2, '{mode}', '{db_id}', '2026-01-01T00:00:00Z');
                INSERT INTO contacts (id, kind, name, email, created_at)
                VALUES (1, 'person', 'V2 Person', 'v2@example.com', '2026-01-01T00:00:00Z');
                """
            )
            conn.commit()
        finally:
            conn.close()

    def _create_v3_db_with_mode(
        self, db_path: str, mode: str, db_id: str = "a" * 32
    ) -> None:
        crm_mod = self._load_crm_module()
        conn = crm_mod.connect_sqlite(db_path)
        try:
            conn.execute("BEGIN IMMEDIATE")
            # The fixture row loads like seed rows: before the schema v5 data triggers exist.
            crm_mod.create_schema(conn, mode, db_id, seed={
                "contacts": [{
                    "id": 1, "kind": "person", "name": "Real Person", "email": "real@example.com",
                    "created_at": "2026-01-01T00:00:00Z",
                }],
                "notes": [], "followups": [], "tiers": [],
            })
            conn.execute("COMMIT")
        finally:
            conn.close()

    def test_status_all_kinds_and_uri_encoding(self) -> None:
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))

        # Absent file: status answers without creating a file.
        code, res, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertTrue(res["ok"])
        self.assertEqual(res["command"], "status")
        self.assertIsNone(res["mode"])
        self.assertEqual(res["data"]["kind"], "absent")
        self.assertIsNone(res["data"]["mode"])
        self.assertIsNone(res["data"]["schema_version"])
        self.assertIsNone(res["data"]["db_id"])
        self.assertIsNone(res["data"]["head_hash"])
        self.assertIsNone(res["data"]["contacts"])
        self.assertIsNone(res["data"]["notes"])
        self.assertIsNone(res["data"]["followups"])
        self.assertIsNone(res["data"]["audit_entries"])
        self.assertIsNone(res["data"]["expect_mode_ok"])
        self.assertIsNone(res["data"]["path_ok"])
        self.assertFalse(os.path.exists(self.db_path))

        # Absent file with AGENT_CRM_EXPECT_MODE=demo still returns expect_mode_ok=null (not false).
        for expect_val in ("demo", "real", "bogus", ""):
            code, res, _ = self.run_crm("status", env_extra={"AGENT_CRM_EXPECT_MODE": expect_val})
            self.assertEqual(code, 0, f"absent expect={expect_val!r}")
            self.assertEqual(res["data"]["kind"], "absent")
            self.assertIsNone(res["data"]["expect_mode_ok"], f"absent expect={expect_val!r}")

        # Zero-byte file counts as absent and remains 0 bytes.
        Path(self.db_path).write_bytes(b"")
        code, res, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["kind"], "absent")
        self.assertIsNone(res["data"]["expect_mode_ok"])
        self.assertEqual(Path(self.db_path).stat().st_size, 0)

        # Current demo DB.
        crm_mod = self._load_crm_module()
        self.init_db()
        code, res, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(res["mode"], "demo")
        self.assertEqual(res["data"]["kind"], "current")
        self.assertEqual(res["data"]["mode"], "demo")
        self.assertEqual(res["data"]["schema_version"], 5)
        self.assertIsInstance(res["data"]["db_id"], str)
        self.assertRegex(res["data"]["db_id"], r"^[0-9a-f]{32}$")
        self.assertEqual(res["data"]["head_hash"], crm_mod.genesis_hash(res["data"]["db_id"], "demo"))
        self.assertEqual(res["data"]["contacts"], len(seed["contacts"]))
        self.assertEqual(res["data"]["notes"], len(seed["notes"]))
        self.assertEqual(res["data"]["followups"], len(seed["followups"]))
        self.assertEqual(res["data"]["audit_entries"], 0)
        self.assertTrue(res["data"]["expect_mode_ok"])
        self.assertTrue(res["data"]["path_ok"])

        # status is exempt from AGENT_CRM_EXPECT_MODE refusal and reports expect_mode_ok.
        # Empty AGENT_CRM_EXPECT_MODE counts as unset.
        for expect_val, expected_ok in (("demo", True), ("", True), ("real", False), ("bogus", False)):
            code, res, _ = self.run_crm("status", env_extra={"AGENT_CRM_EXPECT_MODE": expect_val})
            self.assertEqual(code, 0, f"expect={expect_val!r}")
            self.assertEqual(res["data"]["expect_mode_ok"], expected_ok, f"expect={expect_val!r}")

        # Leading '//' path works in status URI.
        double_slash_path = "/" + self.db_path
        self.assertTrue(double_slash_path.startswith("//"))
        code, res, _ = self.run_crm("status", db_path=double_slash_path)
        self.assertEqual(code, 0, f"double-slash status failed: {res}")
        self.assertEqual(res["data"]["kind"], "current")
        self.assertEqual(res["data"]["mode"], "demo")

        # WAL-mode DB answers with kind='current' via mode=rw fallback when mode=ro fails.
        wal_db = os.path.join(self.tmpdir.name, "wal_mode.db")
        self.init_db(db_path=wal_db)
        wconn = sqlite3.connect(wal_db)
        wconn.execute("PRAGMA journal_mode=WAL")
        wconn.commit()
        wconn.close()
        code, res, _ = self.run_crm("status", db_path=wal_db)
        self.assertEqual(code, 0, f"WAL status failed: {res}")
        self.assertEqual(res["data"]["kind"], "current")
        self.assertEqual(res["data"]["mode"], "demo")
        self.assertEqual(res["data"]["contacts"], len(seed["contacts"]))

        # Directory, path under a regular file, and unreadable file stay db_error.
        code, err, _ = self.run_crm("status", db_path=self.tmpdir.name)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")

        code, err, _ = self.run_crm("status", db_path=os.path.join(self.db_path, "child.db"))
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")

        unreadable_db = os.path.join(self.tmpdir.name, "unreadable.db")
        self.init_db(db_path=unreadable_db)
        os.chmod(unreadable_db, 0o000)
        try:
            if os.geteuid() != 0:
                code, err, _ = self.run_crm("status", db_path=unreadable_db)
                self.assertEqual(code, 1)
                self.assertEqual(err["error"]["code"], "db_error")
        finally:
            os.chmod(unreadable_db, 0o600)

        # Percent-encoded URI: path with '#', '?', '%', and spaces works read-only.
        tricky_dir = Path(self.tmpdir.name) / "dir #1 ? %20 space"
        tricky_dir.mkdir()
        tricky_db = str(tricky_dir / "crm#2?v%3.db")
        self.init_db(db_path=tricky_db)
        before_bytes = Path(tricky_db).read_bytes()
        code, res, _ = self.run_crm("status", db_path=tricky_db)
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["kind"], "current")
        self.assertEqual(res["data"]["mode"], "demo")
        self.assertEqual(Path(tricky_db).read_bytes(), before_bytes)

        # Foreign non-SQLite file reports kind='foreign' with null fields, bytes untouched.
        foreign_db = os.path.join(self.tmpdir.name, "foreign.db")
        foreign_bytes = b"not a sqlite file\n"
        Path(foreign_db).write_bytes(foreign_bytes)
        code, res, _ = self.run_crm("status", db_path=foreign_db)
        self.assertEqual(code, 0)
        self.assertIsNone(res["mode"])
        self.assertEqual(res["data"]["kind"], "foreign")
        self.assertIsNone(res["data"]["mode"])
        self.assertIsNone(res["data"]["schema_version"])
        self.assertIsNone(res["data"]["db_id"])
        self.assertIsNone(res["data"]["head_hash"])
        self.assertIsNone(res["data"]["contacts"])
        self.assertIsNone(res["data"]["expect_mode_ok"])
        self.assertIsNone(res["data"]["path_ok"])
        self.assertEqual(Path(foreign_db).read_bytes(), foreign_bytes)

    def test_legacy_v1_refused_then_rebuilt_by_reset(self) -> None:
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        self._create_legacy_v1_db(self.db_path)
        before_bytes = Path(self.db_path).read_bytes()

        # Non-reset commands refuse legacy_v1 with db_error and reset hint; bytes unchanged.
        for argv in (
            ("contact", "list"),
            ("contact", "add", "--kind", "person", "--name", "Ada", "--actor", "a"),
            ("init",),
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertIn("reset --yes", err["error"]["message"])
            self.assertEqual(Path(self.db_path).read_bytes(), before_bytes)

        # status reports legacy_v1 read-only without modifying bytes; metadata/expect_mode_ok are null, counts populated.
        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(st["data"]["kind"], "legacy_v1")
        self.assertIsNone(st["data"]["mode"])
        self.assertIsNone(st["data"]["schema_version"])
        self.assertIsNone(st["data"]["db_id"])
        self.assertIsNone(st["data"]["head_hash"])
        self.assertIsNone(st["data"]["expect_mode_ok"])
        self.assertEqual(st["data"]["contacts"], 1)
        self.assertEqual(st["data"]["notes"], 0)
        self.assertEqual(st["data"]["followups"], 0)
        self.assertEqual(st["data"]["audit_entries"], 0)
        self.assertEqual(Path(self.db_path).read_bytes(), before_bytes)

        # reset respects AGENT_CRM_EXPECT_MODE on legacy rebuild.
        code, err, _ = self.run_crm(
            "reset", "--yes", "--actor", "ops",
            env_extra={"AGENT_CRM_EXPECT_MODE": "real"},
        )
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(Path(self.db_path).read_bytes(), before_bytes)

        # reset --yes rebuilds to v2 demo with demo counts and 1 audit entry.
        code, res, _ = self.run_crm("reset", "--yes", "--actor", "ops")
        self.assertEqual(code, 0)
        self.assertEqual(res["mode"], "demo")
        self.assertEqual(res["data"]["contacts"], len(seed["contacts"]))
        self.assertEqual(res["data"]["notes"], len(seed["notes"]))
        self.assertEqual(res["data"]["followups"], len(seed["followups"]))
        self.assertEqual(res["data"]["audit_entries"], 1)
        self.assertEqual(res["data"]["audit_id"], 1)

        code, st_after, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(st_after["data"]["kind"], "current")
        self.assertEqual(st_after["data"]["mode"], "demo")
        self.assertEqual(st_after["data"]["schema_version"], 5)
        self.assertTrue(st_after["data"]["db_id"])
        self.assertRegex(st_after["data"]["head_hash"], r"^[0-9a-f]{64}$")

    def test_real_mode_reset_refused_and_plain_init_keeps_mode(self) -> None:
        real_id = "0123456789abcdef0123456789abcdef"
        self._create_v3_db_with_mode(self.db_path, "real", db_id=real_id)
        before_bytes = Path(self.db_path).read_bytes()

        # reset refuses real DB with bytes unchanged.
        code, err, _ = self.run_crm("reset", "--yes", "--actor", "ops")
        self.assertEqual(code, 1)
        self.assertEqual(err["command"], "reset")
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(Path(self.db_path).read_bytes(), before_bytes)

        # Plain init keeps existing real mode.
        code, res, _ = self.run_crm("init")
        self.assertEqual(code, 0)
        self.assertEqual(res["mode"], "real")
        self.assertFalse(res["data"]["created"])
        self.assertEqual(res["data"]["contacts"], 1)

        # Reads report top-level mode='real'.
        code, res_list, _ = self.run_crm("contact", "list")
        self.assertEqual(code, 0)
        self.assertEqual(res_list["mode"], "real")
        self.assertEqual(len(res_list["data"]["contacts"]), 1)

        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(st["mode"], "real")
        self.assertEqual(st["data"]["kind"], "current")
        self.assertEqual(st["data"]["mode"], "real")
        self.assertEqual(st["data"]["db_id"], real_id)
        self.assertTrue(st["data"]["path_ok"])

    def test_crm_meta_triggers_block_second_row_update_delete(self) -> None:
        self.init_db()
        conn = sqlite3.connect(self.db_path)
        try:
            orig_row = conn.execute(
                "SELECT id, schema_version, mode, db_id, created_at, genesis_hash FROM crm_meta"
            ).fetchone()
            for sql in (
                "INSERT OR REPLACE INTO crm_meta (id, schema_version, mode, db_id, created_at, genesis_hash) "
                "VALUES (1, 3, 'real', '22222222222222222222222222222222', '2026-01-01T00:00:00Z', '0')",
                "INSERT INTO crm_meta (id, schema_version, mode, db_id, created_at, genesis_hash) "
                "VALUES (2, 3, 'demo', '33333333333333333333333333333333', '2026-01-01T00:00:00Z', '0')",
                "UPDATE crm_meta SET mode = 'real'",
                "UPDATE crm_meta SET db_id = '44444444444444444444444444444444'",
                "UPDATE crm_meta SET created_at = '2020-01-01T00:00:00Z'",
                "UPDATE crm_meta SET genesis_hash = '0000000000000000000000000000000000000000000000000000000000000000'",
                "DELETE FROM crm_meta",
            ):
                with self.assertRaises(sqlite3.IntegrityError, msg=f"Trigger did not block: {sql}"):
                    conn.execute(sql)
            self.assertEqual(
                conn.execute(
                    "SELECT id, schema_version, mode, db_id, created_at, genesis_hash FROM crm_meta"
                ).fetchone(),
                orig_row,
            )
            # schema_version update is permitted for future migrations.
            conn.execute("UPDATE crm_meta SET schema_version = 6")
            conn.commit()
        finally:
            conn.close()

        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(st["data"]["kind"], "newer")
        self.assertIsNone(st["data"]["head_hash"])

    def test_damaged_newer_and_unknown_mode_fixtures_refused_including_reset(self) -> None:
        def assert_fixture_refused(db_file: str, expected_kind: str, label: str) -> None:
            before = Path(db_file).read_bytes()
            code, st, _ = self.run_crm("status", db_path=db_file)
            self.assertEqual(code, 0, f"{label} status failed: {st}")
            self.assertEqual(st["data"]["kind"], expected_kind, f"{label}: {st}")
            if expected_kind == "damaged":
                for field in ("mode", "schema_version", "db_id", "head_hash", "contacts", "notes", "followups", "audit_entries", "expect_mode_ok", "path_ok"):
                    self.assertIsNone(st["data"][field], f"{label}: expected {field}=None, got {st['data']}")
            elif expected_kind == "newer":
                self.assertIsNotNone(st["data"]["mode"], f"{label}: {st}")
                self.assertIsNotNone(st["data"]["schema_version"], f"{label}: {st}")
                self.assertIsNotNone(st["data"]["db_id"], f"{label}: {st}")
                for field in ("head_hash", "contacts", "notes", "followups", "audit_entries"):
                    self.assertIsNone(st["data"][field], f"{label}: expected {field}=None, got {st['data']}")
            self.assertEqual(Path(db_file).read_bytes(), before, f"{label}: status modified bytes")

            for argv in (("contact", "list"), ("init",), ("reset", "--yes", "--actor", "ops")):
                code, err, _ = self.run_crm(*argv, db_path=db_file)
                self.assertEqual(code, 1, f"{label} argv={argv}: {err}")
                self.assertEqual(err["error"]["code"], "db_error", f"{label} argv={argv}: {err}")
                self.assertEqual(Path(db_file).read_bytes(), before, f"{label} argv={argv} modified bytes")

        # 1. Zero-row crm_meta -> damaged.
        zero_meta = os.path.join(self.tmpdir.name, "zero_meta.db")
        self.init_db(db_path=zero_meta)
        conn = sqlite3.connect(zero_meta)
        conn.execute("DROP TRIGGER crm_meta_no_delete")
        conn.execute("DELETE FROM crm_meta")
        conn.execute(
            "CREATE TRIGGER crm_meta_no_delete BEFORE DELETE ON crm_meta "
            "BEGIN SELECT RAISE(ABORT, 'crm_meta cannot be deleted'); END"
        )
        conn.commit()
        conn.close()
        assert_fixture_refused(zero_meta, "damaged", "zero-row crm_meta")

        # 2. Wrong-typed crm_meta and non-32-hex db_id -> damaged.
        valid_id = "a" * 32
        for idx, (vals, desc) in enumerate((
            (f"(1, '2', 'demo', '{valid_id}', '2026-01-01T00:00:00Z')", "text schema_version"),
            (f"(1, 2, 123, '{valid_id}', '2026-01-01T00:00:00Z')", "int mode"),
            ("(1, 2, 'demo', X'0102', '2026-01-01T00:00:00Z')", "blob db_id"),
            (f"(2, 2, 'demo', '{valid_id}', '2026-01-01T00:00:00Z')", "id=2"),
            ("(1, 2, 'demo', '0123456789abcdef:123456789abcdef', '2026-01-01T00:00:00Z')", "colon db_id"),
            (f"(1, 2, 'demo', '{'A' * 32}', '2026-01-01T00:00:00Z')", "uppercase db_id"),
            ("(1, 2, 'demo', '12345678-1234-4123-8123-123456789abc', '2026-01-01T00:00:00Z')", "hyphenated uuid db_id"),
            ("(1, 2, 'demo', 'short', '2026-01-01T00:00:00Z')", "short db_id"),
        )):
            wt_db = os.path.join(self.tmpdir.name, f"wrong_type_{idx}.db")
            self.init_db(db_path=wt_db)
            conn = sqlite3.connect(wt_db)
            conn.execute("DROP TABLE crm_meta")
            conn.execute(
                "CREATE TABLE crm_meta (id, schema_version, mode, db_id, created_at)"
            )
            conn.execute(
                "CREATE TRIGGER crm_meta_no_second_insert BEFORE INSERT ON crm_meta "
                "WHEN (SELECT COUNT(*) FROM crm_meta) >= 1 BEGIN SELECT RAISE(ABORT, 'x'); END"
            )
            conn.execute(
                "CREATE TRIGGER crm_meta_immutable BEFORE UPDATE ON crm_meta BEGIN SELECT RAISE(ABORT, 'x'); END"
            )
            conn.execute(
                "CREATE TRIGGER crm_meta_no_delete BEFORE DELETE ON crm_meta BEGIN SELECT RAISE(ABORT, 'x'); END"
            )
            conn.execute(f"INSERT INTO crm_meta VALUES {vals}")
            conn.commit()
            conn.close()
            assert_fixture_refused(wt_db, "damaged", f"wrong-typed crm_meta ({desc})")

        # 3. schema_version disagreeing with objects present:
        # 3a. schema_version=1 with crm_meta present -> damaged.
        sv1_db = os.path.join(self.tmpdir.name, "sv1_with_meta.db")
        self.init_db(db_path=sv1_db)
        conn = sqlite3.connect(sv1_db)
        conn.execute("UPDATE crm_meta SET schema_version = 1")
        conn.commit()
        conn.close()
        assert_fixture_refused(sv1_db, "damaged", "schema_version=1 with crm_meta")

        # 3b. schema_version=2 with missing trigger -> damaged.
        miss_trig = os.path.join(self.tmpdir.name, "missing_trigger.db")
        self.init_db(db_path=miss_trig)
        conn = sqlite3.connect(miss_trig)
        conn.execute("DROP TRIGGER crm_meta_no_delete")
        conn.commit()
        conn.close()
        assert_fixture_refused(miss_trig, "damaged", "missing trigger")

        # 3c. schema_version=2 with extra unknown table referencing contacts -> damaged.
        extra_tbl = os.path.join(self.tmpdir.name, "extra_table.db")
        self.init_db(db_path=extra_tbl)
        conn = sqlite3.connect(extra_tbl)
        conn.execute("CREATE TABLE external_ref (id INTEGER PRIMARY KEY, contact_id INTEGER REFERENCES contacts(id))")
        conn.commit()
        conn.close()
        assert_fixture_refused(extra_tbl, "damaged", "extra foreign table")

        # 3c2. Lookalike table sqlitex_shadow referencing contacts -> damaged (no LIKE '_' wildcard hole).
        lookalike_tbl = os.path.join(self.tmpdir.name, "lookalike_table.db")
        self.init_db(db_path=lookalike_tbl)
        conn = sqlite3.connect(lookalike_tbl)
        conn.execute("CREATE TABLE sqlitex_shadow (id INTEGER PRIMARY KEY, contact_id INTEGER REFERENCES contacts(id))")
        conn.commit()
        conn.close()
        assert_fixture_refused(lookalike_tbl, "damaged", "lookalike sqlitex_shadow table")

        # 3d. Hash columns on audit_entries without crm_meta -> damaged (not legacy_v1).
        hash_no_meta = os.path.join(self.tmpdir.name, "hash_no_meta.db")
        self._create_legacy_v1_db(hash_no_meta)
        conn = sqlite3.connect(hash_no_meta)
        conn.execute("ALTER TABLE audit_entries ADD COLUMN hash TEXT")
        conn.commit()
        conn.close()
        assert_fixture_refused(hash_no_meta, "damaged", "hash column without crm_meta")

        # 4. Newer schema_version -> newer, refused with db_error.
        newer_db = os.path.join(self.tmpdir.name, "newer.db")
        self.init_db(db_path=newer_db)
        conn = sqlite3.connect(newer_db)
        conn.execute("UPDATE crm_meta SET schema_version = 99")
        conn.commit()
        conn.close()
        assert_fixture_refused(newer_db, "newer", "newer schema_version=99")

        # 5. Unknown mode string -> newer, fail closed with db_error.
        unk_mode_db = os.path.join(self.tmpdir.name, "unknown_mode.db")
        self.init_db(db_path=unk_mode_db)
        conn = sqlite3.connect(unk_mode_db)
        conn.execute("DROP TABLE crm_meta")
        conn.execute(
            "CREATE TABLE crm_meta (id INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL, "
            "mode TEXT NOT NULL, db_id TEXT NOT NULL, created_at TEXT NOT NULL, genesis_hash TEXT NOT NULL)"
        )
        conn.execute(
            "CREATE TRIGGER crm_meta_no_second_insert BEFORE INSERT ON crm_meta "
            "WHEN (SELECT COUNT(*) FROM crm_meta) >= 1 BEGIN SELECT RAISE(ABORT, 'x'); END"
        )
        conn.execute(
            "CREATE TRIGGER crm_meta_immutable BEFORE UPDATE ON crm_meta BEGIN SELECT RAISE(ABORT, 'x'); END"
        )
        conn.execute(
            "CREATE TRIGGER crm_meta_no_delete BEFORE DELETE ON crm_meta BEGIN SELECT RAISE(ABORT, 'x'); END"
        )
        conn.execute(
            f"INSERT INTO crm_meta VALUES (1, 5, 'staging', '{'b' * 32}', '2026-01-01T00:00:00Z', '{'0' * 64}')"
        )
        conn.commit()
        conn.close()
        assert_fixture_refused(unk_mode_db, "newer", "unknown mode staging")

        # 6. Dropped audit trigger -> damaged, refused with db_error.
        miss_audit_trig = os.path.join(self.tmpdir.name, "missing_audit_trigger.db")
        self.init_db(db_path=miss_audit_trig)
        conn = sqlite3.connect(miss_audit_trig)
        conn.execute("DROP TRIGGER audit_entries_no_delete")
        conn.commit()
        conn.close()
        assert_fixture_refused(miss_audit_trig, "damaged", "missing audit trigger")

        # 7. Tampered crm_meta.genesis_hash (trigger dropped, value changed, trigger recreated) -> damaged.
        tampered_gen = os.path.join(self.tmpdir.name, "tampered_genesis.db")
        self.init_db(db_path=tampered_gen)
        conn = sqlite3.connect(tampered_gen)
        conn.execute("DROP TRIGGER crm_meta_immutable")
        conn.execute(
            "UPDATE crm_meta SET genesis_hash = '0000000000000000000000000000000000000000000000000000000000000000'"
        )
        conn.execute(
            "CREATE TRIGGER crm_meta_immutable BEFORE UPDATE ON crm_meta "
            "WHEN NEW.id IS NOT OLD.id OR NEW.mode IS NOT OLD.mode OR NEW.db_id IS NOT OLD.db_id "
            "OR NEW.created_at IS NOT OLD.created_at OR NEW.genesis_hash IS NOT OLD.genesis_hash "
            "BEGIN SELECT RAISE(ABORT, 'crm_meta mode, db_id, id, created_at, and genesis_hash are immutable'); END"
        )
        conn.commit()
        conn.close()
        assert_fixture_refused(tampered_gen, "damaged", "tampered genesis_hash")

    def test_expect_mode_rules_and_precedence(self) -> None:
        # On absent DB: init/reset check mode about to be created; invalid values refused.
        for env_val in ("real", "bogus", "   "):
            for argv in (("init",), ("reset", "--yes", "--actor", "ops")):
                code, err, _ = self.run_crm(*argv, env_extra={"AGENT_CRM_EXPECT_MODE": env_val})
                self.assertEqual(code, 1, f"argv={argv} expect={env_val!r}")
                self.assertEqual(err["error"]["code"], "refused")
                self.assertFalse(os.path.exists(self.db_path))

        # Precedence: db_error (absent DB) beats refused (AGENT_CRM_EXPECT_MODE mismatch).
        code, err, _ = self.run_crm("contact", "list", env_extra={"AGENT_CRM_EXPECT_MODE": "real"})
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "db_error")

        # Empty AGENT_CRM_EXPECT_MODE counts as unset on create and on existing DB.
        code, res, _ = self.run_crm("init", env_extra={"AGENT_CRM_EXPECT_MODE": ""})
        self.assertEqual(code, 0)
        self.assertEqual(res["mode"], "demo")
        self.assertTrue(res["data"]["created"])

        for argv in (
            ("contact", "list"),
            ("init",),
            ("reset", "--yes", "--actor", "ops"),
        ):
            code, res, _ = self.run_crm(*argv, env_extra={"AGENT_CRM_EXPECT_MODE": ""})
            self.assertEqual(code, 0, f"empty expect_mode failed for argv={argv}: {res}")
            self.assertEqual(res["mode"], "demo")

        # Matching EXPECT_MODE=demo allows init on a fresh absent path.
        fresh_db = os.path.join(self.tmpdir.name, "expect_demo_fresh.db")
        code, res, _ = self.run_crm("init", db_path=fresh_db, env_extra={"AGENT_CRM_EXPECT_MODE": "demo"})
        self.assertEqual(code, 0)
        self.assertEqual(res["mode"], "demo")
        self.assertTrue(res["data"]["created"])

        # Existing demo DB with mismatch or invalid value -> refused.
        for env_val in ("real", "bogus", "   "):
            for argv in (
                ("contact", "list"),
                ("init",),
                ("reset", "--yes", "--actor", "ops"),
                ("contact", "show", "9999"),  # refused beats not_found
            ):
                code, err, _ = self.run_crm(*argv, env_extra={"AGENT_CRM_EXPECT_MODE": env_val})
                self.assertEqual(code, 1, f"argv={argv} expect={env_val!r}")
                self.assertEqual(err["error"]["code"], "refused")

        # Precedence: invalid_args and missing_actor beat refused.
        code, err, _ = self.run_crm("contact", "list", "--limit", "0", env_extra={"AGENT_CRM_EXPECT_MODE": "real"})
        self.assertEqual(code, 2)
        self.assertEqual(err["error"]["code"], "invalid_args")

        code, err, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Ada",
            env_extra={"AGENT_CRM_EXPECT_MODE": "real"},
        )
        self.assertEqual(code, 2)
        self.assertEqual(err["error"]["code"], "missing_actor")

    def test_crash_mid_reset_preserves_pre_reset_file_and_triggers(self) -> None:
        self.init_db()
        added = self.create_contact(name="Survives Crash", actor="setup")
        code, st_before, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        orig_db_id = st_before["data"]["db_id"]
        orig_contacts = st_before["data"]["contacts"]

        crm_mod = self._load_crm_module()
        drops_observed: list[int] = []

        def fail_after_drops(conn, mode, db_id, seed=None):
            remaining = conn.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND substr(name,1,7) <> 'sqlite_'"
            ).fetchone()[0]
            drops_observed.append(remaining)
            raise RuntimeError("simulated crash after drops")

        with mock.patch.object(crm_mod, "create_schema", side_effect=fail_after_drops):
            with self.assertRaisesRegex(RuntimeError, "simulated crash after drops"):
                crm_mod.handle_reset({}, "crash-agent", crm_mod.Target(path=self.db_path, explicit=True))

        # Confirm drops actually ran inside the transaction before the crash.
        self.assertEqual(drops_observed, [0])

        # Pre-reset file, db_id, added contact, and triggers all survived rollback.
        code, st_after, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(st_after["data"]["kind"], "current")
        self.assertEqual(st_after["data"]["mode"], "demo")
        self.assertEqual(st_after["data"]["schema_version"], 5)
        self.assertEqual(st_after["data"]["db_id"], orig_db_id)
        self.assertEqual(st_after["data"]["contacts"], orig_contacts)

        code, show_res, _ = self.run_crm("contact", "show", str(added["id"]))
        self.assertEqual(code, 0)
        self.assertEqual(show_res["data"]["contact"]["name"], "Survives Crash")

        conn = sqlite3.connect(self.db_path)
        try:
            triggers = {
                row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'").fetchall()
            }
            self.assertEqual(
                triggers,
                {
                    "crm_meta_no_second_insert",
                    "crm_meta_immutable",
                    "crm_meta_no_delete",
                    "audit_entries_no_update",
                    "audit_entries_no_delete",
                    "audit_entries_append_only",
                    *crm_mod.DATA_TRIGGER_NAMES,
                },
            )
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    "INSERT OR REPLACE INTO crm_meta (id, schema_version, mode, db_id, created_at, genesis_hash) "
                    "VALUES (1, 3, 'real', '55555555555555555555555555555555', '2026-01-01T00:00:00Z', '0')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("DELETE FROM crm_meta")
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("DELETE FROM audit_entries")
        finally:
            conn.close()

    def test_r2_v2_older_schema_demo_and_real(self) -> None:
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))

        # Demo v2 -> older, db_error with reset hint, status reports head_hash=null, reset rebuilds to v4.
        demo_v2 = os.path.join(self.tmpdir.name, "older_demo_v2.db")
        self._create_v2_db_with_mode(demo_v2, "demo", db_id="d" * 32)
        before_demo = Path(demo_v2).read_bytes()

        code, st, _ = self.run_crm("status", db_path=demo_v2)
        self.assertEqual(code, 0)
        self.assertEqual(st["mode"], "demo")
        self.assertEqual(st["data"]["kind"], "older")
        self.assertEqual(st["data"]["mode"], "demo")
        self.assertEqual(st["data"]["schema_version"], 2)
        self.assertEqual(st["data"]["db_id"], "d" * 32)
        self.assertIsNone(st["data"]["head_hash"])
        self.assertIsNone(st["data"]["contacts"])
        self.assertEqual(Path(demo_v2).read_bytes(), before_demo)

        for argv in (("contact", "list"), ("init",)):
            code, err, _ = self.run_crm(*argv, db_path=demo_v2)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertIn("reset --yes", err["error"]["message"])
            self.assertEqual(Path(demo_v2).read_bytes(), before_demo)

        code, res, _ = self.run_crm("reset", "--yes", "--actor", "ops", db_path=demo_v2)
        self.assertEqual(code, 0)
        self.assertEqual(res["mode"], "demo")
        self.assertEqual(res["data"]["contacts"], len(seed["contacts"]))
        self.assertEqual(res["data"]["audit_entries"], 1)

        code, st_after, _ = self.run_crm("status", db_path=demo_v2)
        self.assertEqual(code, 0)
        self.assertEqual(st_after["data"]["kind"], "current")
        self.assertEqual(st_after["data"]["schema_version"], 5)
        self.assertNotEqual(st_after["data"]["db_id"], "d" * 32)
        self.assertRegex(st_after["data"]["head_hash"], r"^[0-9a-f]{64}$")

        # Real v2 -> older, db_error with migration message, reset refused with bytes unchanged.
        real_v2 = os.path.join(self.tmpdir.name, "older_real_v2.db")
        self._create_v2_db_with_mode(real_v2, "real", db_id="e" * 32)
        before_real = Path(real_v2).read_bytes()

        code, st_real, _ = self.run_crm("status", db_path=real_v2)
        self.assertEqual(code, 0)
        self.assertEqual(st_real["mode"], "real")
        self.assertEqual(st_real["data"]["kind"], "older")
        self.assertEqual(st_real["data"]["schema_version"], 2)
        self.assertIsNone(st_real["data"]["head_hash"])

        for argv in (("contact", "list"), ("init",)):
            code, err, _ = self.run_crm(*argv, db_path=real_v2)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertIn("migration", err["error"]["message"])
            self.assertEqual(Path(real_v2).read_bytes(), before_real)

        code, err, _ = self.run_crm("reset", "--yes", "--actor", "ops", db_path=real_v2)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(Path(real_v2).read_bytes(), before_real)

    def test_r2_fixed_hash_vector_and_tombstone(self) -> None:
        crm_mod = self._load_crm_module()
        db_id = "0123456789abcdef0123456789abcdef"
        gen = crm_mod.genesis_hash(db_id, "demo")
        self.assertEqual(gen, "28d497dd54bc21d9041b0fe9d6bc00b37c940a8b88894ccd59299aecb6ef6f52")
        self.assertNotEqual(gen, crm_mod.genesis_hash(db_id, "real"))

        c1_text = json.dumps({"nested": {"label": "Ren\u00e9e \u7530\u4e2d \U0001f680", "items": [1, None, True]}, "count": 4})
        c1_hash = crm_mod.changes_digest(c1_text)
        self.assertEqual(c1_hash, "fcd0974aec8456b4171c13f627153ecff248efa94bba2d59945218a3eeb59ee6")

        r1 = crm_mod.AuditRow(1, "agent-\u00e9-\U0001f680", "reset", "database", None, c1_hash, "2026-12-07T00:00:00Z")
        h1 = crm_mod.audit_hash(gen, r1)
        self.assertEqual(h1, "b56b8ed12235640197ade3ba20b4f4f6c13240246f1fdb5bfcac63389b7a2b98")

        c2_orig = json.dumps({"id": 7, "kind": "person", "name": "Secret \U0001f680", "meta": {"tags": ["a", "b"]}})
        c2_hash = crm_mod.changes_digest(c2_orig)
        self.assertEqual(c2_hash, "22790ea1d540bd11fcccbc987d72d051bfae930e9a67be1ddc47b73624715130")

        r2 = crm_mod.AuditRow(2, "outreach-agent", "contact.add", "contact", 7, c2_hash, "2026-12-07T00:01:00Z")
        h2 = crm_mod.audit_hash(h1, r2)
        self.assertEqual(h2, "1bf4e463c0713faeeb8659a068477635ed01ac171d9262aed1166083d87e6abb")

        raw1 = crm_mod.RawAuditRow(1, "agent-\u00e9-\U0001f680", "reset", "database", None, c1_text, "2026-12-07T00:00:00Z", c1_hash, gen, h1)
        raw2_tomb = crm_mod.RawAuditRow(2, "outreach-agent", "contact.add", "contact", 7, '{"redacted":true}', "2026-12-07T00:01:00Z", c2_hash, h1, h2)
        res = crm_mod.verify_chain([raw1, raw2_tomb], gen)
        self.assertTrue(res.ok)
        self.assertEqual(res.entries, 2)
        self.assertEqual(res.redacted, 1)
        self.assertEqual(res.head_hash, h2)
        self.assertEqual(res.bad_count, 0)
        self.assertEqual(res.bad_ids, ())
        self.assertIsNone(res.first_bad_id)

        # Flipping mode breaks row 1 with link_mismatch, while row 2 remains valid via stored hash.
        res_real = crm_mod.verify_chain([raw1, raw2_tomb], crm_mod.genesis_hash(db_id, "real"))
        self.assertFalse(res_real.ok)
        self.assertEqual(res_real.bad_ids, (1,))
        self.assertEqual(res_real.first_reason, "link_mismatch")

        # Duplicate-key rewrite changes changes_hash and breaks with hash_mismatch at row 1.
        dup_changes = '{"count": 4, "count": 4}'
        dup_raw = crm_mod.RawAuditRow(1, "agent-\u00e9-\U0001f680", "reset", "database", None, dup_changes, "2026-12-07T00:00:00Z", c1_hash, gen, h1)
        res_dup = crm_mod.verify_chain([dup_raw], gen)
        self.assertFalse(res_dup.ok)
        self.assertEqual(res_dup.bad_ids, (1,))
        self.assertEqual(res_dup.first_reason, "hash_mismatch")

        # verify_chain never raises on malformed input and caps bad_ids at 100 while bad_count stays uncapped.
        res_malformed = crm_mod.verify_chain([None, ("short",)] + [raw1] * 105, gen)
        self.assertFalse(res_malformed.ok)
        self.assertEqual(res_malformed.bad_count, 107)
        self.assertEqual(len(res_malformed.bad_ids), 100)
        self.assertEqual(res_malformed.first_reason, "type_error")

    def test_r2_invalid_utf8_text_gives_type_error_and_audit_undecodable(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        self.create_contact(name="Row One", actor="agent-1")

        code, st1, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st1["data"]["db_id"]
        h1 = st1["data"]["head_hash"]

        # Row 2: invalid UTF-8 stored as TEXT via CAST(X'ff' AS TEXT), linked to h1 with valid text hash.
        c2 = json.dumps({"note": "invalid-utf8-actor"})
        c2_hash = crm_mod.changes_digest(c2)
        h2 = "2" * 64
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "INSERT INTO audit_entries "
            "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
            "VALUES (2, CAST(X'ff' AS TEXT), 'contact.add', 'contact', 99, ?, '2026-12-07T00:02:00Z', ?, ?, ?)",
            (c2, c2_hash, h1, h2),
        )
        conn.commit()
        conn.close()

        # Row 3: normal CLI write links cleanly past row 2's stored hash.
        self.create_contact(name="Row Three", actor="agent-3")

        conn = crm_mod.connect_sqlite(self.db_path)
        try:
            rows = crm_mod.fetch_audit_chain_rows(conn)
            result = crm_mod.verify_chain(rows, crm_mod.genesis_hash(db_id, "demo"))
        finally:
            conn.close()

        self.assertFalse(result.ok)
        self.assertEqual(result.entries, 3)
        self.assertEqual(result.bad_count, 1)
        self.assertEqual(result.bad_ids, (2,))
        self.assertEqual(result.first_bad_id, 2)
        self.assertEqual(result.first_reason, "type_error")

        # CLI audit listing reports invalid UTF-8 field as null with undecodable=true, never db_error.
        code, audit_res, _ = self.run_crm("audit")
        self.assertEqual(code, 0)
        by_id = {e["id"]: e for e in audit_res["data"]["entries"]}
        self.assertEqual(set(by_id.keys()), {1, 2, 3})
        self.assertFalse(by_id[1]["undecodable"])
        self.assertEqual(by_id[1]["actor"], "agent-1")
        self.assertTrue(by_id[2]["undecodable"])
        self.assertIsNone(by_id[2]["actor"])
        self.assertEqual(by_id[2]["changes"], {"note": "invalid-utf8-actor"})
        self.assertFalse(by_id[3]["undecodable"])
        self.assertEqual(by_id[3]["actor"], "agent-3")

    def test_r2_garbage_hash_linked_row_and_later_edit_both_in_bad_ids(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        self.create_contact(name="First", actor="a1")

        code, st1, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st1["data"]["db_id"]
        h1 = st1["data"]["head_hash"]

        # Row 2: buggy client appends a properly linked row (triggers active!) with a garbage hash.
        c2 = json.dumps({"buggy": True})
        c2_hash = crm_mod.changes_digest(c2)
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "INSERT INTO audit_entries "
            "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
            "VALUES (2, 'buggy', 'contact.add', 'contact', 100, ?, '2026-12-07T00:02:00Z', ?, ?, ?)",
            (c2, c2_hash, h1, "garbage-hash-not-sha256"),
        )
        conn.commit()
        conn.close()

        # Row 3 and Row 4 via normal CLI writes.
        self.create_contact(name="Third", actor="a3")
        self.create_contact(name="Fourth", actor="a4")

        # Tamper row 4 (drop and recreate update trigger so DB stays current).
        conn = sqlite3.connect(self.db_path)
        conn.execute("DROP TRIGGER audit_entries_no_update")
        conn.execute("UPDATE audit_entries SET actor = 'tampered' WHERE id = 4")
        conn.execute(
            "CREATE TRIGGER audit_entries_no_update BEFORE UPDATE ON audit_entries "
            "BEGIN SELECT RAISE(ABORT, 'audit_entries is append-only'); END"
        )
        conn.commit()
        conn.close()

        conn = crm_mod.connect_sqlite(self.db_path)
        try:
            rows = crm_mod.fetch_audit_chain_rows(conn)
            result = crm_mod.verify_chain(rows, crm_mod.genesis_hash(db_id, "demo"))
        finally:
            conn.close()

        self.assertFalse(result.ok)
        self.assertEqual(result.entries, 4)
        self.assertEqual(result.bad_count, 2)
        self.assertEqual(result.bad_ids, (2, 4))
        self.assertEqual(result.first_bad_id, 2)
        self.assertEqual(result.first_reason, "hash_mismatch")

    def test_r2_v1_crm_reset_against_v3_fails_bytes_unchanged(self) -> None:
        v1_dir = Path(self.tmpdir.name) / "v1_repo"
        v1_dir.mkdir()
        v1_src = subprocess.check_output(
            ["git", "show", "9edd6cb:crm"],
            cwd=str(REPO_ROOT),
        )
        v1_crm = v1_dir / "crm"
        v1_crm.write_bytes(v1_src)
        v1_crm.chmod(0o755)
        shutil.copy2(DEMO_JSON, v1_dir / "demo.json")

        # Fixture 1: fresh v3 demo DB (0 audit entries; blocked by NOT NULL hash cols + insert trigger).
        empty_audit_v3 = os.path.join(self.tmpdir.name, "v3_empty_audit.db")
        self.init_db(db_path=empty_audit_v3)

        # Fixture 2: v3 demo DB with audit entry (blocked immediately by DELETE trigger).
        nonempty_audit_v3 = os.path.join(self.tmpdir.name, "v3_nonempty_audit.db")
        self.init_db(db_path=nonempty_audit_v3)
        code, _, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Keep Me", "--actor", "a",
            db_path=nonempty_audit_v3,
        )
        self.assertEqual(code, 0)

        # Fixture 3: v3 real DB (0 audit entries).
        real_v3 = os.path.join(self.tmpdir.name, "v3_real.db")
        self._create_v3_db_with_mode(real_v3, "real", db_id="f" * 32)

        for label, fixture in (
            ("v3_empty_audit", empty_audit_v3),
            ("v3_nonempty_audit", nonempty_audit_v3),
            ("v3_real", real_v3),
        ):
            before_bytes = Path(fixture).read_bytes()
            env = self.build_env(db_path=fixture)
            proc = subprocess.run(
                [sys.executable, str(v1_crm), "reset", "--yes", "--actor", "legacy-ops"],
                cwd=str(v1_dir),
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0, f"v1 crm reset succeeded on {label}: {proc.stdout}")
            payload = self.parse_single_json_stdout(proc.stdout, proc.stderr)
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["error"]["code"], "db_error")
            self.assertEqual(Path(fixture).read_bytes(), before_bytes, f"v1 reset mutated bytes of {label}")

    def test_r2_chain_links_across_every_loop_write_and_reset(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()

        def assert_chain_matches_status(expected_entries: int) -> tuple[str, str]:
            code, st, _ = self.run_crm("status")
            self.assertEqual(code, 0)
            db_id = st["data"]["db_id"]
            head = st["data"]["head_hash"]
            conn = crm_mod.connect_sqlite(self.db_path)
            try:
                rows = crm_mod.fetch_audit_chain_rows(conn)
                res = crm_mod.verify_chain(rows, crm_mod.genesis_hash(db_id, "demo"))
            finally:
                conn.close()
            self.assertTrue(res.ok, f"chain broken: {res}")
            self.assertEqual(res.entries, expected_entries)
            self.assertEqual(res.head_hash, head)
            return db_id, head

        db_id1, h0 = assert_chain_matches_status(0)
        self.assertEqual(h0, crm_mod.genesis_hash(db_id1, "demo"))

        c = self.create_contact(name="Chain Contact", actor="loop-agent")
        _, h1 = assert_chain_matches_status(1)
        self.assertNotEqual(h1, h0)

        code, _, _ = self.run_crm(
            "note", "add", "--contact", str(c["id"]), "--channel", "email", "--body", "Chained note",
            "--actor", "loop-agent",
        )
        self.assertEqual(code, 0)
        _, h2 = assert_chain_matches_status(2)
        self.assertNotEqual(h2, h1)

        f = self.create_followup(c["id"], "Chained followup", "2026-12-07", actor="loop-agent")
        _, h3 = assert_chain_matches_status(3)
        self.assertNotEqual(h3, h2)

        code, _, _ = self.run_crm("followup", "close", str(f["id"]), "--actor", "triage-agent")
        self.assertEqual(code, 0)
        _, h4 = assert_chain_matches_status(4)
        self.assertNotEqual(h4, h3)

        # Reset starts a brand new chain with a new db_id and genesis.
        code, _, _ = self.run_crm("reset", "--yes", "--actor", "reset-agent")
        self.assertEqual(code, 0)
        db_id2, hr1 = assert_chain_matches_status(1)
        self.assertNotEqual(db_id2, db_id1)
        self.assertNotEqual(hr1, crm_mod.genesis_hash(db_id2, "demo"))

        self.create_contact(name="Post Reset", actor="loop-agent")
        _, hr2 = assert_chain_matches_status(2)
        self.assertNotEqual(hr2, hr1)

    def test_r2_stored_lone_surrogate_escape_and_nan_no_crash(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st["data"]["db_id"]
        gen = crm_mod.genesis_hash(db_id, "demo")

        c1 = '{"text": "\\ud800"}'
        c1_hash = crm_mod.changes_digest(c1)
        h1 = crm_mod.audit_hash(gen, crm_mod.AuditRow(1, "p7", "contact.add", "contact", 1, c1_hash, "2026-12-07T00:00:00Z"))

        c2 = '{"val": NaN}'
        c2_hash = crm_mod.changes_digest(c2)
        h2 = crm_mod.audit_hash(h1, crm_mod.AuditRow(2, "p7", "contact.add", "contact", 2, c2_hash, "2026-12-07T00:01:00Z"))

        c3 = '{"a": 1e999}'
        c3_hash = crm_mod.changes_digest(c3)
        h3 = crm_mod.audit_hash(h2, crm_mod.AuditRow(3, "p7", "contact.add", "contact", 3, c3_hash, "2026-12-07T00:02:00Z"))

        c4 = '[-1e999]'
        c4_hash = crm_mod.changes_digest(c4)
        h4 = crm_mod.audit_hash(h3, crm_mod.AuditRow(4, "p7", "contact.add", "contact", 4, c4_hash, "2026-12-07T00:03:00Z"))

        c5 = '{"n": ' + ('9' * 4300) + ', "neg": -' + ('9' * 4300) + '}'
        c5_hash = crm_mod.changes_digest(c5)
        h5 = crm_mod.audit_hash(h4, crm_mod.AuditRow(5, "p7", "contact.add", "contact", 5, c5_hash, "2026-12-07T00:04:00Z"))

        c6 = '{"n": ' + ('9' * 4301) + '}'
        c6_hash = crm_mod.changes_digest(c6)
        h6 = crm_mod.audit_hash(h5, crm_mod.AuditRow(6, "p7", "contact.add", "contact", 6, c6_hash, "2026-12-07T00:05:00Z"))

        c7 = '{"n": -' + ('9' * 5000) + '}'
        c7_hash = crm_mod.changes_digest(c7)
        h7 = crm_mod.audit_hash(h6, crm_mod.AuditRow(7, "p7", "contact.add", "contact", 7, c7_hash, "2026-12-07T00:06:00Z"))

        conn = sqlite3.connect(self.db_path)
        for row_id, c_text, c_h, p_h, r_h, ts in (
            (1, c1, c1_hash, gen, h1, "2026-12-07T00:00:00Z"),
            (2, c2, c2_hash, h1, h2, "2026-12-07T00:01:00Z"),
            (3, c3, c3_hash, h2, h3, "2026-12-07T00:02:00Z"),
            (4, c4, c4_hash, h3, h4, "2026-12-07T00:03:00Z"),
            (5, c5, c5_hash, h4, h5, "2026-12-07T00:04:00Z"),
            (6, c6, c6_hash, h5, h6, "2026-12-07T00:05:00Z"),
            (7, c7, c7_hash, h6, h7, "2026-12-07T00:06:00Z"),
        ):
            conn.execute(
                "INSERT INTO audit_entries "
                "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                "VALUES (?, 'p7', 'contact.add', 'contact', ?, ?, ?, ?, ?, ?)",
                (row_id, row_id, c_text, ts, c_h, p_h, r_h),
            )
        conn.commit()
        conn.close()

        conn = crm_mod.connect_sqlite(self.db_path)
        try:
            rows = crm_mod.fetch_audit_chain_rows(conn)
            res = crm_mod.verify_chain(rows, gen)
        finally:
            conn.close()

        # Every hash link holds; the entries whose stored text is not canonical JSON break as
        # noncanonical_changes (schema v5), with no crash.
        self.assertFalse(res.ok)
        self.assertEqual(res.entries, 7)
        self.assertEqual(res.head_hash, h7)
        self.assertEqual(res.bad_ids, (2, 3, 4, 6, 7))
        self.assertEqual({b.reason for b in res.breaks}, {"noncanonical_changes"})

        # CLI audit emits strict JSON: NaN, 1e999, [-1e999], and >4300-digit ints are undecodable=true.
        proc = subprocess.run(
            [sys.executable, str(CRM_BIN), "audit"],
            capture_output=True,
            text=True,
            env=self.build_env(),
            cwd=str(REPO_ROOT),
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        def reject_const(tok: str) -> None:
            raise AssertionError(f"Non-standard JSON constant emitted: {tok}")

        payload = json.loads(proc.stdout, parse_constant=reject_const)
        self.assertTrue(payload["ok"])
        by_id = {e["id"]: e for e in payload["data"]["entries"]}
        for bad_row_id in (2, 3, 4, 6, 7):
            self.assertIsNone(by_id[bad_row_id]["changes"], f"row {bad_row_id} should have changes=None")
            self.assertTrue(by_id[bad_row_id]["undecodable"], f"row {bad_row_id} should be undecodable")
        self.assertFalse(by_id[5]["undecodable"])
        self.assertEqual(by_id[5]["changes"]["n"], int("9" * 4300))
        self.assertEqual(by_id[5]["changes"]["neg"], -int("9" * 4300))

    def test_r2_blob_actor_gives_type_error_not_exception(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        self.create_contact(name="Valid First", actor="alice")
        code, st1, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st1["data"]["db_id"]
        h1 = st1["data"]["head_hash"]

        # Row 2: BLOB containing valid ASCII bytes b'alice' (must STILL be caught as type_error!).
        c2 = json.dumps({"k": 2})
        c2_hash = crm_mod.changes_digest(c2)
        h2 = "a" * 64
        # Row 3: BLOB containing invalid UTF-8 bytes b'\xff\x00\xfe'.
        c3 = json.dumps({"k": 3})
        c3_hash = crm_mod.changes_digest(c3)
        h3 = "b" * 64

        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "INSERT INTO audit_entries "
            "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
            "VALUES (2, X'616c696365', 'contact.add', 'contact', 10, ?, '2026-12-07T00:02:00Z', ?, ?, ?)",
            (c2, c2_hash, h1, h2),
        )
        conn.execute(
            "INSERT INTO audit_entries "
            "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
            "VALUES (3, X'ff00fe', 'contact.add', 'contact', 11, ?, '2026-12-07T00:03:00Z', ?, ?, ?)",
            (c3, c3_hash, h2, h3),
        )
        conn.commit()
        conn.close()

        # Row 4: valid CLI write linking past row 3's stored hash.
        self.create_contact(name="Valid Fourth", actor="bob")

        conn = crm_mod.connect_sqlite(self.db_path)
        try:
            rows = crm_mod.fetch_audit_chain_rows(conn)
            res = crm_mod.verify_chain(rows, crm_mod.genesis_hash(db_id, "demo"))
        finally:
            conn.close()

        self.assertFalse(res.ok)
        self.assertEqual(res.entries, 4)
        self.assertEqual(res.bad_count, 2)
        self.assertEqual(res.bad_ids, (2, 3))
        self.assertEqual(res.first_bad_id, 2)
        self.assertEqual(res.first_reason, "type_error")
        self.assertEqual([b.reason for b in res.breaks], ["type_error", "type_error"])

        code, audit_res, _ = self.run_crm("audit")
        self.assertEqual(code, 0)
        by_id = {e["id"]: e for e in audit_res["data"]["entries"]}
        self.assertFalse(by_id[1]["undecodable"])
        self.assertTrue(by_id[2]["undecodable"])
        self.assertIsNone(by_id[2]["actor"])
        self.assertTrue(by_id[3]["undecodable"])
        self.assertIsNone(by_id[3]["actor"])
        self.assertFalse(by_id[4]["undecodable"])
        self.assertEqual(by_id[4]["actor"], "bob")

    def test_r2_audit_triggers_and_hash_column_checks(self) -> None:
        self.init_db()
        self.create_contact(name="Trigger Target", actor="ops")
        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        head = st["data"]["head_hash"]

        conn = sqlite3.connect(self.db_path)
        try:
            for desc, sql, params in (
                ("DELETE", "DELETE FROM audit_entries", ()),
                ("UPDATE", "UPDATE audit_entries SET actor = 'evil' WHERE id = 1", ()),
                (
                    "INSERT OR REPLACE id=1",
                    "INSERT OR REPLACE INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (1, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', ?, 'h')",
                    (head,),
                ),
                (
                    "omitted id",
                    "INSERT INTO audit_entries "
                    "(actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES ('x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', ?, 'h')",
                    (head,),
                ),
                (
                    "id gap max+2",
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (3, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', ?, 'h')",
                    (head,),
                ),
                (
                    "wrong prev_hash",
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (2, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', 'wrong', 'h')",
                    (),
                ),
                (
                    "NULL hash columns",
                    "INSERT INTO audit_entries (id, actor, action, entity_type, entity_id, changes, created_at) "
                    "VALUES (2, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z')",
                    (),
                ),
                (
                    "BLOB hash column",
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (2, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', ?, X'61')",
                    (head,),
                ),
                (
                    "BLOB changes_hash column",
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (2, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', X'61', ?, 'h')",
                    (head,),
                ),
            ):
                with self.assertRaises(sqlite3.IntegrityError, msg=f"Allowed unexpectedly: {desc}"):
                    conn.execute(sql, params)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0], 1)
        finally:
            conn.close()

    def test_r2_empty_chain_forged_row_1_rejected_by_trigger(self) -> None:
        self.init_db()
        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        gen = st["data"]["head_hash"]

        conn = sqlite3.connect(self.db_path)
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT genesis_hash FROM crm_meta").fetchone()[0], gen)
            with self.assertRaisesRegex(sqlite3.IntegrityError, "audit_entries is append-only"):
                conn.execute(
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (1, 'forger', 'contact.add', 'contact', 1, '{}', '2026-01-01T00:00:00Z', 'c', 'NOT-GENESIS', 'h')"
                )
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0], 0)
        finally:
            conn.close()

    def test_r2_undecodable_head_hash_status_null_and_write_error(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        self.create_contact(name="Row One", actor="agent-1")

        code, st1, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st1["data"]["db_id"]
        h1 = st1["data"]["head_hash"]
        contacts_before = st1["data"]["contacts"]

        # Plain client inserts linked row 2 with undecodable UTF-8 hash (passes CHECK + trigger).
        c2 = json.dumps({"note": "bad-head"})
        c2_hash = crm_mod.changes_digest(c2)
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "INSERT INTO audit_entries "
            "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
            "VALUES (2, 'plain', 'contact.add', 'contact', 99, ?, '2026-12-07T00:02:00Z', ?, ?, CAST(X'ff' AS TEXT))",
            (c2, c2_hash, h1),
        )
        conn.commit()
        conn.close()

        # status reports kind='current' and head_hash=None when head hash is undecodable.
        code, st2, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(st2["data"]["kind"], "current")
        self.assertIsNone(st2["data"]["head_hash"])
        self.assertEqual(st2["data"]["audit_entries"], 2)

        # CLI write fails cleanly with db_error mentioning undecodable head + verify-audit / status / audit
        # (no raw sqlite text) and rolls back the contact insert.
        code, err, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Blocked Write", "--actor", "agent-2",
        )
        self.assertEqual(code, 1)
        self.assertFalse(err["ok"])
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertIn("undecodable", err["error"]["message"].lower())
        self.assertIn("./crm verify-audit", err["error"]["message"])
        self.assertIn("./crm status", err["error"]["message"])
        self.assertIn("./crm audit", err["error"]["message"])
        self.assertNotIn("Could not decode", err["error"]["message"])

        # verify-audit reports audit_broken with type_error at row 2.
        code, va_err, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 1)
        self.assertFalse(va_err["ok"])
        self.assertEqual(va_err["command"], "verify-audit")
        self.assertEqual(va_err["error"]["code"], "audit_broken")
        self.assertEqual(
            va_err["error"]["details"],
            {"reason": "type_error", "first_bad_id": 2, "bad_count": 1, "bad_ids": [2]},
        )

        code, st3, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        self.assertEqual(st3["data"]["contacts"], contacts_before)
        self.assertEqual(st3["data"]["audit_entries"], 2)

        # verify_chain reports exactly one bad id (row 2).
        conn = crm_mod.connect_sqlite(self.db_path)
        try:
            rows = crm_mod.fetch_audit_chain_rows(conn)
            res = crm_mod.verify_chain(rows, crm_mod.genesis_hash(db_id, "demo"))
        finally:
            conn.close()
        self.assertFalse(res.ok)
        self.assertEqual(res.bad_count, 1)
        self.assertEqual(res.bad_ids, (2,))
        self.assertEqual(res.first_reason, "type_error")

    def test_r2_verify_chain_compares_links_on_raw_bytes(self) -> None:
        crm_mod = self._load_crm_module()
        db_id = "0123456789abcdef0123456789abcdef"
        gen = crm_mod.genesis_hash(db_id, "demo")

        c1 = json.dumps({"step": 1})
        c1_h = crm_mod.changes_digest(c1)
        h1 = crm_mod.audit_hash(gen, crm_mod.AuditRow(1, "a1", "contact.add", "contact", 1, c1_h, "2026-12-07T00:00:00Z"))
        raw1 = crm_mod.RawAuditRow(
            1, b"a1", b"contact.add", b"contact", 1, c1.encode(), b"2026-12-07T00:00:00Z",
            c1_h.encode(), gen.encode(), h1.encode(),
            col_types=(b"integer", b"text", b"text", b"text", b"integer", b"text", b"text", b"text", b"text", b"text"),
        )

        # Row 2: hash stored as BLOB (wrong SQLite type, so undecodable as strict text), raw bytes = b'2'*64.
        c2 = json.dumps({"step": 2})
        c2_h = crm_mod.changes_digest(c2)
        h2_str = "2" * 64
        raw2_blob_hash = crm_mod.RawAuditRow(
            2, b"a2", b"contact.add", b"contact", 2, c2.encode(), b"2026-12-07T00:01:00Z",
            c2_h.encode(), h1.encode(), h2_str.encode(),
            col_types=(b"integer", b"text", b"text", b"text", b"integer", b"text", b"text", b"text", b"text", b"blob"),
        )

        # Row 3: valid TEXT prev_hash matching raw bytes of row 2's hash -> only row 2 is bad!
        c3 = json.dumps({"step": 3})
        c3_h = crm_mod.changes_digest(c3)
        h3 = crm_mod.audit_hash(h2_str, crm_mod.AuditRow(3, "a3", "contact.add", "contact", 3, c3_h, "2026-12-07T00:02:00Z"))
        raw3_linked = crm_mod.RawAuditRow(
            3, b"a3", b"contact.add", b"contact", 3, c3.encode(), b"2026-12-07T00:02:00Z",
            c3_h.encode(), h2_str.encode(), h3.encode(),
            col_types=(b"integer", b"text", b"text", b"text", b"integer", b"text", b"text", b"text", b"text", b"text"),
        )

        res = crm_mod.verify_chain([raw1, raw2_blob_hash, raw3_linked], gen)
        self.assertFalse(res.ok)
        self.assertEqual(res.entries, 3)
        self.assertEqual(res.bad_count, 1)
        self.assertEqual(res.bad_ids, (2,))
        self.assertEqual(res.first_bad_id, 2)
        self.assertEqual(res.first_reason, "type_error")
        self.assertEqual(res.head_hash, h3)

        # Row 3 with mismatched prev_hash still fails with link_mismatch.
        bad_prev = "9" * 64
        h3_bad = crm_mod.audit_hash(bad_prev, crm_mod.AuditRow(3, "a3", "contact.add", "contact", 3, c3_h, "2026-12-07T00:02:00Z"))
        raw3_unlinked = crm_mod.RawAuditRow(
            3, b"a3", b"contact.add", b"contact", 3, c3.encode(), b"2026-12-07T00:02:00Z",
            c3_h.encode(), bad_prev.encode(), h3_bad.encode(),
            col_types=(b"integer", b"text", b"text", b"text", b"integer", b"text", b"text", b"text", b"text", b"text"),
        )
        res_unlinked = crm_mod.verify_chain([raw1, raw2_blob_hash, raw3_unlinked], gen)
        self.assertEqual(res_unlinked.bad_ids, (2, 3))
        self.assertEqual([b.reason for b in res_unlinked.breaks], ["type_error", "link_mismatch"])

    def test_r2_verify_chain_never_raises_on_non_iterable_or_failing_iterator(self) -> None:
        crm_mod = self._load_crm_module()
        gen = crm_mod.genesis_hash("0123456789abcdef0123456789abcdef", "demo")

        for non_iter in (None, 42, object()):
            res = crm_mod.verify_chain(non_iter, gen)  # type: ignore[arg-type]
            self.assertFalse(res.ok)
            self.assertEqual(res.entries, 0)
            self.assertEqual(res.bad_count, 1)
            self.assertEqual(res.bad_ids, (None,))
            self.assertIsNone(res.first_bad_id)
            self.assertEqual(res.first_reason, "type_error")

        c1 = json.dumps({"ok": True})
        c1_h = crm_mod.changes_digest(c1)
        h1 = crm_mod.audit_hash(gen, crm_mod.AuditRow(1, "a1", "contact.add", "contact", 1, c1_h, "2026-12-07T00:00:00Z"))
        raw1 = crm_mod.RawAuditRow(1, "a1", "contact.add", "contact", 1, c1, "2026-12-07T00:00:00Z", c1_h, gen, h1)

        def failing_gen():
            yield raw1
            raise RuntimeError("iterator exploded")

        res_iter = crm_mod.verify_chain(failing_gen(), gen)
        self.assertFalse(res_iter.ok)
        self.assertEqual(res_iter.entries, 1)
        self.assertEqual(res_iter.head_hash, h1)
        self.assertEqual(res_iter.bad_count, 1)
        self.assertEqual(res_iter.bad_ids, (None,))
        self.assertIsNone(res_iter.first_bad_id)
        self.assertEqual(res_iter.first_reason, "type_error")

    def test_r2_verify_chain_non_str_genesis_records_type_error(self) -> None:
        crm_mod = self._load_crm_module()

        for bad_genesis in (None, 42, b"0" * 64, object()):
            res = crm_mod.verify_chain([], bad_genesis)  # type: ignore[arg-type]
            self.assertFalse(res.ok)
            self.assertEqual(res.entries, 0)
            self.assertEqual(res.head_hash, "")
            self.assertEqual(res.bad_count, 1)
            self.assertEqual(res.bad_ids, (None,))
            self.assertIsNone(res.first_bad_id)
            self.assertEqual(res.first_reason, "type_error")
            self.assertEqual(res.breaks, (crm_mod.ChainBreak(id=None, reason="type_error"),))

        gen = crm_mod.genesis_hash("0123456789abcdef0123456789abcdef", "demo")
        c1 = json.dumps({"ok": True})
        c1_h = crm_mod.changes_digest(c1)
        h1 = crm_mod.audit_hash(gen, crm_mod.AuditRow(1, "a1", "contact.add", "contact", 1, c1_h, "2026-12-07T00:00:00Z"))
        raw1 = crm_mod.RawAuditRow(1, "a1", "contact.add", "contact", 1, c1, "2026-12-07T00:00:00Z", c1_h, gen, h1)
        res_with_row = crm_mod.verify_chain([raw1], None)  # type: ignore[arg-type]
        self.assertFalse(res_with_row.ok)
        self.assertEqual(res_with_row.entries, 1)
        self.assertEqual(res_with_row.bad_count, 2)
        self.assertEqual(res_with_row.bad_ids, (None, 1))
        self.assertIsNone(res_with_row.first_bad_id)
        self.assertEqual(res_with_row.first_reason, "type_error")
        self.assertEqual([b.reason for b in res_with_row.breaks], ["type_error", "link_mismatch"])

    @skip_perf_on_ci
    def test_r2_append_audit_perf_median_under_1ms(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st["data"]["db_id"]

        conn = crm_mod.connect_sqlite(self.db_path)
        samples: list[float] = []
        try:
            for i in range(500):
                t0 = time.perf_counter()
                conn.execute("BEGIN IMMEDIATE")
                crm_mod._append_audit(
                    conn,
                    "perf-agent",
                    "contact.add",
                    "contact",
                    i + 1,
                    {"id": i + 1, "kind": "person", "name": f"Perf Contact {i + 1}", "email": None},
                )
                conn.execute("COMMIT")
                samples.append(time.perf_counter() - t0)

            rows = crm_mod.fetch_audit_chain_rows(conn)
            res = crm_mod.verify_chain(rows, crm_mod.genesis_hash(db_id, "demo"))
        finally:
            conn.close()

        median_s = statistics.median(samples)
        print(f"test_r2_append_audit_perf_median_under_1ms: median={median_s * 1000:.3f} ms")
        self.assertTrue(res.ok, f"chain failed verification after 500 appends: {res}")
        self.assertEqual(res.entries, 500)
        self.assertLess(median_s, 0.001, f"median append_audit latency {median_s * 1000:.3f} ms >= 1.0 ms")

    def _tamper_audit(self, db_path: str, triggers_to_drop: Sequence[str], fn) -> None:
        conn = sqlite3.connect(db_path)
        try:
            saved: list[str] = []
            for trig in triggers_to_drop:
                row = conn.execute(
                    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?",
                    (trig,),
                ).fetchone()
                self.assertIsNotNone(row, f"trigger missing before tamper: {trig}")
                saved.append(row[0])
                conn.execute(f"DROP TRIGGER {trig}")
            fn(conn)
            for sql in saved:
                conn.execute(sql)
            conn.commit()
        finally:
            conn.close()

    def test_r3_verify_audit_clean_empty_chain_and_cli_guards(self) -> None:
        missing_anchor = str(Path(self.tmpdir.name) / "no-such.anchor")
        # Precedence: missing anchor file without --anchor-new -> invalid_args even before init (db_error).
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", missing_anchor)
        self.assertEqual(code, 2)
        self.assertEqual(res["command"], "verify-audit")
        self.assertEqual(res["error"]["code"], "invalid_args")
        self.assertNotIn("details", res["error"])
        self.assertFalse(os.path.exists(missing_anchor))

        # --anchor-new without --anchor-file -> invalid_args.
        code, res, _ = self.run_crm("verify-audit", "--anchor-new")
        self.assertEqual(code, 2)
        self.assertEqual(res["error"]["code"], "invalid_args")

        # Absent DB -> db_error.
        code, res, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "db_error")

        self.init_db()
        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st["data"]["db_id"]
        gen = st["data"]["head_hash"]

        # Clean empty chain without anchor.
        code, res, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 0)
        self.assertTrue(res["ok"])
        self.assertEqual(res["command"], "verify-audit")
        self.assertEqual(res["mode"], "demo")
        self.assertEqual(
            res["data"],
            {
                "entries": 0,
                "head_hash": gen,
                "redacted": 0,
                "bad_count": 0,
                "bad_ids": [],
                "first_bad_id": None,
                "reconcile": {"status": "skipped", "checked": 0, "unverifiable": 0, "problems": []},
            },
        )

        # --actor rejected; AGENT_CRM_ACTOR ignored; blank --anchor-file rejected; EXPECT_MODE enforced.
        code, res, _ = self.run_crm("verify-audit", "--actor", "agent")
        self.assertEqual(code, 2)
        self.assertEqual(res["error"]["code"], "invalid_args")

        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_ACTOR": "ignored"})
        self.assertEqual(code, 0)

        code, res, _ = self.run_crm("verify-audit", "--anchor-file", "   ")
        self.assertEqual(code, 2)
        self.assertEqual(res["error"]["code"], "invalid_args")

        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_EXPECT_MODE": "real"})
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "refused")
        self.assertNotIn("details", res["error"])

        # Empty chain anchored with --anchor-new writes db_id:0:<genesis>:0:0.
        anchor = Path(self.tmpdir.name) / "empty.anchor"
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(anchor), "--anchor-new")
        self.assertEqual(code, 0)
        self.assertEqual(
            res["data"],
            {
                "entries": 0,
                "head_hash": gen,
                "redacted": 0,
                "bad_count": 0,
                "bad_ids": [],
                "first_bad_id": None,
                "known_bad": 0,
                "new_bad_ids": [],
                "reconcile": {"status": "skipped", "checked": 0, "unverifiable": 0, "problems": []},
            },
        )
        self.assertEqual(anchor.read_text(encoding="utf-8"), f"{db_id}:0:{gen}:0:0\n")

        # Subsequent writes pass prefix check against empty-chain anchor and append line 2.
        self.create_contact(name="Alice", actor="agent-1")
        self.create_contact(name="Bob", actor="agent-2")
        code, st2, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        h2 = st2["data"]["head_hash"]

        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(anchor))
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 2)
        self.assertEqual(res["data"]["head_hash"], h2)
        self.assertEqual(res["data"]["known_bad"], 0)
        self.assertEqual(res["data"]["new_bad_ids"], [])
        self.assertEqual(
            anchor.read_text(encoding="utf-8").splitlines(),
            [f"{db_id}:0:{gen}:0:0", f"{db_id}:2:{h2}:0:0"],
        )

        # Re-running without new writes is idempotent (no duplicate line appended).
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(anchor))
        self.assertEqual(code, 0)
        self.assertEqual(
            anchor.read_text(encoding="utf-8").splitlines(),
            [f"{db_id}:0:{gen}:0:0", f"{db_id}:2:{h2}:0:0"],
        )

    def test_r3_p3_tamper_matrix(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        for i in range(1, 5):
            self.create_contact(name=f"Contact {i}", actor=f"actor-{i}")

        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st["data"]["db_id"]
        gen = crm_mod.genesis_hash(db_id, "demo")
        anchor_base = Path(self.tmpdir.name) / "p3.anchor"
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(anchor_base), "--anchor-new")
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 4)
        base_anchor_text = anchor_base.read_text(encoding="utf-8")

        def copy_db(label: str) -> str:
            dst = str(Path(self.tmpdir.name) / f"p3_{label}.db")
            shutil.copy2(self.db_path, dst)
            return dst

        # 1. Edit row 2 (caught without anchor); then also edit row 4 (continues past first break).
        db_edit = copy_db("edit")
        self._tamper_audit(
            db_edit,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered' WHERE id = 2"),
        )
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_edit})
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "hash_mismatch", "first_bad_id": 2, "bad_count": 1, "bad_ids": [2]},
        )
        self._tamper_audit(
            db_edit,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-4' WHERE id = 4"),
        )
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_edit})
        self.assertEqual(code, 1)
        self.assertEqual(
            res["error"]["details"],
            {"reason": "hash_mismatch", "first_bad_id": 2, "bad_count": 2, "bad_ids": [2, 4]},
        )

        # 2. Duplicate-key JSON rewrite on row 1 (caught without anchor).
        db_dup = copy_db("dupkey")
        def _dupkey(c: sqlite3.Connection) -> None:
            orig = c.execute("SELECT changes FROM audit_entries WHERE id = 1").fetchone()[0]
            rewritten = orig.replace('"name":', '"name": "Impostor", "name":', 1)
            self.assertEqual(json.dumps(json.loads(rewritten)), orig)
            self.assertNotEqual(rewritten, orig)
            c.execute("UPDATE audit_entries SET changes = ? WHERE id = 1", (rewritten,))
        self._tamper_audit(db_dup, ("audit_entries_no_update",), _dupkey)
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_dup})
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "hash_mismatch", "first_bad_id": 1, "bad_count": 1, "bad_ids": [1]},
        )

        # 3. Delete middle row 2 (caught without anchor as id_gap at id 3).
        db_del = copy_db("delete_middle")
        self._tamper_audit(
            db_del,
            ("audit_entries_no_delete",),
            lambda c: c.execute("DELETE FROM audit_entries WHERE id = 2"),
        )
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_del})
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "id_gap", "first_bad_id": 3, "bad_count": 1, "bad_ids": [3]},
        )

        # 4. Forged row k=2 with self-consistent hash (caught without anchor at k+1=3 as link_mismatch).
        db_forge = copy_db("forged_row")
        def _forge_row2(c: sqlite3.Connection) -> None:
            r2 = c.execute(
                "SELECT id, action, entity_type, entity_id, changes, created_at, prev_hash "
                "FROM audit_entries WHERE id = 2"
            ).fetchone()
            new_changes = json.dumps({"forged": True})
            new_ch = crm_mod.changes_digest(new_changes)
            new_h = crm_mod.audit_hash(
                r2[6],
                crm_mod.AuditRow(2, "forger", r2[1], r2[2], r2[3], new_ch, r2[5]),
            )
            c.execute(
                "UPDATE audit_entries SET actor = ?, changes = ?, changes_hash = ?, hash = ? WHERE id = 2",
                ("forger", new_changes, new_ch, new_h),
            )
        self._tamper_audit(db_forge, ("audit_entries_no_update",), _forge_row2)
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_forge})
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "link_mismatch", "first_bad_id": 3, "bad_count": 1, "bad_ids": [3]},
        )

        # 5. ID swap between rows 2 and 3 (caught without anchor).
        db_swap = copy_db("id_swap")
        def _swap_2_3(c: sqlite3.Connection) -> None:
            r2 = c.execute("SELECT * FROM audit_entries WHERE id = 2").fetchone()
            r3 = c.execute("SELECT * FROM audit_entries WHERE id = 3").fetchone()
            c.execute("DELETE FROM audit_entries WHERE id IN (2, 3)")
            cols = "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash)"
            c.execute(f"INSERT INTO audit_entries {cols} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (2, *r3[1:]))
            c.execute(f"INSERT INTO audit_entries {cols} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (3, *r2[1:]))
        self._tamper_audit(
            db_swap, ("audit_entries_no_delete", "audit_entries_append_only"), _swap_2_3,
        )
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_swap})
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(res["error"]["details"]["reason"], "link_mismatch")
        self.assertEqual(res["error"]["details"]["first_bad_id"], 2)
        self.assertIn(2, res["error"]["details"]["bad_ids"])
        self.assertIn(3, res["error"]["details"]["bad_ids"])

        # 6. Truncated tail: passes without anchor, caught WITH anchor (anchor_beyond_tail).
        db_trunc = copy_db("truncated")
        self._tamper_audit(
            db_trunc,
            ("audit_entries_no_delete",),
            lambda c: c.execute("DELETE FROM audit_entries WHERE id > 2"),
        )
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_trunc})
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 2)

        anchor_trunc = Path(self.tmpdir.name) / "trunc.anchor"
        anchor_trunc.write_text(base_anchor_text, encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(anchor_trunc), env_extra={"AGENT_CRM_DB": db_trunc},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "anchor_beyond_tail", "anchor_entries": 4, "line": 1},
        )
        self.assertEqual(anchor_trunc.read_text(encoding="utf-8"), base_anchor_text)

        # 7. Full rewrite: passes without anchor, caught WITH anchor (anchor_mismatch).
        db_rewrite = copy_db("full_rewrite")
        def _full_rewrite(c: sqlite3.Connection) -> None:
            c.execute("DELETE FROM audit_entries")
            prev = gen
            for i in range(1, 5):
                ch_txt = json.dumps({"rewritten": i})
                ch = crm_mod.changes_digest(ch_txt)
                ts = f"2026-12-07T01:00:0{i}Z"
                h = crm_mod.audit_hash(prev, crm_mod.AuditRow(i, "rewriter", "contact.add", "contact", i, ch, ts))
                c.execute(
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (i, "rewriter", "contact.add", "contact", i, ch_txt, ts, ch, prev, h),
                )
                prev = h
        self._tamper_audit(
            db_rewrite, ("audit_entries_no_delete", "audit_entries_append_only"), _full_rewrite,
        )
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_rewrite})
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 4)

        anchor_rw = Path(self.tmpdir.name) / "rw.anchor"
        anchor_rw.write_text(base_anchor_text, encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(anchor_rw), env_extra={"AGENT_CRM_DB": db_rewrite},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "anchor_mismatch", "anchor_entries": 4, "line": 1},
        )
        self.assertEqual(anchor_rw.read_text(encoding="utf-8"), base_anchor_text)

        # 8. Trigger dropped and not recreated -> damaged -> db_error.
        db_dmg = copy_db("dropped_trigger")
        conn = sqlite3.connect(db_dmg)
        conn.execute("DROP TRIGGER audit_entries_no_update")
        conn.commit()
        conn.close()
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_dmg})
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "db_error")
        self.assertNotIn("details", res["error"])

    def test_r3_anchor_malformed_foreign_known_bad_new_break_and_redaction(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        self.create_contact(name="Row One", actor="agent-1")

        code, st1, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st1["data"]["db_id"]
        h1 = st1["data"]["head_hash"]
        gen = crm_mod.genesis_hash(db_id, "demo")

        # Plain client inserts linked row 2 with garbage hash (allowed by trigger).
        c2 = json.dumps({"note": "buggy-client"})
        c2_h = crm_mod.changes_digest(c2)
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "INSERT INTO audit_entries "
            "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
            "VALUES (2, 'buggy', 'contact.add', 'contact', 99, ?, '2026-12-07T00:02:00Z', ?, ?, 'garbage-hash-row-2')",
            (c2, c2_h, h1),
        )
        conn.commit()
        conn.close()

        # Normal CLI write appends row 3 linked to row 2's stored hash.
        self.create_contact(name="Row Three", actor="agent-3")
        code, st3, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        h3 = st3["data"]["head_hash"]

        # Without anchor: audit_broken at id 2.
        code, res, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "hash_mismatch", "first_bad_id": 2, "bad_count": 1, "bad_ids": [2]},
        )

        # Existing empty (0-byte or whitespace-only) anchor file WITHOUT --anchor-new -> invalid_args.
        for label, payload in (("zero", b""), ("nl", b"\n"), ("ws", b"  \n\t\n")):
            empty_anchor = Path(self.tmpdir.name) / f"{label}.anchor"
            empty_anchor.write_bytes(payload)
            code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(empty_anchor))
            self.assertEqual(code, 2, f"{label} broken-chain empty anchor: {res}")
            self.assertEqual(res["error"]["code"], "invalid_args")
            self.assertNotIn("details", res["error"])
            self.assertEqual(empty_anchor.read_bytes(), payload)

        # Same for a clean chain: truncating an anchor file to 0 bytes or whitespace must NOT re-baseline
        # on plain verify, while --anchor-new treats both as fresh and overwrites with the baseline line.
        db_clean_empty = str(Path(self.tmpdir.name) / "clean_empty.db")
        code, _, _ = self.run_crm("init", env_extra={"AGENT_CRM_DB": db_clean_empty})
        self.assertEqual(code, 0)
        code, clean_st, _ = self.run_crm("status", env_extra={"AGENT_CRM_DB": db_clean_empty})
        self.assertEqual(code, 0)
        clean_db_id = clean_st["data"]["db_id"]
        clean_gen = clean_st["data"]["head_hash"]
        expected_clean_line = f"{clean_db_id}:0:{clean_gen}:0:0\n"
        for label, payload in (("clean_zero", b""), ("clean_nl", b"\n"), ("clean_ws", b"  \n\t\n")):
            empty_anchor = Path(self.tmpdir.name) / f"{label}.anchor"
            empty_anchor.write_bytes(payload)
            code, res, _ = self.run_crm(
                "verify-audit", "--anchor-file", str(empty_anchor), env_extra={"AGENT_CRM_DB": db_clean_empty},
            )
            self.assertEqual(code, 2, f"{label} clean-chain empty anchor: {res}")
            self.assertEqual(res["error"]["code"], "invalid_args")
            self.assertNotIn("details", res["error"])
            self.assertEqual(empty_anchor.read_bytes(), payload)

            code, res, _ = self.run_crm(
                "verify-audit", "--anchor-file", str(empty_anchor), "--anchor-new",
                env_extra={"AGENT_CRM_DB": db_clean_empty},
            )
            self.assertEqual(code, 0, f"{label} clean-chain --anchor-new: {res}")
            self.assertEqual(empty_anchor.read_text(encoding="utf-8"), expected_clean_line)

            # Subsequent plain verify succeeds against the overwritten baseline line.
            code, res, _ = self.run_crm(
                "verify-audit", "--anchor-file", str(empty_anchor), env_extra={"AGENT_CRM_DB": db_clean_empty},
            )
            self.assertEqual(code, 0, f"{label} follow-up verify: {res}")
            self.assertEqual(empty_anchor.read_text(encoding="utf-8"), expected_clean_line)

        # Anchor baseline with --anchor-new records B=1 and succeeds.
        known_anchor = Path(self.tmpdir.name) / "known.anchor"
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(known_anchor), "--anchor-new")
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 3)
        self.assertEqual(res["data"]["bad_count"], 1)
        self.assertEqual(res["data"]["bad_ids"], [2])
        self.assertEqual(res["data"]["known_bad"], 1)
        self.assertEqual(res["data"]["new_bad_ids"], [])
        self.assertEqual(known_anchor.read_text(encoding="utf-8"), f"{db_id}:3:{h3}:1:0\n")

        # Subsequent valid write advances the anchor (keeping B=1).
        db_adv = str(Path(self.tmpdir.name) / "adv.db")
        shutil.copy2(self.db_path, db_adv)
        adv_anchor = Path(self.tmpdir.name) / "adv.anchor"
        # Also test missing trailing newline on existing anchor file.
        adv_anchor.write_text(f"{db_id}:3:{h3}:1:0", encoding="utf-8")
        code, _, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Row Four", "--actor", "agent-4",
            env_extra={"AGENT_CRM_DB": db_adv},
        )
        self.assertEqual(code, 0)
        code, st4, _ = self.run_crm("status", env_extra={"AGENT_CRM_DB": db_adv})
        h4 = st4["data"]["head_hash"]
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(adv_anchor), env_extra={"AGENT_CRM_DB": db_adv},
        )
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["known_bad"], 1)
        self.assertEqual(res["data"]["new_bad_ids"], [])
        self.assertEqual(
            adv_anchor.read_text(encoding="utf-8").splitlines(),
            [f"{db_id}:3:{h3}:1:0", f"{db_id}:4:{h4}:1:0"],
        )

        # New break after N=3: returns new_break, new_bad_ids=[4], anchor file stays frozen (no line appended).
        db_nb = str(Path(self.tmpdir.name) / "new_break.db")
        shutil.copy2(db_adv, db_nb)
        self._tamper_audit(
            db_nb,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-4' WHERE id = 4"),
        )
        nb_anchor = Path(self.tmpdir.name) / "nb.anchor"
        nb_anchor.write_text(f"{db_id}:3:{h3}:1:0\n", encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(nb_anchor), env_extra={"AGENT_CRM_DB": db_nb},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {
                "reason": "new_break",
                "first_bad_id": 2,
                "bad_count": 2,
                "bad_ids": [2, 4],
                "known_bad": 1,
                "new_bad_ids": [4],
            },
        )
        self.assertEqual(nb_anchor.read_text(encoding="utf-8"), f"{db_id}:3:{h3}:1:0\n")

        # Starting a new anchor file after investigating new_break records B=2 and succeeds.
        nb_anchor2 = Path(self.tmpdir.name) / "nb2.anchor"
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(nb_anchor2), "--anchor-new", env_extra={"AGENT_CRM_DB": db_nb},
        )
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["known_bad"], 2)
        self.assertEqual(res["data"]["new_bad_ids"], [])
        self.assertEqual(nb_anchor2.read_text(encoding="utf-8"), f"{db_id}:4:{h4}:2:0\n")

        # Prefix B check: edit row 1 (<= N=3) without changing h3 -> fails B check with anchor_mismatch, no line appended.
        db_pref = str(Path(self.tmpdir.name) / "prefix_b.db")
        shutil.copy2(self.db_path, db_pref)
        self._tamper_audit(
            db_pref,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-1' WHERE id = 1"),
        )
        pref_anchor = Path(self.tmpdir.name) / "pref.anchor"
        pref_anchor.write_text(f"{db_id}:3:{h3}:1:0\n", encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(pref_anchor), env_extra={"AGENT_CRM_DB": db_pref},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "anchor_mismatch", "anchor_entries": 3, "line": 1},
        )
        self.assertEqual(pref_anchor.read_text(encoding="utf-8"), f"{db_id}:3:{h3}:1:0\n")

        # Invariant: repairing an old bad row at <= N cannot absorb a new break after N.
        db_r6 = str(Path(self.tmpdir.name) / "round6.db")
        code, _, _ = self.run_crm("init", env_extra={"AGENT_CRM_DB": db_r6})
        self.assertEqual(code, 0)
        for i in range(1, 5):
            self.run_crm(
                "contact", "add", "--kind", "person", "--name", f"R6 {i}", "--actor", f"r6-{i}",
                env_extra={"AGENT_CRM_DB": db_r6},
            )
        code, r6_st, _ = self.run_crm("status", env_extra={"AGENT_CRM_DB": db_r6})
        r6_id = r6_st["data"]["db_id"]
        conn = sqlite3.connect(db_r6)
        r6_h3 = conn.execute("SELECT hash FROM audit_entries WHERE id = 3").fetchone()[0]
        conn.close()
        # Pretend row 2 was bad when anchored at N=3 (B=1), then repaired (0 bad <= 3), while row 4 is now broken.
        self._tamper_audit(
            db_r6,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET actor = 'broken-4' WHERE id = 4"),
        )
        r6_anchor = Path(self.tmpdir.name) / "r6.anchor"
        r6_anchor.write_text(f"{r6_id}:3:{r6_h3}:1:0\n", encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(r6_anchor), env_extra={"AGENT_CRM_DB": db_r6},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {
                "reason": "new_break",
                "first_bad_id": 4,
                "bad_count": 1,
                "bad_ids": [4],
                "known_bad": 1,
                "new_bad_ids": [4],
            },
        )
        self.assertEqual(r6_anchor.read_text(encoding="utf-8"), f"{r6_id}:3:{r6_h3}:1:0\n")

        # Redaction (R check): tombstone at <= N fails old anchor's R check; fresh --anchor-new succeeds.
        db_red = str(Path(self.tmpdir.name) / "redact.db")
        code, _, _ = self.run_crm("init", env_extra={"AGENT_CRM_DB": db_red})
        self.assertEqual(code, 0)
        for i in range(1, 4):
            self.run_crm(
                "contact", "add", "--kind", "person", "--name", f"Red {i}", "--actor", f"red-{i}",
                env_extra={"AGENT_CRM_DB": db_red},
            )
        red_anchor = Path(self.tmpdir.name) / "red.anchor"
        code, _, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(red_anchor), "--anchor-new", env_extra={"AGENT_CRM_DB": db_red},
        )
        self.assertEqual(code, 0)
        red_anchor_before = red_anchor.read_text(encoding="utf-8")
        self._tamper_audit(
            db_red,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET changes = ? WHERE id = 2", (crm_mod.TOMBSTONE_CHANGES,)),
        )
        # Unanchored verify-audit passes with redacted=1.
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_red})
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["redacted"], 1)
        # Old anchor fails R check with anchor_mismatch and no line appended.
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(red_anchor), env_extra={"AGENT_CRM_DB": db_red},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "anchor_mismatch", "anchor_entries": 3, "line": 1},
        )
        self.assertEqual(red_anchor.read_text(encoding="utf-8"), red_anchor_before)
        # New anchor file records R=1 and succeeds.
        red_anchor2 = Path(self.tmpdir.name) / "red2.anchor"
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(red_anchor2), "--anchor-new", env_extra={"AGENT_CRM_DB": db_red},
        )
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["redacted"], 1)
        self.assertTrue(red_anchor2.read_text(encoding="utf-8").strip().endswith(":0:1"))

        # Malformed anchor lines (with exact 1-based line numbers) & foreign db_id (refused, no details).
        # Per-line checks run BEFORE new_break (db_nb has a new_break at id 4).
        bad_lines: list[bytes] = [
            b"not-an-anchor",
            f"ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ:1:{h1}:0:0".encode(),
            f"{db_id}:01:{h1}:0:0".encode(),
            f"{db_id}:-1:{h1}:0:0".encode(),
            f"{db_id}:1::0:0".encode(),
            f"{db_id}:0:{gen}:1:0".encode(),
            f"{db_id}:1:{h1}:0:2".encode(),
            f" {db_id}:1:{h1}:0:0".encode(),
            b"",
            b"\xff\xfe",
            f"{db_id}:{'1' + '0' * 18}:{h1}:0:0".encode(),
            f"{db_id}:{'9' * 5000}:{h1}:0:0".encode(),
            f"{db_id}:1:{h1}:{'9' * 5000}:0".encode(),
            f"{db_id}:1:{h1}:0:{'9' * 5000}".encode(),
        ]
        for idx, bad_line in enumerate(bad_lines):
            mal_path = Path(self.tmpdir.name) / f"mal_{idx}.anchor"
            # Put a valid line 1 first, malformed on line 2.
            mal_bytes = f"{db_id}:1:{h1}:0:0\n".encode("utf-8") + bad_line + b"\n"
            mal_path.write_bytes(mal_bytes)
            code, res, _ = self.run_crm(
                "verify-audit", "--anchor-file", str(mal_path), env_extra={"AGENT_CRM_DB": db_nb},
            )
            self.assertEqual(code, 1, f"bad_line {idx}: {bad_line!r}")
            self.assertEqual(res["error"]["code"], "audit_broken", f"bad_line {idx}: {res}")
            self.assertEqual(
                res["error"]["details"],
                {"reason": "anchor_malformed", "anchor_entries": None, "line": 2},
                f"bad_line {idx}: {res}",
            )
            self.assertEqual(mal_path.read_bytes(), mal_bytes)

        # Max 18-digit N is accepted as a valid integer and fails as anchor_beyond_tail (not malformed).
        max18_path = Path(self.tmpdir.name) / "max18.anchor"
        max18_n = 999_999_999_999_999_999
        max18_path.write_text(f"{db_id}:{max18_n}:{h1}:0:0\n", encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(max18_path), env_extra={"AGENT_CRM_DB": db_nb},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "anchor_beyond_tail", "anchor_entries": max18_n, "line": 1},
        )

        # Foreign db_id on line 2 -> refused (exit 1, no error.details), running before new_break.
        foreign_id = "f" * 32 if db_id != "f" * 32 else "0" * 32
        for_path = Path(self.tmpdir.name) / "foreign.anchor"
        for_text = f"{db_id}:1:{h1}:0:0\n{foreign_id}:3:{h3}:1:0\n"
        for_path.write_text(for_text, encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(for_path), env_extra={"AGENT_CRM_DB": db_nb},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "refused")
        self.assertNotIn("details", res["error"])
        self.assertEqual(for_path.read_text(encoding="utf-8"), for_text)

        # bad_count uncapped vs bad_ids and new_bad_ids capped at 100.
        db_cap = str(Path(self.tmpdir.name) / "cap105.db")
        code, _, _ = self.run_crm("init", env_extra={"AGENT_CRM_DB": db_cap})
        self.assertEqual(code, 0)
        self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Seed 1", "--actor", "a",
            env_extra={"AGENT_CRM_DB": db_cap},
        )
        cap_anchor = Path(self.tmpdir.name) / "cap.anchor"
        code, _, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(cap_anchor), "--anchor-new", env_extra={"AGENT_CRM_DB": db_cap},
        )
        self.assertEqual(code, 0)
        code, st_cap, _ = self.run_crm("status", env_extra={"AGENT_CRM_DB": db_cap})
        prev = st_cap["data"]["head_hash"]
        conn = sqlite3.connect(db_cap)
        for row_id in range(2, 107):
            c_txt = json.dumps({"n": row_id})
            c_h = crm_mod.changes_digest(c_txt)
            bad_h = f"bad-hash-{row_id}"
            conn.execute(
                "INSERT INTO audit_entries "
                "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                "VALUES (?, 'buggy', 'contact.add', 'contact', ?, ?, '2026-12-07T00:00:00Z', ?, ?, ?)",
                (row_id, row_id, c_txt, c_h, prev, bad_h),
            )
            prev = bad_h
        conn.commit()
        conn.close()
        code, res, _ = self.run_crm("verify-audit", env_extra={"AGENT_CRM_DB": db_cap})
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["details"]["bad_count"], 105)
        self.assertEqual(len(res["error"]["details"]["bad_ids"]), 100)
        self.assertEqual(res["error"]["details"]["first_bad_id"], 2)

        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(cap_anchor), env_extra={"AGENT_CRM_DB": db_cap},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["details"]["reason"], "new_break")
        self.assertEqual(res["error"]["details"]["bad_count"], 105)
        self.assertEqual(len(res["error"]["details"]["bad_ids"]), 100)
        self.assertEqual(res["error"]["details"]["known_bad"], 0)
        self.assertEqual(len(res["error"]["details"]["new_bad_ids"]), 100)
        self.assertEqual(res["error"]["details"]["new_bad_ids"][0], 2)
        self.assertEqual(res["error"]["details"]["new_bad_ids"][-1], 101)

        # Forged id <= 0 row after N=0 empty-chain anchor is at position 1 > 0 -> caught as new_break (not skipped).
        db_neg = str(Path(self.tmpdir.name) / "neg_id.db")
        code, _, _ = self.run_crm("init", env_extra={"AGENT_CRM_DB": db_neg})
        self.assertEqual(code, 0)
        neg_anchor = Path(self.tmpdir.name) / "neg.anchor"
        code, _, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(neg_anchor), "--anchor-new", env_extra={"AGENT_CRM_DB": db_neg},
        )
        self.assertEqual(code, 0)
        self._tamper_audit(
            db_neg,
            ("audit_entries_append_only",),
            lambda c: c.execute(
                "INSERT INTO audit_entries "
                "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                "VALUES (-1, 'forger', 'contact.add', 'contact', 1, '{}', '2026-12-07T00:00:00Z', 'c', 'p', 'h')"
            ),
        )
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(neg_anchor), env_extra={"AGENT_CRM_DB": db_neg},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {
                "reason": "new_break",
                "first_bad_id": -1,
                "bad_count": 1,
                "bad_ids": [-1],
                "known_bad": 0,
                "new_bad_ids": [-1],
            },
        )

    def test_r3_anchor_gap_baseline_by_position(self) -> None:
        self.init_db()
        for i in range(1, 6):
            self.create_contact(name=f"Gap Contact {i}", actor=f"gap-{i}")

        code, st5, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st5["data"]["db_id"]
        h5 = st5["data"]["head_hash"]

        # Delete id 2 via plain sqlite (drop+recreate delete trigger).
        # Remaining rows in id order: ids [1, 3, 4, 5] (4 entries; 4th entry is id 5 with hash h5).
        self._tamper_audit(
            self.db_path,
            ("audit_entries_no_delete",),
            lambda c: c.execute("DELETE FROM audit_entries WHERE id = 2"),
        )

        # Unanchored verify-audit reports audit_broken for the known id_gap at id 3.
        code, res, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "id_gap", "first_bad_id": 3, "bad_count": 1, "bad_ids": [3]},
        )

        # Baseline with --anchor-new writes N=4 (entry count), H=h5 (4th entry in id order), B=1, R=0.
        gap_anchor = Path(self.tmpdir.name) / "gap.anchor"
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(gap_anchor), "--anchor-new")
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 4)
        self.assertEqual(res["data"]["head_hash"], h5)
        self.assertEqual(res["data"]["bad_count"], 1)
        self.assertEqual(res["data"]["bad_ids"], [3])
        self.assertEqual(res["data"]["first_bad_id"], 3)
        self.assertEqual(res["data"]["known_bad"], 1)
        self.assertEqual(res["data"]["new_bad_ids"], [])
        self.assertEqual(gap_anchor.read_text(encoding="utf-8"), f"{db_id}:4:{h5}:1:0\n")

        # Immediate re-verify against the anchor passes (idempotent, no anchor failure).
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(gap_anchor))
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 4)
        self.assertEqual(res["data"]["bad_count"], 1)
        self.assertEqual(res["data"]["bad_ids"], [3])
        self.assertEqual(res["data"]["known_bad"], 1)
        self.assertEqual(res["data"]["new_bad_ids"], [])
        self.assertEqual(gap_anchor.read_text(encoding="utf-8").splitlines(), [f"{db_id}:4:{h5}:1:0"])

        # Append a new entry via CLI (creates id 6, position 5).
        self.create_contact(name="Gap Contact 6", actor="gap-6")
        code, st6, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        h6 = st6["data"]["head_hash"]

        # Unanchored verify-audit is still audit_broken for the known gap.
        code, res, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(res["error"]["details"]["reason"], "id_gap")

        # Anchored re-verify passes with no anchor failure and appends line 2 (N=5, H=h6, B=1, R=0).
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(gap_anchor))
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 5)
        self.assertEqual(res["data"]["head_hash"], h6)
        self.assertEqual(res["data"]["bad_count"], 1)
        self.assertEqual(res["data"]["bad_ids"], [3])
        self.assertEqual(res["data"]["known_bad"], 1)
        self.assertEqual(res["data"]["new_bad_ids"], [])
        self.assertEqual(
            gap_anchor.read_text(encoding="utf-8").splitlines(),
            [f"{db_id}:4:{h5}:1:0", f"{db_id}:5:{h6}:1:0"],
        )

        # Re-verify again with both anchor lines present: passes, no new anchor failure, idempotent.
        code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(gap_anchor))
        self.assertEqual(code, 0)
        self.assertEqual(res["data"]["entries"], 5)
        self.assertEqual(res["data"]["known_bad"], 1)
        self.assertEqual(res["data"]["new_bad_ids"], [])
        self.assertEqual(
            gap_anchor.read_text(encoding="utf-8").splitlines(),
            [f"{db_id}:4:{h5}:1:0", f"{db_id}:5:{h6}:1:0"],
        )

        # Prefix B/R checks and new_bad_ids use position N=4 (ids 1, 3, 4, 5), not row_id <= 4.
        # Editing id=5 (position 4 <= 4, row_id=5 > 4) fails prefix B check on line 1 (anchor_mismatch).
        db_pos_b = str(Path(self.tmpdir.name) / "gap_pos_b.db")
        shutil.copy2(self.db_path, db_pos_b)
        self._tamper_audit(
            db_pos_b,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-5' WHERE id = 5"),
        )
        pos_b_anchor = Path(self.tmpdir.name) / "gap_pos_b.anchor"
        pos_b_anchor.write_text(f"{db_id}:4:{h5}:1:0\n", encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(pos_b_anchor), env_extra={"AGENT_CRM_DB": db_pos_b},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "anchor_mismatch", "anchor_entries": 4, "line": 1},
        )

        # Redacting id=5 (position 4 <= 4, row_id=5 > 4) fails prefix R check on line 1 (anchor_mismatch).
        db_pos_r = str(Path(self.tmpdir.name) / "gap_pos_r.db")
        shutil.copy2(self.db_path, db_pos_r)
        self._tamper_audit(
            db_pos_r,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET changes = '{\"redacted\":true}' WHERE id = 5"),
        )
        pos_r_anchor = Path(self.tmpdir.name) / "gap_pos_r.anchor"
        pos_r_anchor.write_text(f"{db_id}:4:{h5}:1:0\n", encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(pos_r_anchor), env_extra={"AGENT_CRM_DB": db_pos_r},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {"reason": "anchor_mismatch", "anchor_entries": 4, "line": 1},
        )

        # Editing id=6 (position 5 > 4) fails with new_break and new_bad_ids=[6].
        db_pos_nb = str(Path(self.tmpdir.name) / "gap_pos_nb.db")
        shutil.copy2(self.db_path, db_pos_nb)
        self._tamper_audit(
            db_pos_nb,
            ("audit_entries_no_update",),
            lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-6' WHERE id = 6"),
        )
        pos_nb_anchor = Path(self.tmpdir.name) / "gap_pos_nb.anchor"
        pos_nb_anchor.write_text(f"{db_id}:4:{h5}:1:0\n", encoding="utf-8")
        code, res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(pos_nb_anchor), env_extra={"AGENT_CRM_DB": db_pos_nb},
        )
        self.assertEqual(code, 1)
        self.assertEqual(res["error"]["code"], "audit_broken")
        self.assertEqual(
            res["error"]["details"],
            {
                "reason": "new_break",
                "first_bad_id": 3,
                "bad_count": 2,
                "bad_ids": [3, 6],
                "known_bad": 1,
                "new_bad_ids": [6],
            },
        )
        self.assertEqual(pos_nb_anchor.read_text(encoding="utf-8"), f"{db_id}:4:{h5}:1:0\n")

    def test_r3_verify_audit_single_read_transaction_snapshot(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        self.create_contact(name="Snap One", actor="snap-1")
        self.create_contact(name="Snap Two", actor="snap-2")
        code, st_before, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        h2_before = st_before["data"]["head_hash"]

        # Switch to WAL mode so a concurrent reset can commit between meta read and row fetch
        # without deadlocking against the open deferred read transaction.
        conn = sqlite3.connect(self.db_path)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.commit()
        conn.close()

        target = crm_mod.Target(path=self.db_path, explicit=True, path_ok_for_real=False)
        orig_classify = crm_mod.classify
        orig_read_db_info = crm_mod.read_db_info
        orig_fetch_rows = crm_mod.fetch_audit_chain_rows
        tx_states: list[tuple[str, bool]] = []
        verify_conn: list[sqlite3.Connection] = []
        reset_ran = False

        def wrapped_classify(c: sqlite3.Connection) -> str:
            res = orig_classify(c)
            if not verify_conn:
                verify_conn.append(c)
            if c is verify_conn[0]:
                tx_states.append(("classify", c.in_transaction))
            return res

        def wrapped_read_db_info(c: sqlite3.Connection) -> Any:
            if verify_conn and c is verify_conn[0]:
                tx_states.append(("read_db_info", c.in_transaction))
            return orig_read_db_info(c)

        def wrapped_fetch_rows(c: sqlite3.Connection) -> Any:
            nonlocal reset_ran
            if verify_conn and c is verify_conn[0]:
                tx_states.append(("fetch_rows_before_reset", c.in_transaction))
            if not reset_ran:
                reset_ran = True
                # Force a full reset (new db_id + new genesis + 1 reset row) mid-verify.
                crm_mod.handle_reset({"yes": True}, "racer", target)
            return orig_fetch_rows(c)

        crm_mod.classify = wrapped_classify
        crm_mod.read_db_info = wrapped_read_db_info
        crm_mod.fetch_audit_chain_rows = wrapped_fetch_rows
        try:
            mode, data = crm_mod.handle_verify_audit({"anchor_file": None, "anchor_new": False}, None, target)
        finally:
            crm_mod.classify = orig_classify
            crm_mod.read_db_info = orig_read_db_info
            crm_mod.fetch_audit_chain_rows = orig_fetch_rows

        self.assertTrue(reset_ran)
        self.assertEqual(mode, "demo")
        # Must see the consistent pre-reset snapshot (2 entries, h2_before, 0 breaks), not link_mismatch.
        self.assertEqual(data["entries"], 2)
        self.assertEqual(data["head_hash"], h2_before)
        self.assertEqual(data["bad_count"], 0)
        # All three reads happened inside the same active deferred read transaction.
        self.assertEqual(
            tx_states,
            [
                ("classify", True),
                ("read_db_info", True),
                ("fetch_rows_before_reset", True),
            ],
        )

        # A subsequent verify-audit cleanly sees the post-reset snapshot (1 reset entry).
        code, res_after, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 0)
        self.assertEqual(res_after["data"]["entries"], 1)
        self.assertEqual(res_after["data"]["bad_count"], 0)

    def test_r3_unanchorable_head_hash_message_and_unblock(self) -> None:
        crm_mod = self._load_crm_module()
        for label, bad_hash in (("colon", "bad:hash"), ("empty", "")):
            db_path = str(Path(self.tmpdir.name) / f"unanchorable_{label}.db")
            code, _, _ = self.run_crm("init", env_extra={"AGENT_CRM_DB": db_path})
            self.assertEqual(code, 0)
            code, _, _ = self.run_crm(
                "contact", "add", "--kind", "person", "--name", "Seed", "--actor", "a",
                env_extra={"AGENT_CRM_DB": db_path},
            )
            self.assertEqual(code, 0)
            code, st1, _ = self.run_crm("status", env_extra={"AGENT_CRM_DB": db_path})
            self.assertEqual(code, 0)
            h1 = st1["data"]["head_hash"]

            c2 = json.dumps({"note": label})
            c2_h = crm_mod.changes_digest(c2)
            conn = sqlite3.connect(db_path)
            conn.execute(
                "INSERT INTO audit_entries "
                "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                "VALUES (2, 'buggy', 'contact.add', 'contact', 99, ?, '2026-12-07T00:02:00Z', ?, ?, ?)",
                (c2, c2_h, h1, bad_hash),
            )
            conn.commit()
            conn.close()

            anchor_path = Path(self.tmpdir.name) / f"unanchorable_{label}.anchor"
            code, res, _ = self.run_crm(
                "verify-audit", "--anchor-file", str(anchor_path), "--anchor-new",
                env_extra={"AGENT_CRM_DB": db_path},
            )
            self.assertEqual(code, 1)
            self.assertEqual(res["error"]["code"], "audit_broken")
            self.assertIn("cannot be anchored", res["error"]["message"])
            self.assertIn("appending another audit row", res["error"]["message"])
            self.assertFalse(anchor_path.exists())

            # Appending another audit row (any write) unblocks anchoring.
            code, _, _ = self.run_crm(
                "contact", "add", "--kind", "person", "--name", "Unblock", "--actor", "a",
                env_extra={"AGENT_CRM_DB": db_path},
            )
            self.assertEqual(code, 0)
            code, res, _ = self.run_crm(
                "verify-audit", "--anchor-file", str(anchor_path), "--anchor-new",
                env_extra={"AGENT_CRM_DB": db_path},
            )
            self.assertEqual(code, 0)
            self.assertEqual(res["data"]["entries"], 3)
            self.assertEqual(res["data"]["known_bad"], 1)
            self.assertTrue(anchor_path.exists())

    @skip_perf_on_ci
    def test_r3_verify_10k_entries_perf_under_2s(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        code, st, _ = self.run_crm("status")
        self.assertEqual(code, 0)
        db_id = st["data"]["db_id"]
        gen = crm_mod.genesis_hash(db_id, "demo")

        conn = crm_mod.connect_sqlite(self.db_path)
        prev = gen
        batch = []
        ts = "2026-12-07T12:00:00Z"
        for i in range(1, 10001):
            changes_txt = json.dumps({"id": i, "kind": "person", "name": f"Perf {i}", "email": None, "created_at": ts})
            c_hash = crm_mod.changes_digest(changes_txt)
            row_hash = crm_mod.audit_hash(
                prev, crm_mod.AuditRow(i, "perf-agent", "contact.add", "contact", i, c_hash, ts),
            )
            batch.append((i, "perf-agent", "contact.add", "contact", i, changes_txt, ts, c_hash, prev, row_hash))
            prev = row_hash
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.executemany(
                "INSERT INTO audit_entries "
                "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                batch,
            )
            conn.execute("COMMIT")

            t0 = time.perf_counter()
            rows = crm_mod.fetch_audit_chain_rows(conn)
            chain_res = crm_mod.verify_chain(rows, gen)
            inproc_s = time.perf_counter() - t0
        finally:
            conn.close()

        self.assertTrue(chain_res.ok)
        self.assertEqual(chain_res.entries, 10000)
        self.assertEqual(chain_res.head_hash, prev)

        t1 = time.perf_counter()
        code, cli_res, _ = self.run_crm("verify-audit")
        cli_s = time.perf_counter() - t1

        print(
            f"test_r3_verify_10k_entries_perf_under_2s: inproc={inproc_s:.4f}s cli={cli_s:.4f}s (limit < 2.0s)"
        )
        self.assertEqual(code, 0)
        self.assertTrue(cli_res["ok"])
        self.assertEqual(cli_res["data"]["entries"], 10000)
        self.assertEqual(cli_res["data"]["head_hash"], prev)
        self.assertEqual(cli_res["data"]["bad_count"], 0)
        self.assertLess(inproc_s, 2.0, f"in-process 10k verify took {inproc_s:.4f}s >= 2.0s")
        self.assertLess(cli_s, 2.0, f"CLI verify-audit 10k took {cli_s:.4f}s >= 2.0s")

    def _make_checkout_copy(self, name: str = "checkout", include_demo: bool = True) -> Path:
        checkout = Path(self.tmpdir.name) / name
        checkout.mkdir()
        shutil.copy2(CRM_BIN, checkout / "crm")
        (checkout / "crm").chmod(0o755)
        if include_demo:
            shutil.copy2(DEMO_JSON, checkout / "demo.json")
        return checkout

    def test_r4_init_real_empty_schema_file_modes_and_readme_loop(self) -> None:
        checkout = self._make_checkout_copy("r4_loop_checkout", include_demo=False)
        outside = Path(self.tmpdir.name) / "r4_outside"
        outside.mkdir(mode=0o755)
        outside_mode_before = os.stat(outside).st_mode & 0o777
        real_db = outside / "new_parent" / "nested" / "real.db"

        prev_umask = os.umask(0o022)
        try:
            code, res, _ = self.run_crm(
                "init", "--mode", "real",
                crm_bin=checkout / "crm",
                cwd=str(checkout),
                db_path=str(real_db),
            )
        finally:
            os.umask(prev_umask)

        self.assertEqual(code, 0, res)
        self.assertTrue(res["ok"])
        self.assertEqual(res["command"], "init")
        self.assertEqual(res["mode"], "real")
        self.assertEqual(
            res["data"],
            {
                "db_path": os.path.abspath(str(real_db)),
                "created": True,
                "contacts": 0,
                "notes": 0,
                "followups": 0,
                "tiers": 0,
                "audit_entries": 0,
            },
        )
        # File mode 0600, newly created parent dirs 0700, pre-existing parent unchanged.
        self.assertEqual(os.stat(real_db).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(outside / "new_parent").st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(outside / "new_parent" / "nested").st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(outside).st_mode & 0o777, outside_mode_before)

        # status reports mode='real', path_ok=True, counts=0.
        code, st, _ = self.run_crm(
            "status", crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, st)
        self.assertEqual(st["mode"], "real")
        self.assertEqual(st["data"]["kind"], "current")
        self.assertEqual(st["data"]["mode"], "real")
        self.assertEqual(st["data"]["schema_version"], 5)
        self.assertTrue(st["data"]["path_ok"])
        self.assertTrue(st["data"]["expect_mode_ok"])
        self.assertEqual(st["data"]["contacts"], 0)

        # Idempotent plain init and init --mode real keep mode='real'; init --mode demo refused.
        for argv in (("init",), ("init", "--mode", "real")):
            code, r_idemp, _ = self.run_crm(
                *argv, crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
            )
            self.assertEqual(code, 0, f"argv={argv}: {r_idemp}")
            self.assertEqual(r_idemp["mode"], "real")
            self.assertFalse(r_idemp["data"]["created"])

        before_bytes = real_db.read_bytes()
        code, err_demo, _ = self.run_crm(
            "init", "--mode", "demo",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 1)
        self.assertEqual(err_demo["error"]["code"], "refused")
        self.assertEqual(real_db.read_bytes(), before_bytes)

        # Run the README loop against the real DB with AGENT_CRM_EXPECT_MODE=real.
        env = {"AGENT_CRM_ACTOR": "outreach-agent", "AGENT_CRM_EXPECT_MODE": "real"}
        code, c_res, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Ada Lovelace", "--email", "ada@example.com",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db), env_extra=env,
        )
        self.assertEqual(code, 0, c_res)
        self.assertEqual(c_res["mode"], "real")
        cid = c_res["data"]["contact"]["id"]
        self.assertEqual(cid, 1)

        code, n_res, _ = self.run_crm(
            "note", "add", "--contact", str(cid), "--channel", "email", "--body", "Sent scope.",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db), env_extra=env,
        )
        self.assertEqual(code, 0, n_res)
        self.assertEqual(n_res["mode"], "real")

        code, f_res, _ = self.run_crm(
            "followup", "add", "--contact", str(cid), "--summary", "Review reply", "--due", "2026-01-01",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db), env_extra=env,
        )
        self.assertEqual(code, 0, f_res)
        self.assertEqual(f_res["mode"], "real")
        fid = f_res["data"]["followup"]["id"]

        code, due_res, _ = self.run_crm(
            "followup", "due",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db), env_extra=env,
        )
        self.assertEqual(code, 0, due_res)
        self.assertEqual(due_res["mode"], "real")
        self.assertEqual([item["id"] for item in due_res["data"]["followups"]], [fid])

        code, show_res, _ = self.run_crm(
            "contact", "show", str(cid),
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db), env_extra=env,
        )
        self.assertEqual(code, 0, show_res)
        self.assertEqual(show_res["mode"], "real")
        self.assertEqual(len(show_res["data"]["notes"]), 1)
        self.assertEqual(len(show_res["data"]["followups"]), 1)

        code, cl_res, _ = self.run_crm(
            "followup", "close", str(fid), "--actor", "triage-agent",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db), env_extra=env,
        )
        self.assertEqual(code, 0, cl_res)
        self.assertEqual(cl_res["mode"], "real")

        code, au_res, _ = self.run_crm(
            "audit",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db), env_extra=env,
        )
        self.assertEqual(code, 0, au_res)
        self.assertEqual(au_res["mode"], "real")
        self.assertEqual(len(au_res["data"]["entries"]), 4)

        anchor_out = outside / "real.anchor"
        code, va_res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(anchor_out), "--anchor-new",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db), env_extra=env,
        )
        self.assertEqual(code, 0, va_res)
        self.assertEqual(va_res["mode"], "real")
        self.assertEqual(va_res["data"]["entries"], 4)
        self.assertTrue(anchor_out.exists())

    def test_r4_init_real_refusals_env_zero_byte_demo_and_expect_mode(self) -> None:
        checkout = self._make_checkout_copy("r4_refuse_checkout")
        outside = Path(self.tmpdir.name) / "r4_refuse_outside"
        outside.mkdir()

        # 1. Unset or empty AGENT_CRM_DB -> refused, no data/crm.db created.
        for db_env in (None, ""):
            code, err, _ = self.run_crm(
                "init", "--mode", "real",
                crm_bin=checkout / "crm", cwd=str(checkout),
                env_extra={"AGENT_CRM_DB": db_env},
            )
            self.assertEqual(code, 1, err)
            self.assertEqual(err["error"]["code"], "refused")
            self.assertFalse((checkout / "data" / "crm.db").exists())

        # 2. Relative AGENT_CRM_DB (even from an outside CWD) -> refused, no file created.
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(outside),
            env_extra={"AGENT_CRM_DB": "rel_real.db"},
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertFalse((outside / "rel_real.db").exists())

        # 3. Existing zero-byte file -> refused with hint to remove, file stays 0 bytes.
        zero_db = outside / "zero.db"
        zero_db.write_bytes(b"")
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(zero_db),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertIn("remove", err["error"]["message"].lower())
        self.assertTrue(zero_db.exists())
        self.assertEqual(zero_db.read_bytes(), b"")

        # Demo init on a zero-byte file stays unchanged (succeeds).
        code, demo_z, _ = self.run_crm(
            "init", crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(zero_db),
        )
        self.assertEqual(code, 0, demo_z)
        self.assertEqual(demo_z["mode"], "demo")
        self.assertTrue(demo_z["data"]["created"])

        # 4. Existing demo DB with init --mode real -> refused, bytes unchanged.
        demo_bytes = zero_db.read_bytes()
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(zero_db),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(zero_db.read_bytes(), demo_bytes)

        # 5. Dangling symlink outside repo -> refused, target not created.
        dangling_target = outside / "dangling_target.db"
        dangling_link = outside / "dangling_link.db"
        os.symlink(str(dangling_target), str(dangling_link))
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(dangling_link),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertFalse(dangling_target.exists())

        # 6. AGENT_CRM_EXPECT_MODE=demo on init --mode real -> refused, no dir/file created.
        expect_db = outside / "expect_dir" / "real.db"
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(expect_db),
            env_extra={"AGENT_CRM_EXPECT_MODE": "demo"},
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertFalse((outside / "expect_dir").exists())

        # 7. Precedence: invalid --mode returns invalid_args (exit 2), directory returns db_error.
        code, err, _ = self.run_crm(
            "init", "--mode", "staging",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(outside / "bad_mode.db"),
        )
        self.assertEqual(code, 2, err)
        self.assertEqual(err["error"]["code"], "invalid_args")

        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(outside),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "db_error")

    def test_r4_in_repo_case_variant_symlink_and_hardlink_refused(self) -> None:
        checkout = self._make_checkout_copy("r4_paths_checkout")
        outside = Path(self.tmpdir.name) / "r4_paths_outside"
        outside.mkdir()
        real_db = outside / "real.db"

        code, res, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, res)
        real_bytes = real_db.read_bytes()

        # 1. Direct path inside repo (and nested non-existent dir) -> refused, nothing created.
        in_repo_new = checkout / "sub" / "real.db"
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(in_repo_new),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertFalse((checkout / "sub").exists())

        # Double-slash path inside repo -> refused.
        dbl_in_repo = "/" + os.path.realpath(str(checkout / "dbl_real.db"))
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=dbl_in_repo,
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertFalse((checkout / "dbl_real.db").exists())

        # 2. Case-variant path inside repo (on case-insensitive volume).
        real_checkout = Path(os.path.realpath(str(checkout)))
        case_checkout = real_checkout.parent / real_checkout.name.swapcase()
        if case_checkout.exists() and os.path.samefile(str(case_checkout), str(real_checkout)):
            case_new = case_checkout / "case_real.db"
            code, err, _ = self.run_crm(
                "init", "--mode", "real",
                crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(case_new),
            )
            self.assertEqual(code, 1, err)
            self.assertEqual(err["error"]["code"], "refused")
            self.assertFalse((checkout / "case_real.db").exists())

        # 3. In-repo symlink to outside real DB + in-repo directory symlink -> refused; status path_ok=False.
        in_repo_link = checkout / "link_real.db"
        os.symlink(str(real_db), str(in_repo_link))
        code, err, _ = self.run_crm(
            "contact", "list",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(in_repo_link),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(real_db.read_bytes(), real_bytes)

        code, st, _ = self.run_crm(
            "status",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(in_repo_link),
        )
        self.assertEqual(code, 0, st)
        self.assertEqual(st["mode"], "real")
        self.assertFalse(st["data"]["path_ok"])

        in_repo_dir_link = checkout / "link_outside_dir"
        os.symlink(str(outside), str(in_repo_dir_link))
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(in_repo_dir_link / "via_dir_link.db"),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertFalse((outside / "via_dir_link.db").exists())

        # Outside symlink pointing inside repo (dangling) -> refused.
        out_to_repo_link = outside / "escape_into_repo.db"
        os.symlink(str(checkout / "escaped.db"), str(out_to_repo_link))
        code, err, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(out_to_repo_link),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertFalse((checkout / "escaped.db").exists())

        # 4. Relative AGENT_CRM_DB to existing outside real DB -> refused; status path_ok=False.
        code, err, _ = self.run_crm(
            "contact", "list",
            crm_bin=checkout / "crm", cwd=str(outside),
            env_extra={"AGENT_CRM_DB": "real.db"},
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(real_db.read_bytes(), real_bytes)

        code, st, _ = self.run_crm(
            "status",
            crm_bin=checkout / "crm", cwd=str(outside),
            env_extra={"AGENT_CRM_DB": "real.db"},
        )
        self.assertEqual(code, 0, st)
        self.assertEqual(st["mode"], "real")
        self.assertFalse(st["data"]["path_ok"])

        # 5. Hardlinked real DB (st_nlink == 2) -> refused even at outside path; status path_ok=False.
        hl_db = outside / "real_hardlink.db"
        os.link(str(real_db), str(hl_db))
        try:
            code, err, _ = self.run_crm(
                "contact", "list",
                crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
            )
            self.assertEqual(code, 1, err)
            self.assertEqual(err["error"]["code"], "refused")
            self.assertEqual(real_db.read_bytes(), real_bytes)

            code, err_init, _ = self.run_crm(
                "init",
                crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
            )
            self.assertEqual(code, 1, err_init)
            self.assertEqual(err_init["error"]["code"], "refused")

            code, st, _ = self.run_crm(
                "status",
                crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
            )
            self.assertEqual(code, 0, st)
            self.assertEqual(st["mode"], "real")
            self.assertFalse(st["data"]["path_ok"])
        finally:
            hl_db.unlink()

    def test_r4_real_db_copied_into_data_refused_for_all_commands_except_status(self) -> None:
        crm_mod = self._load_crm_module()
        checkout = self._make_checkout_copy("r4_data_copy_checkout")
        outside = Path(self.tmpdir.name) / "r4_data_copy_outside"
        outside.mkdir()
        real_db = outside / "real.db"

        code, res, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, res)
        code, c_res, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Real Person", "--actor", "ops",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, c_res)
        cid = c_res["data"]["contact"]["id"]
        code, f_res, _ = self.run_crm(
            "followup", "add", "--contact", str(cid), "--summary", "Follow up", "--due", "2026-12-01", "--actor", "ops",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, f_res)
        fid = f_res["data"]["followup"]["id"]

        # Copy real DB into <checkout>/data/crm.db and run with AGENT_CRM_DB unset.
        (checkout / "data").mkdir()
        copied_db = checkout / "data" / "crm.db"
        shutil.copy2(real_db, copied_db)
        before_bytes = copied_db.read_bytes()

        # Build valid CLI invocations for every command in crm.COMMANDS.
        out_anchor = outside / "copied.anchor"
        out_backup = outside / "copied_backup.db"
        cmd_invocations: dict[tuple[str, ...], list[list[str]]] = {
            ("init",): [["init"], ["init", "--mode", "real"], ["init", "--mode", "demo"]],
            ("status",): [["status"]],
            ("reset",): [["reset", "--yes", "--actor", "ops"]],
            ("contact", "add"): [["contact", "add", "--kind", "person", "--name", "X", "--actor", "ops"]],
            ("contact", "list"): [["contact", "list"]],
            ("contact", "show"): [["contact", "show", str(cid)], ["contact", "show", "9999"]],
            ("contact", "tier"): [["contact", "tier", str(cid), "--clear", "--actor", "ops"]],
            ("tier", "list"): [["tier", "list"]],
            ("tier", "add"): [["tier", "add", "--name", "key", "--cadence-days", "3", "--actor", "ops"]],
            ("tier", "set"): [["tier", "set", "--name", "key", "--cadence-days", "3", "--actor", "ops"]],
            ("note", "add"): [["note", "add", "--contact", str(cid), "--body", "Hi", "--actor", "ops"]],
            ("note", "list"): [["note", "list"]],
            ("cadence", "due"): [["cadence", "due"], ["cadence", "due", "--tier", "key"]],
            ("followup", "add"): [[
                "followup", "add", "--contact", str(cid), "--summary", "S", "--due", "2026-12-01", "--actor", "ops",
            ]],
            ("followup", "due"): [["followup", "due"]],
            ("followup", "close"): [["followup", "close", str(fid), "--actor", "ops"]],
            ("audit",): [["audit"]],
            ("verify-audit",): [["verify-audit"], ["verify-audit", "--anchor-file", str(out_anchor), "--anchor-new"]],
            ("backup",): [["backup", "--out", str(out_backup)]],
            ("migrate",): [["migrate", "--yes", "--backup-out", str(out_backup), "--actor", "ops"]],
        }
        self.assertEqual(
            set(cmd_invocations.keys()),
            set(crm_mod.COMMANDS.keys()),
            "Test invocation table must cover every command in crm.COMMANDS",
        )

        for cmd_key in crm_mod.COMMANDS:
            for argv in cmd_invocations[cmd_key]:
                code, payload, _ = self.run_crm(
                    *argv,
                    crm_bin=checkout / "crm",
                    cwd=str(checkout),
                    env_extra={"AGENT_CRM_DB": None},
                )
                if cmd_key == ("status",):
                    self.assertEqual(code, 0, f"status failed on copied real DB: {payload}")
                    self.assertTrue(payload["ok"])
                    self.assertEqual(payload["mode"], "real")
                    self.assertEqual(payload["data"]["kind"], "current")
                    self.assertFalse(payload["data"]["path_ok"])
                else:
                    self.assertEqual(code, 1, f"expected refusal for {argv}, got {code}: {payload}")
                    self.assertFalse(payload["ok"])
                    self.assertEqual(payload["error"]["code"], "refused", f"argv={argv}: {payload}")
                self.assertEqual(copied_db.read_bytes(), before_bytes, f"bytes changed for argv={argv}")
                self.assertFalse(out_anchor.exists(), f"anchor created during refused argv={argv}")
                self.assertFalse(out_backup.exists(), f"backup created during refused argv={argv}")

    def test_r4_verify_audit_anchor_outside_repo_rule_for_real_db(self) -> None:
        checkout = self._make_checkout_copy("r4_anchor_checkout")
        outside = Path(self.tmpdir.name) / "r4_anchor_outside"
        outside.mkdir()
        real_db = outside / "real.db"

        code, res, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, res)
        code, st, _ = self.run_crm(
            "status", crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, st)
        db_id = st["data"]["db_id"]
        gen = st["data"]["head_hash"]

        # 1. New anchor inside repo (--anchor-new) -> refused, no file created, no error.details.
        in_repo_new = checkout / "in_repo.anchor"
        code, err, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(in_repo_new), "--anchor-new",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertNotIn("details", err["error"])
        self.assertFalse(in_repo_new.exists())

        # 2. Existing anchor inside repo -> refused, bytes unchanged.
        in_repo_existing = checkout / "existing.anchor"
        existing_bytes = f"{db_id}:0:{gen}:0:0\n".encode("utf-8")
        in_repo_existing.write_bytes(existing_bytes)
        code, err, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(in_repo_existing),
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertNotIn("details", err["error"])
        self.assertEqual(in_repo_existing.read_bytes(), existing_bytes)

        # 3. Relative anchor path from inside repo -> refused.
        code, err, _ = self.run_crm(
            "verify-audit", "--anchor-file", "existing.anchor",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")

        # 4. In-repo symlink to outside anchor -> refused, outside anchor untouched.
        out_anchor = outside / "real.anchor"
        out_anchor.write_bytes(existing_bytes)
        in_repo_link = checkout / "anchor_link.anchor"
        os.symlink(str(out_anchor), str(in_repo_link))
        code, err, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(in_repo_link),
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(out_anchor.read_bytes(), existing_bytes)

        # 5. Case-variant anchor path inside repo (on case-insensitive volume) -> refused.
        real_checkout = Path(os.path.realpath(str(checkout)))
        case_checkout = real_checkout.parent / real_checkout.name.swapcase()
        if case_checkout.exists() and os.path.samefile(str(case_checkout), str(real_checkout)):
            code, err, _ = self.run_crm(
                "verify-audit", "--anchor-file", str(case_checkout / "case.anchor"), "--anchor-new",
                crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
            )
            self.assertEqual(code, 1, err)
            self.assertEqual(err["error"]["code"], "refused")
            self.assertFalse((checkout / "case.anchor").exists())

        # 6. Outside anchor succeeds for real DB.
        code, ok_res, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(out_anchor),
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, ok_res)
        self.assertEqual(ok_res["mode"], "real")

        # 7. Demo DB still allows an anchor file inside the repo.
        demo_db = checkout / "data" / "crm.db"
        code, d_init, _ = self.run_crm(
            "init", crm_bin=checkout / "crm", cwd=str(checkout), env_extra={"AGENT_CRM_DB": None},
        )
        self.assertEqual(code, 0, d_init)
        demo_anchor = checkout / "demo_in_repo.anchor"
        code, d_va, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(demo_anchor), "--anchor-new",
            crm_bin=checkout / "crm", cwd=str(checkout), env_extra={"AGENT_CRM_DB": None},
        )
        self.assertEqual(code, 0, d_va)
        self.assertTrue(demo_anchor.exists())
        self.assertTrue(demo_db.exists())

    def test_r4_outside_repo_helper_edge_cases(self) -> None:
        crm_mod = self._load_crm_module()
        repo = Path(self.tmpdir.name) / "repo_dir"
        repo.mkdir()
        sibling_prefix = Path(self.tmpdir.name) / "repo_dir_other"
        sibling_prefix.mkdir()
        outside = Path(self.tmpdir.name) / "outside_dir"
        outside.mkdir()

        in_link = repo / "link_out"
        os.symlink(str(outside), str(in_link))
        out_link = outside / "link_in"
        os.symlink(str(repo), str(out_link))
        out_out_link = outside / "link_sibling"
        os.symlink(str(sibling_prefix), str(out_out_link))

        with mock.patch.object(crm_mod, "SCRIPT_DIR", repo.resolve()):
            self.assertFalse(crm_mod.outside_repo(""))
            self.assertFalse(crm_mod.outside_repo("relative/crm.db"))
            self.assertFalse(crm_mod.outside_repo("/tmp/bad\x00path"))
            self.assertFalse(crm_mod.outside_repo(str(repo)))
            self.assertFalse(crm_mod.outside_repo(str(repo / "data" / "crm.db")))
            self.assertFalse(crm_mod.outside_repo(str(repo / "nonexistent" / "deep" / "crm.db")))
            self.assertFalse(crm_mod.outside_repo(str(in_link / "crm.db")))
            self.assertFalse(crm_mod.outside_repo(str(out_link / "nonexistent" / "crm.db")))
            self.assertTrue(crm_mod.outside_repo(str(sibling_prefix / "crm.db")))
            self.assertTrue(crm_mod.outside_repo(str(outside / "new" / "crm.db")))
            self.assertTrue(crm_mod.outside_repo(str(out_out_link / "crm.db")))

    @unittest.skipUnless(sys.platform == "darwin", "macOS /.vol volfs paths are Darwin-only")
    def test_r4_darwin_volfs_db_and_anchor_paths_refused(self) -> None:
        if not os.path.isdir("/.vol"):
            self.skipTest("/.vol is unavailable on this macOS host")

        checkout = self._make_checkout_copy("r4_volfs_checkout")
        data_dir = checkout / "data"
        data_dir.mkdir(exist_ok=True)
        outside = Path(self.tmpdir.name) / "r4_volfs_outside"
        outside.mkdir()

        data_st = os.stat(data_dir)
        volfs_data = f"/.vol/{data_st.st_dev}/{data_st.st_ino}"
        if not (os.path.isdir(volfs_data) and os.path.samefile(volfs_data, str(data_dir))):
            self.skipTest(f"/.vol path did not resolve to directory: {volfs_data}")

        # 1. init --mode real into /.vol/<dev>/<repo_data_ino>/volfs_real.db (and nested) -> refused.
        for rel in ("volfs_real.db", "nested/volfs_real.db"):
            code, err, _ = self.run_crm(
                "init", "--mode", "real",
                crm_bin=checkout / "crm", cwd=str(checkout), db_path=f"{volfs_data}/{rel}",
            )
            self.assertEqual(code, 1, err)
            self.assertEqual(err["error"]["code"], "refused")
            self.assertFalse((data_dir / rel.split("/")[0]).exists())

        # 2. Outside real DB works normally, and outside /.vol path is accepted (not blanket-banned).
        real_db = outside / "real.db"
        code, res, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, res)
        out_st = os.stat(outside)
        volfs_outside = f"/.vol/{out_st.st_dev}/{out_st.st_ino}"
        code, ok_vol, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=f"{volfs_outside}/ok_volfs.db",
        )
        self.assertEqual(code, 0, ok_vol)
        self.assertTrue((outside / "ok_volfs.db").exists())

        # 3. Real DB copied into repo/data accessed via /.vol dir path -> refused, status path_ok=False.
        copied_real = data_dir / "copied_real.db"
        shutil.copy2(real_db, copied_real)
        copied_bytes = copied_real.read_bytes()
        dir_alias = f"{volfs_data}/copied_real.db"
        code, err, _ = self.run_crm(
            "contact", "list",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=dir_alias,
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(copied_real.read_bytes(), copied_bytes)

        code, st, _ = self.run_crm(
            "status",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=dir_alias,
        )
        self.assertEqual(code, 0, st)
        self.assertEqual(st["mode"], "real")
        self.assertFalse(st["data"]["path_ok"])

        # Direct file-inode volfs path is also classified inside-repo by outside_repo() and rejected by CLI.
        copied_st = os.stat(copied_real)
        file_alias = f"/.vol/{copied_st.st_dev}/{copied_st.st_ino}"
        crm_mod = self._load_crm_module()
        with mock.patch.object(crm_mod, "SCRIPT_DIR", checkout.resolve()):
            self.assertFalse(crm_mod.outside_repo(file_alias))
        code, err, _ = self.run_crm(
            "contact", "list",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=file_alias,
        )
        self.assertEqual(code, 1, err)
        self.assertIn(err["error"]["code"], ("refused", "db_error"))
        self.assertEqual(copied_real.read_bytes(), copied_bytes)

        # 4. Anchor path via /.vol/<dev>/<repo_data_ino>/... for a real DB -> refused (new and existing).
        volfs_anchor_new = f"{volfs_data}/volfs.anchor"
        code, err, _ = self.run_crm(
            "verify-audit", "--anchor-file", volfs_anchor_new, "--anchor-new",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertNotIn("details", err["error"])
        self.assertFalse((data_dir / "volfs.anchor").exists())

        existing_anchor = data_dir / "existing_volfs.anchor"
        existing_anchor.write_bytes(b"placeholder\n")
        code, err, _ = self.run_crm(
            "verify-audit", "--anchor-file", f"{volfs_data}/existing_volfs.anchor",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertNotIn("details", err["error"])
        self.assertEqual(existing_anchor.read_bytes(), b"placeholder\n")

    def test_r4_post_open_toctou_recheck_refuses_without_writing(self) -> None:
        crm_mod = self._load_crm_module()
        checkout = self._make_checkout_copy("r4_toctou_checkout")
        outside = Path(self.tmpdir.name) / "r4_toctou_outside"
        outside.mkdir()
        real_db = outside / "recheck.db"

        code, res, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, res)
        before_bytes = real_db.read_bytes()
        real_connect = crm_mod.connect_sqlite
        target = crm_mod.Target(path=str(real_db), explicit=True, path_ok_for_real=True)

        with mock.patch.object(crm_mod, "SCRIPT_DIR", checkout.resolve()):
            # 1. Inode swap right after connect -> refused, nothing written.
            replacement = outside / "replacement.db"
            shutil.copy2(real_db, replacement)
            replacement_bytes = replacement.read_bytes()

            def connect_then_swap(path: str) -> sqlite3.Connection:
                conn = real_connect(path)
                os.replace(str(replacement), path)
                return conn

            with mock.patch.object(crm_mod, "connect_sqlite", side_effect=connect_then_swap):
                with self.assertRaises(crm_mod.CrmError) as ctx:
                    with crm_mod.open_db(target, write=True) as (conn, _info):
                        conn.execute(
                            "INSERT INTO contacts (kind, name, email, created_at) "
                            "VALUES ('person', 'Should Not Commit', NULL, '2026-01-01T00:00:00Z')"
                        )
            self.assertEqual(ctx.exception.code, "refused")
            self.assertEqual(real_db.read_bytes(), replacement_bytes)

            # 2. Hardlink added right after connect -> refused, nothing written.
            hl_path = outside / "recheck_hl.db"

            def connect_then_hardlink(path: str) -> sqlite3.Connection:
                conn = real_connect(path)
                os.link(path, str(hl_path))
                return conn

            try:
                with mock.patch.object(crm_mod, "connect_sqlite", side_effect=connect_then_hardlink):
                    with self.assertRaises(crm_mod.CrmError) as ctx:
                        with crm_mod.open_db(target, write=True) as (conn, _info):
                            conn.execute(
                                "INSERT INTO contacts (kind, name, email, created_at) "
                                "VALUES ('person', 'Should Not Commit', NULL, '2026-01-01T00:00:00Z')"
                            )
                self.assertEqual(ctx.exception.code, "refused")
                self.assertEqual(real_db.read_bytes(), before_bytes)
            finally:
                if hl_path.exists():
                    hl_path.unlink()

            # 3. outside_repo flips to False after connect -> refused, nothing written.
            flipped = {"val": True}

            def connect_then_flip(path: str) -> sqlite3.Connection:
                conn = real_connect(path)
                flipped["val"] = False
                return conn

            with mock.patch.object(crm_mod, "connect_sqlite", side_effect=connect_then_flip):
                with mock.patch.object(crm_mod, "outside_repo", side_effect=lambda _p: flipped["val"]):
                    with self.assertRaises(crm_mod.CrmError) as ctx:
                        with crm_mod.open_db(target, write=True) as (conn, _info):
                            conn.execute(
                                "INSERT INTO contacts (kind, name, email, created_at) "
                                "VALUES ('person', 'Should Not Commit', NULL, '2026-01-01T00:00:00Z')"
                            )
            self.assertEqual(ctx.exception.code, "refused")
            self.assertEqual(real_db.read_bytes(), before_bytes)

            # 4. Outside leaf symlink repointed after connect -> refused, nothing written.
            leaf_sym = outside / "leaf_sym.db"
            other_real = outside / "other_real.db"
            shutil.copy2(real_db, other_real)
            other_bytes = other_real.read_bytes()
            os.symlink(str(real_db), str(leaf_sym))
            sym_target = crm_mod.Target(path=str(leaf_sym), explicit=True, path_ok_for_real=True)

            def connect_then_repoint_sym(path: str) -> sqlite3.Connection:
                conn = real_connect(path)
                tmp_sym = outside / "leaf_sym.tmp"
                os.symlink(str(other_real), str(tmp_sym))
                os.replace(str(tmp_sym), path)
                return conn

            with mock.patch.object(crm_mod, "connect_sqlite", side_effect=connect_then_repoint_sym):
                with self.assertRaises(crm_mod.CrmError) as ctx:
                    with crm_mod.open_db(sym_target, write=True) as (conn, _info):
                        conn.execute(
                            "INSERT INTO contacts (kind, name, email, created_at) "
                            "VALUES ('person', 'Should Not Commit', NULL, '2026-01-01T00:00:00Z')"
                        )
            self.assertEqual(ctx.exception.code, "refused")
            self.assertEqual(real_db.read_bytes(), before_bytes)
            self.assertEqual(other_real.read_bytes(), other_bytes)

            # 5. handle_init on existing real DB also runs post-open re-check.
            flipped["val"] = True
            with mock.patch.object(crm_mod, "connect_sqlite", side_effect=connect_then_flip):
                with mock.patch.object(crm_mod, "outside_repo", side_effect=lambda _p: flipped["val"]):
                    with self.assertRaises(crm_mod.CrmError) as ctx:
                        crm_mod.handle_init({}, None, target)
            self.assertEqual(ctx.exception.code, "refused")

            # 6. handle_init --mode real on new DB refuses and unlinks empty file if outside_repo flips post-open.
            new_real = outside / "new_flip.db"
            new_target = crm_mod.Target(path=str(new_real), explicit=True, path_ok_for_real=True)
            flipped["val"] = True
            with mock.patch.object(crm_mod, "connect_sqlite", side_effect=connect_then_flip):
                with mock.patch.object(crm_mod, "outside_repo", side_effect=lambda _p: flipped["val"]):
                    with self.assertRaises(crm_mod.CrmError) as ctx:
                        crm_mod.handle_init({"mode": "real"}, None, new_target)
            self.assertEqual(ctx.exception.code, "refused")
            self.assertFalse(new_real.exists())

    def test_r4_real_init_cleanup_guards_concurrent_file(self) -> None:
        crm_mod = self._load_crm_module()
        checkout = self._make_checkout_copy("r4_cleanup_checkout")
        outside = Path(self.tmpdir.name) / "r4_cleanup_outside"
        outside.mkdir()
        real_connect = crm_mod.connect_sqlite
        seed = json.loads((checkout / "demo.json").read_text(encoding="utf-8"))

        with mock.patch.object(crm_mod, "SCRIPT_DIR", checkout.resolve()):
            # 1. Concurrent writer seeds the pre-created 0-byte file before BEGIN IMMEDIATE ->
            #    real init returns refused and MUST NOT unlink the concurrent DB.
            raced_db = outside / "raced_demo.db"
            raced_target = crm_mod.Target(path=str(raced_db), explicit=True, path_ok_for_real=True)
            concurrent_bytes: dict[str, bytes] = {}

            def seed_concurrently_then_connect(path: str) -> sqlite3.Connection:
                other = real_connect(path)
                try:
                    other.execute("BEGIN IMMEDIATE")
                    crm_mod.create_schema(other, "demo", "1" * 32, seed=seed)
                    other.execute("COMMIT")
                finally:
                    other.close()
                concurrent_bytes["data"] = Path(path).read_bytes()
                return real_connect(path)

            with mock.patch.object(crm_mod, "connect_sqlite", side_effect=seed_concurrently_then_connect):
                with self.assertRaises(crm_mod.CrmError) as ctx:
                    crm_mod.handle_init({"mode": "real"}, None, raced_target)
            self.assertEqual(ctx.exception.code, "refused")
            self.assertTrue(raced_db.exists(), "real init cleanup unlinked another process's populated DB")
            self.assertEqual(raced_db.read_bytes(), concurrent_bytes["data"])

            # 2. Concurrent process replaces our pre-created 0-byte file with a different 0-byte file
            #    (different inode) -> refused and MUST NOT unlink the replacement file.
            swapped_db = outside / "swapped_zero.db"
            swapped_target = crm_mod.Target(path=str(swapped_db), explicit=True, path_ok_for_real=True)
            replacement_key: dict[str, tuple[int, int]] = {}

            def swap_zero_file_then_connect(path: str) -> sqlite3.Connection:
                other_zero = outside / "other_zero.db"
                other_zero.write_bytes(b"")
                st = os.stat(other_zero)
                replacement_key["key"] = (st.st_dev, st.st_ino)
                os.replace(str(other_zero), path)
                return real_connect(path)

            with mock.patch.object(crm_mod, "connect_sqlite", side_effect=swap_zero_file_then_connect):
                with self.assertRaises(crm_mod.CrmError) as ctx:
                    crm_mod.handle_init({"mode": "real"}, None, swapped_target)
            self.assertEqual(ctx.exception.code, "refused")
            self.assertTrue(swapped_db.exists(), "real init cleanup unlinked a different 0-byte inode")
            st_after = os.stat(swapped_db)
            self.assertEqual((st_after.st_dev, st_after.st_ino), replacement_key["key"])

            # 3. Genuine failure during create_schema on our own still-0-byte file -> unlinked cleanly.
            failed_db = outside / "failed_own.db"
            failed_target = crm_mod.Target(path=str(failed_db), explicit=True, path_ok_for_real=True)
            with mock.patch.object(crm_mod, "create_schema", side_effect=RuntimeError("boom")):
                with self.assertRaises(RuntimeError):
                    crm_mod.handle_init({"mode": "real"}, None, failed_target)
            self.assertFalse(failed_db.exists(), "real init cleanup left behind its own 0-byte file")

    def test_r4_outside_symlink_to_outside_real_db_works(self) -> None:
        checkout = self._make_checkout_copy("r4_out_sym_checkout")
        outside = Path(self.tmpdir.name) / "r4_out_sym_outside"
        other_dir = outside / "other"
        other_dir.mkdir(parents=True)
        real_db = outside / "real.db"
        good_sym = other_dir / "good.db"

        code, res, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, res)
        os.symlink(str(real_db), str(good_sym))

        # status reports path_ok: true
        code, st, _ = self.run_crm(
            "status",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(good_sym),
        )
        self.assertEqual(code, 0, st)
        self.assertEqual(st["mode"], "real")
        self.assertTrue(st["data"]["path_ok"])

        # read command works through the outside symlink
        code, listed, _ = self.run_crm(
            "contact", "list",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(good_sym),
        )
        self.assertEqual(code, 0, listed)
        self.assertEqual(listed["mode"], "real")
        self.assertEqual(listed["data"]["contacts"], [])

        # write command works through the outside symlink and persists to the target DB
        code, added, _ = self.run_crm(
            "contact", "add", "--name", "Symlink Person", "--kind", "person", "--actor", "alice",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(good_sym),
        )
        self.assertEqual(code, 0, added)
        self.assertEqual(added["mode"], "real")

        code, listed_direct, _ = self.run_crm(
            "contact", "list",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, listed_direct)
        self.assertEqual(len(listed_direct["data"]["contacts"]), 1)
        self.assertEqual(listed_direct["data"]["contacts"][0]["name"], "Symlink Person")

        # plain init on the outside symlink returns created: false in real mode
        code, init_again, _ = self.run_crm(
            "init",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(good_sym),
        )
        self.assertEqual(code, 0, init_again)
        self.assertEqual(init_again["mode"], "real")
        self.assertFalse(init_again["data"]["created"])

        # init --mode demo on the outside symlink still returns normal mode-mismatch refusal
        code, err_demo, _ = self.run_crm(
            "init", "--mode", "demo",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(good_sym),
        )
        self.assertEqual(code, 1, err_demo)
        self.assertEqual(err_demo["error"]["code"], "refused")
        self.assertIn("already exists in 'real' mode", err_demo["error"]["message"])

    def test_r4_demo_init_racing_real_init_on_absent_path(self) -> None:
        crm_mod = self._load_crm_module()
        checkout = self._make_checkout_copy("r4_demo_race_checkout")
        outside = Path(self.tmpdir.name) / "r4_demo_race_outside"
        outside.mkdir()
        real_connect = crm_mod.connect_sqlite

        def make_raced_connect(real_bytes_out: dict[str, bytes]):
            def real_init_wins_then_connect(path: str) -> sqlite3.Connection:
                other = real_connect(path)
                try:
                    other.execute("BEGIN IMMEDIATE")
                    crm_mod.create_schema(other, "real", "2" * 32)
                    other.execute("COMMIT")
                finally:
                    other.close()
                real_bytes_out["data"] = Path(path).read_bytes()
                return real_connect(path)
            return real_init_wins_then_connect

        with mock.patch.object(crm_mod, "SCRIPT_DIR", checkout.resolve()):
            # 1. Plain `init` on absent path racing a winning `init --mode real`:
            #    held_fd starts None, opens real DB before re-check, and returns created=False in real mode.
            raced_plain = outside / "raced_plain.db"
            plain_target = crm_mod.Target(path=str(raced_plain), explicit=True, path_ok_for_real=True)
            plain_bytes: dict[str, bytes] = {}
            with mock.patch.object(
                crm_mod, "connect_sqlite", side_effect=make_raced_connect(plain_bytes),
            ):
                mode, data = crm_mod.handle_init({}, None, plain_target)
            self.assertEqual(mode, "real")
            self.assertFalse(data["created"])
            self.assertEqual(data["contacts"], 0)
            self.assertEqual(data["notes"], 0)
            self.assertEqual(data["followups"], 0)
            self.assertEqual(raced_plain.read_bytes(), plain_bytes["data"])

            # 2. `init --mode demo` on absent path racing a winning `init --mode real`:
            #    returns the normal mode-mismatch refusal, not a post-open/symlink refusal.
            raced_demo = outside / "raced_demo_mode.db"
            demo_target = crm_mod.Target(path=str(raced_demo), explicit=True, path_ok_for_real=True)
            demo_bytes: dict[str, bytes] = {}
            with mock.patch.object(
                crm_mod, "connect_sqlite", side_effect=make_raced_connect(demo_bytes),
            ):
                with self.assertRaises(crm_mod.CrmError) as ctx:
                    crm_mod.handle_init({"mode": "demo"}, None, demo_target)
            self.assertEqual(ctx.exception.code, "refused")
            self.assertIn("Database already exists in 'real' mode; cannot initialize as 'demo'", ctx.exception.message)
            self.assertEqual(raced_demo.read_bytes(), demo_bytes["data"])

    def test_r5_backup_demo_and_restore_recipe(self) -> None:
        self.init_db()
        code, st0, _ = self.run_crm("status")
        self.assertEqual(code, 0, st0)
        db_id = st0["data"]["db_id"]
        gen_hash = st0["data"]["head_hash"]

        # 1. Backup empty-chain demo DB under permissive umask -> mode 0400, genesis head_hash, chain_ok=True.
        bak_dir = Path(self.tmpdir.name) / "backups"
        bak_dir.mkdir()
        bak0 = bak_dir / "demo_empty_bak.db"
        prev_umask = os.umask(0o022)
        try:
            code, res0, _ = self.run_crm("backup", "--out", str(bak0))
        finally:
            os.umask(prev_umask)
        self.assertEqual(code, 0, res0)
        self.assertEqual(res0["command"], "backup")
        self.assertEqual(res0["mode"], "demo")
        self.assertEqual(
            res0["data"],
            {
                "path": os.path.abspath(str(bak0)),
                "mode": "demo",
                "db_id": db_id,
                "contacts": 4,
                "notes": 3,
                "followups": 4,
                "tiers": 3,
                "audit_entries": 0,
                "head_hash": gen_hash,
                "chain_ok": True,
            },
        )
        self.assertEqual(os.stat(bak0).st_mode & 0o777, 0o400)

        # Direct write against the 0400 backup fails with db_error and leaves bytes unchanged.
        bak0_bytes = bak0.read_bytes()
        code, ro_err, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Should Fail", "--actor", "ops",
            db_path=str(bak0),
        )
        self.assertEqual(code, 1, ro_err)
        self.assertEqual(ro_err["error"]["code"], "db_error")
        self.assertEqual(bak0.read_bytes(), bak0_bytes)

        # 2. Write a contact, take a populated backup, and follow the restore recipe.
        code, add_res, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Ada Lovelace", "--actor", "ops",
        )
        self.assertEqual(code, 0, add_res)
        code, va_src, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 0, va_src)
        src_head = va_src["data"]["head_hash"]

        bak1 = bak_dir / "demo_pop_bak.db"
        code, res1, _ = self.run_crm("backup", "--out", str(bak1))
        self.assertEqual(code, 0, res1)
        self.assertEqual(res1["mode"], "demo")
        self.assertEqual(res1["data"]["db_id"], db_id)
        self.assertEqual(res1["data"]["contacts"], 5)
        self.assertEqual(res1["data"]["audit_entries"], 1)
        self.assertEqual(res1["data"]["head_hash"], src_head)
        self.assertTrue(res1["data"]["chain_ok"])
        self.assertEqual(os.stat(bak1).st_mode & 0o777, 0o400)

        # Restore recipe: copy, chmod 600, verify-audit, status, new anchor, contact add.
        restored = Path(self.tmpdir.name) / "demo_restored.db"
        shutil.copy2(bak1, restored)
        os.chmod(restored, 0o600)

        code, va_rest, _ = self.run_crm("verify-audit", db_path=str(restored))
        self.assertEqual(code, 0, va_rest)
        self.assertEqual(va_rest["data"]["head_hash"], res1["data"]["head_hash"])
        self.assertEqual(va_rest["data"]["entries"], 1)

        code, st_rest, _ = self.run_crm("status", db_path=str(restored))
        self.assertEqual(code, 0, st_rest)
        self.assertEqual(st_rest["mode"], "demo")
        self.assertEqual(st_rest["data"]["db_id"], db_id)

        rest_anchor = Path(self.tmpdir.name) / "demo_restored.anchor"
        code, va_anc, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(rest_anchor), "--anchor-new",
            db_path=str(restored),
        )
        self.assertEqual(code, 0, va_anc)
        self.assertTrue(rest_anchor.exists())

        code, post_add, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Grace Hopper", "--actor", "ops",
            db_path=str(restored),
        )
        self.assertEqual(code, 0, post_add)
        new_cid = post_add["data"]["contact"]["id"]
        code, show_res, _ = self.run_crm("contact", "show", str(new_cid), db_path=str(restored))
        self.assertEqual(code, 0, show_res)
        self.assertEqual(show_res["data"]["contact"]["name"], "Grace Hopper")

    def test_r5_backup_real_outside_and_in_repo_refusals(self) -> None:
        checkout = self._make_checkout_copy("r5_real_checkout")
        outside = Path(self.tmpdir.name) / "r5_real_outside"
        outside.mkdir()
        real_db = outside / "real.db"

        code, init_res, _ = self.run_crm(
            "init", "--mode", "real",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, init_res)
        code, add_res, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Real Person", "--actor", "ops",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, add_res)
        code, st_src, _ = self.run_crm(
            "status", crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
        )
        self.assertEqual(code, 0, st_src)
        db_id = st_src["data"]["db_id"]
        head_hash = st_src["data"]["head_hash"]

        # Outside backup succeeds (absolute and relative when cwd is outside).
        bak_dir = outside / "backups"
        bak_dir.mkdir()
        real_bak = bak_dir / "real_bak.db"
        code, bak_res, _ = self.run_crm(
            "backup", "--out", str(real_bak),
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
            env_extra={"AGENT_CRM_EXPECT_MODE": "real"},
        )
        self.assertEqual(code, 0, bak_res)
        self.assertEqual(bak_res["mode"], "real")
        self.assertEqual(bak_res["data"]["mode"], "real")
        self.assertEqual(bak_res["data"]["db_id"], db_id)
        self.assertEqual(bak_res["data"]["contacts"], 1)
        self.assertEqual(bak_res["data"]["audit_entries"], 1)
        self.assertEqual(bak_res["data"]["head_hash"], head_hash)
        self.assertTrue(bak_res["data"]["chain_ok"])
        self.assertEqual(os.stat(real_bak).st_mode & 0o777, 0o400)

        code, rel_bak_res, _ = self.run_crm(
            "backup", "--out", "rel_outside_bak.db",
            crm_bin=checkout / "crm", cwd=str(bak_dir), db_path=str(real_db),
        )
        self.assertEqual(code, 0, rel_bak_res)
        self.assertTrue((bak_dir / "rel_outside_bak.db").exists())

        # Restore recipe on real backup.
        restored = outside / "real_restored.db"
        shutil.copy2(real_bak, restored)
        os.chmod(restored, 0o600)
        code, va_r, _ = self.run_crm(
            "verify-audit", "--anchor-file", str(outside / "restored.anchor"), "--anchor-new",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(restored),
        )
        self.assertEqual(code, 0, va_r)
        self.assertEqual(va_r["data"]["head_hash"], head_hash)
        code, st_r, _ = self.run_crm(
            "status", crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(restored),
        )
        self.assertEqual(code, 0, st_r)
        self.assertEqual(st_r["mode"], "real")
        self.assertEqual(st_r["data"]["db_id"], db_id)
        self.assertTrue(st_r["data"]["path_ok"])
        code, add_r, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Restored Real", "--actor", "ops",
            crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(restored),
        )
        self.assertEqual(code, 0, add_r)
        self.assertEqual(add_r["mode"], "real")

        # In-repo backup paths for real DB must all be refused without creating files.
        in_repo_link_out = checkout / "link_to_outside"
        os.symlink(str(bak_dir), str(in_repo_link_out))
        outside_link_in = outside / "link_to_repo"
        os.symlink(str(checkout), str(outside_link_in))
        (checkout / "data").mkdir(exist_ok=True)

        bad_targets: list[tuple[str, str, Path]] = [
            ("direct", str(checkout / "bad_direct.db"), checkout / "bad_direct.db"),
            ("nested", str(checkout / "data" / "bad_nested.db"), checkout / "data" / "bad_nested.db"),
            ("rel_in_repo", "bad_rel.db", checkout / "bad_rel.db"),
            ("in_repo_symlink", str(in_repo_link_out / "bad_via_in_sym.db"), bak_dir / "bad_via_in_sym.db"),
            ("out_symlink_to_repo", str(outside_link_in / "bad_via_out_sym.db"), checkout / "bad_via_out_sym.db"),
        ]
        swapped = checkout.name.swapcase()
        case_checkout = checkout.parent / swapped
        if swapped != checkout.name and case_checkout.exists() and os.path.samefile(str(case_checkout), str(checkout)):
            bad_targets.append(("case_variant", str(case_checkout / "bad_case.db"), checkout / "bad_case.db"))
        data_st = os.stat(checkout / "data")
        volfs_data = f"/.vol/{data_st.st_dev}/{data_st.st_ino}"
        if (
            sys.platform == "darwin"
            and os.path.isdir("/.vol")
            and os.path.isdir(volfs_data)
            and os.path.samefile(volfs_data, str(checkout / "data"))
        ):
            bad_targets.append(("volfs", f"{volfs_data}/bad_volfs.db", checkout / "data" / "bad_volfs.db"))

        for label, out_arg, check_path in bad_targets:
            code, err, _ = self.run_crm(
                "backup", "--out", out_arg,
                crm_bin=checkout / "crm", cwd=str(checkout), db_path=str(real_db),
            )
            self.assertEqual(code, 1, f"{label}: expected exit 1, got {code}: {err}")
            self.assertEqual(err["error"]["code"], "refused", f"{label}: {err}")
            self.assertFalse(check_path.exists(), f"{label}: created file {check_path}")

    def test_r5_backup_refuses_existing_paths_and_symlinks(self) -> None:
        self.init_db()
        base = Path(self.tmpdir.name)
        out_dir = base / "other_out"
        out_dir.mkdir()

        existing_file = out_dir / "existing.db"
        existing_file.write_bytes(b"sentinel-bytes")
        zero_file = out_dir / "zero.db"
        zero_file.write_bytes(b"")
        existing_dir = out_dir / "existing_dir"
        existing_dir.mkdir()
        link_to_existing = out_dir / "link_existing.db"
        os.symlink(str(existing_file), str(link_to_existing))
        dangling_target = out_dir / "missing_target.db"
        dangling_link = out_dir / "dangling.db"
        os.symlink(str(dangling_target), str(dangling_link))
        dangling_deep_target = out_dir / "no_such_dir" / "deep.db"
        dangling_deep = out_dir / "dangling_deep.db"
        os.symlink(str(dangling_deep_target), str(dangling_deep))
        src_bytes = Path(self.db_path).read_bytes()

        for label, target_path in [
            ("existing_file", existing_file),
            ("zero_file", zero_file),
            ("existing_dir", existing_dir),
            ("link_to_existing", link_to_existing),
            ("dangling_link", dangling_link),
            ("dangling_deep", dangling_deep),
            ("self_db", Path(self.db_path)),
        ]:
            code, err, _ = self.run_crm("backup", "--out", str(target_path))
            self.assertEqual(code, 1, f"{label}: expected exit 1, got {code}: {err}")
            self.assertEqual(err["command"], "backup", f"{label}: {err}")
            self.assertEqual(err["error"]["code"], "refused", f"{label}: {err}")

        self.assertEqual(existing_file.read_bytes(), b"sentinel-bytes")
        self.assertEqual(zero_file.read_bytes(), b"")
        self.assertTrue(existing_dir.is_dir())
        self.assertTrue(os.path.islink(link_to_existing))
        self.assertTrue(os.path.islink(dangling_link) and not dangling_target.exists())
        self.assertTrue(os.path.islink(dangling_deep) and not dangling_deep_target.exists())
        self.assertEqual(Path(self.db_path).read_bytes(), src_bytes)

    def test_r5_backup_same_dir_refusal_behavior(self) -> None:
        crm_mod = self._load_crm_module()
        base = Path(self.tmpdir.name)

        # (a) Same-dir --out including -journal, -wal, -shm, case variant, NFD variant, and parent symlink ->
        #     refused, nothing created, source remains usable.
        src_dir = base / "same_dir_src"
        src_dir.mkdir()
        src_db = src_dir / "caf\u00e9.db"
        self.init_db(db_path=str(src_db))
        src_dir_link = base / "same_dir_link"
        os.symlink(str(src_dir), str(src_dir_link))
        src_bytes = src_db.read_bytes()

        for label, out_path in (
            ("plain_same_dir", src_dir / "backup.db"),
            ("journal", src_dir / "caf\u00e9.db-journal"),
            ("wal", src_dir / "caf\u00e9.db-wal"),
            ("shm", src_dir / "caf\u00e9.db-shm"),
            ("case_variant", src_dir / "caf\u00e9.db-JOURNAL"),
            ("nfd_variant", src_dir / "cafe\u0301.db-journal"),
            ("via_parent_symlink", src_dir_link / "via_link.db"),
        ):
            code, err, _ = self.run_crm("backup", "--out", str(out_path), db_path=str(src_db))
            self.assertEqual(code, 1, f"{label}: expected exit 1, got {code}: {err}")
            self.assertEqual(err["command"], "backup", f"{label}: {err}")
            self.assertEqual(err["error"]["code"], "refused", f"{label}: {err}")
            self.assertEqual(
                err["error"]["message"],
                f"Backup must be written to a different directory than the source database: {os.path.dirname(os.path.abspath(str(out_path)))}",
                f"{label}: {err}",
            )

        self.assertEqual(len(list(src_dir.iterdir())), 1)
        self.assertEqual(src_db.read_bytes(), src_bytes)
        code, list_res, _ = self.run_crm("contact", "list", db_path=str(src_db))
        self.assertEqual(code, 0, list_res)
        code, add_res, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Post Same Dir Refusal", "--actor", "ops",
            db_path=str(src_db),
        )
        self.assertEqual(code, 0, add_res)

        # (b) Source reached via a symlink in dir A pointing to a file in dir B:
        #     --out in A refused and --out in B refused.
        dir_a = base / "symlink_src_a"
        dir_b = base / "symlink_src_b"
        dir_a.mkdir()
        dir_b.mkdir()
        target_in_b = dir_b / "target.db"
        self.init_db(db_path=str(target_in_b))
        link_in_a = dir_a / "link.db"
        os.symlink(str(target_in_b), str(link_in_a))

        for label, bad_out in (
            ("symlink_dir_A", dir_a / "bak_in_a.db"),
            ("target_dir_B", dir_b / "bak_in_b.db"),
        ):
            code, err, _ = self.run_crm("backup", "--out", str(bad_out), db_path=str(link_in_a))
            self.assertEqual(code, 1, f"{label}: expected exit 1, got {code}: {err}")
            self.assertEqual(err["command"], "backup", f"{label}: {err}")
            self.assertEqual(err["error"]["code"], "refused", f"{label}: {err}")
            self.assertFalse(bad_out.exists(), f"{label}: created {bad_out}")

        # (c) --out in a different directory (including a subdirectory of the source dir) succeeds.
        sub_dir = src_dir / "backups"
        sub_dir.mkdir()
        sub_bak = sub_dir / "in_subdir.db"
        code, sub_res, _ = self.run_crm("backup", "--out", str(sub_bak), db_path=str(src_db))
        self.assertEqual(code, 0, sub_res)
        self.assertTrue(sub_res["data"]["chain_ok"])
        self.assertEqual(os.stat(sub_bak).st_mode & 0o777, 0o400)

        dir_c = base / "other_dest_c"
        dir_c.mkdir()
        c_bak = dir_c / "from_symlink_src.db"
        code, c_res, _ = self.run_crm("backup", "--out", str(c_bak), db_path=str(link_in_a))
        self.assertEqual(code, 0, c_res)
        self.assertTrue(c_res["data"]["chain_ok"])
        self.assertEqual(os.stat(c_bak).st_mode & 0o777, 0o400)

        a_sub = dir_a / "sub_baks"
        a_sub.mkdir()
        a_sub_bak = a_sub / "under_a.db"
        code, a_sub_res, _ = self.run_crm("backup", "--out", str(a_sub_bak), db_path=str(link_in_a))
        self.assertEqual(code, 0, a_sub_res)
        self.assertTrue(a_sub_res["data"]["chain_ok"])

        # Live rollback-journal writer: same-dir refusal leaves active journal untouched and commit intact.
        live_dir = base / "live_writer_journal"
        live_dir.mkdir()
        live_db = live_dir / "live.db"
        self.init_db(db_path=str(live_db))
        live_journal = live_dir / "live.db-journal"

        wconn = sqlite3.connect(str(live_db), isolation_level=None)
        try:
            self.assertEqual(wconn.execute("PRAGMA journal_mode=DELETE").fetchone()[0].lower(), "delete")
            wconn.execute("BEGIN IMMEDIATE")
            audited_contact_add(crm_mod, wconn, "Active Journal Writer", None, "2026-12-08T00:00:00Z")
            self.assertTrue(live_journal.exists(), "expected SQLite rollback journal during open transaction")
            st_before = os.stat(live_journal)
            self.assertGreater(st_before.st_size, 0)
            journal_key_before = (st_before.st_dev, st_before.st_ino)

            for label, sc_out in (
                ("live_exact_journal", live_journal),
                ("live_case_JOURNAL", live_dir / "live.db-JOURNAL"),
                ("live_same_dir_other", live_dir / "other.db"),
            ):
                code, err, _ = self.run_crm("backup", "--out", str(sc_out), db_path=str(live_db))
                self.assertEqual(code, 1, f"{label}: {err}")
                self.assertEqual(err["error"]["code"], "refused", f"{label}: {err}")
                self.assertTrue(live_journal.exists(), f"{label}: writer journal was removed")
                st_after = os.stat(live_journal)
                self.assertEqual(
                    (st_after.st_dev, st_after.st_ino),
                    journal_key_before,
                    f"{label}: writer journal inode changed",
                )
                self.assertGreater(st_after.st_size, 0, f"{label}: writer journal was truncated")
                self.assertEqual(sorted(p.name for p in live_dir.iterdir()), ["live.db", "live.db-journal"], label)

            wconn.execute("COMMIT")
        finally:
            wconn.close()

        self.assertEqual(sorted(p.name for p in live_dir.iterdir()), ["live.db"])
        code, list_res, _ = self.run_crm("contact", "list", "--name", "Active Journal Writer", db_path=str(live_db))
        self.assertEqual(code, 0, list_res)
        self.assertEqual(len(list_res["data"]["contacts"]), 1)

    def test_r5_backup_refuses_sidecar_named_source_mirror(self) -> None:
        base = Path(self.tmpdir.name)
        for suffix in ("-journal", "-wal"):
            mirror_dir = base / f"mirror_{suffix.lstrip('-')}"
            mirror_dir.mkdir()
            mirror_src = mirror_dir / f"bak.db{suffix}"
            mirror_out = mirror_dir / "bak.db"
            self.init_db(db_path=str(mirror_src))
            mirror_bytes = mirror_src.read_bytes()

            code, err, _ = self.run_crm("backup", "--out", str(mirror_out), db_path=str(mirror_src))
            self.assertEqual(code, 1, f"mirror {suffix}: expected exit 1, got {code}: {err}")
            self.assertEqual(err["command"], "backup", f"mirror {suffix}: {err}")
            self.assertEqual(err["error"]["code"], "refused", f"mirror {suffix}: {err}")
            self.assertTrue(mirror_src.exists(), f"mirror {suffix}: source DB was deleted")
            self.assertFalse(mirror_out.exists(), f"mirror {suffix}: backup file was created")
            self.assertEqual(mirror_src.read_bytes(), mirror_bytes)

            code, st_res, _ = self.run_crm("status", db_path=str(mirror_src))
            self.assertEqual(code, 0, st_res)
            self.assertEqual(st_res["data"]["kind"], "current")
            code, m_add, _ = self.run_crm(
                "contact", "add", "--kind", "person", "--name", f"Mirror {suffix}", "--actor", "ops",
                db_path=str(mirror_src),
            )
            self.assertEqual(code, 0, m_add)

    def test_r5_backup_refuses_existing_destination_sidecar(self) -> None:
        base = Path(self.tmpdir.name)
        src_dir = base / "dest_sidecar_src"
        src_dir.mkdir()
        src_db = src_dir / "source.db"
        self.init_db(db_path=str(src_db))

        for journal_mode in ("delete", "wal"):
            conn = sqlite3.connect(str(src_db), isolation_level=None)
            try:
                self.assertEqual(
                    conn.execute(f"PRAGMA journal_mode={journal_mode.upper()}").fetchone()[0].lower(),
                    journal_mode,
                )
            finally:
                conn.close()

            for suffix in ("-journal", "-wal", "-shm"):
                tag = f"{journal_mode}_{suffix.lstrip('-')}"

                # Third CRM DB at <out><suffix> in a separate backup directory.
                crm_dst_dir = base / f"dst_crm_{tag}"
                crm_dst_dir.mkdir()
                out_path = crm_dst_dir / "bak.db"
                third_db = crm_dst_dir / f"bak.db{suffix}"
                self.init_db(db_path=str(third_db))
                third_bytes = third_db.read_bytes()
                third_mode = os.stat(third_db).st_mode & 0o777

                code, err, _ = self.run_crm("backup", "--out", str(out_path), db_path=str(src_db))
                self.assertEqual(code, 1, f"crm {tag}: expected exit 1, got {code}: {err}")
                self.assertEqual(err["command"], "backup", f"crm {tag}: {err}")
                self.assertEqual(err["error"]["code"], "refused", f"crm {tag}: {err}")
                self.assertFalse(out_path.exists(), f"crm {tag}: backup file was created")
                self.assertEqual(sorted(p.name for p in crm_dst_dir.iterdir()), [third_db.name], f"crm {tag}")
                self.assertEqual(third_db.read_bytes(), third_bytes, f"crm {tag}: third CRM DB bytes changed")
                self.assertEqual(os.stat(third_db).st_mode & 0o777, third_mode, f"crm {tag}: third CRM DB mode changed")
                code, st_res, _ = self.run_crm("status", db_path=str(third_db))
                self.assertEqual(code, 0, st_res)
                self.assertEqual(st_res["data"]["kind"], "current")

                # Plain 0400 text file at <out><suffix> in a separate backup directory.
                txt_dst_dir = base / f"dst_txt_{tag}"
                txt_dst_dir.mkdir()
                txt_out = txt_dst_dir / "bak.db"
                third_txt = txt_dst_dir / f"bak.db{suffix}"
                sentinel = f"keep-me-{tag}\n".encode("utf-8")
                third_txt.write_bytes(sentinel)
                os.chmod(third_txt, 0o400)

                code, err, _ = self.run_crm("backup", "--out", str(txt_out), db_path=str(src_db))
                self.assertEqual(code, 1, f"txt {tag}: expected exit 1, got {code}: {err}")
                self.assertEqual(err["command"], "backup", f"txt {tag}: {err}")
                self.assertEqual(err["error"]["code"], "refused", f"txt {tag}: {err}")
                self.assertFalse(txt_out.exists(), f"txt {tag}: backup file was created")
                self.assertEqual(sorted(p.name for p in txt_dst_dir.iterdir()), [third_txt.name], f"txt {tag}")
                self.assertEqual(third_txt.read_bytes(), sentinel, f"txt {tag}: plain file bytes changed")
                self.assertEqual(os.stat(third_txt).st_mode & 0o777, 0o400, f"txt {tag}: plain file mode changed")

    def test_r5_backup_broken_chain_and_undecodable_head(self) -> None:
        self.init_db()
        code, add_res, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Alice", "--actor", "ops",
        )
        self.assertEqual(code, 0, add_res)

        # 1. Tamper audit entry 1 while keeping triggers intact -> backup succeeds with chain_ok=False.
        broken_db = Path(self.tmpdir.name) / "broken_src.db"
        shutil.copy2(self.db_path, broken_db)
        conn = sqlite3.connect(str(broken_db))
        try:
            trig_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='audit_entries_no_update'"
            ).fetchone()[0]
            conn.execute("DROP TRIGGER audit_entries_no_update")
            conn.execute("UPDATE audit_entries SET actor = 'tampered' WHERE id = 1")
            conn.execute(trig_sql)
            expected_head = conn.execute("SELECT hash FROM audit_entries WHERE id = 1").fetchone()[0]
            conn.commit()
        finally:
            conn.close()

        bak_dir = Path(self.tmpdir.name) / "broken_baks"
        bak_dir.mkdir()
        broken_bak = bak_dir / "broken_bak.db"
        code, bak_res, _ = self.run_crm("backup", "--out", str(broken_bak), db_path=str(broken_db))
        self.assertEqual(code, 0, bak_res)
        self.assertEqual(bak_res["data"]["chain_ok"], False)
        self.assertEqual(bak_res["data"]["head_hash"], expected_head)
        self.assertEqual(os.stat(broken_bak).st_mode & 0o777, 0o400)

        restored_broken = Path(self.tmpdir.name) / "restored_broken.db"
        shutil.copy2(broken_bak, restored_broken)
        os.chmod(restored_broken, 0o600)
        code, va_err, _ = self.run_crm("verify-audit", db_path=str(restored_broken))
        self.assertEqual(code, 1, va_err)
        self.assertEqual(va_err["error"]["code"], "audit_broken")

        # 2. Undecodable tail hash -> backup still succeeds with chain_ok=False and head_hash=None.
        undec_db = Path(self.tmpdir.name) / "undec_src.db"
        shutil.copy2(self.db_path, undec_db)
        conn = sqlite3.connect(str(undec_db))
        try:
            trig_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='audit_entries_no_update'"
            ).fetchone()[0]
            conn.execute("DROP TRIGGER audit_entries_no_update")
            conn.execute("UPDATE audit_entries SET hash = CAST(X'fffe' AS TEXT) WHERE id = 1")
            conn.execute(trig_sql)
            conn.commit()
        finally:
            conn.close()

        undec_bak = bak_dir / "undec_bak.db"
        code, undec_res, _ = self.run_crm("backup", "--out", str(undec_bak), db_path=str(undec_db))
        self.assertEqual(code, 0, undec_res)
        self.assertEqual(undec_res["data"]["chain_ok"], False)
        self.assertIsNone(undec_res["data"]["head_hash"])
        self.assertEqual(os.stat(undec_bak).st_mode & 0o777, 0o400)

    def test_r5_backup_validation_precedence_and_wal(self) -> None:
        base = Path(self.tmpdir.name)

        # Missing --out, empty --out, --actor rejected -> invalid_args (exit 2).
        for argv in (
            ["backup"],
            ["backup", "--out", "   "],
            ["backup", "--out", str(base / "x.db"), "--actor", "alice"],
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 2, f"argv={argv}: {err}")
            self.assertEqual(err["command"], "backup")
            self.assertEqual(err["error"]["code"], "invalid_args")

        out_dir = base / "val_out"
        out_dir.mkdir()

        # Absent DB + existing --out -> db_error beats refused; existing file untouched.
        existing = out_dir / "existing_prec.db"
        existing.write_bytes(b"keep-me")
        code, err, _ = self.run_crm("backup", "--out", str(existing))
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertEqual(existing.read_bytes(), b"keep-me")

        self.init_db()

        # AGENT_CRM_ACTOR ignored on read command backup.
        bak_actor = out_dir / "bak_ignore_actor.db"
        code, ok_res, _ = self.run_crm(
            "backup", "--out", str(bak_actor), env_extra={"AGENT_CRM_ACTOR": "ignored"},
        )
        self.assertEqual(code, 0, ok_res)

        # AGENT_CRM_EXPECT_MODE mismatch -> refused, creates no file.
        bak_exp = out_dir / "bak_exp_mismatch.db"
        code, exp_err, _ = self.run_crm(
            "backup", "--out", str(bak_exp), env_extra={"AGENT_CRM_EXPECT_MODE": "real"},
        )
        self.assertEqual(code, 1, exp_err)
        self.assertEqual(exp_err["error"]["code"], "refused")
        self.assertFalse(bak_exp.exists())

        # Missing parent directory -> clear db_error message, nothing created.
        missing_dir = base / "no_parent_dir"
        code, mp_err, _ = self.run_crm("backup", "--out", str(missing_dir / "bak.db"))
        self.assertEqual(code, 1, mp_err)
        self.assertEqual(mp_err["error"]["code"], "db_error")
        self.assertEqual(
            mp_err["error"]["message"],
            f"Backup directory does not exist: {os.path.abspath(str(missing_dir))}",
        )
        self.assertFalse(missing_dir.exists())

        nested_missing_dir = missing_dir / "nested"
        code, mp_nested, _ = self.run_crm("backup", "--out", str(nested_missing_dir / "bak.db"))
        self.assertEqual(code, 1, mp_nested)
        self.assertEqual(mp_nested["error"]["code"], "db_error")
        self.assertEqual(
            mp_nested["error"]["message"],
            f"Backup directory does not exist: {os.path.abspath(str(nested_missing_dir))}",
        )
        self.assertFalse(missing_dir.exists())

        # Parent path is a regular file -> clear NotADirectoryError db_error message, file untouched.
        not_a_dir = base / "not_a_dir_parent"
        not_a_dir.write_bytes(b"regular-file-sentinel")
        code, nad_err, _ = self.run_crm("backup", "--out", str(not_a_dir / "bak.db"))
        self.assertEqual(code, 1, nad_err)
        self.assertEqual(nad_err["error"]["code"], "db_error")
        self.assertEqual(
            nad_err["error"]["message"],
            f"Backup directory is not a directory: {os.path.abspath(str(not_a_dir))}",
        )
        self.assertEqual(not_a_dir.read_bytes(), b"regular-file-sentinel")

        # Unwritable parent directory -> clear PermissionError db_error message, nothing created.
        if os.geteuid() != 0:
            ro_dir = base / "ro_backup_dir"
            ro_dir.mkdir()
            os.chmod(ro_dir, 0o500)
            ro_out = ro_dir / "bak.db"
            try:
                code, perm_err, _ = self.run_crm("backup", "--out", str(ro_out))
            finally:
                os.chmod(ro_dir, 0o700)
            self.assertEqual(code, 1, perm_err)
            self.assertEqual(perm_err["error"]["code"], "db_error")
            self.assertEqual(
                perm_err["error"]["message"],
                f"Permission denied creating backup: {os.path.abspath(str(ro_out))}",
            )
            self.assertEqual(list(ro_dir.iterdir()), [])
        wal_dir = base / "wal_check"
        wal_dir.mkdir()
        wal_src = wal_dir / "src.db"
        shutil.copy2(self.db_path, wal_src)
        wconn = sqlite3.connect(str(wal_src))
        try:
            self.assertEqual(wconn.execute("PRAGMA journal_mode=WAL").fetchone()[0].lower(), "wal")
        finally:
            wconn.close()
        code, add_w, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "WAL User", "--actor", "ops",
            db_path=str(wal_src),
        )
        self.assertEqual(code, 0, add_w)
        wal_bak_dir = base / "wal_bak_out"
        wal_bak_dir.mkdir()
        wal_bak = wal_bak_dir / "wal_bak.db"
        code, wal_res, _ = self.run_crm("backup", "--out", str(wal_bak), db_path=str(wal_src))
        self.assertEqual(code, 0, wal_res)
        self.assertTrue(wal_res["data"]["chain_ok"])
        self.assertEqual(wal_res["data"]["contacts"], 5)
        self.assertEqual(os.stat(wal_bak).st_mode & 0o777, 0o400)
        self.assertEqual(sorted(p.name for p in wal_bak_dir.iterdir()), ["wal_bak.db"])

        wal_restored = base / "wal_restored.db"
        shutil.copy2(wal_bak, wal_restored)
        os.chmod(wal_restored, 0o600)
        code, va_w, _ = self.run_crm("verify-audit", db_path=str(wal_restored))
        self.assertEqual(code, 0, va_w)
        self.assertEqual(va_w["data"]["head_hash"], wal_res["data"]["head_hash"])

    def test_r5_backup_unlinks_partial_on_failure_and_reads_from_destination(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        code, add_res, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Initial", "--actor", "ops",
        )
        self.assertEqual(code, 0, add_res)
        code, st1, _ = self.run_crm("status")
        self.assertEqual(code, 0, st1)
        initial_head = st1["data"]["head_hash"]

        target = crm_mod.Target(path=self.db_path, explicit=True, path_ok_for_real=False)
        base = Path(self.tmpdir.name)
        out_dir = base / "partial_out"
        out_dir.mkdir()
        real_connect = crm_mod.connect_sqlite

        # 1. Failure mid-backup unlinks partial file.
        partial1 = out_dir / "partial_backup_fail.db"

        class FailingBackupConn:
            def __init__(self, inner: sqlite3.Connection) -> None:
                self._inner = inner

            def backup(self, dst: sqlite3.Connection, *args: object, **kwargs: object) -> None:
                dst.execute("CREATE TABLE partial_marker(x INT)")
                dst.commit()
                raise sqlite3.OperationalError("simulated disk full")

            def __getattr__(self, name: str):
                return getattr(self._inner, name)

        def connect_failing_src(path: str):
            c = real_connect(path)
            if os.path.abspath(path) == os.path.abspath(self.db_path):
                return FailingBackupConn(c)
            return c

        with mock.patch.object(crm_mod, "connect_sqlite", side_effect=connect_failing_src):
            with self.assertRaises(sqlite3.OperationalError):
                crm_mod.handle_backup({"out": str(partial1)}, None, target)
        self.assertFalse(partial1.exists(), "partial backup file was not unlinked on backup failure")

        # 2. Failure on fchmod 0400 unlinks partial file.
        partial2 = out_dir / "partial_chmod_fail.db"
        real_fchmod = os.fchmod

        def fail_fchmod_0400(fd: int, mode: int) -> None:
            if mode == 0o400:
                raise PermissionError("fchmod failed")
            real_fchmod(fd, mode)

        with mock.patch.object(crm_mod.os, "fchmod", side_effect=fail_fchmod_0400):
            with self.assertRaises(PermissionError):
                crm_mod.handle_backup({"out": str(partial2)}, None, target)
        self.assertFalse(partial2.exists(), "partial backup file was not unlinked on fchmod failure")

        # 3. Failure after fchmod 0400 (during destination verify) still unlinks the 0400 partial file.
        partial3 = out_dir / "partial_verify_fail.db"
        with mock.patch.object(crm_mod, "verify_chain", side_effect=RuntimeError("verify boom")):
            with self.assertRaises(RuntimeError):
                crm_mod.handle_backup({"out": str(partial3)}, None, target)
        self.assertFalse(partial3.exists(), "0400 partial backup file was not unlinked on verify failure")

        # 4. Concurrent inode swap at --out before failure must NOT unlink the replacement inode.
        swapped_out = out_dir / "swapped_out.db"
        other_file = out_dir / "other_owner.db"
        other_file.write_bytes(b"other-owner-data")
        other_st = os.stat(other_file)
        other_key = (other_st.st_dev, other_st.st_ino)

        def fchmod_swap_then_fail(fd: int, mode: int) -> None:
            real_fchmod(fd, mode)
            if mode == 0o400:
                os.replace(str(other_file), str(swapped_out))
                raise RuntimeError("boom after swap")

        with mock.patch.object(crm_mod.os, "fchmod", side_effect=fchmod_swap_then_fail):
            with self.assertRaises(RuntimeError):
                crm_mod.handle_backup({"out": str(swapped_out)}, None, target)
        self.assertTrue(swapped_out.exists(), "cleanup unlinked a concurrently replaced file")
        st_after = os.stat(swapped_out)
        self.assertEqual((st_after.st_dev, st_after.st_ino), other_key)

        # 5. Proof that head_hash, counts, and chain_ok are read from DESTINATION, not source:
        #    advance source immediately after conn.backup(dst_conn) finishes.
        dest_proof_bak = out_dir / "dest_proof.db"

        def advance_source_on_fchmod(fd: int, mode: int) -> None:
            real_fchmod(fd, mode)
            if mode != 0o400:
                return
            wconn = real_connect(self.db_path)
            try:
                wconn.execute("BEGIN IMMEDIATE")
                audited_contact_add(crm_mod, wconn, "Post-Backup Contact", None, "2026-12-08T00:00:00Z", "writer")
                wconn.execute("COMMIT")
            finally:
                wconn.close()

        with mock.patch.object(crm_mod.os, "fchmod", side_effect=advance_source_on_fchmod):
            mode, data = crm_mod.handle_backup({"out": str(dest_proof_bak)}, None, target)
        self.assertEqual(mode, "demo")
        self.assertEqual(data["head_hash"], initial_head, "backup read head_hash from source instead of destination")
        self.assertEqual(data["contacts"], 5)
        self.assertEqual(data["audit_entries"], 1)
        self.assertTrue(data["chain_ok"])

        code, st_src_after, _ = self.run_crm("status")
        self.assertEqual(code, 0, st_src_after)
        self.assertNotEqual(st_src_after["data"]["head_hash"], initial_head)
        self.assertEqual(st_src_after["data"]["audit_entries"], 2)

        # 6. Success-path TOCTOU: swapping claimed --out for a symlink to a valid CRM victim DB right after claim
        #    must fail with db_error, leave victim DB bytes and mode untouched, and not unlink the symlink.
        victim_db = out_dir / "victim.db"
        shutil.copy2(self.db_path, victim_db)
        os.chmod(victim_db, 0o600)
        victim_bytes = victim_db.read_bytes()

        toctou_before_open = out_dir / "toctou_before_open.db"
        real_claim = crm_mod._claim_backup_file

        def claim_then_swap_symlink(path: str):
            fd, key = real_claim(path)
            os.unlink(path)
            os.symlink(str(victim_db), path)
            return fd, key

        with mock.patch.object(crm_mod, "_claim_backup_file", side_effect=claim_then_swap_symlink):
            with self.assertRaises(crm_mod.CrmError) as cm_pre:
                crm_mod.handle_backup({"out": str(toctou_before_open)}, None, target)
        self.assertEqual(cm_pre.exception.code, "db_error")
        self.assertIn("path changed before write", str(cm_pre.exception))
        self.assertEqual(victim_db.read_bytes(), victim_bytes)
        self.assertEqual(os.stat(victim_db).st_mode & 0o777, 0o600)
        self.assertTrue(os.path.islink(toctou_before_open), "cleanup unlinked replacement symlink")

        # 7a. Post-copy identity check 1 ("changed during backup"): swapping --out for a symlink to a valid
        #     copy of the source CRM DB right after conn.backup must fchmod only the claimed fd, fail before
        #     verification with the "path changed" message, leave victim untouched, and keep symlink.
        toctou_after_copy = out_dir / "toctou_after_copy.db"

        def fchmod_swap_to_victim_symlink(fd: int, mode: int) -> None:
            if mode == 0o400:
                os.unlink(str(toctou_after_copy))
                os.symlink(str(victim_db), str(toctou_after_copy))
            real_fchmod(fd, mode)

        with mock.patch.object(crm_mod.os, "fchmod", side_effect=fchmod_swap_to_victim_symlink):
            with self.assertRaises(crm_mod.CrmError) as cm_post:
                crm_mod.handle_backup({"out": str(toctou_after_copy)}, None, target)
        self.assertEqual(cm_post.exception.code, "db_error")
        self.assertIn("path changed during backup", str(cm_post.exception))
        self.assertEqual(victim_db.read_bytes(), victim_bytes)
        self.assertEqual(os.stat(victim_db).st_mode & 0o777, 0o600)
        self.assertTrue(os.path.islink(toctou_after_copy), "cleanup unlinked replacement symlink")

        # 7b. Post-copy identity check 2 ("changed before completion"): swapping --out for a symlink to a valid
        #     copy of the source CRM DB during destination verification (after check 1 passed) must still fail
        #     with db_error and the "path changed" message, leave victim untouched, and keep symlink.
        toctou_before_done = out_dir / "toctou_before_done.db"
        real_verify_chain = crm_mod.verify_chain

        def verify_chain_then_swap(rows, gen):
            res = real_verify_chain(rows, gen)
            os.unlink(str(toctou_before_done))
            os.symlink(str(victim_db), str(toctou_before_done))
            return res

        with mock.patch.object(crm_mod, "verify_chain", side_effect=verify_chain_then_swap):
            with self.assertRaises(crm_mod.CrmError) as cm_done:
                crm_mod.handle_backup({"out": str(toctou_before_done)}, None, target)
        self.assertEqual(cm_done.exception.code, "db_error")
        self.assertIn("path changed before completion", str(cm_done.exception))
        self.assertEqual(victim_db.read_bytes(), victim_bytes)
        self.assertEqual(os.stat(victim_db).st_mode & 0o777, 0o600)
        self.assertTrue(os.path.islink(toctou_before_done), "cleanup unlinked replacement symlink")

    def test_r5_backup_honours_busy_timeout_on_exclusive_lock(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        base = Path(self.tmpdir.name)

        # 1. Exclusive lock held before backup starts -> CLI returns db_error within ~10s, no file left.
        locked_dir = base / "locked_out"
        locked_dir.mkdir()
        locked_out_cli = locked_dir / "locked_cli.db"
        locker1 = sqlite3.connect(self.db_path, isolation_level=None)
        try:
            locker1.execute("BEGIN EXCLUSIVE")
            t0 = time.monotonic()
            code, err, _ = self.run_crm("backup", "--out", str(locked_out_cli))
            elapsed1 = time.monotonic() - t0
        finally:
            try:
                locker1.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            locker1.close()
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertGreaterEqual(elapsed1, 4.5, f"backup returned too early under lock: {elapsed1:.2f}s")
        self.assertLess(elapsed1, 10.0, f"backup exceeded timeout budget under lock: {elapsed1:.2f}s")
        self.assertFalse(locked_out_cli.exists(), "file left at --out after pre-open lock timeout")

        # 2. Exclusive lock acquired right after _claim_backup_file (before conn.backup) ->
        #    runs in a thread with join(15) so a missing progress timeout fails instead of hanging,
        #    always releases the lock, returns db_error within ~10s, and unlinks the claimed file.
        locked_out_mid = locked_dir / "locked_mid.db"
        target = crm_mod.Target(path=self.db_path, explicit=True, path_ok_for_real=False)
        locker2 = sqlite3.connect(self.db_path, isolation_level=None)
        real_claim = crm_mod._claim_backup_file
        claimed_event = threading.Event()
        locked_event = threading.Event()
        outcome: dict[str, object] = {}

        def claim_then_wait_for_lock(path: str):
            claimed = real_claim(path)
            claimed_event.set()
            if not locked_event.wait(timeout=10.0):
                raise RuntimeError("timed out waiting for exclusive lock")
            return claimed

        def run_locked_backup() -> None:
            t1 = time.monotonic()
            try:
                outcome["result"] = crm_mod.handle_backup({"out": str(locked_out_mid)}, None, target)
            except BaseException as exc:
                outcome["exc"] = exc
            finally:
                outcome["elapsed"] = time.monotonic() - t1

        still_alive = False
        th = threading.Thread(target=run_locked_backup)
        with mock.patch.object(crm_mod, "_claim_backup_file", side_effect=claim_then_wait_for_lock):
            th.start()
            try:
                self.assertTrue(claimed_event.wait(timeout=10.0), "backup did not reach claim step")
                locker2.execute("BEGIN EXCLUSIVE")
                locked_event.set()
                th.join(timeout=15.0)
                still_alive = th.is_alive()
            finally:
                locked_event.set()
                try:
                    locker2.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
                locker2.close()
                if th.is_alive():
                    th.join(timeout=5.0)
        self.assertFalse(still_alive, "handle_backup hung past 15s under exclusive lock")
        exc = outcome.get("exc")
        self.assertIsInstance(exc, crm_mod.CrmError, f"expected CrmError, got outcome={outcome!r}")
        assert isinstance(exc, crm_mod.CrmError)
        self.assertEqual(exc.code, "db_error")
        elapsed2 = float(outcome["elapsed"])
        self.assertGreaterEqual(elapsed2, 4.5, f"mid-backup lock returned too early: {elapsed2:.2f}s")
        self.assertLess(elapsed2, 10.0, f"mid-backup lock exceeded timeout budget: {elapsed2:.2f}s")
        self.assertFalse(locked_out_mid.exists(), "claimed partial file left at --out after mid-backup lock timeout")

    def test_r5_backup_one_pass_large_db_under_tight_rollback_writer(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        code, st0, _ = self.run_crm("status")
        self.assertEqual(code, 0, st0)
        db_id = st0["data"]["db_id"]
        gen = crm_mod.genesis_hash(db_id, "demo")

        # Populate >256 pages (~3+ MB) in rollback-journal mode so a multi-step (pages=256)
        # backup restarts repeatedly and times out under a no-sleep writer.
        setup_conn = crm_mod.connect_sqlite(self.db_path)
        ts = "2026-12-08T00:00:00Z"
        payload = "x" * 6000
        try:
            self.assertEqual(setup_conn.execute("PRAGMA journal_mode").fetchone()[0].lower(), "delete")
            setup_conn.execute("BEGIN IMMEDIATE")
            for i in range(1, 301):
                audited_note_add(crm_mod, setup_conn, 1, "note", f"{i:04d}-{payload}", ts, "bulk-seed")
            setup_conn.execute("COMMIT")
            page_count = int(setup_conn.execute("PRAGMA page_count").fetchone()[0])
            self.assertGreater(page_count, 512, f"expected DB > 512 pages, got {page_count}")
        finally:
            setup_conn.close()

        target = crm_mod.Target(path=self.db_path, explicit=True, path_ok_for_real=False)
        stop = threading.Event()
        writes = [0]
        writer_errors: list[str] = []

        def tight_rollback_writer() -> None:
            wconn = crm_mod.connect_sqlite(self.db_path)
            try:
                while not stop.is_set():
                    try:
                        wconn.execute("BEGIN IMMEDIATE")
                        wts = crm_mod.now_utc()
                        idx = writes[0] + 1
                        audited_contact_add(crm_mod, wconn, f"Tight {idx}", None, wts, "tight-writer")
                        wconn.execute("COMMIT")
                        writes[0] += 1
                    except Exception as exc:
                        try:
                            wconn.execute("ROLLBACK")
                        except sqlite3.Error:
                            pass
                        writer_errors.append(f"{type(exc).__name__}: {exc}")
            finally:
                wconn.close()

        th = threading.Thread(target=tight_rollback_writer)
        th.start()
        try:
            deadline = time.monotonic() + 5.0
            while writes[0] < 5 and time.monotonic() < deadline:
                time.sleep(0.005)
            self.assertGreaterEqual(writes[0], 5, "rollback writer did not start committing")

            bak_dir = Path(self.tmpdir.name) / "one_pass_baks"
            bak_dir.mkdir()
            for i in range(3):
                bak_path = bak_dir / f"one_pass_{i}.db"
                mode, data = crm_mod.handle_backup({"out": str(bak_path)}, None, target)
                self.assertEqual(mode, "demo")
                self.assertEqual(data["db_id"], db_id)
                self.assertTrue(data["chain_ok"], f"backup {i} had broken chain: {data}")
                self.assertEqual(os.stat(bak_path).st_mode & 0o777, 0o400)

                vconn = crm_mod.connect_sqlite_uri(str(bak_path), "ro", immutable=True)
                try:
                    integ = [r[0] for r in vconn.execute("PRAGMA integrity_check").fetchall()]
                    self.assertEqual(integ, ["ok"], f"backup {i} integrity_check failed: {integ}")
                    self.assertEqual(crm_mod.classify(vconn), "current")
                    vchain = crm_mod.verify_chain(crm_mod.fetch_audit_chain_rows(vconn), gen)
                    self.assertTrue(vchain.ok, f"backup {i} chain verification failed: {vchain}")
                    self.assertEqual(vchain.head_hash, data["head_hash"])
                    self.assertEqual(vchain.entries, data["audit_entries"])
                finally:
                    vconn.close()
        finally:
            stop.set()
            th.join(timeout=10.0)
            self.assertFalse(th.is_alive(), "rollback writer thread did not stop")

        self.assertEqual(writer_errors, [], f"rollback writer encountered errors: {writer_errors[:5]}")
        self.assertGreaterEqual(writes[0], 5)

    def test_r5_backup_concurrent_writes_200x_consistent(self) -> None:
        crm_mod = self._load_crm_module()
        self.init_db()
        code, st0, _ = self.run_crm("status")
        self.assertEqual(code, 0, st0)
        db_id = st0["data"]["db_id"]
        gen = crm_mod.genesis_hash(db_id, "demo")

        setup_conn = crm_mod.connect_sqlite(self.db_path)
        try:
            self.assertEqual(setup_conn.execute("PRAGMA journal_mode=WAL").fetchone()[0].lower(), "wal")
            setup_conn.execute("PRAGMA wal_autocheckpoint=0")
        finally:
            setup_conn.close()

        target = crm_mod.Target(path=self.db_path, explicit=True, path_ok_for_real=False)
        stop = threading.Event()
        writes = [0]
        writer_errors: list[str] = []

        def writer() -> None:
            wconn = crm_mod.connect_sqlite(self.db_path)
            wconn.execute("PRAGMA wal_autocheckpoint=0")
            try:
                while not stop.is_set():
                    try:
                        wconn.execute("BEGIN IMMEDIATE")
                        ts = crm_mod.now_utc()
                        idx = writes[0] + 1
                        audited_contact_add(crm_mod, wconn, f"Concurrent {idx}", None, ts, "p4-writer")
                        wconn.execute("COMMIT")
                        writes[0] += 1
                        time.sleep(0.002)
                    except Exception as exc:
                        try:
                            wconn.execute("ROLLBACK")
                        except sqlite3.Error:
                            pass
                        writer_errors.append(f"{type(exc).__name__}: {exc}")
            finally:
                wconn.close()

        th = threading.Thread(target=writer)
        th.start()
        try:
            deadline = time.monotonic() + 5.0
            while writes[0] < 5 and time.monotonic() < deadline:
                time.sleep(0.005)
            self.assertGreaterEqual(writes[0], 5, "background writer did not start writing")

            bak_dir = Path(self.tmpdir.name) / "p4_baks"
            bak_dir.mkdir()
            seen_audit_counts: set[int] = set()
            prev_audit_count = 0
            for i in range(200):
                bak_path = bak_dir / f"bak_{i:03d}.db"
                committed_before = writes[0]
                mode, data = crm_mod.handle_backup({"out": str(bak_path)}, None, target)
                self.assertEqual(mode, "demo")
                self.assertEqual(data["mode"], "demo")
                self.assertEqual(data["db_id"], db_id)
                self.assertTrue(data["chain_ok"], f"backup {i} had broken chain: {data}")
                self.assertEqual(os.stat(bak_path).st_mode & 0o777, 0o400)
                self.assertGreaterEqual(
                    data["audit_entries"], committed_before,
                    f"backup {i} missed committed WAL writes: got {data['audit_entries']}, committed_before={committed_before}",
                )
                self.assertGreaterEqual(data["audit_entries"], prev_audit_count)
                prev_audit_count = data["audit_entries"]
                seen_audit_counts.add(data["audit_entries"])

                vconn = crm_mod.connect_sqlite_uri(str(bak_path), "ro", immutable=True)
                try:
                    integ = [r[0] for r in vconn.execute("PRAGMA integrity_check").fetchall()]
                    self.assertEqual(integ, ["ok"], f"backup {i} integrity_check failed: {integ}")
                    self.assertEqual(crm_mod.classify(vconn), "current")
                    vinfo = crm_mod.read_db_info(vconn)
                    self.assertEqual(vinfo.mode, "demo")
                    self.assertEqual(vinfo.db_id, db_id)
                    vcounts = crm_mod.query_counts(vconn)
                    self.assertEqual(vcounts["contacts"], data["contacts"])
                    self.assertEqual(vcounts["audit_entries"], data["audit_entries"])
                    self.assertEqual(
                        vcounts["contacts"], 4 + vcounts["audit_entries"],
                        f"backup {i} saw torn transaction: {vcounts}",
                    )
                    vchain = crm_mod.verify_chain(crm_mod.fetch_audit_chain_rows(vconn), gen)
                    self.assertTrue(vchain.ok, f"backup {i} chain failed: {vchain}")
                    self.assertEqual(vchain.head_hash, data["head_hash"])
                    self.assertEqual(vchain.entries, data["audit_entries"])
                finally:
                    vconn.close()
                bak_path.unlink()
        finally:
            stop.set()
            th.join(timeout=10.0)
            self.assertFalse(th.is_alive(), "background writer thread did not stop")

        self.assertEqual(writer_errors, [], f"writer encountered errors: {writer_errors[:5]}")
        self.assertGreaterEqual(writes[0], 20, f"expected active concurrent writes, got {writes[0]}")
        self.assertGreaterEqual(
            len(seen_audit_counts), 5,
            f"backups did not observe advancing concurrent writes: {sorted(seen_audit_counts)}",
        )

    @skip_perf_on_ci
    def test_r5_backup_10k_contacts_perf_under_1s(self) -> None:
        crm_mod = self._load_crm_module()
        outside = Path(self.tmpdir.name) / "perf_10k"
        outside.mkdir()
        perf_db = outside / "contacts_10k.db"
        code, init_res, _ = self.run_crm("init", "--mode", "real", db_path=str(perf_db))
        self.assertEqual(code, 0, init_res)

        conn = crm_mod.connect_sqlite(str(perf_db))
        ts = "2026-12-08T00:00:00Z"
        try:
            conn.execute("BEGIN IMMEDIATE")
            for i in range(1, 10001):
                name = f"Contact {i}"
                email = f"c{i}@example.com"
                audited_contact_add(crm_mod, conn, name, email, ts, "perf-seed")
            conn.execute("COMMIT")
        finally:
            conn.close()

        target = crm_mod.Target(path=str(perf_db), explicit=True, path_ok_for_real=True)
        bak_dir = outside / "backups"
        bak_dir.mkdir()
        bak_inproc = bak_dir / "bak_10k_inproc.db"
        t0 = time.perf_counter()
        mode, data = crm_mod.handle_backup({"out": str(bak_inproc)}, None, target)
        inproc_s = time.perf_counter() - t0

        self.assertEqual(mode, "real")
        self.assertEqual(data["contacts"], 10000)
        self.assertEqual(data["audit_entries"], 10000)
        self.assertTrue(data["chain_ok"])

        bak_cli = bak_dir / "bak_10k_cli.db"
        t1 = time.perf_counter()
        code, cli_res, _ = self.run_crm("backup", "--out", str(bak_cli), db_path=str(perf_db))
        cli_s = time.perf_counter() - t1

        print(
            f"test_r5_backup_10k_contacts_perf_under_1s: "
            f"audit_entries={data['audit_entries']} "
            f"inproc={inproc_s * 1000:.2f}ms ({inproc_s:.4f}s) "
            f"cli={cli_s * 1000:.2f}ms ({cli_s:.4f}s) (limit < 1.0s)"
        )
        self.assertEqual(code, 0, cli_res)
        self.assertEqual(cli_res["data"]["contacts"], 10000)
        self.assertEqual(cli_res["data"]["audit_entries"], 10000)
        self.assertTrue(cli_res["data"]["chain_ok"])
        self.assertLess(inproc_s, 1.0, f"10k-contact in-process backup took {inproc_s:.4f}s (>= 1.0s)")
        self.assertLess(cli_s, 1.0, f"10k-contact CLI backup took {cli_s:.4f}s (>= 1.0s)")

    # --- Relationship tiers (schema v4) ---

    def _create_v3_db(self, db_path: str, mode: str, db_id: str) -> None:
        """Build a schema v3 file: the v4 DDL minus `tiers`, `contacts.tier_id`, and the widened audit CHECKs."""
        crm_mod = self._load_crm_module()
        v3_stmts = []
        for stmt in crm_mod.SCHEMA_STMTS:
            if stmt.startswith("CREATE TABLE tiers"):
                continue
            if stmt.startswith("CREATE TABLE contacts"):
                old = "        created_at TEXT NOT NULL,\n        tier_id INTEGER REFERENCES tiers(id)\n"
                self.assertIn(old, stmt)
                stmt = stmt.replace(old, "        created_at TEXT NOT NULL\n")
            if stmt.startswith("CREATE TABLE audit_entries"):
                for old, new in (
                    (", 'tier.add', 'tier.set', 'contact.tier', 'migrate'", ""),
                    (", 'database', 'tier')", ", 'database')"),
                ):
                    self.assertIn(old, stmt)
                    stmt = stmt.replace(old, new)
            v3_stmts.append(stmt)
        conn = sqlite3.connect(db_path, isolation_level=None)
        try:
            conn.execute("BEGIN IMMEDIATE")
            for stmt in v3_stmts:
                conn.execute(stmt)
            conn.execute(
                "INSERT INTO crm_meta (id, schema_version, mode, db_id, created_at, genesis_hash) "
                "VALUES (1, 3, ?, ?, '2026-01-01T00:00:00Z', ?)",
                (mode, db_id, crm_mod.genesis_hash(db_id, mode)),
            )
            conn.execute(
                "INSERT INTO contacts (id, kind, name, email, created_at) "
                "VALUES (1, 'person', 'V3 Person', NULL, '2026-01-01T00:00:00Z')"
            )
            conn.execute("COMMIT")
        finally:
            conn.close()

    def test_v4_manifest_and_v3_files_classify_as_older(self) -> None:
        crm_mod = self._load_crm_module()
        self.assertEqual(crm_mod.SCHEMA_VERSION, 5)
        self.assertEqual(crm_mod.SCHEMA_MANIFESTS[4], crm_mod.SCHEMA_MANIFESTS[3] | {("table", "tiers")})
        self.assertEqual(
            crm_mod.SCHEMA_MANIFESTS[5],
            crm_mod.SCHEMA_MANIFESTS[4]
            | {("view", "audit_head")}
            | {("trigger", name) for name in crm_mod.DATA_TRIGGER_NAMES},
        )
        self.assertEqual(len(crm_mod.DATA_TRIGGER_NAMES), 12)
        self.assertEqual(crm_mod.SCHEMA_TABLE_COLUMNS[5], crm_mod.SCHEMA_TABLE_COLUMNS[4])
        self.assertNotIn(("table", "tiers"), crm_mod.SCHEMA_MANIFESTS[3])
        v4_cols = crm_mod.SCHEMA_TABLE_COLUMNS[4]
        self.assertEqual(v4_cols["tiers"], frozenset({"id", "name", "cadence_days"}))
        self.assertEqual(v4_cols["contacts"], crm_mod.SCHEMA_TABLE_COLUMNS[3]["contacts"] | {"tier_id"})
        self.assertNotIn("tier_id", crm_mod.SCHEMA_TABLE_COLUMNS[3]["contacts"])
        self.assertIn("tiers", crm_mod.CRM_OBJECT_NAMES)

        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))

        # Older demo v3: status says older, reads open read-only, init fails with a reset hint, reset rebuilds.
        demo_v3 = os.path.join(self.tmpdir.name, "older_demo_v3.db")
        self._create_v3_db(demo_v3, "demo", "c" * 32)
        before = Path(demo_v3).read_bytes()
        code, st, _ = self.run_crm("status", db_path=demo_v3)
        self.assertEqual(code, 0, st)
        self.assertEqual(st["data"]["kind"], "older")
        self.assertEqual(st["data"]["schema_version"], 3)
        self.assertIsNone(st["data"]["tiers"])
        for argv in (("contact", "list"), ("tier", "list")):
            code, res, _ = self.run_crm(*argv, db_path=demo_v3)
            self.assertEqual(code, 0, f"argv={argv}: {res}")
        code, err, _ = self.run_crm("init", db_path=demo_v3)
        self.assertEqual((code, err["error"]["code"]), (1, "db_error"), err)
        self.assertIn("reset --yes", err["error"]["message"])
        self.assertIn("crm migrate", err["error"]["message"])
        self.assertEqual(Path(demo_v3).read_bytes(), before)
        code, res, _ = self.run_crm("reset", "--yes", "--actor", "ops", db_path=demo_v3)
        self.assertEqual(code, 0, res)
        self.assertEqual(res["data"]["tiers"], len(seed["tiers"]))
        code, st, _ = self.run_crm("status", db_path=demo_v3)
        self.assertEqual((st["data"]["kind"], st["data"]["schema_version"]), ("current", 5))

        # Older real v4 (v5 minus view and data triggers): writes need `crm migrate`, never resettable.
        real_v4 = os.path.join(self.tmpdir.name, "older_real_v4.db")
        conn = crm_mod.connect_sqlite(real_v4)
        conn.execute("BEGIN IMMEDIATE")
        crm_mod.create_schema(conn, "real", "e" * 32)
        conn.execute("DROP VIEW audit_head")
        for name in crm_mod.DATA_TRIGGER_NAMES:
            conn.execute(f"DROP TRIGGER {name}")
        conn.execute("UPDATE crm_meta SET schema_version = 4")
        conn.execute("COMMIT")
        conn.close()
        before = Path(real_v4).read_bytes()
        code, st, _ = self.run_crm("status", db_path=real_v4)
        self.assertEqual((st["data"]["kind"], st["data"]["mode"], st["data"]["schema_version"]), ("older", "real", 4))
        for argv in (("contact", "add", "--kind", "person", "--name", "X", "--actor", "ops"), ("init",)):
            code, err, _ = self.run_crm(*argv, db_path=real_v4)
            self.assertEqual((code, err["error"]["code"]), (1, "db_error"), f"argv={argv}: {err}")
            self.assertIn("needs migration", err["error"]["message"])
            self.assertIn("crm migrate", err["error"]["message"])
        code, err, _ = self.run_crm("reset", "--yes", "--actor", "ops", db_path=real_v4)
        self.assertEqual((code, err["error"]["code"]), (1, "refused"))
        self.assertEqual(Path(real_v4).read_bytes(), before)

        # Older real v3: reads open read-only, writes need migration, never resettable, bytes unchanged.
        real_v3 = os.path.join(self.tmpdir.name, "older_real_v3.db")
        self._create_v3_db(real_v3, "real", "d" * 32)
        before = Path(real_v3).read_bytes()
        code, st, _ = self.run_crm("status", db_path=real_v3)
        self.assertEqual((st["data"]["kind"], st["data"]["mode"], st["data"]["schema_version"]), ("older", "real", 3))
        code, res, _ = self.run_crm("tier", "list", db_path=real_v3)
        self.assertEqual((code, res["data"]["tiers"]), (0, []), res)
        code, err, _ = self.run_crm("tier", "add", "--name", "x", "--cadence-days", "3", "--actor", "ops", db_path=real_v3)
        self.assertEqual((code, err["error"]["code"]), (1, "db_error"), err)
        self.assertIn("needs migration", err["error"]["message"])
        self.assertIn("crm migrate", err["error"]["message"])
        code, err, _ = self.run_crm("reset", "--yes", "--actor", "ops", db_path=real_v3)
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "refused")
        self.assertEqual(Path(real_v3).read_bytes(), before)

        # Legacy v1 status reports a null tiers count (the table does not exist there).
        legacy = os.path.join(self.tmpdir.name, "legacy_v1.db")
        self._create_legacy_v1_db(legacy)
        code, st, _ = self.run_crm("status", db_path=legacy)
        self.assertEqual(st["data"]["kind"], "legacy_v1")
        self.assertEqual(st["data"]["contacts"], 1)
        self.assertIsNone(st["data"]["tiers"])

    def _create_v4_db(self, db_path: str, mode: str, db_id: str) -> None:
        """Build a schema v4 file (v5 minus the audit_head view and data triggers) with one audited contact."""
        crm_mod = self._load_crm_module()
        conn = crm_mod.connect_sqlite(db_path)
        try:
            conn.execute("BEGIN IMMEDIATE")
            crm_mod.create_schema(conn, mode, db_id)
            ts = "2026-01-01T00:00:00Z"
            changes = {"id": 1, "kind": "person", "name": "V4 Person", "email": None, "created_at": ts, "tier": None}
            crm_mod._append_audit(conn, "ops", "contact.add", "contact", 1, changes, ts)
            conn.execute(
                "INSERT INTO contacts (id, kind, name, email, created_at) VALUES (1, 'person', 'V4 Person', NULL, ?)", (ts,),
            )
            conn.execute("DROP VIEW audit_head")
            for name in crm_mod.DATA_TRIGGER_NAMES:
                conn.execute(f"DROP TRIGGER {name}")
            conn.execute("UPDATE crm_meta SET schema_version = 4")
            conn.execute("COMMIT")
        finally:
            conn.close()

    def test_older_v3_v4_files_open_read_only_for_reads(self) -> None:
        read_cmds = (
            ("contact", "list"), ("contact", "show", "1"), ("tier", "list"), ("note", "list"),
            ("followup", "due"), ("cadence", "due"), ("audit",), ("verify-audit",),
        )
        write_cmds = (
            ("contact", "add", "--kind", "person", "--name", "X", "--actor", "ops"),
            ("note", "add", "--contact", "1", "--body", "x", "--actor", "ops"),
            ("followup", "add", "--contact", "1", "--summary", "x", "--due", "2026-12-31", "--actor", "ops"),
            ("tier", "add", "--name", "x", "--cadence-days", "3", "--actor", "ops"),
            ("contact", "tier", "1", "--clear", "--actor", "ops"),
            ("init",),
        )
        for version, mode in ((4, "real"), (4, "demo"), (3, "real"), (3, "demo")):
            with self.subTest(version=version, mode=mode):
                sub = Path(self.tmpdir.name) / f"older-v{version}-{mode}"
                (sub / "out").mkdir(parents=True)
                db = str(sub / "crm.db")
                db_id = ("a" if mode == "real" else "b") * 31 + str(version)
                if version == 4:
                    self._create_v4_db(db, mode, db_id)
                else:
                    self._create_v3_db(db, mode, db_id)
                before = Path(db).read_bytes()

                for argv in read_cmds:
                    code, res, _ = self.run_crm(*argv, db_path=db)
                    self.assertEqual((code, res["ok"], res["mode"]), (0, True, mode), f"argv={argv}: {res}")
                self.assertEqual(Path(db).read_bytes(), before)

                code, res, _ = self.run_crm("contact", "list", db_path=db)
                self.assertEqual(
                    [(c["id"], c["tier"]) for c in res["data"]["contacts"]], [(1, None)], res,
                )
                code, res, _ = self.run_crm("cadence", "due", "--tier", "weekly", db_path=db)
                self.assertEqual((code, res["error"]["code"]), (1, "not_found"), res)

                # verify-audit: chain checked, reconcile skipped (no licence triggers before v5).
                code, res, _ = self.run_crm("verify-audit", db_path=db)
                self.assertEqual(
                    res["data"]["reconcile"],
                    {"status": "skipped", "reason": "schema_older", "checked": 0, "unverifiable": 0, "problems": []},
                )
                self.assertEqual(res["data"]["entries"], 1 if version == 4 else 0)
                # The head can be anchored before migration, and the anchor re-verifies.
                anchor = sub / "out" / "anchor.txt"
                code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(anchor), "--anchor-new", db_path=db)
                self.assertEqual(code, 0, res)
                head = res["data"]["head_hash"]
                self.assertEqual(anchor.read_text().splitlines(), [f"{db_id}:{res['data']['entries']}:{head}:0:0"])
                code, res, _ = self.run_crm("verify-audit", "--anchor-file", str(anchor), db_path=db)
                self.assertEqual((code, res["data"]["head_hash"]), (0, head), res)

                # backup works exactly as for current files and yields the same older file.
                out = sub / "out" / "backup.db"
                code, res, _ = self.run_crm("backup", "--out", str(out), db_path=db)
                self.assertEqual(code, 0, res)
                self.assertEqual((res["data"]["mode"], res["data"]["db_id"], res["data"]["chain_ok"]), (mode, db_id, True))
                self.assertEqual(res["data"]["contacts"], 1)
                self.assertEqual(res["data"]["tiers"], 0 if version == 4 else None)
                self.assertEqual(res["data"]["head_hash"], head)
                self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o400)
                code, st, _ = self.run_crm("status", db_path=str(out))
                self.assertEqual((st["data"]["kind"], st["data"]["schema_version"], st["data"]["db_id"]), ("older", version, db_id))
                self.assertEqual(Path(db).read_bytes(), before)

                for argv in write_cmds:
                    code, err, _ = self.run_crm(*argv, db_path=db)
                    self.assertEqual((code, err["error"]["code"]), (1, "db_error"), f"argv={argv}: {err}")
                    self.assertIn("crm migrate", err["error"]["message"])
                    self.assertIn("read-only", err["error"]["message"])
                self.assertEqual(Path(db).read_bytes(), before)

                # EXPECT_MODE and (for real files) the path rule still apply to read-only opens.
                other = "demo" if mode == "real" else "real"
                code, err, _ = self.run_crm("contact", "list", db_path=db, env_extra={"AGENT_CRM_EXPECT_MODE": other})
                self.assertEqual((code, err["error"]["code"]), (1, "refused"), err)
                if mode == "real":
                    link = sub / "hardlink.db"
                    os.link(db, link)
                    for argv in (("contact", "list"), ("backup", "--out", str(sub / "out" / "b2.db"))):
                        code, err, _ = self.run_crm(*argv, db_path=db)
                        self.assertEqual((code, err["error"]["code"]), (1, "refused"), f"argv={argv}: {err}")
                    os.unlink(link)
                self.assertEqual(Path(db).read_bytes(), before)

    def test_open_db_older_connection_cannot_write(self) -> None:
        crm_mod = self._load_crm_module()
        for version in (3, 4):
            with self.subTest(version=version):
                db = os.path.join(self.tmpdir.name, f"ro-v{version}.db")
                (self._create_v4_db if version == 4 else self._create_v3_db)(db, "demo", "c" * 32)
                before = Path(db).read_bytes()
                target = crm_mod.Target(path=db, explicit=True, path_ok_for_real=False)
                with crm_mod.open_db(target, write=False) as (conn, info):
                    self.assertEqual((info.mode, info.schema_version), ("demo", version))
                    with self.assertRaises(sqlite3.OperationalError):
                        conn.execute("INSERT INTO main.notes (id, contact_id, channel, body, created_at) "
                                     "VALUES (1, 1, 'note', 'x', '2026-01-01T00:00:00Z')")
                with self.assertRaises(crm_mod.CrmError) as ctx:
                    with crm_mod.open_db(target, write=True):
                        pass
                self.assertEqual(ctx.exception.code, "db_error")
                self.assertIn("crm migrate", str(ctx.exception))
                self.assertEqual(Path(db).read_bytes(), before)

    def test_v2_files_stay_refused_for_reads(self) -> None:
        crm_mod = self._load_crm_module()
        self.assertEqual(crm_mod.READ_ONLY_OLDER_VERSIONS, (3, 4))
        for mode in ("demo", "real"):
            db = os.path.join(self.tmpdir.name, f"v2-{mode}.db")
            self._create_v2_db_with_mode(db, mode, db_id="f" * 32)
            for argv in (("contact", "list"), ("verify-audit",), ("audit",)):
                code, err, _ = self.run_crm(*argv, db_path=db)
                self.assertEqual((code, err["error"]["code"]), (1, "db_error"), f"{mode} argv={argv}: {err}")
                self.assertNotIn("read-only", err["error"]["message"])
            code, err, _ = self.run_crm("backup", "--out", os.path.join(self.tmpdir.name, f"v2-{mode}-out", "b.db"), db_path=db)
            self.assertEqual((code, err["error"]["code"]), (1, "db_error"), err)

    def test_tier_check_constraints_are_typed(self) -> None:
        self.init_db()
        # The table CHECKs are the subject here, so drop the v5 data triggers inside a transaction
        # that is rolled back at the end (the triggers would refuse these writes first).
        conn = sqlite3.connect(self.db_path, isolation_level=None)
        try:
            conn.execute("BEGIN IMMEDIATE")
            for (trigger,) in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'tiers'"
            ).fetchall():
                conn.execute(f"DROP TRIGGER {trigger}")
            for name, days, label in (
                ("t-zero", 0, "cadence 0"),
                ("t-367", 367, "cadence 367"),
                ("t-neg", -5, "negative cadence"),
                ("t-real", 3.5, "real cadence"),
                ("t-text", "abc", "text cadence"),
                ("t-blob", b"\x07", "blob cadence"),
                ("t-null", None, "null cadence"),
                ("Key", 3, "uppercase name"),
                ("a b", 3, "space in name"),
                ("", 3, "empty name"),
                ("x" * 41, 3, "41-char name"),
                (b"key2", 3, "blob name"),
                (None, 3, "null name"),
                ("key", 9, "duplicate name"),
            ):
                with self.assertRaises(sqlite3.IntegrityError, msg=label):
                    conn.execute("INSERT INTO tiers (name, cadence_days) VALUES (?, ?)", (name, days))
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("UPDATE tiers SET cadence_days = -1 WHERE name = 'key'")
            conn.execute("INSERT INTO tiers (name, cadence_days) VALUES (?, ?)", ("x" * 40, 366))
            conn.execute("INSERT INTO tiers (name, cadence_days) VALUES (?, ?)", ("a-1", 1))
            conn.execute("ROLLBACK")
        finally:
            conn.close()

    def test_tier_commands_envelopes_and_audit(self) -> None:
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        self.assertEqual(
            seed["tiers"],
            [
                {"id": 1, "name": "key", "cadence_days": 3},
                {"id": 2, "name": "weekly", "cadence_days": 7},
                {"id": 3, "name": "monthly", "cadence_days": 30},
            ],
        )
        self.assertEqual({c["id"]: c["tier_id"] for c in seed["contacts"]}, {1: None, 2: 1, 3: 3, 4: 2})
        init = self.init_db()
        self.assertEqual(init["tiers"], 3)

        def audit_count() -> int:
            code, st, _ = self.run_crm("status")
            self.assertEqual(code, 0)
            return st["data"]["audit_entries"]

        def latest_audit() -> dict:
            code, res, _ = self.run_crm("audit", "--limit", "1")
            self.assertEqual(code, 0)
            return res["data"]["entries"][0]

        # tier list on the seed: cadence ascending, one contact each.
        code, res, _ = self.run_crm("tier", "list")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["command"], "tier.list")
        self.assertEqual(res["mode"], "demo")
        self.assertEqual(
            res["data"],
            {"tiers": [
                {"id": 1, "name": "key", "cadence_days": 3, "contacts": 1},
                {"id": 2, "name": "weekly", "cadence_days": 7, "contacts": 1},
                {"id": 3, "name": "monthly", "cadence_days": 30, "contacts": 1},
            ]},
        )

        # Contact outputs carry the tier name or null.
        code, res, _ = self.run_crm("contact", "list")
        self.assertEqual({c["id"]: c["tier"] for c in res["data"]["contacts"]}, {1: None, 2: "key", 3: "monthly", 4: "weekly"})
        code, res, _ = self.run_crm("contact", "show", "2")
        self.assertEqual(res["data"]["contact"]["tier"], "key")
        code, res, _ = self.run_crm("contact", "add", "--kind", "person", "--name", "Tierless", "--actor", "ops")
        self.assertEqual(code, 0, res)
        new_contact = res["data"]["contact"]
        self.assertIsNone(new_contact["tier"])
        self.assertEqual(latest_audit()["changes"], new_contact)

        # tier add: row, audit entry with the new row as changes.
        code, res, _ = self.run_crm("tier", "add", "--name", "vip", "--cadence-days", "2", "--actor", "ops")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["command"], "tier.add")
        vip = res["data"]["tier"]
        self.assertEqual(vip, {"id": 4, "name": "vip", "cadence_days": 2})
        entry = latest_audit()
        self.assertEqual(entry["id"], res["data"]["audit_id"])
        self.assertEqual(
            (entry["actor"], entry["action"], entry["entity_type"], entry["entity_id"], entry["changes"]),
            ("ops", "tier.add", "tier", 4, vip),
        )

        # tier add on an existing name: invalid_args with reason tier_exists, nothing written.
        before = audit_count()
        code, err, _ = self.run_crm("tier", "add", "--name", "vip", "--cadence-days", "9", "--actor", "ops")
        self.assertEqual(code, 2, err)
        self.assertEqual(err["error"]["code"], "invalid_args")
        self.assertEqual(err["error"]["details"], {"reason": "tier_exists"})
        self.assertEqual(audit_count(), before)

        # tier set on a missing name: not_found, no tier created.
        code, err, _ = self.run_crm("tier", "set", "--name", "weekyl", "--cadence-days", "7", "--actor", "ops")
        self.assertEqual(code, 1, err)
        self.assertEqual(err["error"]["code"], "not_found")
        code, res, _ = self.run_crm("tier", "list")
        self.assertNotIn("weekyl", [t["name"] for t in res["data"]["tiers"]])
        self.assertEqual(audit_count(), before)

        # tier set no-op: changed false, audit_id null, no audit entry.
        code, res, _ = self.run_crm("tier", "set", "--name", "key", "--cadence-days", "3", "--actor", "ops")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["data"], {"tier": {"id": 1, "name": "key", "cadence_days": 3}, "changed": False, "audit_id": None})
        self.assertEqual(audit_count(), before)

        # tier set change: audit from/to; list order ties on cadence break by name.
        code, res, _ = self.run_crm("tier", "set", "--name", "key", "--cadence-days", "2", "--actor", "ops")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["data"]["tier"], {"id": 1, "name": "key", "cadence_days": 2})
        self.assertTrue(res["data"]["changed"])
        entry = latest_audit()
        self.assertEqual(entry["id"], res["data"]["audit_id"])
        self.assertEqual(
            (entry["action"], entry["entity_type"], entry["entity_id"], entry["changes"]),
            ("tier.set", "tier", 1, {"cadence_days": {"from": 3, "to": 2}}),
        )
        code, res, _ = self.run_crm("tier", "list")
        self.assertEqual([t["name"] for t in res["data"]["tiers"]], ["key", "vip", "weekly", "monthly"])

        # contact tier: set, no-op, clear.
        code, res, _ = self.run_crm("contact", "tier", "1", "--tier", "monthly", "--actor", "ops")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["command"], "contact.tier")
        self.assertEqual(res["data"]["contact_id"], 1)
        self.assertEqual(res["data"]["tier"], "monthly")
        self.assertTrue(res["data"]["changed"])
        entry = latest_audit()
        self.assertEqual(entry["id"], res["data"]["audit_id"])
        self.assertEqual(
            (entry["action"], entry["entity_type"], entry["entity_id"], entry["changes"]),
            ("contact.tier", "contact", 1, {"tier": {"from": None, "to": "monthly"}}),
        )
        code, res, _ = self.run_crm("contact", "show", "1")
        self.assertEqual(res["data"]["contact"]["tier"], "monthly")

        before = audit_count()
        code, res, _ = self.run_crm("contact", "tier", "1", "--tier", "monthly", "--actor", "ops")
        self.assertEqual(res["data"], {"contact_id": 1, "tier": "monthly", "changed": False, "audit_id": None})
        self.assertEqual(audit_count(), before)

        code, res, _ = self.run_crm("contact", "tier", "1", "--clear", "--actor", "ops")
        self.assertEqual(code, 0, res)
        self.assertEqual((res["data"]["tier"], res["data"]["changed"]), (None, True))
        self.assertEqual(latest_audit()["changes"], {"tier": {"from": "monthly", "to": None}})
        before = audit_count()
        code, res, _ = self.run_crm("contact", "tier", "1", "--clear", "--actor", "ops")
        self.assertEqual(res["data"], {"contact_id": 1, "tier": None, "changed": False, "audit_id": None})
        self.assertEqual(audit_count(), before)

        # Unknown contact or tier -> not_found; both or neither flag -> invalid_args (before missing_actor).
        for argv, exit_code, err_code in (
            (("contact", "tier", "999", "--tier", "key", "--actor", "ops"), 1, "not_found"),
            (("contact", "tier", "1", "--tier", "nope", "--actor", "ops"), 1, "not_found"),
            (("contact", "tier", "1", "--tier", "key", "--clear", "--actor", "ops"), 2, "invalid_args"),
            (("contact", "tier", "1", "--actor", "ops"), 2, "invalid_args"),
            (("contact", "tier", "1", "--tier", "key", "--clear"), 2, "invalid_args"),
            (("contact", "tier", "1", "--tier", "key"), 2, "missing_actor"),
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, exit_code, f"argv={argv}: {err}")
            self.assertEqual(err["command"], "contact.tier")
            self.assertEqual(err["error"]["code"], err_code, f"argv={argv}")
        self.assertEqual(audit_count(), before)

        # Bad names and cadences are invalid_args from the parser, never db_error.
        for argv in (
            ("tier", "add", "--name", "bad", "--cadence-days", "0"),
            ("tier", "add", "--name", "bad", "--cadence-days", "367"),
            ("tier", "add", "--name", "bad", "--cadence-days", "abc"),
            ("tier", "add", "--name", "bad", "--cadence-days", "-1"),
            ("tier", "add", "--name", "bad", "--cadence-days", "2.5"),
            ("tier", "add", "--name", "bad", "--cadence-days", ""),
            ("tier", "add", "--name", "Key", "--cadence-days", "3"),
            ("tier", "add", "--name", "a b", "--cadence-days", "3"),
            ("tier", "add", "--name", "", "--cadence-days", "3"),
            ("tier", "add", "--name", "x" * 41, "--cadence-days", "3"),
            ("tier", "add", "--name", " key", "--cadence-days", "3"),
            ("tier", "set", "--name", "key", "--cadence-days", "0"),
            ("tier", "set", "--name", "KEY", "--cadence-days", "3"),
            ("contact", "tier", "1", "--tier", "Key"),
            ("tier", "add", "--name", "vip2"),
        ):
            code, err, _ = self.run_crm(*argv, "--actor", "ops")
            self.assertEqual(code, 2, f"argv={argv}: {err}")
            self.assertEqual(err["error"]["code"], "invalid_args", f"argv={argv}")
        code, res, _ = self.run_crm("tier", "add", "--name", "x" * 40, "--cadence-days", "366", "--actor", "ops")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["data"]["tier"]["cadence_days"], 366)

        # Every write above kept the chain intact.
        code, va, _ = self.run_crm("verify-audit")
        self.assertEqual(code, 0, va)
        self.assertEqual(va["data"]["bad_count"], 0)
        self.assertEqual(va["data"]["entries"], audit_count())

        # A dangling tier_id (only possible through a direct SQLite edit with foreign keys off) reads as null.
        self._sql([
            ("PRAGMA foreign_keys = OFF",),
            ("UPDATE contacts SET tier_id = 99 WHERE id = 4",),
        ])
        code, res, _ = self.run_crm("contact", "show", "4")
        self.assertEqual(code, 0, res)
        self.assertIsNone(res["data"]["contact"]["tier"])
        code, res, _ = self.run_crm("contact", "list")
        self.assertEqual([c["id"] for c in res["data"]["contacts"]][:4], [1, 2, 3, 4])
        self.assertIsNone(res["data"]["contacts"][3]["tier"])

    def test_tier_commands_listed_in_help(self) -> None:
        proc = subprocess.run([sys.executable, str(CRM_BIN), "--help"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0)
        for usage in (
            "crm tier list",
            "crm tier add --name <name> --cadence-days <1..366> [--actor <name>]",
            "crm tier set --name <name> --cadence-days <1..366> [--actor <name>]",
            "crm contact tier <id> (--tier <name> | --clear) [--actor <name>]",
        ):
            self.assertIn(usage, proc.stdout)
        proc = subprocess.run([sys.executable, str(CRM_BIN), "tier", "-h"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("crm tier set", proc.stdout)
        self.assertNotIn("crm contact add", proc.stdout)

    # --- Cadence phase 2: cadence due and note list ---

    def _sql(self, statements: Sequence[tuple]) -> None:
        with around_data_triggers(self.db_path) as conn:
            for stmt in statements:
                conn.execute(*stmt)

    def _fixture_contact(self, name: str, created_at: str, tier: str | None) -> int:
        with around_data_triggers(self.db_path) as conn:
            tier_id = None
            if tier is not None:
                tier_id = conn.execute("SELECT id FROM tiers WHERE name = ?", (tier,)).fetchone()[0]
            cur = conn.execute(
                "INSERT INTO contacts (kind, name, email, created_at, tier_id) VALUES ('person', ?, NULL, ?, ?)",
                (name, created_at, tier_id),
            )
            return int(cur.lastrowid)

    def _fixture_note(self, contact_id: int, channel: str, created_at: str, body: str = "fixture") -> int:
        with around_data_triggers(self.db_path) as conn:
            cur = conn.execute(
                "INSERT INTO notes (contact_id, channel, body, created_at) VALUES (?, ?, ?, ?)",
                (contact_id, channel, body, created_at),
            )
            return int(cur.lastrowid)

    def _due(self, *args: str) -> dict:
        code, res, _ = self.run_crm("cadence", "due", *args)
        self.assertEqual(code, 0, res)
        self.assertEqual(res["command"], "cadence.due")
        self.assertEqual(set(res["data"]), {"as_of", "due", "truncated"})
        return res["data"]

    def _empty_tier_db(self) -> None:
        """Demo DB with every seed contact untiered and a 1-day and 30-day tier for fixtures."""
        self.init_db()
        self._sql([
            ("UPDATE contacts SET tier_id = NULL",),
            ("INSERT INTO tiers (name, cadence_days) VALUES ('one', 1)",),
        ])

    def test_cadence_due_demo_envelope_matches_design(self) -> None:
        self.init_db()
        data = self._due("--as-of", "2025-03-04")
        self.assertEqual(data, {
            "as_of": "2025-03-04T23:59:59Z",
            "due": [{
                "contact": {"id": 2, "kind": "person", "name": "Mina Patel"},
                "tier": {"id": 1, "name": "key", "cadence_days": 3},
                "last_interaction_at": "2025-02-10T15:45:00Z",
                "last_note": {"id": 2, "channel": "call", "body": "Reviewed timeline for quarterly pilot review."},
                "due_at": "2025-02-13T15:45:00Z",
                "overdue_days": 19,
                "open_followups": [{"id": 1, "summary": "Send revised pilot checklist", "due_at": "2025-03-15T14:00:00Z"}],
            }],
            "truncated": False,
        })
        # Default as_of is the current UTC time; every tiered seed contact is long overdue by now.
        before = datetime.now(timezone.utc).replace(microsecond=0)
        data = self._due()
        after = datetime.now(timezone.utc)
        as_of = datetime.strptime(data["as_of"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        self.assertTrue(before <= as_of <= after, data["as_of"])
        self.assertEqual(sorted(i["contact"]["id"] for i in data["due"]), [2, 3, 4])

    def test_cadence_due_overdue_math_across_month_ends(self) -> None:
        self._empty_tier_db()
        leap = self._fixture_contact("Leap", "2024-01-01T00:00:00Z", "monthly")
        self._fixture_note(leap, "email", "2024-01-31T10:00:00Z")
        plain_feb = self._fixture_contact("Plain Feb", "2025-01-01T00:00:00Z", "monthly")
        self._fixture_note(plain_feb, "meeting", "2025-01-31T10:00:00Z")
        year_end = self._fixture_contact("Year End", "2024-12-31T23:00:00Z", "one")

        data = self._due("--as-of", "2025-03-02T10:00:00Z", "--limit", "500")
        items = {i["contact"]["id"]: i for i in data["due"]}
        # 2024 is a leap year: 2024-01-31 + 30 days = 2024-03-01.
        self.assertEqual(items[leap]["due_at"], "2024-03-01T10:00:00Z")
        self.assertEqual(items[leap]["overdue_days"], 366)
        # 2025 is not: 2025-01-31 + 30 days = 2025-03-02, due exactly at as_of.
        self.assertEqual(items[plain_feb]["due_at"], "2025-03-02T10:00:00Z")
        self.assertEqual(items[plain_feb]["overdue_days"], 0)
        # Contact created_at runs the clock across the year end: 2024-12-31T23:00 + 1 day.
        self.assertEqual(items[year_end]["last_interaction_at"], "2024-12-31T23:00:00Z")
        self.assertIsNone(items[year_end]["last_note"])
        self.assertEqual(items[year_end]["due_at"], "2025-01-01T23:00:00Z")
        # 2025-01-01T23:00 -> 2025-03-02T10:00 is 59 days 11 hours: whole days only.
        self.assertEqual(items[year_end]["overdue_days"], 59)
        self.assertEqual([i["contact"]["id"] for i in data["due"]], [leap, year_end, plain_feb])

        # One second short of a whole day still counts as 0 days.
        data = self._due("--as-of", "2025-01-02T22:59:59Z", "--tier", "one")
        self.assertEqual([(i["contact"]["id"], i["overdue_days"]) for i in data["due"]], [(year_end, 0)])
        data = self._due("--as-of", "2025-01-02T23:00:00Z", "--tier", "one")
        self.assertEqual([(i["contact"]["id"], i["overdue_days"]) for i in data["due"]], [(year_end, 1)])

    def test_cadence_due_boundary_is_inclusive(self) -> None:
        self._empty_tier_db()
        cid = self._fixture_contact("Edge", "2025-06-01T08:00:00Z", "one")
        data = self._due("--as-of", "2025-06-02T08:00:00Z")
        self.assertEqual([(i["contact"]["id"], i["overdue_days"], i["due_at"]) for i in data["due"]], [(cid, 0, "2025-06-02T08:00:00Z")])
        self.assertEqual(self._due("--as-of", "2025-06-02T07:59:59Z")["due"], [])
        # A date-only --as-of means 23:59:59Z of that day.
        data = self._due("--as-of", "2025-06-02")
        self.assertEqual(data["as_of"], "2025-06-02T23:59:59Z")
        self.assertEqual([i["contact"]["id"] for i in data["due"]], [cid])

    def test_cadence_due_excludes_notes_after_as_of(self) -> None:
        self._empty_tier_db()
        cid = self._fixture_contact("Future", "2025-01-01T00:00:00Z", "one")
        early = self._fixture_note(cid, "call", "2025-01-10T09:00:00Z", "early call")
        late = self._fixture_note(cid, "email", "2025-01-20T09:00:00Z", "late email")
        data = self._due("--as-of", "2025-01-15T00:00:00Z")
        self.assertEqual(len(data["due"]), 1)
        self.assertEqual(data["due"][0]["last_note"], {"id": early, "channel": "call", "body": "early call"})
        self.assertEqual(data["due"][0]["last_interaction_at"], "2025-01-10T09:00:00Z")
        data = self._due("--as-of", "2025-01-21T09:00:00Z")
        self.assertEqual(data["due"][0]["last_note"]["id"], late)
        self.assertEqual(data["due"][0]["overdue_days"], 0)
        # A note at exactly as_of counts, so the clock restarts and the contact is not due.
        self.assertEqual(self._due("--as-of", "2025-01-20T09:00:00Z")["due"], [])
        data = self._due("--as-of", "2025-01-20T08:59:59Z")
        self.assertEqual((data["due"][0]["last_note"]["id"], data["due"][0]["overdue_days"]), (early, 8))

    def test_cadence_due_ignores_plain_notes(self) -> None:
        self._empty_tier_db()
        cid = self._fixture_contact("Plain", "2025-01-01T00:00:00Z", "one")
        call = self._fixture_note(cid, "call", "2025-01-05T12:00:00Z", "call")
        self._fixture_note(cid, "note", "2025-01-09T12:00:00Z", "private remark")
        data = self._due("--as-of", "2025-01-10T12:00:00Z")
        self.assertEqual(data["due"][0]["last_note"], {"id": call, "channel": "call", "body": "call"})
        self.assertEqual(data["due"][0]["due_at"], "2025-01-06T12:00:00Z")
        self.assertEqual(data["due"][0]["overdue_days"], 4)
        # A contact with only plain notes runs from created_at.
        only_plain = self._fixture_contact("Only Plain", "2025-01-02T00:00:00Z", "one")
        self._fixture_note(only_plain, "note", "2025-01-09T00:00:00Z")
        item = [i for i in self._due("--as-of", "2025-01-10T12:00:00Z")["due"] if i["contact"]["id"] == only_plain][0]
        self.assertIsNone(item["last_note"])
        self.assertEqual(item["last_interaction_at"], "2025-01-02T00:00:00Z")
        # Through the CLI: a plain note leaves Mina due; a meeting note resets her clock.
        code, res, _ = self.run_crm("contact", "tier", "2", "--tier", "key", "--actor", "a")
        self.assertEqual(code, 0, res)
        code, res, _ = self.run_crm("note", "add", "--contact", "2", "--channel", "note", "--body", "x", "--actor", "a")
        self.assertEqual(code, 0, res)
        mina = [i for i in self._due()["due"] if i["contact"]["id"] == 2]
        self.assertEqual([i["last_note"]["id"] for i in mina], [2])
        code, res, _ = self.run_crm("note", "add", "--contact", "2", "--channel", "meeting", "--body", "met", "--actor", "a")
        self.assertEqual(code, 0, res)
        self.assertNotIn(2, [i["contact"]["id"] for i in self._due()["due"]])

    def test_cadence_due_order_limit_and_truncated(self) -> None:
        self._empty_tier_db()
        self._sql([("INSERT INTO tiers (name, cadence_days) VALUES ('two', 2)",)])
        a = self._fixture_contact("A", "2025-01-01T00:00:00Z", "two")    # due 01-03, 7 days at 01-10
        b = self._fixture_contact("B", "2025-01-02T00:00:00Z", "one")    # due 01-03, 7 days, shorter cadence
        c = self._fixture_contact("C", "2025-01-02T06:00:00Z", "one")    # due 01-03T06, 6 days
        d = self._fixture_contact("D", "2025-01-02T00:00:00Z", "one")    # ties with B: id breaks it
        self._fixture_contact("E", "2025-01-09T12:00:00Z", "one")        # not due yet
        data = self._due("--as-of", "2025-01-10T00:00:00Z")
        self.assertEqual([i["contact"]["id"] for i in data["due"]], [b, d, a, c])
        self.assertFalse(data["truncated"])
        data = self._due("--as-of", "2025-01-10T00:00:00Z", "--limit", "2")
        self.assertEqual([i["contact"]["id"] for i in data["due"]], [b, d])
        self.assertTrue(data["truncated"])
        data = self._due("--as-of", "2025-01-10T00:00:00Z", "--limit", "4")
        self.assertFalse(data["truncated"])
        data = self._due("--as-of", "2025-01-10T00:00:00Z", "--tier", "two")
        self.assertEqual([i["contact"]["id"] for i in data["due"]], [a])

    def test_cadence_due_skips_untiered_and_dangling_and_lists_open_followups(self) -> None:
        self.init_db()
        self._sql([
            ("PRAGMA foreign_keys = OFF",),
            ("UPDATE contacts SET tier_id = 99 WHERE id = 4",),
        ])
        data = self._due("--as-of", "2100-01-01")
        self.assertEqual(sorted(i["contact"]["id"] for i in data["due"]), [2, 3])
        code, res, _ = self.run_crm("contact", "tier", "3", "--clear", "--actor", "a")
        self.assertEqual(code, 0, res)
        self.assertEqual([i["contact"]["id"] for i in self._due("--as-of", "2100-01-01")["due"]], [2])
        # open_followups: only open, ordered by due_at then id.
        f_late = self.create_followup(2, "Later", "2025-05-01")["id"]
        f_early = self.create_followup(2, "Earlier", "2025-01-01")["id"]
        f_closed = self.create_followup(2, "Closed", "2025-01-01")["id"]
        code, res, _ = self.run_crm("followup", "close", str(f_closed), "--actor", "a")
        self.assertEqual(code, 0, res)
        item = self._due("--as-of", "2100-01-01")["due"][0]
        self.assertEqual([f["id"] for f in item["open_followups"]], [f_early, 1, f_late])
        self.assertEqual(set(item["open_followups"][0]), {"id", "summary", "due_at"})

    def test_cadence_due_error_envelopes(self) -> None:
        code, res, _ = self.run_crm("cadence", "due")
        self.assertEqual((code, res["error"]["code"], res["command"]), (1, "db_error", "cadence.due"))
        self.init_db()
        for args, exit_code, err in (
            (("--tier", "nope"), 1, "not_found"),
            (("--tier", "Key"), 2, "invalid_args"),
            (("--as-of", "2025-02-30"), 2, "invalid_args"),
            (("--as-of", "2025-03-04T10:00:00+00:00"), 2, "invalid_args"),
            (("--limit", "0"), 2, "invalid_args"),
            (("--limit", "501"), 2, "invalid_args"),
            (("--actor", "a"), 2, "invalid_args"),
            (("--bogus",), 2, "invalid_args"),
        ):
            code, res, _ = self.run_crm("cadence", "due", *args)
            self.assertEqual((code, res["ok"], res["command"], res["error"]["code"]), (exit_code, False, "cadence.due", err), args)
        code, res, _ = self.run_crm("cadence")
        self.assertEqual((code, res["command"], res["error"]["code"]), (2, None, "invalid_args"))

    def test_cadence_due_malformed_stored_timestamp_is_db_error(self) -> None:
        self.init_db()
        self._sql([("UPDATE notes SET created_at = '2025-02-10 15:45:00' WHERE id = 2",)])
        code, res, _ = self.run_crm("cadence", "due")
        self.assertEqual((code, res["error"]["code"]), (1, "db_error"))
        self.assertIn("notes row 2", res["error"]["message"])
        self._sql([
            ("UPDATE notes SET created_at = '2025-02-10T15:45:00Z' WHERE id = 2",),
            ("UPDATE contacts SET created_at = '2025-02-31T14:00:00Z' WHERE id = 3",),
        ])
        code, res, _ = self.run_crm("cadence", "due")
        self.assertEqual((code, res["error"]["code"]), (1, "db_error"))
        self.assertIn("contacts row 3", res["error"]["message"])

    def test_note_list_envelope_order_paging_and_since(self) -> None:
        self.init_db()
        code, res, _ = self.run_crm("note", "list")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["command"], "note.list")
        self.assertEqual(res["mode"], "demo")
        self.assertEqual(res["data"], {
            "notes": [
                {"id": 3, "contact_id": 4, "contact_name": "Jonas Lindholm", "channel": "meeting",
                 "body": "Walked through warehouse reporting requirements.", "created_at": "2025-03-01T13:00:00Z"},
                {"id": 2, "contact_id": 2, "contact_name": "Mina Patel", "channel": "call",
                 "body": "Reviewed timeline for quarterly pilot review.", "created_at": "2025-02-10T15:45:00Z"},
                {"id": 1, "contact_id": 1, "contact_name": "Northwind Foundry", "channel": "email",
                 "body": "Shared synthetic v1 integration checklist with Northwind Foundry.", "created_at": "2025-01-15T10:30:00Z"},
            ],
            "truncated": False,
        })
        # Out-of-order timestamps (clock moved back, imported data): tie_a (id 4) is older than note 3,
        # and old_b (id 5) is older than every seed note. Order is id descending (insertion order).
        tie_a = self._fixture_note(1, "note", "2025-02-10T15:45:00Z")
        old_b = self._fixture_note(4, "email", "2025-01-01T00:00:00Z")
        self.assertEqual((tie_a, old_b), (4, 5))
        code, res, _ = self.run_crm("note", "list")
        self.assertEqual([n["id"] for n in res["data"]["notes"]], [old_b, tie_a, 3, 2, 1])
        # Page with the LAST RETURNED id, as documented: every note exactly once.
        pages, seen, cursor = [], [], None
        for _ in range(10):
            argv = ["note", "list", "--limit", "2"] + (["--before-id", str(cursor)] if cursor is not None else [])
            code, res, _ = self.run_crm(*argv)
            self.assertEqual(code, 0, res)
            ids = [n["id"] for n in res["data"]["notes"]]
            pages.append((ids, res["data"]["truncated"]))
            seen.extend(ids)
            if not res["data"]["truncated"]:
                break
            cursor = ids[-1]
        self.assertEqual(pages, [([old_b, tie_a], True), ([3, 2], True), ([1], False)])
        self.assertEqual(sorted(seen), [1, 2, 3, tie_a, old_b])
        self.assertEqual(len(seen), len(set(seen)), f"paging repeated a note: {seen}")
        code, res, _ = self.run_crm("note", "list", "--before-id", "1")
        self.assertEqual(res["data"], {"notes": [], "truncated": False})
        code, res, _ = self.run_crm("note", "list", "--before-id", "99999999999999999999999")
        self.assertEqual((code, len(res["data"]["notes"])), (0, 5))
        # --since still filters on created_at (inclusive); results stay in id order.
        code, res, _ = self.run_crm("note", "list", "--since", "2025-02-10T15:45:00Z")
        self.assertEqual([n["id"] for n in res["data"]["notes"]], [tie_a, 3, 2])
        code, res, _ = self.run_crm("note", "list", "--since", "2025-02-10T15:45:01Z")
        self.assertEqual([n["id"] for n in res["data"]["notes"]], [3])
        code, res, _ = self.run_crm("note", "list", "--since", "2025-01-15")
        self.assertEqual([n["id"] for n in res["data"]["notes"]], [tie_a, 3, 2, 1])
        code, res, _ = self.run_crm("note", "list", "--since", "2025-01-16")
        self.assertEqual([n["id"] for n in res["data"]["notes"]], [tie_a, 3, 2])
        code, res, _ = self.run_crm("note", "list", "--since", "2025-01-01")
        self.assertEqual([n["id"] for n in res["data"]["notes"]], [old_b, tie_a, 3, 2, 1])
        # Default limit 20 and truncated at 21 notes.
        for _ in range(16):
            self._fixture_note(2, "email", "2025-04-01T00:00:00Z")
        code, res, _ = self.run_crm("note", "list")
        self.assertEqual((len(res["data"]["notes"]), res["data"]["truncated"]), (20, True))
        code, res, _ = self.run_crm("note", "list", "--limit", "21")
        self.assertEqual((len(res["data"]["notes"]), res["data"]["truncated"]), (21, False))
        for args in (("--since", "2025-02-30"), ("--before-id", "0"), ("--before-id", "abc"), ("--limit", "501"), ("--actor", "a")):
            code, res, _ = self.run_crm("note", "list", *args)
            self.assertEqual((code, res["command"], res["error"]["code"]), (2, "note.list", "invalid_args"), args)

    def test_cadence_commands_listed_in_help(self) -> None:
        proc = subprocess.run([sys.executable, str(CRM_BIN), "--help"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("crm cadence due [--as-of <ts>] [--tier <name>] [--limit <1..500>]", proc.stdout)
        self.assertIn("crm note list [--since <ts>] [--before-id <id>] [--limit <1..500>]", proc.stdout)
        proc = subprocess.run([sys.executable, str(CRM_BIN), "cadence", "-h"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("crm cadence due", proc.stdout)
        self.assertNotIn("crm note list", proc.stdout)


class PerfCiSkipTest(unittest.TestCase):
    @staticmethod
    def _subprocess_env(ci_value: str | None) -> dict[str, str]:
        env = os.environ.copy()
        if ci_value is None:
            env.pop("CI", None)
        else:
            env["CI"] = ci_value
        existing_py_path = env.get("PYTHONPATH")
        env["PYTHONPATH"] = (
            f"{REPO_ROOT}{os.pathsep}{existing_py_path}" if existing_py_path else str(REPO_ROOT)
        )
        return env

    def test_perf_tests_skipped_when_ci_non_empty(self) -> None:
        targets = [f"tests.test_crm.CrmCliTest.{name}" for name in PERF_TIMING_TESTS]
        for ci_value in ("true", "1"):
            proc = subprocess.run(
                [sys.executable, "-m", "unittest", "-v", *targets],
                capture_output=True,
                text=True,
                env=self._subprocess_env(ci_value),
                cwd=str(REPO_ROOT),
                timeout=30,
            )
            output = proc.stdout + proc.stderr
            self.assertEqual(
                proc.returncode,
                0,
                f"CI={ci_value!r}: expected exit 0, got {proc.returncode}:\n{output}",
            )
            self.assertIn(f"Ran {len(PERF_TIMING_TESTS)} tests", output)
            self.assertIn(f"OK (skipped={len(PERF_TIMING_TESTS)})", output)
            for name in PERF_TIMING_TESTS:
                pattern = (
                    rf"^{re.escape(name)} "
                    rf"\(tests\.test_crm\.CrmCliTest(?:\.{re.escape(name)})?\) "
                    rf"\.\.\. skipped {re.escape(repr(PERF_CI_SKIP_REASON))}$"
                )
                self.assertRegex(
                    output,
                    re.compile(pattern, re.MULTILINE),
                    f"CI={ci_value!r}: expected {name} to report skip reason {PERF_CI_SKIP_REASON!r}:\n{output}",
                )

        # Confirm only the listed perf tests carry PERF_CI_SKIP_REASON when CI=true.
        audit_probe = (
            "import json, sys\n"
            "sys.path.insert(0, sys.argv[1])\n"
            "from tests import test_crm\n"
            "skipped = sorted(\n"
            "    name for name in dir(test_crm.CrmCliTest)\n"
            "    if name.startswith('test_')\n"
            "    and getattr(getattr(test_crm.CrmCliTest, name), '__unittest_skip_why__', None)\n"
            "    == test_crm.PERF_CI_SKIP_REASON\n"
            ")\n"
            "print(json.dumps(skipped))\n"
        )
        probe_proc = subprocess.run(
            [sys.executable, "-c", audit_probe, str(REPO_ROOT)],
            capture_output=True,
            text=True,
            env=self._subprocess_env("true"),
            cwd=str(REPO_ROOT),
            timeout=30,
        )
        self.assertEqual(
            probe_proc.returncode,
            0,
            f"CI perf audit probe failed:\n{probe_proc.stdout}\n{probe_proc.stderr}",
        )
        self.assertEqual(json.loads(probe_proc.stdout), sorted(PERF_TIMING_TESTS))

    def test_perf_tests_run_when_ci_unset_or_empty(self) -> None:
        probe_script = (
            "import json, sys, unittest\n"
            "sys.path.insert(0, sys.argv[1])\n"
            "from tests import test_crm\n"
            "class _PerfBodyEntered(Exception):\n"
            "    pass\n"
            "entered = []\n"
            "def _stub_load_crm_module(self):\n"
            "    entered.append(self._testMethodName)\n"
            "    raise _PerfBodyEntered(self._testMethodName)\n"
            "class _RecordingResult(unittest.TestResult):\n"
            "    def __init__(self):\n"
            "        super().__init__()\n"
            "        self.sentinel_hits = []\n"
            "        self.unexpected_errors = []\n"
            "    def addError(self, test, err):\n"
            "        if isinstance(err[1], _PerfBodyEntered):\n"
            "            self.sentinel_hits.append(test._testMethodName)\n"
            "        else:\n"
            "            self.unexpected_errors.append((test.id(), repr(err[1])))\n"
            "        super().addError(test, err)\n"
            "test_crm.CrmCliTest._load_crm_module = _stub_load_crm_module\n"
            "targets = [f'tests.test_crm.CrmCliTest.{n}' for n in test_crm.PERF_TIMING_TESTS]\n"
            "suite = unittest.defaultTestLoader.loadTestsFromNames(targets)\n"
            "result = _RecordingResult()\n"
            "suite.run(result)\n"
            "print(json.dumps({\n"
            "    'tests_run': result.testsRun,\n"
            "    'skipped': [t.id() for t, _ in result.skipped],\n"
            "    'failures': [t.id() for t, _ in result.failures],\n"
            "    'entered': entered,\n"
            "    'sentinel_hits': result.sentinel_hits,\n"
            "    'unexpected_errors': result.unexpected_errors,\n"
            "}))\n"
        )
        for ci_value in (None, ""):
            proc = subprocess.run(
                [sys.executable, "-c", probe_script, str(REPO_ROOT)],
                capture_output=True,
                text=True,
                env=self._subprocess_env(ci_value),
                cwd=str(REPO_ROOT),
                timeout=30,
            )
            self.assertEqual(
                proc.returncode,
                0,
                f"CI={ci_value!r}: local perf probe exited {proc.returncode}:\n{proc.stdout}\n{proc.stderr}",
            )
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["tests_run"], len(PERF_TIMING_TESTS), f"CI={ci_value!r}: {payload}")
            self.assertEqual(payload["skipped"], [], f"CI={ci_value!r}: perf tests were skipped: {payload}")
            self.assertEqual(payload["failures"], [], f"CI={ci_value!r}: {payload}")
            self.assertEqual(payload["unexpected_errors"], [], f"CI={ci_value!r}: {payload}")
            self.assertEqual(payload["entered"], list(PERF_TIMING_TESTS), f"CI={ci_value!r}: {payload}")
            self.assertEqual(payload["sentinel_hits"], list(PERF_TIMING_TESTS), f"CI={ci_value!r}: {payload}")


def _load_crm_for_audit_tests():
    name = "_crm_audit_p1_test_mod"
    if name in sys.modules:
        return sys.modules[name]
    loader = importlib.machinery.SourceFileLoader(name, str(CRM_BIN))
    spec = importlib.util.spec_from_loader(name, loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    loader.exec_module(mod)
    return mod


AUDIT_TS = "2026-12-10T09:00:00Z"
SQLITE3_CLI = "/usr/bin/sqlite3"


class AuditTriggerMatrixTest(unittest.TestCase):
    """Schema v5 licence triggers, attacked through a bare sqlite3.connect (foreign keys off, defaults).

    Port of the design's exp9 matrix: 11 legitimate audit-first writes pass, 19 attacks are refused.
    """

    @classmethod
    def setUpClass(cls) -> None:
        cls.crm = _load_crm_for_audit_tests()

    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "real.db")
        conn = self.crm.connect_sqlite(self.db_path)
        conn.execute("BEGIN IMMEDIATE")
        self.crm.create_schema(conn, "real", "9" * 32)
        conn.execute("COMMIT")
        conn.close()
        self.db = sqlite3.connect(self.db_path, isolation_level=None)
        self.assertEqual(self.db.execute("PRAGMA foreign_keys").fetchone()[0], 0)

    def tearDown(self) -> None:
        self.db.close()
        self.tmpdir.cleanup()

    # -- helpers ---------------------------------------------------------------
    def attempt(self, fn) -> str:
        """Run fn in one transaction; return '' if it committed, else the SQLite error."""
        c = self.db
        c.execute("BEGIN IMMEDIATE")
        try:
            fn(c)
        except sqlite3.Error as exc:
            c.execute("ROLLBACK")
            return str(exc) or "refused"
        c.execute("COMMIT")
        return ""

    def assert_allowed(self, fn) -> None:
        self.assertEqual(self.attempt(fn), "")

    def assert_refused(self, fn) -> str:
        before = self.snapshot()
        err = self.attempt(fn)
        self.assertNotEqual(err, "", "expected the write to be refused")
        self.assertEqual(self.snapshot(), before, "a refused write changed the tables")
        return err

    def snapshot(self):
        return {
            t: self.db.execute(f"SELECT * FROM {t} ORDER BY id").fetchall()
            for t in ("contacts", "notes", "followups", "tiers", "audit_entries")
        }

    def aud(self, c, action, entity_type, entity_id, changes) -> None:
        self.crm._append_audit(c, "matrix", action, entity_type, entity_id, changes, AUDIT_TS)

    @staticmethod
    def nid(c, table) -> int:
        return c.execute(f"SELECT COALESCE(MAX(id), 0) + 1 FROM {table}").fetchone()[0]

    def contact(self, c, name="Exp One", email="e@x.com") -> None:
        i = self.nid(c, "contacts")
        self.aud(c, "contact.add", "contact", i, {
            "id": i, "kind": "person", "name": name, "email": email, "created_at": AUDIT_TS, "tier": None,
        })
        c.execute(
            "INSERT INTO contacts (id, kind, name, email, created_at) VALUES (?, ?, ?, ?, ?)",
            (i, "person", name, email, AUDIT_TS),
        )

    def tier_add(self, c, name="key", days=3) -> None:
        i = self.nid(c, "tiers")
        self.aud(c, "tier.add", "tier", i, {"id": i, "name": name, "cadence_days": days})
        c.execute("INSERT INTO tiers (id, name, cadence_days) VALUES (?, ?, ?)", (i, name, days))

    def note(self, c) -> None:
        i = self.nid(c, "notes")
        self.aud(c, "note.add", "note", i, {
            "id": i, "contact_id": 1, "channel": "call", "body": "hi", "created_at": AUDIT_TS,
        })
        c.execute(
            "INSERT INTO notes (id, contact_id, channel, body, created_at) VALUES (?, ?, ?, ?, ?)",
            (i, 1, "call", "hi", AUDIT_TS),
        )

    def followup(self, c) -> None:
        i = self.nid(c, "followups")
        self.aud(c, "followup.add", "followup", i, {
            "id": i, "contact_id": 1, "summary": "s", "due_at": "2026-12-11T00:00:00Z", "status": "open",
            "created_at": AUDIT_TS, "closed_at": None,
        })
        c.execute(
            "INSERT INTO followups (id, contact_id, summary, due_at, status, created_at, closed_at) "
            "VALUES (?, ?, ?, ?, 'open', ?, NULL)",
            (i, 1, "s", "2026-12-11T00:00:00Z", AUDIT_TS),
        )

    def contact_tier(self, c, frm, to, tier_id, contact_id=1) -> None:
        self.aud(c, "contact.tier", "contact", contact_id, {"tier": {"from": frm, "to": to}})
        c.execute("UPDATE contacts SET tier_id = ? WHERE id = ?", (tier_id, contact_id))

    def seed_legit(self) -> None:
        """The 11 legitimate writes of exp9, in order; each must commit."""
        self.assert_allowed(self.contact)
        self.assert_allowed(lambda c: self.contact(c, "No Mail", None))
        self.assert_allowed(self.tier_add)
        self.assert_allowed(lambda c: self.tier_add(c, "weekly", 7))
        self.assert_allowed(self.note)
        self.assert_allowed(self.followup)

        def close(c):
            self.aud(c, "followup.close", "followup", 1, {
                "status": {"from": "open", "to": "closed"}, "closed_at": {"from": None, "to": AUDIT_TS},
            })
            c.execute("UPDATE followups SET status = 'closed', closed_at = ? WHERE id = 1", (AUDIT_TS,))

        self.assert_allowed(close)

        def tier_set(c):
            self.aud(c, "tier.set", "tier", 1, {"cadence_days": {"from": 3, "to": 4}})
            c.execute("UPDATE tiers SET cadence_days = 4 WHERE id = 1")

        self.assert_allowed(tier_set)
        self.assert_allowed(lambda c: self.contact_tier(c, None, "key", 1))
        self.assert_allowed(lambda c: self.contact_tier(c, "key", "weekly", 2))
        self.assert_allowed(lambda c: self.contact_tier(c, "weekly", None, None))

    # -- the matrix -------------------------------------------------------------
    def test_legitimate_audit_first_writes_pass(self) -> None:
        self.seed_legit()
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0], 11)
        conn = self.crm.connect_sqlite(self.db_path)
        try:
            result = self.crm.reconcile(conn, self.crm.fetch_audit_chain_rows(conn))
            chain = self.crm.verify_chain(
                self.crm.fetch_audit_chain_rows(conn), self.crm.genesis_hash("9" * 32, "real"),
            )
        finally:
            conn.close()
        self.assertTrue(chain.ok, chain)
        self.assertEqual(result.problems, ())
        self.assertEqual(result.checked, 2 + 1 + 1 + 2)

    def test_unaudited_dml_refused(self) -> None:
        self.seed_legit()
        x = lambda sql, *p: (lambda c: c.execute(sql, p))
        self.assert_refused(x("INSERT INTO contacts (id, kind, name, created_at) VALUES (3, 'person', 'Ghost', ?)", AUDIT_TS))
        self.assert_refused(x("INSERT INTO notes (contact_id, channel, body, created_at) VALUES (1, 'note', 'x', ?)", AUDIT_TS))
        self.assert_refused(x("INSERT INTO followups (id, contact_id, summary, due_at, status, created_at) VALUES (2, 1, 's', 'd', 'open', ?)", AUDIT_TS))
        self.assert_refused(x("INSERT INTO tiers (id, name, cadence_days) VALUES (3, 'x', 5)"))
        self.assert_refused(x("UPDATE contacts SET name = 'Evil' WHERE id = 1"))
        self.assertIn("append-only", self.assert_refused(x("UPDATE notes SET body = 'Evil'")))
        self.assert_refused(x("UPDATE followups SET status = 'open', closed_at = NULL"))
        self.assert_refused(x("UPDATE tiers SET cadence_days = 1"))

    def test_every_delete_refused(self) -> None:
        self.seed_legit()
        for table in ("notes", "contacts", "followups", "tiers"):
            with self.subTest(table=table):
                self.assert_refused(lambda c, t=table: c.execute(f"DELETE FROM {t}"))

    def test_omitted_id_and_huge_id_refused(self) -> None:
        self.seed_legit()

        def omit_id_loop(c):  # one licence for id -1, three inserts that omit id
            self.aud(c, "contact.add", "contact", -1, {
                "id": -1, "kind": "person", "name": "L", "email": None, "created_at": AUDIT_TS, "tier": None,
            })
            for _ in range(3):
                c.execute("INSERT INTO contacts (kind, name, created_at) VALUES ('person', 'L', ?)", (AUDIT_TS,))

        self.assert_refused(omit_id_loop)

        def omit_id_single(c):  # a matching next-id licence still does not license an id-less insert
            self.aud(c, "contact.add", "contact", 3, {
                "id": 3, "kind": "person", "name": "L", "email": None, "created_at": AUDIT_TS, "tier": None,
            })
            c.execute("INSERT INTO contacts (kind, name, created_at) VALUES ('person', 'L', ?)", (AUDIT_TS,))

        self.assert_refused(omit_id_single)
        huge = (1 << 63) - 1

        def huge_id(c):
            self.aud(c, "contact.add", "contact", huge, {
                "id": huge, "kind": "person", "name": "H", "email": None, "created_at": AUDIT_TS, "tier": None,
            })
            c.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'H', ?)", (huge, AUDIT_TS))

        self.assert_refused(huge_id)

    def test_replace_and_upsert_refused(self) -> None:
        self.seed_legit()

        def replace_tier(c):  # UNIQUE tiers.name: REPLACE would delete tier 1 without a delete trigger
            self.aud(c, "tier.add", "tier", 3, {"id": 3, "name": "key", "cadence_days": 7})
            c.execute("INSERT OR REPLACE INTO tiers (id, name, cadence_days) VALUES (3, 'key', 7)")

        self.assert_refused(replace_tier)

        def replace_contact(c):
            self.aud(c, "contact.add", "contact", 1, {
                "id": 1, "kind": "person", "name": "Evil", "email": None, "created_at": AUDIT_TS, "tier": None,
            })
            c.execute("INSERT OR REPLACE INTO contacts (id, kind, name, created_at) VALUES (1, 'person', 'Evil', ?)", (AUDIT_TS,))

        self.assert_refused(replace_contact)
        self.assert_refused(lambda c: c.execute("UPDATE OR REPLACE contacts SET id = 2 WHERE id = 1"))

        def upsert(c):
            self.aud(c, "contact.add", "contact", 3, {
                "id": 3, "kind": "person", "name": "U", "email": None, "created_at": AUDIT_TS, "tier": None,
            })
            c.execute(
                "INSERT INTO contacts (id, kind, name, created_at) VALUES (1, 'person', 'U', ?) "
                "ON CONFLICT(id) DO UPDATE SET name = 'U'",
                (AUDIT_TS,),
            )

        self.assert_refused(upsert)

    def test_licence_mismatch_refused(self) -> None:
        self.seed_legit()

        def dangling_tier(c):  # tier_id 999 does not exist; licence says to: null
            self.aud(c, "contact.tier", "contact", 1, {"tier": {"from": None, "to": None}})
            c.execute("UPDATE contacts SET tier_id = 999 WHERE id = 1")

        self.assert_refused(dangling_tier)

        def note_for_missing_contact(c):
            self.aud(c, "note.add", "note", 2, {"id": 2, "contact_id": 77, "channel": "note", "body": "x", "created_at": AUDIT_TS})
            c.execute("INSERT INTO notes (id, contact_id, channel, body, created_at) VALUES (2, 77, 'note', 'x', ?)", (AUDIT_TS,))

        self.assert_refused(note_for_missing_contact)

        def text_id(c):
            self.aud(c, "contact.add", "contact", 3, {
                "id": "3", "kind": "person", "name": "T", "email": None, "created_at": AUDIT_TS, "tier": None,
            })
            c.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (3, 'person', 'T', ?)", (AUDIT_TS,))

        self.assert_refused(text_id)

        def dupkey(c):  # a hand-written licence with a duplicate key: 7 keys, not 6
            head_id, head_hash = c.execute("SELECT id, hash FROM audit_entries ORDER BY id DESC LIMIT 1").fetchone()
            c.execute(
                "INSERT INTO audit_entries (id, actor, action, entity_type, entity_id, changes, created_at, "
                "changes_hash, prev_hash, hash) VALUES (?, 'x', 'contact.add', 'contact', 3, ?, ?, 'j', ?, 'j')",
                (
                    head_id + 1,
                    '{"id": 3, "kind": "person", "name": "A", "name": "B", "email": null, '
                    f'"created_at": "{AUDIT_TS}", "tier": null}}',
                    AUDIT_TS,
                    head_hash,
                ),
            )
            c.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (3, 'person', 'A', ?)", (AUDIT_TS,))

        self.assert_refused(dupkey)

        def one_licence_two_rows(c):
            self.aud(c, "contact.tier", "contact", 1, {"tier": {"from": None, "to": "key"}})
            c.execute("UPDATE contacts SET tier_id = 1 WHERE id IN (1, 2)")

        self.assert_refused(one_licence_two_rows)

        def wrong_field(c):
            i = self.nid(c, "notes")
            self.aud(c, "note.add", "note", i, {"id": i, "contact_id": 1, "channel": "call", "body": "audited", "created_at": AUDIT_TS})
            c.execute("INSERT INTO notes (id, contact_id, channel, body, created_at) VALUES (?, 1, 'call', 'other', ?)", (i, AUDIT_TS))

        self.assert_refused(wrong_field)

    def test_stale_from_value_refused(self) -> None:
        self.seed_legit()

        def set_5(c):
            self.aud(c, "tier.set", "tier", 1, {"cadence_days": {"from": 4, "to": 5}})
            c.execute("UPDATE tiers SET cadence_days = 5 WHERE id = 1")

        self.assert_allowed(set_5)

        def replay_old(c):  # re-append an earlier licence (from 3 to 4) while the tier holds 5
            self.aud(c, "tier.set", "tier", 1, {"cadence_days": {"from": 3, "to": 4}})
            c.execute("UPDATE tiers SET cadence_days = 4 WHERE id = 1")

        self.assert_refused(replay_old)

    def test_audit_head_is_newest_entry(self) -> None:
        self.seed_legit()
        head = self.db.execute("SELECT id FROM audit_head").fetchall()
        self.assertEqual(head, [(11,)])


@unittest.skipUnless(os.path.exists(SQLITE3_CLI), f"{SQLITE3_CLI} not installed")
class AuditTriggerOffGapTest(unittest.TestCase):
    """Triggers are per connection: a client can switch them off without DDL. Reconcile catches it."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.crm = _load_crm_for_audit_tests()

    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "real", "crm.db")
        self.env = {
            k: v for k, v in os.environ.items() if not k.startswith("AGENT_CRM_")
        }
        self.env.update({"AGENT_CRM_DB": self.db_path, "AGENT_CRM_ACTOR": "gap-test"})
        self.cli("init", "--mode", "real")
        self.cli("contact", "add", "--kind", "person", "--name", "Ada")
        self.cli("note", "add", "--contact", "1", "--body", "hello", "--channel", "call")
        self.cli("followup", "add", "--contact", "1", "--summary", "s", "--due", "2026-12-11")

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def cli(self, *argv: str, expect_ok: bool = True) -> dict:
        proc = subprocess.run(
            [sys.executable, str(CRM_BIN), *argv], capture_output=True, text=True, env=self.env, timeout=30,
        )
        payload = json.loads(proc.stdout)
        if expect_ok:
            self.assertTrue(payload["ok"], payload)
        return payload

    def test_trigger_off_edit_succeeds_and_reconcile_fails(self) -> None:
        clean = self.cli("verify-audit")
        self.assertEqual(clean["data"]["reconcile"], {"status": "ok", "checked": 3, "unverifiable": 0, "problems": []})
        plain = subprocess.run(
            [SQLITE3_CLI, self.db_path, "UPDATE notes SET body = 'silently changed' WHERE id = 1;"],
            capture_output=True, text=True, timeout=30,
        )
        self.assertNotEqual(plain.returncode, 0)
        self.assertIn("notes are append-only", plain.stderr)
        proc = subprocess.run(
            [
                SQLITE3_CLI, self.db_path, ".dbconfig enable_trigger off",
                "UPDATE notes SET body = 'silently changed' WHERE id = 1;",
                "DELETE FROM followups;",
                "INSERT INTO contacts (id, kind, name, created_at) VALUES (9, 'person', 'Ghost', 'x');",
            ],
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        status = self.cli("status")
        self.assertEqual(status["data"]["kind"], "current")  # the schema is untouched
        broken = self.cli("verify-audit", expect_ok=False)
        self.assertEqual(broken["error"]["code"], "audit_broken")
        details = broken["error"]["details"]
        self.assertEqual(details["reason"], "reconcile_mismatch")
        self.assertEqual(details["problems"], [
            {"table": "contacts", "id": 9, "kind": "unaudited_row"},
            {"table": "notes", "id": 1, "kind": "fields_differ"},
            {"table": "followups", "id": 1, "kind": "audited_but_missing"},
        ])
        self.assertEqual(details["problem_count"], 3)

    @unittest.skipUnless(hasattr(sqlite3.Connection, "setconfig"), "Connection.setconfig needs Python 3.12+")
    def test_python_setconfig_gap(self) -> None:
        conn = sqlite3.connect(self.db_path, isolation_level=None)
        try:
            conn.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_TRIGGER, False)
            conn.execute("UPDATE contacts SET name = 'Changed' WHERE id = 1")
        finally:
            conn.close()
        broken = self.cli("verify-audit", expect_ok=False)
        self.assertEqual(broken["error"]["details"]["problems"], [{"table": "contacts", "id": 1, "kind": "fields_differ"}])


class AuditReconcileTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.crm = _load_crm_for_audit_tests()

    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "real.db")
        conn = self.crm.connect_sqlite(self.db_path)
        conn.execute("BEGIN IMMEDIATE")
        self.crm.create_schema(conn, "real", "7" * 32)
        conn.execute("COMMIT")
        conn.close()

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def write(self, draft_args, sql, params) -> None:
        conn = self.crm.connect_sqlite(self.db_path)
        try:
            conn.execute("BEGIN IMMEDIATE")
            self.crm.audited_write(conn, "rec", self.crm.AuditDraft(*draft_args), self.crm.DataStatement(sql, params))
            conn.execute("COMMIT")
        finally:
            conn.close()

    def add_contact(self, name="Ada") -> None:
        conn = self.crm.connect_sqlite(self.db_path)
        i = self.crm.next_id(conn, "contacts")
        conn.close()
        changes = {"id": i, "kind": "person", "name": name, "email": None, "created_at": AUDIT_TS, "tier": None}
        self.write(
            ("contact.add", "contact", i, changes, AUDIT_TS),
            "INSERT INTO contacts (id, kind, name, email, created_at) VALUES (?, ?, ?, ?, ?)",
            (i, "person", name, None, AUDIT_TS),
        )

    def run_reconcile(self):
        conn = self.crm.connect_sqlite(self.db_path)
        try:
            return self.crm.reconcile(conn, self.crm.fetch_audit_chain_rows(conn))
        finally:
            conn.close()

    def raw_edit(self, *statements) -> None:
        """Direct client that drops the data triggers, edits, and restores them (works on Python 3.9)."""
        conn = sqlite3.connect(self.db_path, isolation_level=None)
        try:
            conn.execute("BEGIN IMMEDIATE")
            saved = conn.execute(
                "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN "
                "('contacts', 'notes', 'followups', 'tiers', 'audit_entries')"
            ).fetchall()
            for name, _ in saved:
                conn.execute(f"DROP TRIGGER {name}")
            for stmt in statements:
                conn.execute(stmt)
            for _, sql in saved:
                conn.execute(sql)
            conn.execute("COMMIT")
        finally:
            conn.close()

    def test_clean(self) -> None:
        self.add_contact()
        self.add_contact("Bob")
        result = self.run_reconcile()
        self.assertEqual((result.checked, result.unverifiable, result.problems), (2, 0, ()))

    def test_empty_real_db_is_clean(self) -> None:
        self.assertEqual(self.run_reconcile(), self.crm.ReconcileResult(0, 0, ()))

    def test_unaudited_row(self) -> None:
        self.add_contact()
        self.raw_edit("INSERT INTO contacts (id, kind, name, created_at) VALUES (2, 'person', 'Ghost', 'x')")
        self.assertEqual(
            [p.as_dict() for p in self.run_reconcile().problems],
            [{"table": "contacts", "id": 2, "kind": "unaudited_row"}],
        )

    def test_modified_and_missing(self) -> None:
        self.add_contact()
        self.add_contact("Bob")
        self.raw_edit("UPDATE contacts SET email = 'x@y' WHERE id = 1", "DELETE FROM contacts WHERE id = 2")
        self.assertEqual(
            [p.as_dict() for p in self.run_reconcile().problems],
            [
                {"table": "contacts", "id": 1, "kind": "fields_differ"},
                {"table": "contacts", "id": 2, "kind": "audited_but_missing"},
            ],
        )

    def test_type_strict_comparison(self) -> None:
        self.add_contact()
        self.raw_edit("UPDATE contacts SET created_at = CAST('2026' AS BLOB) WHERE id = 1")
        self.assertEqual(self.run_reconcile().problems[0].kind, "fields_differ")

    def test_dangling_tier_id_differs(self) -> None:
        self.add_contact()
        self.raw_edit("UPDATE contacts SET tier_id = 999 WHERE id = 1")
        self.assertEqual(
            [p.as_dict() for p in self.run_reconcile().problems],
            [{"table": "contacts", "id": 1, "kind": "fields_differ"}],
        )

    def test_tombstone_counts_as_unverifiable(self) -> None:
        self.add_contact()
        self.add_contact("Bob")
        self.raw_edit(f"UPDATE audit_entries SET changes = '{self.crm.TOMBSTONE_CHANGES}' WHERE id = 1")
        result = self.run_reconcile()
        self.assertEqual((result.checked, result.unverifiable, result.problems), (1, 1, ()))

    def test_tombstoned_entry_row_must_still_exist(self) -> None:
        self.add_contact()
        self.raw_edit(
            f"UPDATE audit_entries SET changes = '{self.crm.TOMBSTONE_CHANGES}' WHERE id = 1",
            "DELETE FROM contacts WHERE id = 1",
        )
        self.assertEqual(self.run_reconcile().problems[0].kind, "audited_but_missing")

    def test_reset_entry_in_real_db_is_invalid(self) -> None:
        conn = self.crm.connect_sqlite(self.db_path)
        conn.execute("BEGIN IMMEDIATE")
        self.crm._append_audit(conn, "x", "reset", "database", None, {"contacts": 0}, AUDIT_TS)
        conn.execute("COMMIT")
        conn.close()
        problems = self.run_reconcile().problems
        self.assertEqual([(p.kind, p.audit_id) for p in problems], [("invalid_entry", 1)])

    def test_migrate_entry_is_a_noop(self) -> None:
        self.add_contact()
        conn = self.crm.connect_sqlite(self.db_path)
        conn.execute("BEGIN IMMEDIATE")
        self.crm._append_audit(conn, "x", "migrate", "database", None, {"from": 4, "to": 5}, AUDIT_TS)
        conn.execute("COMMIT")
        conn.close()
        self.assertEqual(self.run_reconcile().problems, ())

    def test_cli_fold_covers_every_write_command(self) -> None:
        env = {k: v for k, v in os.environ.items() if not k.startswith("AGENT_CRM_")}
        db = os.path.join(self.tmpdir.name, "cli", "crm.db")
        env.update({"AGENT_CRM_DB": db, "AGENT_CRM_ACTOR": "fold"})
        for argv in (
            ["init", "--mode", "real"],
            ["tier", "add", "--name", "key", "--cadence-days", "3"],
            ["tier", "set", "--name", "key", "--cadence-days", "4"],
            ["contact", "add", "--kind", "person", "--name", "Ada", "--email", "a@x"],
            ["contact", "tier", "1", "--tier", "key"],
            ["note", "add", "--contact", "1", "--body", "b"],
            ["followup", "add", "--contact", "1", "--summary", "s", "--due", "2026-12-11"],
            ["followup", "close", "1"],
            ["contact", "tier", "1", "--clear"],
        ):
            proc = subprocess.run([sys.executable, str(CRM_BIN), *argv], capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(proc.returncode, 0, proc.stdout)
        proc = subprocess.run([sys.executable, str(CRM_BIN), "verify-audit"], capture_output=True, text=True, env=env, timeout=30)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["data"]["reconcile"], {"status": "ok", "checked": 4, "unverifiable": 0, "problems": []})


class AuditWritePathTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.crm = _load_crm_for_audit_tests()

    def test_audited_write_rolls_back_when_no_row_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "crm.db")
            conn = self.crm.connect_sqlite(path)
            conn.execute("BEGIN IMMEDIATE")
            self.crm.create_schema(conn, "demo", "1" * 32, seed=self.crm.load_demo_seed())
            conn.execute("COMMIT")
            conn.execute("BEGIN IMMEDIATE")
            with self.assertRaises(self.crm.CrmError) as ctx:
                self.crm.audited_write(
                    conn, "x",
                    self.crm.AuditDraft("tier.set", "tier", 99, {"cadence_days": {"from": 1, "to": 2}}, AUDIT_TS),
                    self.crm.DataStatement("UPDATE tiers SET cadence_days = 2 WHERE id = 99", ()),
                )
            self.assertEqual(ctx.exception.code, "db_error")
            conn.execute("ROLLBACK")
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0], 0)
            conn.close()

    def test_seed_rows_load_before_data_triggers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "crm.db")
            conn = self.crm.connect_sqlite(path)
            conn.execute("BEGIN IMMEDIATE")
            self.crm.create_schema(conn, "demo", "1" * 32, seed=self.crm.load_demo_seed())
            conn.execute("COMMIT")
            self.assertEqual(self.crm.classify(conn), "current")
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM contacts").fetchone()[0], 4)
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (5, 'person', 'x', 'y')")
            conn.close()

    def test_audit_action_check_is_generated_from_one_tuple(self) -> None:
        stmt = next(s for s in self.crm.SCHEMA_STMTS if "CREATE TABLE audit_entries" in s)
        for action in self.crm.AUDIT_ACTIONS:
            self.assertIn(f"'{action}'", stmt)
        self.assertIn("'migrate'", stmt)

    def test_only_allowed_functions_write_audited_tables(self) -> None:
        """Source scan: data DML only in DataStatement(...) or insert_seed_rows; audit INSERT only in _append_audit
        (and in _rebuild_audit_entries, which copies the existing rows into the rebuilt table during crm migrate)."""
        import ast

        source = CRM_BIN.read_text(encoding="utf-8")
        tree = ast.parse(source)
        data_dml = re.compile(
            r"\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE\s+(?:OR\s+\w+\s+)?|DELETE\s+FROM)\s+"
            r"[\"`\[]?(contacts|notes|followups|tiers|audit_entries)\b",
            re.IGNORECASE,
        )
        dynamic_dml = re.compile(r"\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+$", re.IGNORECASE)
        allowed = {
            "insert_seed_rows": {"contacts", "notes", "followups", "tiers"},
            "_append_audit": {"audit_entries"},
            "_rebuild_audit_entries": {"audit_entries"},
        }
        offenders = []

        def visit(node, func, in_data_statement):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                func = node.name
            if isinstance(node, ast.Call):
                callee = node.func
                name = callee.id if isinstance(callee, ast.Name) else getattr(callee, "attr", None)
                if name == "DataStatement":
                    for arg in [*node.args[:1], *[k.value for k in node.keywords if k.arg == "sql"]]:
                        for sub in ast.walk(arg):
                            sub._in_data_statement = True  # type: ignore[attr-defined]
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                text = node.value
                for match in data_dml.finditer(text):
                    table = match.group(1).lower()
                    ok = (
                        (getattr(node, "_in_data_statement", False) and table != "audit_entries")
                        or table in allowed.get(func or "", set())
                    )
                    if not ok:
                        offenders.append((func, node.lineno, text[:60]))
                if dynamic_dml.search(text) and func != "next_id":
                    offenders.append((func, node.lineno, text[:60]))
            for child in ast.iter_child_nodes(node):
                visit(child, func, in_data_statement)

        visit(tree, None, False)
        self.assertEqual(offenders, [], "un-audited writes to audited tables found in crm")
        self.assertIn("_append_audit", source)
        self.assertNotRegex(source, r"\bdef append_audit\b", "append_audit must stay private (_append_audit)")
        callers = {
            n.name for n in ast.walk(tree)
            if isinstance(n, ast.FunctionDef)
            and any(isinstance(c, ast.Call) and getattr(c.func, "id", None) == "_append_audit" for c in ast.walk(n))
        }
        self.assertEqual(callers, {"audited_write", "handle_reset", "_apply_migration"})

    def test_handlers_append_audit_before_data(self) -> None:
        """audited_write appends the licence first; the data statement runs second."""
        calls = []

        class Spy:
            def __init__(self, inner):
                self.inner = inner

            def execute(self, sql, params=()):
                calls.append(sql.split()[0:3])
                return self.inner.execute(sql, params)

            def __getattr__(self, item):
                return getattr(self.inner, item)

        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "crm.db")
            conn = self.crm.connect_sqlite(path)
            conn.execute("BEGIN IMMEDIATE")
            self.crm.create_schema(conn, "real", "2" * 32)
            changes = {"id": 1, "name": "key", "cadence_days": 3}
            self.crm.audited_write(
                Spy(conn), "x", self.crm.AuditDraft("tier.add", "tier", 1, changes, AUDIT_TS),
                self.crm.DataStatement("INSERT INTO tiers (id, name, cadence_days) VALUES (?, ?, ?)", (1, "key", 3)),
            )
            conn.execute("COMMIT")
            conn.close()
        inserts = [c for c in calls if c[0] == "INSERT"]
        self.assertEqual([c[2] for c in inserts], ["audit_entries", "tiers"])


class AuditSchemaDigestTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.crm = _load_crm_for_audit_tests()

    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "crm.db")
        conn = self.crm.connect_sqlite(self.db_path)
        conn.execute("BEGIN IMMEDIATE")
        self.crm.create_schema(conn, "demo", "3" * 32, seed=self.crm.load_demo_seed())
        conn.execute("COMMIT")
        conn.close()

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def kind_after(self, *statements) -> str:
        conn = sqlite3.connect(self.db_path, isolation_level=None)
        for stmt in statements:
            conn.execute(stmt)
        conn.close()
        conn = self.crm.connect_sqlite(self.db_path)
        try:
            return self.crm.classify(conn)
        finally:
            conn.close()

    def test_fresh_schema_is_current_and_has_manifest(self) -> None:
        conn = self.crm.connect_sqlite(self.db_path)
        rows = conn.execute("SELECT type, name FROM sqlite_master WHERE substr(name,1,7) <> 'sqlite_'").fetchall()
        conn.close()
        self.assertEqual(frozenset((r[0], r[1]) for r in rows), self.crm.V5_OBJECTS)
        self.assertEqual(len([r for r in rows if r[0] == "trigger"]), 18)
        self.assertEqual(self.kind_after(), "current")

    def test_neutered_same_name_trigger_is_damaged(self) -> None:
        self.assertEqual(
            self.kind_after(
                "DROP TRIGGER notes_no_update",
                "CREATE TRIGGER notes_no_update BEFORE UPDATE ON notes WHEN 0 BEGIN SELECT RAISE(ABORT, 'notes are append-only'); END",
            ),
            "damaged",
        )

    def test_changed_view_is_damaged(self) -> None:
        self.assertEqual(
            self.kind_after(
                "DROP VIEW audit_head",
                "CREATE VIEW audit_head AS SELECT id, action, entity_type, entity_id, changes FROM audit_entries ORDER BY id ASC LIMIT 1",
            ),
            "damaged",
        )

    def test_rebuilt_table_without_check_is_damaged(self) -> None:
        conn = sqlite3.connect(self.db_path, isolation_level=None)
        triggers = conn.execute("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'notes'").fetchall()
        conn.close()
        self.assertEqual(
            self.kind_after(
                "CREATE TABLE notes_new (id INTEGER PRIMARY KEY, contact_id INTEGER NOT NULL REFERENCES contacts(id), "
                "channel TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)",
                "INSERT INTO notes_new SELECT * FROM notes",
                "DROP TABLE notes",
                "ALTER TABLE notes_new RENAME TO notes",
                *[t[0] for t in triggers],
            ),
            "damaged",
        )

    def test_whitespace_and_quoted_names_are_normalised(self) -> None:
        a = 'CREATE TABLE "notes" (\n    id INTEGER)'
        b = "CREATE TABLE notes ( id INTEGER)"
        self.assertEqual(self.crm.normalize_sql(a), self.crm.normalize_sql(b))
        self.assertNotEqual(self.crm.normalize_sql("x GLOB '*[^a-z]*'"), self.crm.normalize_sql("x GLOB '*^a-z*'"))

    def test_json1_missing_is_a_clear_db_error(self) -> None:
        real_connect = sqlite3.connect

        class NoJson:
            def __init__(self, inner):
                self.inner = inner

            def execute(self, sql, *a):
                if "json_valid" in sql:
                    raise sqlite3.OperationalError("no such function: json_valid")
                return self.inner.execute(sql, *a)

            def __getattr__(self, item):
                return getattr(self.inner, item)

        # The probe result is cached per process; clear it so the patched connect is probed.
        with mock.patch.object(self.crm, "_JSON1_OK", None), \
                mock.patch.object(self.crm.sqlite3, "connect", lambda *a, **k: NoJson(real_connect(*a, **k))):
            with self.assertRaises(self.crm.CrmError) as ctx:
                self.crm.connect_sqlite(self.db_path)
        self.assertEqual(ctx.exception.code, "db_error")
        self.assertIn("JSON1", ctx.exception.message)

    def test_json1_probe_never_waits_on_the_database_lock(self) -> None:
        # The probe runs on an in-memory database, so a locked file costs no extra busy timeout.
        self.crm.connect_sqlite(self.db_path).close()
        locker = sqlite3.connect(self.db_path, isolation_level=None)
        try:
            locker.execute("BEGIN EXCLUSIVE")
            with mock.patch.object(self.crm, "_JSON1_OK", None):
                t0 = time.monotonic()
                conn = self.crm.connect_sqlite(self.db_path)
                elapsed = time.monotonic() - t0
                conn.close()
        finally:
            locker.execute("ROLLBACK")
            locker.close()
        self.assertLess(elapsed, 1.0)


class AuditCanonicalChangesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.crm = _load_crm_for_audit_tests()

    def test_canonical_detection(self) -> None:
        canon = self.crm.is_canonical_changes
        self.assertTrue(canon(json.dumps({"id": 1, "name": "Aé", "email": None})))
        self.assertFalse(canon('{"id":1}'))
        self.assertFalse(canon('{"id": 1, "id": 1}'))
        self.assertFalse(canon('{"name": "Aé"}'.replace("\\u00e9", "é")))
        self.assertFalse(canon('{"x": NaN}'))
        self.assertFalse(canon("not json"))

    def test_verify_chain_reports_noncanonical_changes(self) -> None:
        crm = self.crm
        gen = crm.genesis_hash("4" * 32, "demo")
        rows = []
        prev = gen
        for i, text in enumerate(['{"id": 1}', '{"id":2}', '{"a": 1, "a": 1}', crm.TOMBSTONE_CHANGES], start=1):
            c_hash = crm.changes_digest(text)
            row = crm.AuditRow(i, "x", "contact.add", "contact", i, c_hash, AUDIT_TS)
            h = crm.audit_hash(prev, row)
            rows.append((i, "x", "contact.add", "contact", i, text, AUDIT_TS, c_hash, prev, h))
            prev = h
        result = crm.verify_chain(rows, gen)
        self.assertEqual(
            [(b.id, b.reason) for b in result.breaks], [(2, "noncanonical_changes"), (3, "noncanonical_changes")],
        )
        self.assertEqual(result.redacted, 1)


# --- crm migrate (audit hardening P2): schema v3/v4 -> v5 in place ------------------------------------

FIXTURES_DIR = REPO_ROOT / "tests" / "fixtures"
MIGRATE_FIXTURES = (("v3", "demo"), ("v3", "real"), ("v4", "demo"), ("v4", "real"))


def _cli(args, db_path: str, env_extra: dict | None = None, crm_bin: Path = CRM_BIN):
    env = os.environ.copy()
    for key in ("AGENT_CRM_DB", "AGENT_CRM_ACTOR", "AGENT_CRM_EXPECT_MODE"):
        env.pop(key, None)
    env["AGENT_CRM_DB"] = db_path
    for key, value in (env_extra or {}).items():
        if value is None:
            env.pop(key, None)
        else:
            env[key] = value
    proc = subprocess.run([sys.executable, str(crm_bin), *args], capture_output=True, text=True, env=env, cwd=str(REPO_ROOT))
    return proc.returncode, json.loads(proc.stdout)


def _audit_rows(db_path: str):
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.text_factory = bytes
    try:
        cols = ["id", "actor", "action", "entity_type", "entity_id", "changes", "created_at", "changes_hash", "prev_hash", "hash"]
        select = ", ".join(cols + [f"typeof({c})" for c in cols])
        return conn.execute(f"SELECT {select} FROM audit_entries ORDER BY id").fetchall()
    finally:
        conn.close()


def _schema_objects(db_path: str):
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        return {
            (r[0], r[1]): r[2]
            for r in conn.execute("SELECT type, name, sql FROM sqlite_master WHERE substr(name,1,7) <> 'sqlite_'")
        }
    finally:
        conn.close()


def _data_rows(db_path: str):
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        out = {}
        for table in ("contacts", "notes", "followups", "tiers"):
            if table not in tables:
                out[table] = []
                continue
            cols = [r[1] for r in conn.execute(f"PRAGMA table_info({table})") if r[1] != "tier_id"]
            out[table] = conn.execute(f"SELECT {', '.join(cols)} FROM {table} ORDER BY id").fetchall()
        return out
    finally:
        conn.close()


class MigrateCommandTest(unittest.TestCase):
    """`crm migrate` on v3/v4 fixtures built from git history by tests/make_fixtures.py."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.crm = _load_crm_for_audit_tests()

    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(os.path.realpath(self.tmpdir.name))
        self.out_dir = self.root / "out"
        self.out_dir.mkdir()
        self._n = 0

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def fixture(self, version: str, mode: str) -> str:
        self._n += 1
        d = self.root / f"{version}-{mode}-{self._n}"
        d.mkdir()
        dst = d / "crm.db"
        shutil.copyfile(FIXTURES_DIR / f"{version}-{mode}.db", dst)
        os.chmod(dst, 0o600)
        return str(dst)

    def migrate(self, db_path: str, backup: str | None = "auto", *extra: str, env_extra: dict | None = None):
        args = ["migrate", "--yes"]
        if backup == "auto":
            self._n += 1
            backup = str(self.out_dir / f"backup-{self._n}.db")
        if backup is not None:
            args += ["--backup-out", backup]
        args += ["--actor", "migrator", *extra]
        return _cli(args, db_path, env_extra)

    def assert_unchanged(self, db_path: str, before: bytes) -> None:
        self.assertEqual(Path(db_path).read_bytes(), before)
        for suffix in ("-journal", "-wal"):
            side = db_path + suffix
            self.assertFalse(os.path.exists(side) and os.path.getsize(side) > 0, side)

    def test_every_fixture_migrates_to_current_v5(self) -> None:
        for version, mode in MIGRATE_FIXTURES:
            with self.subTest(fixture=f"{version}-{mode}"):
                db = self.fixture(version, mode)
                rows_before = _audit_rows(db)
                data_before = _data_rows(db)
                _, st0 = _cli(["status"], db)
                self.assertEqual((st0["data"]["kind"], st0["data"]["schema_version"]), ("older", int(version[1])))
                _, va0 = _cli(["verify-audit"], db)
                backup = str(self.out_dir / f"{version}-{mode}.bak")
                rc, res = self.migrate(db, backup)
                self.assertEqual(rc, 0, res)
                data = res["data"]
                n = len(rows_before)
                self.assertEqual(res["mode"], mode)
                self.assertEqual(
                    {k: data[k] for k in ("from_version", "to_version", "migrated", "backup", "entries_before", "entries_after", "head_hash_before", "migrate_audit_id")},
                    {"from_version": int(version[1]), "to_version": 5, "migrated": True, "backup": backup,
                     "entries_before": n, "entries_after": n + 1, "head_hash_before": va0["data"]["head_hash"], "migrate_audit_id": n + 1},
                )
                _, st = _cli(["status"], db)
                self.assertEqual((st["data"]["kind"], st["data"]["schema_version"], st["data"]["db_id"]), ("current", 5, st0["data"]["db_id"]))
                self.assertEqual(st["data"]["head_hash"], data["head_hash_after"])
                rows_after = _audit_rows(db)
                self.assertEqual(rows_after[:n], rows_before, "every pre-migration audit row must be copied byte for byte")
                last = rows_after[-1]
                self.assertEqual((last[1], last[2], last[3], last[4]), (b"migrator", b"migrate", b"database", None))
                self.assertEqual(json.loads(last[5]), {"from_version": int(version[1]), "to_version": 5})
                self.assertEqual(_data_rows(db), data_before)
                conn = sqlite3.connect(db)
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM contacts WHERE tier_id IS NOT NULL").fetchone()[0] > 0, version == "v4")
                conn.close()
                rc, va = _cli(["verify-audit"], db)
                self.assertEqual(rc, 0, va)
                self.assertEqual((va["data"]["entries"], va["data"]["bad_count"]), (n + 1, 0))
                if mode == "real":
                    rows = sum(len(v) for v in data_before.values())
                    self.assertEqual(va["data"]["reconcile"], {"status": "ok", "checked": rows, "unverifiable": 0, "problems": []})
                else:
                    self.assertEqual(va["data"]["reconcile"]["status"], "skipped")
                # The backup is the unchanged pre-migration file, read-only.
                self.assertEqual(stat.S_IMODE(os.stat(backup).st_mode), 0o400)
                _, bst = _cli(["status"], backup)
                self.assertEqual((bst["data"]["kind"], bst["data"]["schema_version"]), ("older", int(version[1])))
                self.assertEqual(_audit_rows(backup), rows_before)
                self.assertEqual(_data_rows(backup), data_before)

    def test_migrated_schema_equals_fresh_v5(self) -> None:
        fresh = str(self.root / "fresh" / "crm.db")
        rc, res = _cli(["init", "--mode", "real"], fresh)
        self.assertEqual(rc, 0, res)
        fresh_objects = _schema_objects(fresh)
        for version, mode in MIGRATE_FIXTURES:
            with self.subTest(fixture=f"{version}-{mode}"):
                db = self.fixture(version, mode)
                rc, res = self.migrate(db)
                self.assertEqual(rc, 0, res)
                objects = _schema_objects(db)
                self.assertEqual(set(objects), set(fresh_objects))
                for key, sql in objects.items():
                    self.assertEqual(self.crm.normalize_sql(sql), self.crm.normalize_sql(fresh_objects[key]), key)
                    if version == "v3" and key == ("table", "contacts"):
                        # ALTER TABLE ... ADD COLUMN splices the column in; only whitespace differs.
                        self.assertNotEqual(sql, fresh_objects[key])
                    else:
                        self.assertEqual(sql, fresh_objects[key], key)

    def test_already_current_is_a_no_op(self) -> None:
        db = self.fixture("v4", "real")
        rc, first = self.migrate(db)
        self.assertEqual(rc, 0, first)
        before = Path(db).read_bytes()
        backup = self.out_dir / "never-written.db"
        rc, res = self.migrate(db, str(backup))
        self.assertEqual(rc, 0, res)
        self.assertEqual(res["data"], {
            "db_path": db, "from_version": 5, "to_version": 5, "migrated": False, "backup": None,
            "entries_before": first["data"]["entries_after"], "entries_after": first["data"]["entries_after"],
            "head_hash_before": first["data"]["head_hash_after"], "head_hash_after": first["data"]["head_hash_after"],
            "migrate_audit_id": None,
        })
        self.assertFalse(backup.exists())
        self.assert_unchanged(db, before)
        fresh = str(self.root / "fresh-demo.db")
        _cli(["init"], fresh)
        rc, res = self.migrate(fresh)
        self.assertEqual((rc, res["data"]["migrated"], res["data"]["from_version"]), (0, False, 5))

    def test_writes_work_and_triggers_are_active_after_migration(self) -> None:
        for version in ("v3", "v4"):
            with self.subTest(version=version):
                db = self.fixture(version, "real")
                self.assertEqual(self.migrate(db)[0], 0)
                rc, res = _cli(["tier", "add", "--name", "after", "--cadence-days", "5", "--actor", "ops"], db)
                self.assertEqual(rc, 0, res)
                rc, res = _cli(["contact", "add", "--kind", "person", "--name", "After Migrate", "--actor", "ops"], db)
                self.assertEqual(rc, 0, res)
                cid = res["data"]["contact"]["id"]
                rc, res = _cli(["contact", "tier", str(cid), "--tier", "after", "--actor", "ops"], db)
                self.assertEqual(rc, 0, res)
                rc, res = _cli(["verify-audit"], db)
                self.assertEqual((rc, res["data"]["reconcile"]["status"]), (0, "ok"), res)
                bare = sqlite3.connect(db)
                try:
                    with self.assertRaisesRegex(sqlite3.DatabaseError, "contacts insert requires its audit entry"):
                        bare.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Ghost', 'x')", (cid + 1,))
                    with self.assertRaisesRegex(sqlite3.DatabaseError, "notes are append-only"):
                        bare.execute("UPDATE notes SET body = 'x'")
                    with self.assertRaisesRegex(sqlite3.DatabaseError, "audit_entries is append-only"):
                        bare.execute("DELETE FROM audit_entries")
                    with self.assertRaisesRegex(sqlite3.DatabaseError, "crm_meta cannot be deleted"):
                        bare.execute("DELETE FROM crm_meta")
                finally:
                    bare.close()

    def _tamper(self, db: str, sql: str, params=(), drop=("audit_entries_no_update",)) -> None:
        conn = sqlite3.connect(db, isolation_level=None)
        conn.execute("BEGIN IMMEDIATE")
        saved = [conn.execute("SELECT sql FROM sqlite_master WHERE name = ?", (n,)).fetchone()[0] for n in drop]
        for n in drop:
            conn.execute(f"DROP TRIGGER {n}")
        conn.execute(sql, params)
        for s in saved:
            conn.execute(s)
        conn.execute("COMMIT")
        conn.close()

    def test_refuses_a_broken_chain(self) -> None:
        for version, mode in MIGRATE_FIXTURES:
            with self.subTest(fixture=f"{version}-{mode}"):
                db = self.fixture(version, mode)
                self._tamper(db, "UPDATE audit_entries SET actor = 'rewritten' WHERE id = 2")
                before = Path(db).read_bytes()
                backup = self.out_dir / f"broken-{version}-{mode}.db"
                rc, res = self.migrate(db, str(backup))
                self.assertEqual((rc, res["error"]["code"]), (1, "audit_broken"), res)
                self.assertEqual(res["error"]["details"]["reason"], "hash_mismatch")
                self.assertEqual(res["error"]["details"]["first_bad_id"], 2)
                self.assertIn("Refusing to migrate", res["error"]["message"])
                self.assertFalse(backup.exists())
                self.assert_unchanged(db, before)

    def test_anchor_file_is_checked_read_only(self) -> None:
        db = self.fixture("v4", "real")
        anchor = self.out_dir / "anchor.txt"
        rc, res = _cli(["verify-audit", "--anchor-file", str(anchor), "--anchor-new"], db)
        self.assertEqual(rc, 0, res)
        good = anchor.read_bytes()
        db_id = good.decode().split(":")[0]
        bad_cases = {
            "anchor_mismatch": f"{db_id}:3:{'0' * 64}:0:0\n",
            "anchor_beyond_tail": f"{db_id}:99:{'0' * 64}:0:0\n",
            "anchor_malformed": "not an anchor line\n",
        }
        for reason, text in bad_cases.items():
            with self.subTest(reason=reason):
                bad = self.out_dir / f"{reason}.txt"
                bad.write_text(good.decode() + text, encoding="utf-8")
                bad_bytes = bad.read_bytes()
                before = Path(db).read_bytes()
                backup = self.out_dir / f"anchor-{reason}.db"
                rc, res = self.migrate(db, str(backup), "--anchor-file", str(bad))
                self.assertEqual((rc, res["error"]["code"]), (1, "audit_broken"), res)
                self.assertEqual(res["error"]["details"]["reason"], reason)
                self.assertIn("Refusing to migrate", res["error"]["message"])
                self.assertFalse(backup.exists())
                self.assert_unchanged(db, before)
                self.assertEqual(bad.read_bytes(), bad_bytes)
        other = self.out_dir / "other-db.txt"
        other.write_text(f"{'f' * 32}:0:{'0' * 64}:0:0\n", encoding="utf-8")
        rc, res = self.migrate(db, "auto", "--anchor-file", str(other))
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        rc, res = self.migrate(db, "auto", "--anchor-file", str(self.out_dir / "missing.txt"))
        self.assertEqual((rc, res["error"]["code"]), (2, "invalid_args"), res)
        rc, res = self.migrate(db, "auto", "--anchor-file", str(REPO_ROOT / "README.md"))
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        # A truncated chain (an older copy put back) passes verify_chain alone; the anchor catches it.
        self._tamper(db, "DELETE FROM audit_entries WHERE id = (SELECT MAX(id) FROM audit_entries)", drop=("audit_entries_no_delete",))
        rc, res = self.migrate(db, "auto", "--anchor-file", str(anchor))
        self.assertEqual((rc, res["error"]["details"]["reason"]), (1, "anchor_beyond_tail"), res)
        # The good anchor passes and is not appended to.
        db2 = self.fixture("v4", "real")
        rc, res = self.migrate(db2, "auto", "--anchor-file", str(anchor))
        self.assertEqual(rc, 0, res)
        self.assertEqual(anchor.read_bytes(), good)

    def test_anchor_taken_before_migration_still_verifies(self) -> None:
        for version, mode in MIGRATE_FIXTURES:
            with self.subTest(fixture=f"{version}-{mode}"):
                db = self.fixture(version, mode)
                anchor = self.out_dir / f"still-{version}-{mode}.txt"
                rc, va = _cli(["verify-audit", "--anchor-file", str(anchor), "--anchor-new"], db)
                self.assertEqual(rc, 0, va)
                self.assertEqual(self.migrate(db, "auto", "--anchor-file", str(anchor))[0], 0)
                rc, res = _cli(["verify-audit", "--anchor-file", str(anchor)], db)
                self.assertEqual(rc, 0, res)
                lines = anchor.read_text(encoding="utf-8").splitlines()
                self.assertEqual(len(lines), 2)
                self.assertEqual(int(lines[1].split(":")[1]), va["data"]["entries"] + 1)

    def test_real_reconcile_mismatch_refuses_demo_skips(self) -> None:
        for version in ("v3", "v4"):
            for mode in ("real", "demo"):
                with self.subTest(fixture=f"{version}-{mode}"):
                    db = self.fixture(version, mode)
                    conn = sqlite3.connect(db)
                    ghost = conn.execute("SELECT MAX(id) + 1 FROM contacts").fetchone()[0]
                    conn.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Ghost', '2026-01-01T00:00:00Z')", (ghost,))
                    conn.execute("UPDATE notes SET body = 'edited' WHERE id = 1")
                    conn.commit()
                    conn.close()
                    before = Path(db).read_bytes()
                    backup = self.out_dir / f"reconcile-{version}-{mode}.db"
                    rc, res = self.migrate(db, str(backup))
                    if mode == "demo":
                        self.assertEqual(rc, 0, res)
                        continue
                    self.assertEqual((rc, res["error"]["code"]), (1, "audit_broken"), res)
                    det = res["error"]["details"]
                    self.assertEqual(det["reason"], "reconcile_mismatch")
                    self.assertEqual(det["problems"], [
                        {"table": "contacts", "id": ghost, "kind": "unaudited_row"},
                        {"table": "notes", "id": 1, "kind": "fields_differ"},
                    ])
                    self.assertIn("Refusing to migrate", res["error"]["message"])
                    self.assertFalse(backup.exists())
                    self.assert_unchanged(db, before)

    def test_backup_out_and_yes_are_required(self) -> None:
        db = self.fixture("v4", "real")
        before = Path(db).read_bytes()
        rc, res = self.migrate(db, None)
        self.assertEqual((rc, res["error"]["code"]), (2, "invalid_args"), res)
        self.assertIn("--backup-out", res["error"]["message"])
        rc, res = _cli(["migrate", "--backup-out", str(self.out_dir / "x.db"), "--actor", "ops"], db)
        self.assertEqual((rc, res["error"]["code"]), (2, "invalid_args"), res)
        rc, res = _cli(["migrate", "--yes", "--backup-out", str(self.out_dir / "x.db")], db)
        self.assertEqual((rc, res["error"]["code"]), (2, "missing_actor"), res)
        existing = self.out_dir / "exists.db"
        existing.write_bytes(b"keep")
        rc, res = self.migrate(db, str(existing))
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        self.assertEqual(existing.read_bytes(), b"keep")
        rc, res = self.migrate(db, str(Path(db).parent / "same-dir.db"))
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        rc, res = self.migrate(db, db)
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        in_repo = REPO_ROOT / "migrate-backup-in-repo.db"
        rc, res = self.migrate(db, str(in_repo))
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        self.assertFalse(in_repo.exists())
        (self.out_dir / "side.db-journal").write_bytes(b"")
        rc, res = self.migrate(db, str(self.out_dir / "side.db"))
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        rc, res = self.migrate(db, str(self.out_dir / "no-such-dir" / "b.db"))
        self.assertEqual((rc, res["error"]["code"]), (1, "db_error"), res)
        self.assert_unchanged(db, before)
        _, st = _cli(["status"], db)
        self.assertEqual(st["data"]["schema_version"], 4)

    def test_guards_mode_and_path(self) -> None:
        db = self.fixture("v4", "real")
        before = Path(db).read_bytes()
        rc, res = self.migrate(db, env_extra={"AGENT_CRM_EXPECT_MODE": "demo"})
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        rc, res = self.migrate(os.path.relpath(db, str(REPO_ROOT)))
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        link = str(Path(db).parent / "hardlink.db")
        os.link(db, link)
        rc, res = self.migrate(db)
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        os.unlink(link)
        self.assert_unchanged(db, before)
        demo = self.fixture("v3", "demo")
        rc, res = self.migrate(demo, env_extra={"AGENT_CRM_EXPECT_MODE": "real"})
        self.assertEqual((rc, res["error"]["code"]), (1, "refused"), res)
        rc, res = self.migrate(str(self.root / "absent.db"))
        self.assertEqual((rc, res["error"]["code"]), (1, "db_error"), res)
        self.assertFalse((self.root / "absent.db").exists())
        foreign = self.root / "foreign.db"
        conn = sqlite3.connect(str(foreign))
        conn.execute("CREATE TABLE t (x)")
        conn.commit()
        conn.close()
        rc, res = self.migrate(str(foreign))
        self.assertEqual((rc, res["error"]["code"]), (1, "db_error"), res)

    def test_v2_cannot_be_migrated(self) -> None:
        for mode in ("demo", "real"):
            with self.subTest(mode=mode):
                db = self.fixture("v3", mode)
                conn = sqlite3.connect(db, isolation_level=None)
                conn.execute("BEGIN")
                for name in ("audit_entries_no_update", "audit_entries_no_delete", "audit_entries_append_only"):
                    conn.execute(f"DROP TRIGGER {name}")
                conn.execute("DROP TABLE audit_entries")
                conn.execute(
                    "CREATE TABLE audit_entries (id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, "
                    "entity_type TEXT NOT NULL, entity_id INTEGER, changes TEXT NOT NULL, created_at TEXT NOT NULL)"
                )
                conn.execute("COMMIT")
                conn.close()
                self._set_meta_version_2(db)
                _, st = _cli(["status"], db)
                self.assertEqual((st["data"]["kind"], st["data"]["schema_version"]), ("older", 2), st)
                rc, res = self.migrate(db)
                self.assertEqual((rc, res["error"]["code"]), (1, "db_error"), res)
                self.assertIn("cannot be migrated", res["error"]["message"])

    def _set_meta_version_2(self, db: str) -> None:
        """Rebuild crm_meta in the v2 shape (no genesis_hash) with schema_version 2, as a v2 file has it."""
        conn = sqlite3.connect(db, isolation_level=None)
        conn.execute("BEGIN")
        triggers = [r[0] for r in conn.execute("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'crm_meta'")]
        for name in ("crm_meta_no_second_insert", "crm_meta_immutable", "crm_meta_no_delete"):
            conn.execute(f"DROP TRIGGER {name}")
        conn.execute(
            "CREATE TABLE crm_meta_v2 (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, "
            "mode TEXT NOT NULL, db_id TEXT NOT NULL, created_at TEXT NOT NULL)"
        )
        conn.execute("INSERT INTO crm_meta_v2 SELECT id, 2, mode, db_id, created_at FROM crm_meta")
        conn.execute("DROP TABLE crm_meta")
        conn.execute("ALTER TABLE crm_meta_v2 RENAME TO crm_meta")
        for sql in triggers:
            conn.execute(sql.replace("\n        OR NEW.genesis_hash IS NOT OLD.genesis_hash", ""))
        conn.execute("COMMIT")
        conn.close()

    def test_neutered_crm_meta_trigger_is_rebuilt(self) -> None:
        db = self.fixture("v4", "real")
        conn = sqlite3.connect(db)
        conn.execute("DROP TRIGGER crm_meta_no_delete")
        conn.execute("CREATE TRIGGER crm_meta_no_delete BEFORE DELETE ON crm_meta BEGIN SELECT 1; END")
        conn.commit()
        conn.close()
        rc, res = self.migrate(db)
        self.assertEqual(rc, 0, res)
        self.assertEqual(_schema_objects(db)[("trigger", "crm_meta_no_delete")], self.crm.SHIPPED_SQL_BY_NAME["crm_meta_no_delete"])

    def test_wal_mode_file_migrates(self) -> None:
        db = self.fixture("v4", "demo")
        conn = sqlite3.connect(db)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.close()
        rc, res = self.migrate(db)
        self.assertEqual(rc, 0, res)
        _, bst = _cli(["status"], res["data"]["backup"])
        self.assertEqual((bst["data"]["kind"], bst["data"]["schema_version"]), ("older", 4))

    # In-process: fault injection, and the write lock held across backup and DDL.

    def run_inprocess(self, db: str, argv):
        import contextlib
        import io
        out = io.StringIO()
        env = {k: v for k, v in os.environ.items() if k not in ("AGENT_CRM_EXPECT_MODE", "AGENT_CRM_ACTOR")}
        env["AGENT_CRM_DB"] = db
        with mock.patch.dict(os.environ, env, clear=True):
            with contextlib.redirect_stdout(out):
                rc = self.crm.main(argv)
        return rc, json.loads(out.getvalue())

    def test_backup_is_taken_while_the_write_lock_is_held(self) -> None:
        db = self.fixture("v4", "real")
        backup = self.out_dir / "locked.db"
        seen = {}
        real_apply = self.crm._apply_migration

        def probe(conn, actor, info):
            seen["backup_exists"] = backup.exists()
            other = sqlite3.connect(db, timeout=0, isolation_level=None)
            try:
                other.execute("BEGIN IMMEDIATE")
                seen["other_writer"] = "got the lock"
            except sqlite3.OperationalError as exc:
                seen["other_writer"] = str(exc)
            finally:
                other.close()
            return real_apply(conn, actor, info)

        with mock.patch.object(self.crm, "_apply_migration", probe):
            rc, res = self.run_inprocess(db, ["migrate", "--yes", "--backup-out", str(backup), "--actor", "ops"])
        self.assertEqual(rc, 0, res)
        self.assertTrue(seen["backup_exists"])
        self.assertIn("locked", seen["other_writer"])

    def test_backup_failure_aborts_with_nothing_changed(self) -> None:
        db = self.fixture("v4", "real")
        before = Path(db).read_bytes()
        backup = self.out_dir / "fail.db"
        real_uri = self.crm.connect_sqlite_uri

        class BrokenBackup:
            def __init__(self, inner):
                self.inner = inner

            def backup(self, *a, **k):
                raise sqlite3.OperationalError("injected backup failure")

            def __getattr__(self, name):
                return getattr(self.inner, name)

        def fake_uri(path, mode, *, immutable=False):
            conn = real_uri(path, mode, immutable=immutable)
            return BrokenBackup(conn) if path == db and mode == "ro" else conn

        with mock.patch.object(self.crm, "connect_sqlite_uri", fake_uri):
            rc, res = self.run_inprocess(db, ["migrate", "--yes", "--backup-out", str(backup), "--actor", "ops"])
        self.assertEqual((rc, res["error"]["code"]), (1, "db_error"), res)
        self.assertFalse(backup.exists())
        self.assert_unchanged(db, before)
        # A backup that does not match the source (here: its notes differ) is refused too.
        real_snapshot = self.crm._snapshot_data_rows
        calls = []

        def skewed(conn, version):
            rows = real_snapshot(conn, version)
            calls.append(1)
            return {**rows, "notes": ()} if len(calls) == 2 else rows

        with mock.patch.object(self.crm, "_snapshot_data_rows", skewed):
            rc, res = self.run_inprocess(db, ["migrate", "--yes", "--backup-out", str(backup), "--actor", "ops"])
        det = res["error"].get("details") or {}
        self.assertEqual((rc, det.get("reason"), det.get("failed_checks")), (1, "backup_unverified", ["data_rows"]), res)
        self.assertFalse(backup.exists())
        self.assert_unchanged(db, before)

    def test_failed_post_check_rolls_back(self) -> None:
        crm = self.crm
        real_rebuild = crm._rebuild_audit_entries
        real_meta = crm._rebuild_crm_meta_triggers

        def rewrite_head(conn):
            # A consistent rewrite of the old head: the chain still verifies and the count is unchanged.
            real_rebuild(conn)
            head = conn.execute(
                "SELECT id, actor, action, entity_type, entity_id, changes_hash, created_at, prev_hash "
                "FROM audit_entries ORDER BY id DESC LIMIT 1"
            ).fetchone()
            row = crm.AuditRow(id=head[0], actor="rewritten", action=head[2], entity_type=head[3], entity_id=head[4], changes_hash=head[5], created_at=head[6])
            conn.execute("DROP TRIGGER audit_entries_no_update")
            conn.execute("UPDATE audit_entries SET actor = 'rewritten', hash = ? WHERE id = ?", (crm.audit_hash(head[7], row), head[0]))
            conn.execute(crm.SHIPPED_SQL_BY_NAME["audit_entries_no_update"])

        def neuter_meta(conn):
            real_meta(conn)
            conn.execute("DROP TRIGGER crm_meta_no_delete")
            conn.execute("CREATE TRIGGER crm_meta_no_delete BEFORE DELETE ON crm_meta BEGIN SELECT 1; END")

        def drop_a_note(conn):
            real_rebuild(conn)
            conn.execute("DELETE FROM notes WHERE id = (SELECT MAX(id) FROM notes)")

        def explode(conn):
            real_rebuild(conn)
            raise sqlite3.OperationalError("injected failure after the audit copy")

        cases = (
            ("_rebuild_audit_entries", rewrite_head, ["audit_copy"]),
            ("_rebuild_crm_meta_triggers", neuter_meta, ["classify"]),
            ("_rebuild_audit_entries", drop_a_note, ["data_rows", "reconcile"]),
            ("_rebuild_audit_entries", explode, None),
        )
        for i, (name, fault, failed) in enumerate(cases):
            with self.subTest(fault=fault.__name__):
                db = self.fixture("v4", "real")
                before = Path(db).read_bytes()
                backup = self.out_dir / f"rollback-{i}.db"
                with mock.patch.object(crm, name, fault):
                    rc, res = self.run_inprocess(db, ["migrate", "--yes", "--backup-out", str(backup), "--actor", "ops"])
                self.assertEqual((rc, res["error"]["code"]), (1, "db_error"), res)
                if failed is not None:
                    self.assertEqual(res["error"]["details"], {"reason": "post_check_failed", "failed_checks": failed})
                self.assertFalse(backup.exists(), "the backup is removed when the migration rolls back")
                self.assert_unchanged(db, before)
                _, st = _cli(["status"], db)
                self.assertEqual((st["data"]["kind"], st["data"]["schema_version"]), ("older", 4))


class MigrateHelpersTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.crm = _load_crm_for_audit_tests()

    def test_normalize_sql_accepts_the_add_column_splice(self) -> None:
        spliced = "CREATE TABLE t (\n    id INTEGER,\n    a TEXT NOT NULL\n    , b INTEGER REFERENCES u(id))"
        fresh = "CREATE TABLE t (\n    id INTEGER,\n    a TEXT NOT NULL,\n    b INTEGER REFERENCES u(id)\n)"
        self.assertEqual(self.crm.normalize_sql(spliced), self.crm.normalize_sql(fresh))
        self.assertNotEqual(self.crm.normalize_sql("CHECK (a IN ('x', 'y'))"), self.crm.normalize_sql("CHECK (a IN ('x', 'z'))"))
        self.assertNotEqual(self.crm.normalize_sql("NEW.a IS NOT OLD.a"), self.crm.normalize_sql("NEW.a IS OLD.a"))
        forms = [self.crm.normalize_sql(s) for s in self.crm.SHIPPED_SQL_BY_NAME.values()]
        self.assertEqual(len(set(forms)), len(forms))

    def test_fold_audit_accepts_v3_contact_add_and_ignores_migrate(self) -> None:
        crm = self.crm

        def raw(i, action, etype, eid, changes):
            return crm.RawAuditRow(i, "a", action, etype, eid, json.dumps(changes), "t", "h", "p", "h")

        legacy = {"id": 1, "kind": "person", "name": "A", "email": None, "created_at": "t"}
        state, problems = crm.fold_audit([
            raw(1, "contact.add", "contact", 1, legacy),
            raw(2, "migrate", "database", None, {"from_version": 3, "to_version": 5}),
        ])
        self.assertEqual(problems, [])
        self.assertEqual(state["contacts"][1], {**legacy, "tier_id": None})
        _, problems = crm.fold_audit([raw(1, "migrate", "database", 7, {})])
        self.assertEqual([p.kind for p in problems], ["invalid_entry"])
        _, problems = crm.fold_audit([raw(1, "contact.add", "contact", 1, {**legacy, "extra": 1})])
        self.assertEqual([p.kind for p in problems], ["invalid_entry"])


class MigrateFixturesTest(unittest.TestCase):
    def test_fixtures_regenerate_from_git_history(self) -> None:
        sys.path.insert(0, str(REPO_ROOT / "tests"))
        try:
            import make_fixtures
        finally:
            sys.path.remove(str(REPO_ROOT / "tests"))
        if not make_fixtures.history_available():
            self.skipTest("fixture source commits are not in this checkout's git history (shallow clone)")
        with tempfile.TemporaryDirectory() as tmp:
            written = make_fixtures.build_all(Path(tmp))
            self.assertEqual(sorted(p.name for p in written), sorted(p.name for p in FIXTURES_DIR.glob("*.db")))
            for path in written:
                with self.subTest(fixture=path.name):
                    self.assertEqual(make_fixtures.logical_dump(path), make_fixtures.logical_dump(FIXTURES_DIR / path.name))


if __name__ == "__main__":
    unittest.main()
