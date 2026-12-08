from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import ModuleType
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
EVIDENCE_REPORT = (
    REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "evidence_report.py"
)


class EvidenceReportTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = Path(tempfile.mkdtemp(prefix="test-evidence-report."))
        self.features_dir = self.tmpdir / "features"
        self.features_dir.mkdir()
        self.evidence_dir = self.tmpdir / "evidence"
        self.evidence_dir.mkdir()

    def tearDown(self) -> None:
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _write_feature(self, name: str, rows: list[tuple[str, str, str, str, str]]) -> None:
        lines = [
            f"# {name.title()}",
            "",
            "Synthetic feature description.",
            "",
            "## Tasks",
            "| Task | An agent wants to | Command | Expected envelope | Proof step |",
            "| --- | --- | --- | --- | --- |",
        ]
        for task, wants, cmd, env, proof in rows:
            cmd_cell = cmd if ("`" in cmd or not cmd.startswith("./crm")) else f"`{cmd}`"
            lines.append(f"| `{task}` | {wants} | {cmd_cell} | {env} | {proof} |")
        lines.extend(["", "## Gotchas", "- None.", ""])
        (self.features_dir / f"{name}.md").write_text("\n".join(lines), encoding="utf-8")

    def _write_run(
        self,
        status: str,
        steps: list[dict],
        transcript: str,
        failure: str | None = None,
        source_dir: Path | None = None,
    ) -> None:
        summary = {
            "status": status,
            "passed": status == "PASS",
            "failure": failure,
            "source_dir": str(source_dir if source_dir is not None else self.tmpdir),
            "evidence_dir": str(self.evidence_dir),
            "transcript": str(self.evidence_dir / "transcript.log"),
            "started_at": "2026-12-08T10:00:00Z",
            "finished_at": "2026-12-08T10:00:05Z",
            "steps": steps,
        }
        (self.evidence_dir / "summary.json").write_text(
            json.dumps(summary, indent=2) + "\n", encoding="utf-8"
        )
        (self.evidence_dir / "transcript.log").write_text(transcript, encoding="utf-8")

    def _run_report(self) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                sys.executable,
                str(EVIDENCE_REPORT),
                "--features",
                str(self.features_dir),
                "--evidence-dir",
                str(self.evidence_dir),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )

    def test_pass_writes_exact_command_exit_code_and_envelope(self) -> None:
        self._write_feature(
            "contacts",
            [
                (
                    "contacts.add",
                    "add a person",
                    "./crm contact add --kind person --name <name> --actor <agent>",
                    'exit 0; `ok: true`, `command: "contact.add"`',
                    "`contact.add`",
                )
            ],
        )
        envelope = '{"ok": true, "command": "contact.add", "mode": "demo", "data": {"contact": {"id": 5}, "audit_id": 1}}'
        cmd = "AGENT_CRM_ACTOR=outreach-agent ./crm contact add --kind person --name Ada"
        transcript = (
            "# agent-crm verification transcript\n"
            "started_at=2026-12-08T10:00:00Z\n\n"
            "## contact.add [feature=contact-add] [entry=./crm contact add]\n"
            f"$ {cmd}\n"
            "exit_code=0\n"
            f"stdout={envelope}\n"
            "result=PASS: created contact\n\n"
            "finished_at=2026-12-08T10:00:05Z\n"
            "overall=PASS\n"
        )
        self._write_run(
            "PASS",
            [
                {
                    "step": "contact.add",
                    "feature_id": "contact-add",
                    "entry_point": "./crm contact add",
                    "passed": True,
                    "detail": "created contact",
                }
            ],
            transcript,
        )

        proc = self._run_report()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        ev_md = (self.evidence_dir / "evidence.md").read_text(encoding="utf-8")
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))

        self.assertEqual(ev_json["overall_status"], "PASS")
        self.assertIn("**Overall status:** PASS", ev_md)
        self.assertIn("**Python (report interpreter):**", ev_md)
        self.assertIn("**Source commit (checked-out):**", ev_md)
        self.assertIn("**Claim check:** matched invocation", ev_md)
        self.assertEqual(ev_json["tasks"][0]["claim_check"]["status"], "PASS")
        self.assertTrue(ev_json["tasks"][0]["claim_check"]["passed"])
        self.assertIn("| `contacts.add` | PASS | `contact.add` |", ev_md)
        self.assertIn(cmd, ev_md)
        self.assertIn("Exit code: `0`", ev_md)
        self.assertIn(envelope, ev_md)

    def test_missing_proof_step_exits_1(self) -> None:
        self._write_feature(
            "contacts",
            [
                (
                    "contacts.add",
                    "add a person",
                    "./crm contact add --kind person --name <name> --actor <agent>",
                    "exit 0",
                    "`step.never_ran`",
                )
            ],
        )
        self._write_run("PASS", [], "# transcript\noverall=PASS\n")

        proc = self._run_report()
        self.assertEqual(proc.returncode, 1)
        self.assertIn("step.never_ran", proc.stderr)
        ev_md = (self.evidence_dir / "evidence.md").read_text(encoding="utf-8")
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        self.assertEqual(ev_json["overall_status"], "FAIL")
        self.assertIn("| `contacts.add` | NOT RUN | `step.never_ran` |", ev_md)

    def test_failed_proof_step_exits_1_and_status_fail(self) -> None:
        self._write_feature(
            "contacts",
            [
                (
                    "contacts.add",
                    "add a person",
                    "./crm contact add --kind person --name <name> --actor <agent>",
                    "exit 0",
                    "`contact.add`",
                )
            ],
        )
        transcript = (
            "## contact.add [feature=contact-add] [entry=./crm contact add]\n"
            "$ ./crm contact add --kind person --name Ada --actor ops\n"
            "exit_code=1\n"
            'stdout={"ok": false, "command": "contact.add", "error": {"code": "db_error", "message": "boom"}}\n'
            "result=FAIL: contact add failed\n\n"
            "overall=FAIL\n"
        )
        self._write_run(
            "FAIL",
            [
                {
                    "step": "contact.add",
                    "feature_id": "contact-add",
                    "entry_point": "./crm contact add",
                    "passed": False,
                    "detail": "contact add failed",
                }
            ],
            transcript,
            failure="contact add failed",
        )

        proc = self._run_report()
        self.assertEqual(proc.returncode, 1)
        self.assertIn("contact.add", proc.stderr)
        ev_md = (self.evidence_dir / "evidence.md").read_text(encoding="utf-8")
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        self.assertEqual(ev_json["overall_status"], "FAIL")
        self.assertIn("| `contacts.add` | FAIL | `contact.add` |", ev_md)
        self.assertIn('"code": "db_error"', ev_md)

    def test_skip_does_not_fail(self) -> None:
        self._write_feature(
            "modes",
            [
                (
                    "modes.case_variant",
                    "refuse case-variant in-repo path",
                    "./crm init --mode real",
                    "exit 1 refused",
                    "`real.case_variant_refused`",
                )
            ],
        )
        self._write_run(
            "PASS",
            [
                {
                    "step": "real.case_variant_refused",
                    "feature_id": "real-mode-path-guard",
                    "entry_point": "./crm init",
                    "passed": True,
                    "skipped": True,
                    "detail": "skipped: volume is case-sensitive",
                }
            ],
            "# transcript\nresult=SKIP: skipped: volume is case-sensitive\n\noverall=PASS\n",
        )

        proc = self._run_report()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        ev_md = (self.evidence_dir / "evidence.md").read_text(encoding="utf-8")
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        self.assertEqual(ev_json["overall_status"], "PASS")
        self.assertEqual(ev_json["counts"]["skip"], 1)
        self.assertIn("| `modes.case_variant` | SKIP | `real.case_variant_refused` |", ev_md)

    def test_large_envelope_is_truncated_with_marker(self) -> None:
        self._write_feature(
            "contacts",
            [
                (
                    "contacts.list",
                    "list contacts",
                    "./crm contact list",
                    "exit 0",
                    "`contact.list.all`",
                )
            ],
        )
        big_payload = '{"ok": true, "command": "contact.list", "data": {"blob": "' + ("x" * 5000) + '"}}'
        transcript = (
            "## contact.list.all [feature=contact-list] [entry=./crm contact list]\n"
            "$ ./crm contact list --limit 500\n"
            "exit_code=0\n"
            f"stdout={big_payload}\n"
            "result=PASS: listed\n\n"
            "overall=PASS\n"
        )
        self._write_run(
            "PASS",
            [
                {
                    "step": "contact.list.all",
                    "feature_id": "contact-list",
                    "entry_point": "./crm contact list",
                    "passed": True,
                    "detail": "listed",
                }
            ],
            transcript,
        )

        proc = self._run_report()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        ev_md = (self.evidence_dir / "evidence.md").read_text(encoding="utf-8")
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        self.assertIn("truncated:", ev_md)
        self.assertTrue(ev_json["tasks"][0]["steps"][0]["invocations"][0]["truncated"])
        self.assertTrue(ev_json["tasks"][0]["claim_check"]["passed"])

    def _load_report_module(self) -> ModuleType:
        mod_name = "agent_crm_evidence_report_test_mod"
        if mod_name in sys.modules:
            return sys.modules[mod_name]
        spec = importlib.util.spec_from_file_location(mod_name, str(EVIDENCE_REPORT))
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[mod_name] = mod
        spec.loader.exec_module(mod)
        return mod

    def test_claim_check_fails_when_proof_step_ran_different_command(self) -> None:
        self._write_feature(
            "backup",
            [
                (
                    "backup.demo",
                    "back up demo DB",
                    "./crm backup --out <path>",
                    'exit 0; `ok: true`, `command: "backup"`',
                    "`contact.add`",
                )
            ],
        )
        transcript = (
            "## contact.add [feature=contact-add] [entry=./crm contact add]\n"
            "$ AGENT_CRM_ACTOR=ops ./crm contact add --kind person --name Ada\n"
            "exit_code=0\n"
            'stdout={"ok": true, "command": "contact.add", "mode": "demo", "data": {}}\n'
            "result=PASS: added contact\n\n"
            "overall=PASS\n"
        )
        self._write_run(
            "PASS",
            [
                {
                    "step": "contact.add",
                    "feature_id": "contact-add",
                    "entry_point": "./crm contact add",
                    "passed": True,
                    "detail": "added contact",
                }
            ],
            transcript,
        )

        proc = self._run_report()
        self.assertEqual(proc.returncode, 1)
        self.assertIn("./crm backup", proc.stderr)
        ev_md = (self.evidence_dir / "evidence.md").read_text(encoding="utf-8")
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        self.assertEqual(ev_json["overall_status"], "FAIL")
        self.assertEqual(ev_json["counts"]["fail"], 1)
        self.assertEqual(ev_json["counts"]["pass"], 0)
        self.assertEqual(ev_json["tasks"][0]["status"], "FAIL")
        self.assertFalse(ev_json["tasks"][0]["claim_check"]["passed"])
        self.assertIn("| `backup.demo` | FAIL | `contact.add` |", ev_md)
        self.assertIn("**Claim check:** FAIL", ev_md)
        self.assertIn("no recorded invocation of `./crm backup`", ev_md)

    def test_claim_check_fails_on_exit_code_command_or_error_code_mismatch(self) -> None:
        cases = [
            (
                "exit_code_mismatch",
                'exit 0; `ok: false`, `command: "note.add"`, `error.code: "invalid_args"`',
                "exit 0",
            ),
            (
                "command_mismatch",
                'exit 2; `ok: false`, `command: "bogus"`, `error.code: "invalid_args"`',
                'command="bogus"',
            ),
            (
                "error_code_mismatch",
                'exit 2; `ok: false`, `command: "note.add"`, `error.code: "not_found"`',
                'error.code="not_found"',
            ),
            (
                "ok_mismatch",
                'exit 2; `ok: true`, `command: "note.add"`',
                "ok=true",
            ),
        ]
        transcript = (
            "## guard.invalid_channel [feature=note-add] [entry=./crm note add]\n"
            "$ AGENT_CRM_ACTOR=ops ./crm note add --contact 5 --channel sms --body Bad\n"
            "exit_code=2\n"
            'stdout={"ok": false, "command": "note.add", "error": {"code": "invalid_args", "message": "bad"}}\n'
            "result=PASS: rejected bad channel\n\n"
            "overall=PASS\n"
        )
        steps = [
            {
                "step": "guard.invalid_channel",
                "feature_id": "note-add",
                "entry_point": "./crm note add",
                "passed": True,
                "detail": "rejected bad channel",
            }
        ]
        for label, expected_env, expected_hint in cases:
            with self.subTest(label=label):
                self._write_feature(
                    "notes",
                    [
                        (
                            "notes.add_invalid_channel",
                            "reject invalid channel",
                            "./crm note add --contact <id> --channel <bad> --body <text>",
                            expected_env,
                            "`guard.invalid_channel`",
                        )
                    ],
                )
                self._write_run("PASS", steps, transcript)
                proc = self._run_report()
                self.assertEqual(proc.returncode, 1)
                self.assertIn(expected_hint, proc.stderr)
                ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
                self.assertEqual(ev_json["overall_status"], "FAIL")
                self.assertEqual(ev_json["tasks"][0]["status"], "FAIL")
                self.assertFalse(ev_json["tasks"][0]["claim_check"]["passed"])

    def test_claim_check_supports_alternatives_null_command_and_wrappers(self) -> None:
        self._write_feature(
            "misc",
            [
                (
                    "misc.unknown_cmd",
                    "unknown subcommand returns command null",
                    "./crm contact delete <id>",
                    'exit 1 or 2; `ok: false`, `command: null`, `error.code: "invalid_args"\\|"missing_actor"`',
                    "`preinit.unknown_command`",
                ),
                (
                    "misc.wrapped_cwd",
                    "wrapped cd and absolute crm path normalize cleanly",
                    "./crm contact show <id>",
                    'exit 0; `ok: true`, `command: "contact.show"`',
                    "`init.relative_db_cwd`",
                ),
                (
                    "misc.help_text",
                    "non-JSON help stdout handled gracefully",
                    "./crm --help",
                    "exit 0; plain-text `Usage:` on `stdout` (not JSON)",
                    "`preinit.help_long`",
                ),
                (
                    "misc.stat_only",
                    "stat-only step with no CLI command claimed",
                    "stat-only check (no CLI command)",
                    "file stat unchanged",
                    "`isolation.working_tree`",
                ),
                (
                    "misc.multi_cmd",
                    "restore recipe runs multiple commands",
                    "copy backup, `chmod 600`, then `./crm verify-audit`, `./crm status`, `./crm contact add`",
                    "exit 0; `ok: true` across restore commands",
                    "`backup.restore_write`",
                ),
            ],
        )
        transcript = (
            "## preinit.unknown_command [feature=err] [entry=./crm contact delete]\n"
            "$ ./crm contact delete 1\n"
            "exit_code=2\n"
            'stdout={"ok": false, "command": null, "error": {"code": "invalid_args", "message": "unknown"}}\n'
            "result=PASS: unknown command\n\n"
            "## init.relative_db_cwd [feature=init] [entry=./crm contact show]\n"
            "$ (cd /private/tmp/work/alt-cwd && AGENT_CRM_DB=rel/custom.db /private/tmp/work/crm contact show 1)\n"
            "exit_code=0\n"
            'stdout={"ok": true, "command": "contact.show", "mode": "demo", "data": {}}\n'
            "result=PASS: relative db\n\n"
            "## preinit.help_long [feature=help] [entry=./crm --help]\n"
            "$ ./crm --help\n"
            "exit_code=0\n"
            "stdout=Usage: crm <command> [options]\n"
            "result=PASS: help\n\n"
            "## backup.restore_write [feature=backup] [entry=./crm verify-audit]\n"
            "$ AGENT_CRM_DB=/tmp/r.db ./crm verify-audit\n"
            "exit_code=0\n"
            'stdout={"ok": true, "command": "verify-audit", "mode": "real", "data": {}}\n'
            "## backup.restore_write [feature=backup] [entry=./crm status]\n"
            "$ AGENT_CRM_DB=/tmp/r.db ./crm status\n"
            "exit_code=0\n"
            'stdout={"ok": true, "command": "status", "mode": "real", "data": {}}\n'
            "## backup.restore_write [feature=backup] [entry=./crm contact add]\n"
            "$ AGENT_CRM_DB=/tmp/r.db ./crm contact add --kind person --name R --actor ops\n"
            "exit_code=0\n"
            'stdout={"ok": true, "command": "contact.add", "mode": "real", "data": {}}\n'
            "result=PASS: restore ok\n\n"
            "result=PASS: stat ok\n\n"
            "overall=PASS\n"
        )
        steps = [
            {"step": "preinit.unknown_command", "passed": True, "detail": "ok"},
            {"step": "init.relative_db_cwd", "passed": True, "detail": "ok"},
            {"step": "preinit.help_long", "passed": True, "detail": "ok"},
            {"step": "isolation.working_tree", "passed": True, "detail": "ok"},
            {"step": "backup.restore_write", "passed": True, "detail": "ok"},
        ]
        self._write_run("PASS", steps, transcript)

        proc = self._run_report()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        self.assertEqual(ev_json["overall_status"], "PASS")
        self.assertEqual(ev_json["counts"]["pass"], 5)
        for task_rep in ev_json["tasks"]:
            self.assertTrue(task_rep["claim_check"]["passed"], task_rep)

    def test_claim_check_token_boundary_and_corrupt_json_fail_cleanly(self) -> None:
        self._write_feature(
            "audit",
            [
                (
                    "audit.list",
                    "exact token matching",
                    "./crm audit [--limit <n>]",
                    'exit 0; `ok: true`, `command: "audit"`',
                    "`audit.all`",
                ),
                (
                    "audit.corrupt",
                    "corrupt JSON fails envelope claim gracefully",
                    "./crm status",
                    'exit 0; `ok: true`, `command: "status"`',
                    "`status.corrupt`",
                ),
            ],
        )
        transcript = (
            "## audit.all [feature=audit] [entry=./crm audit_x]\n"
            "$ ./crm audit_x --limit 5\n"
            "exit_code=0\n"
            'stdout={"ok": true, "command": "audit", "data": {}}\n'
            "result=PASS: wrong token\n\n"
            "## status.corrupt [feature=status] [entry=./crm status]\n"
            "$ ./crm status\n"
            "exit_code=0\n"
            'stdout={"ok": true, "command": "sta\n'
            "result=PASS: truncated raw stdout\n\n"
            "overall=PASS\n"
        )
        steps = [
            {"step": "audit.all", "passed": True, "detail": "ok"},
            {"step": "status.corrupt", "passed": True, "detail": "ok"},
        ]
        self._write_run("PASS", steps, transcript)

        proc = self._run_report()
        self.assertEqual(proc.returncode, 1)
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        self.assertEqual(ev_json["counts"]["fail"], 2)
        self.assertIn("no recorded invocation of `./crm audit`", ev_json["tasks"][0]["claim_check"]["problem"])
        self.assertIn("stdout=non-JSON", ev_json["tasks"][1]["claim_check"]["problem"])

    def test_skipped_step_invocations_are_not_counted_as_matching(self) -> None:
        mod = self._load_report_module()
        task = {
            "task": "modes.check",
            "command": "./crm init --mode real",
            "expected_envelope": 'exit 1; `ok: false`, `error.code: "refused"`',
            "proof_steps": ["step.pass_other", "step.skip_match"],
        }
        raw_by_step = {
            "step.pass_other": [
                {
                    "command": "./crm status",
                    "exit_code": "0",
                    "stdout": '{"ok": true, "command": "status"}',
                    "stderr": "",
                }
            ],
            "step.skip_match": [
                {
                    "command": "./crm init --mode real",
                    "exit_code": "1",
                    "stdout": '{"ok": false, "command": "init", "error": {"code": "refused"}}',
                    "stderr": "",
                }
            ],
        }
        result = mod.evaluate_task_claims(
            task,
            "PASS",
            {"step.pass_other": "PASS", "step.skip_match": "SKIP"},
            raw_by_step,
        )
        self.assertFalse(result["passed"])
        self.assertIn("no recorded invocation of `./crm init`", result["problem"])

    def test_source_commit_appends_dirty_when_repo_is_dirty(self) -> None:
        repo = self.tmpdir / "gitrepo"
        repo.mkdir()
        git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        subprocess.run(["git", "-C", str(repo), "init"], check=True, capture_output=True, env=git_env)
        (repo / "a.txt").write_text("hello\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "a.txt"], check=True, capture_output=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "commit", "-m", "init"], check=True, capture_output=True, env=git_env)
        sha = subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "HEAD"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

        self._write_feature(
            "status",
            [("status.ok", "inspect", "./crm status", 'exit 0; `ok: true`, `command: "status"`', "`status.demo`")],
        )
        transcript = (
            "## status.demo [feature=status] [entry=./crm status]\n"
            "$ ./crm status\n"
            "exit_code=0\n"
            'stdout={"ok": true, "command": "status", "mode": "demo", "data": {}}\n'
            "result=PASS: ok\n\n"
            "overall=PASS\n"
        )
        self._write_run("PASS", [{"step": "status.demo", "passed": True, "detail": "ok"}], transcript, source_dir=repo)
        proc = self._run_report()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        ev_json = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        self.assertEqual(ev_json["source_commit"], sha)

        (repo / "a.txt").write_text("modified\n", encoding="utf-8")
        proc2 = self._run_report()
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        ev_json2 = json.loads((self.evidence_dir / "evidence.json").read_text(encoding="utf-8"))
        ev_md2 = (self.evidence_dir / "evidence.md").read_text(encoding="utf-8")
        self.assertEqual(ev_json2["source_commit"], f"{sha}-dirty")
        self.assertIn(f"**Source commit (checked-out):** `{sha}-dirty`", ev_md2)

    def test_corrupt_or_missing_summary_prints_to_stderr_and_exits_1(self) -> None:
        self._write_feature(
            "status",
            [("status.ok", "inspect", "./crm status", "exit 0", "`status.demo`")],
        )
        proc_missing = self._run_report()
        self.assertEqual(proc_missing.returncode, 1)
        self.assertIn("FAIL: evidence_report.py:", proc_missing.stderr)
        self.assertFalse((self.evidence_dir / "evidence.md").exists())

        (self.evidence_dir / "summary.json").write_text("{corrupt", encoding="utf-8")
        (self.evidence_dir / "transcript.log").write_text("# empty\n", encoding="utf-8")
        proc_corrupt = self._run_report()
        self.assertEqual(proc_corrupt.returncode, 1)
        self.assertIn("FAIL: evidence_report.py:", proc_corrupt.stderr)
        self.assertFalse((self.evidence_dir / "evidence.md").exists())


if __name__ == "__main__":
    unittest.main()
