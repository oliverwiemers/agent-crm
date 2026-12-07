from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
CRM_BIN = REPO_ROOT / "crm"
DEMO_JSON = REPO_ROOT / "demo.json"
UTC_TS_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")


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

        # Precedence 2 vs 3: missing_actor beats db_error (DB does not exist yet).
        code, err, _ = self.run_crm("contact", "add", "--kind", "person", "--name", "Ada")
        self.assertEqual(code, 2)
        self.assertEqual(err["command"], "contact.add")
        self.assertEqual(err["error"]["code"], "missing_actor")

        # Explicitly empty --actor returns missing_actor without falling back to AGENT_CRM_ACTOR.
        code, err, _ = self.run_crm(
            "contact", "add", "--kind", "person", "--name", "Ada", "--actor", "   ",
            env_extra={"AGENT_CRM_ACTOR": "fallback-agent"},
        )
        self.assertEqual(code, 2)
        self.assertEqual(err["error"]["code"], "missing_actor")

        # Precedence 3 vs 4: db_error (absent DB) beats not_found (including oversized IDs).
        for missing_id in ("999", "99999999999999999999999", "9" * 5000):
            code, err, _ = self.run_crm("contact", "show", missing_id)
            self.assertEqual(code, 1)
            self.assertEqual(err["command"], "contact.show")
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

        # Empty optional text flags return invalid_args.
        for argv in (
            ("contact", "add", "--kind", "person", "--name", "Ada", "--email", "  ", "--actor", "a"),
            ("contact", "list", "--name", ""),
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

        # Corrupted JSON in audit_entries.changes -> db_error JSON envelope, no traceback.
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "INSERT INTO audit_entries (actor, action, entity_type, entity_id, changes, created_at) "
            "VALUES ('corrupt', 'reset', 'database', NULL, '{bad-json', '2025-01-01T00:00:00Z')"
        )
        conn.commit()
        conn.close()
        code, err, _ = self.run_crm("audit")
        self.assertEqual(code, 1)
        self.assertEqual(err["command"], "audit")
        self.assertEqual(err["error"]["code"], "db_error")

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


if __name__ == "__main__":
    unittest.main()
