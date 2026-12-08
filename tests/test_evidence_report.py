from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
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
            lines.append(f"| `{task}` | {wants} | `{cmd}` | {env} | {proof} |")
        lines.extend(["", "## Gotchas", "- None.", ""])
        (self.features_dir / f"{name}.md").write_text("\n".join(lines), encoding="utf-8")

    def _write_run(
        self,
        status: str,
        steps: list[dict],
        transcript: str,
        failure: str | None = None,
    ) -> None:
        summary = {
            "status": status,
            "passed": status == "PASS",
            "failure": failure,
            "source_dir": str(self.tmpdir),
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


if __name__ == "__main__":
    unittest.main()
