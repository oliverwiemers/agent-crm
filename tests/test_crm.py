from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
CRM_BIN = REPO_ROOT / "crm"
DEMO_JSON = REPO_ROOT / "demo.json"


class CrmCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "crm.db")

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def run_crm(
        self,
        *args: str,
        env_extra: dict | None = None,
        cwd: str | None = None,
        crm_bin: Path = CRM_BIN,
        clear_actor: bool = True,
    ) -> tuple[int, dict, str]:
        env = os.environ.copy()
        env["AGENT_CRM_DB"] = self.db_path
        if clear_actor:
            env.pop("AGENT_CRM_ACTOR", None)
        if env_extra:
            for key, value in env_extra.items():
                if value is None:
                    env.pop(key, None)
                else:
                    env[key] = value

        proc = subprocess.run(
            [str(crm_bin), *args],
            capture_output=True,
            text=True,
            env=env,
            cwd=cwd or str(REPO_ROOT),
        )
        raw_stdout = proc.stdout
        lines = [line for line in raw_stdout.splitlines() if line.strip()]
        self.assertEqual(
            len(lines),
            1,
            f"Expected single JSON object on stdout, got: {raw_stdout!r} (stderr={proc.stderr!r})",
        )
        payload = json.loads(raw_stdout)
        self.assertIsInstance(payload, dict)
        return proc.returncode, payload, raw_stdout

    def init_db(self) -> dict:
        code, payload, _ = self.run_crm("init")
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        return payload["data"]

    def test_help_prints_plain_text_and_exits_zero(self) -> None:
        for flag in ("--help", "-h"):
            proc = subprocess.run(
                [str(CRM_BIN), flag],
                capture_output=True,
                text=True,
                cwd=str(REPO_ROOT),
            )
            self.assertEqual(proc.returncode, 0)
            self.assertIn("Usage:", proc.stdout)
            with self.assertRaises(json.JSONDecodeError):
                json.loads(proc.stdout)

        proc = subprocess.run(
            [str(CRM_BIN), "contact", "add", "--help"],
            capture_output=True,
            text=True,
            cwd=str(REPO_ROOT),
        )
        self.assertEqual(proc.returncode, 0)
        self.assertIn("contact add", proc.stdout)

    def test_init_idempotency_and_zero_byte_handling(self) -> None:
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        # Zero-byte file counts as absent.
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

        # Add a contact, then run init again; existing DB must remain untouched.
        code, added, _ = self.run_crm(
            "contact",
            "add",
            "--kind",
            "person",
            "--name",
            "Grace Hopper",
            "--actor",
            "seed-checker",
        )
        self.assertEqual(code, 0)
        self.assertTrue(added["ok"])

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
            "contact",
            "add",
            "--kind",
            "person",
            "--name",
            "  Ada Lovelace  ",
            "--email",
            "  ada@example.com  ",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(c_res["command"], "contact.add")
        contact = c_res["data"]["contact"]
        contact_id = contact["id"]
        self.assertEqual(contact["kind"], "person")
        self.assertEqual(contact["name"], "Ada Lovelace")
        self.assertEqual(contact["email"], "ada@example.com")
        self.assertEqual(c_res["data"]["audit_id"], 1)

        # 2. Log a note (including default channel check on a second note).
        code, n_res, _ = self.run_crm(
            "note",
            "add",
            "--contact",
            str(contact_id),
            "--channel",
            "email",
            "--body",
            "Sent v1 project scope.",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(n_res["command"], "note.add")
        note = n_res["data"]["note"]
        self.assertEqual(note["channel"], "email")
        self.assertEqual(note["body"], "Sent v1 project scope.")
        self.assertEqual(n_res["data"]["audit_id"], 2)

        code, n2_res, _ = self.run_crm(
            "note",
            "add",
            "--contact",
            str(contact_id),
            "--body",
            "-h",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(n2_res["data"]["note"]["channel"], "note")
        self.assertEqual(n2_res["data"]["note"]["body"], "-h")

        # 3. Add a follow-up with date-only --due.
        code, f_res, _ = self.run_crm(
            "followup",
            "add",
            "--contact",
            str(contact_id),
            "--summary",
            "Review scope reply",
            "--due",
            "2026-01-15",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(f_res["command"], "followup.add")
        followup = f_res["data"]["followup"]
        followup_id = followup["id"]
        self.assertEqual(followup["due_at"], "2026-01-15T00:00:00Z")
        self.assertEqual(followup["status"], "open")
        self.assertIsNone(followup["closed_at"])

        # 4. List due follow-ups and show contact.
        code, due_res, _ = self.run_crm("followup", "due", "--as-of", "2026-01-15")
        self.assertEqual(code, 0)
        self.assertEqual(due_res["command"], "followup.due")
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
        self.assertEqual([n["id"] for n in show_res["data"]["notes"]], [note["id"], n2_res["data"]["note"]["id"]])
        self.assertEqual([f["id"] for f in show_res["data"]["followups"]], [followup_id])

        # 5. Close the follow-up with --actor overriding AGENT_CRM_ACTOR.
        code, close_res, _ = self.run_crm(
            "followup",
            "close",
            str(followup_id),
            "--actor",
            "triage-agent",
            env_extra=env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(close_res["command"], "followup.close")
        closed = close_res["data"]["followup"]
        self.assertEqual(closed["status"], "closed")
        self.assertIsNotNone(closed["closed_at"])

        # Closed follow-up no longer appears in due list.
        code, due_after, _ = self.run_crm("followup", "due", "--as-of", "2026-01-15")
        self.assertEqual(code, 0)
        self.assertNotIn(followup_id, [item["id"] for item in due_after["data"]["followups"]])

        # Verify audit trail newest first and exact change shapes.
        code, audit_res, _ = self.run_crm("audit")
        self.assertEqual(code, 0)
        entries = audit_res["data"]["entries"]
        self.assertEqual(len(entries), 5)
        self.assertEqual([e["id"] for e in entries], [5, 4, 3, 2, 1])

        close_entry = entries[0]
        self.assertEqual(close_entry["actor"], "triage-agent")
        self.assertEqual(close_entry["action"], "followup.close")
        self.assertEqual(close_entry["entity_type"], "followup")
        self.assertEqual(close_entry["entity_id"], followup_id)
        self.assertEqual(
            close_entry["changes"],
            {
                "status": {"from": "open", "to": "closed"},
                "closed_at": {"from": None, "to": closed["closed_at"]},
            },
        )

        contact_entry = entries[-1]
        self.assertEqual(contact_entry["actor"], "outreach-agent")
        self.assertEqual(contact_entry["action"], "contact.add")
        self.assertEqual(contact_entry["entity_type"], "contact")
        self.assertEqual(contact_entry["entity_id"], contact_id)
        self.assertEqual(contact_entry["changes"], contact)

        # Verify --by and --limit filters on audit.
        code, by_res, _ = self.run_crm("audit", "--by", "  triage-agent  ", "--limit", "5")
        self.assertEqual(code, 0)
        self.assertEqual(len(by_res["data"]["entries"]), 1)
        self.assertEqual(by_res["data"]["entries"][0]["id"], close_entry["id"])

        code, lim_res, _ = self.run_crm("audit", "--limit", "2")
        self.assertEqual(code, 0)
        self.assertEqual([e["id"] for e in lim_res["data"]["entries"]], [5, 4])

    def test_contact_list_filtering_ordering_and_duplicates(self) -> None:
        self.init_db()
        env = {"AGENT_CRM_ACTOR": "tester"}

        # Duplicates allowed, email defaults to null.
        for _ in range(2):
            code, res, _ = self.run_crm(
                "contact",
                "add",
                "--kind",
                "organization",
                "--name",
                "100% Real_Corp",
                env_extra=env,
            )
            self.assertEqual(code, 0)
            self.assertIsNone(res["data"]["contact"]["email"])

        # Case-insensitive substring match treats % and _ as literal characters.
        code, res, _ = self.run_crm("contact", "list", "--name", "100% real_")
        self.assertEqual(code, 0)
        contacts = res["data"]["contacts"]
        self.assertEqual(len(contacts), 2)
        self.assertLess(contacts[0]["id"], contacts[1]["id"])

        # --limit caps results in ascending id order.
        code, lim, _ = self.run_crm("contact", "list", "--limit", "2")
        self.assertEqual(code, 0)
        self.assertEqual([c["id"] for c in lim["data"]["contacts"]], [1, 2])

    def test_due_ordering_ties_and_as_of_boundaries(self) -> None:
        self.init_db()
        env = {"AGENT_CRM_ACTOR": "planner"}

        # Add follow-ups with out-of-order due times and identical due_at ties.
        specs = [
            ("Later same day", "2026-06-10T23:59:59Z"),
            ("Next second", "2026-06-11T00:00:00Z"),
            ("Tie A", "2026-06-10T12:00:00Z"),
            ("Tie B", "2026-06-10T12:00:00Z"),
            ("Date only midnight", "2026-06-10"),
        ]
        created_ids = {}
        for summary, due in specs:
            code, res, _ = self.run_crm(
                "followup",
                "add",
                "--contact",
                "1",
                "--summary",
                summary,
                "--due",
                due,
                env_extra=env,
            )
            self.assertEqual(code, 0)
            created_ids[summary] = res["data"]["followup"]["id"]

        # Date-only --as-of evaluates as 23:59:59Z, including Later same day, excluding Next second.
        code, due_res, _ = self.run_crm("followup", "due", "--as-of", "2026-06-10")
        self.assertEqual(code, 0)
        self.assertEqual(due_res["data"]["as_of"], "2026-06-10T23:59:59Z")
        returned_ids = [f["id"] for f in due_res["data"]["followups"]]

        # Seed open follow-ups due in 2025 come first, followed by 2026-06-10 ordered by due_at then id.
        expected_tail = [
            created_ids["Date only midnight"],
            created_ids["Tie A"],
            created_ids["Tie B"],
            created_ids["Later same day"],
        ]
        self.assertEqual(returned_ids[-4:], expected_tail)
        self.assertNotIn(created_ids["Next second"], returned_ids)

        # Contact show also orders follow-ups by due_at then id ascending.
        code, show_res, _ = self.run_crm("contact", "show", "1")
        self.assertEqual(code, 0)
        show_ids = [f["id"] for f in show_res["data"]["followups"]]
        self.assertEqual(
            show_ids[:5],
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
        code, _, _ = self.run_crm(
            "contact",
            "add",
            "--kind",
            "person",
            "--name",
            "Temporary Contact",
            "--actor",
            "temp-agent",
        )
        self.assertEqual(code, 0)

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
            "contact",
            "add",
            "--kind",
            "person",
            "--name",
            "Ada",
            "--actor",
            "   ",
            env_extra={"AGENT_CRM_ACTOR": "fallback-agent"},
        )
        self.assertEqual(code, 2)
        self.assertEqual(err["error"]["code"], "missing_actor")

        # Precedence 3 vs 4: db_error (absent DB) beats not_found.
        code, err, _ = self.run_crm("contact", "show", "999")
        self.assertEqual(code, 1)
        self.assertEqual(err["command"], "contact.show")
        self.assertEqual(err["error"]["code"], "db_error")
        self.assertFalse(os.path.exists(self.db_path))

        # Initialize DB for remaining error checks.
        self.init_db()

        # Abbreviated flags rejected.
        code, err, _ = self.run_crm("contact", "list", "--lim", "5")
        self.assertEqual(code, 2)
        self.assertEqual(err["command"], "contact.list")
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

        # Invalid IDs.
        for bad_id in ("", "0", "-1", "+1", "1.5", "abc"):
            code, err, _ = self.run_crm("contact", "show", bad_id)
            self.assertEqual(code, 2, f"bad_id={bad_id!r}")
            self.assertEqual(err["error"]["code"], "invalid_args")

        # Invalid --limit values.
        for bad_limit in ("0", "501", "-1", "abc", ""):
            code, err, _ = self.run_crm("audit", "--limit", bad_limit)
            self.assertEqual(code, 2, f"bad_limit={bad_limit!r}")
            self.assertEqual(err["error"]["code"], "invalid_args")

        # Invalid timestamps (offsets, lowercase z, fractional seconds, invalid calendar date).
        for bad_ts in (
            "2026-12-07t12:00:00Z",
            "2026-12-07T12:00:00z",
            "2026-12-07T12:00:00+00:00",
            "2026-12-07T12:00:00.000Z",
            "2026-02-29",
            "2026-13-01",
            "not-a-date",
        ):
            code, err, _ = self.run_crm("followup", "due", "--as-of", bad_ts)
            self.assertEqual(code, 2, f"bad_ts={bad_ts!r}")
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

        # not_found (exit 1) and no audit entry created on failed writes.
        code, err, _ = self.run_crm("contact", "show", "9999")
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "not_found")

        code, err, _ = self.run_crm("note", "add", "--contact", "9999", "--body", "hi", "--actor", "a")
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "not_found")

        code, err, _ = self.run_crm(
            "followup", "add", "--contact", "9999", "--summary", "hi", "--due", "2026-12-07", "--actor", "a"
        )
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "not_found")

        code, err, _ = self.run_crm("followup", "close", "9999", "--actor", "a")
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "not_found")

        # already_closed (exit 1) on demo.json's closed follow-up (id=4).
        code, err, _ = self.run_crm("followup", "close", "4", "--actor", "a")
        self.assertEqual(code, 1)
        self.assertEqual(err["error"]["code"], "already_closed")

        # Confirm failed writes left audit_entries at 0.
        code, audit_res, _ = self.run_crm("audit")
        self.assertEqual(code, 0)
        self.assertEqual(audit_res["data"]["entries"], [])

    def test_non_agent_crm_target_file_is_never_modified(self) -> None:
        # 1. Plain non-SQLite file.
        original_bytes = b"not a sqlite file\n"
        Path(self.db_path).write_bytes(original_bytes)

        for argv in (
            ("init",),
            ("reset", "--yes", "--actor", "ops"),
            ("contact", "list"),
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertEqual(Path(self.db_path).read_bytes(), original_bytes)

        # 2. Valid SQLite DB missing agent-crm tables.
        os.unlink(self.db_path)
        conn = sqlite3.connect(self.db_path)
        conn.execute("CREATE TABLE unrelated (x INTEGER)")
        conn.commit()
        conn.close()
        before_bytes = Path(self.db_path).read_bytes()

        for argv in (
            ("init",),
            ("reset", "--yes", "--actor", "ops"),
            ("audit",),
        ):
            code, err, _ = self.run_crm(*argv)
            self.assertEqual(code, 1, f"argv={argv}")
            self.assertEqual(err["error"]["code"], "db_error")
            self.assertEqual(Path(self.db_path).read_bytes(), before_bytes)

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


if __name__ == "__main__":
    unittest.main()
