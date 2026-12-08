from __future__ import annotations

import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
VERIFY_LOOP = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "verify-loop.sh"
CRM_BIN = REPO_ROOT / "crm"
DEMO_JSON = REPO_ROOT / "demo.json"


class VerifySkillSafetyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = Path(tempfile.mkdtemp(prefix="test-verify-skill."))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _make_fake_repo(self, name: str = "fakerepo") -> Path:
        repo = self.tmpdir / name
        repo.mkdir()
        shutil.copy2(CRM_BIN, repo / "crm")
        (repo / "crm").chmod((repo / "crm").stat().st_mode | stat.S_IXUSR)
        shutil.copy2(DEMO_JSON, repo / "demo.json")
        (repo / "sentinel.txt").write_text("do-not-delete\n", encoding="utf-8")
        return repo

    def _write_exe(self, path: Path, content: str) -> None:
        path.write_text(content, encoding="utf-8")
        path.chmod(0o755)

    def test_failing_mktemp_shim_exits_nonzero_writes_nothing_removes_nothing(self) -> None:
        fakerepo = self._make_fake_repo()
        shim_bin = self.tmpdir / "shim-bin"
        shim_bin.mkdir()
        rm_log = self.tmpdir / "rm.log"

        self._write_exe(
            shim_bin / "mktemp",
            "#!/bin/sh\necho 'mktemp: simulated failure' >&2\nexit 1\n",
        )
        self._write_exe(
            shim_bin / "rm",
            f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {shlex.quote(str(rm_log))}\nexit 0\n",
        )

        before_entries = sorted(p.name for p in fakerepo.iterdir())
        for ev_env in (None, str(self.tmpdir / "preset-ev")):
            env = os.environ.copy()
            env["PATH"] = f"{shim_bin}:{env.get('PATH', '/usr/bin:/bin')}"
            env["VERIFY_PYTHON"] = sys.executable
            if ev_env is None:
                env.pop("VERIFY_EVIDENCE_DIR", None)
            else:
                env["VERIFY_EVIDENCE_DIR"] = ev_env

            proc = subprocess.run(
                [str(VERIFY_LOOP), str(fakerepo)],
                cwd=str(fakerepo),
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertNotEqual(proc.returncode, 0, f"Expected non-zero exit, got 0: {proc.stdout}")
            self.assertTrue(fakerepo.is_dir(), "fakerepo directory was removed")
            self.assertEqual(sorted(p.name for p in fakerepo.iterdir()), before_entries)
            self.assertFalse((fakerepo / "data").exists(), "data/ was written into source dir")
            self.assertEqual((fakerepo / "sentinel.txt").read_text(encoding="utf-8"), "do-not-delete\n")
            self.assertFalse(rm_log.exists(), f"rm was invoked unexpectedly: {rm_log.read_text() if rm_log.exists() else ''}")

    def test_failing_second_mktemp_shim_writes_nothing_removes_nothing(self) -> None:
        fakerepo = self._make_fake_repo("fakerepo2")
        shim_bin = self.tmpdir / "shim-bin-2"
        shim_bin.mkdir()
        rm_log = self.tmpdir / "rm2.log"
        counter_file = self.tmpdir / "mktemp.count"
        real_mktemp = shutil.which("mktemp") or "/usr/bin/mktemp"

        self._write_exe(
            shim_bin / "mktemp",
            f"#!/bin/sh\n"
            f"count=0\n"
            f"[ -f {shlex.quote(str(counter_file))} ] && count=$(cat {shlex.quote(str(counter_file))})\n"
            f"count=$((count + 1))\n"
            f"printf '%d' \"$count\" > {shlex.quote(str(counter_file))}\n"
            f"if [ \"$count\" -eq 1 ]; then\n"
            f"  exec {shlex.quote(real_mktemp)} \"$@\"\n"
            f"fi\n"
            f"echo 'mktemp: simulated second failure' >&2\n"
            f"exit 1\n",
        )
        self._write_exe(
            shim_bin / "rm",
            f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {shlex.quote(str(rm_log))}\nexit 0\n",
        )

        ev_parent = self.tmpdir / "ev2"
        env = os.environ.copy()
        env["PATH"] = f"{shim_bin}:{env.get('PATH', '/usr/bin:/bin')}"
        env["VERIFY_PYTHON"] = sys.executable
        env["VERIFY_EVIDENCE_DIR"] = str(ev_parent)

        proc = subprocess.run(
            [str(VERIFY_LOOP), str(fakerepo)],
            cwd=str(fakerepo),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertTrue(fakerepo.is_dir())
        self.assertFalse((fakerepo / "data").exists())
        self.assertFalse(rm_log.exists(), f"rm was invoked unexpectedly: {rm_log.read_text() if rm_log.exists() else ''}")

    def test_per_run_evidence_subdir_always_used(self) -> None:
        good_repo = self._make_fake_repo("goodrepo")
        bad_repo = self._make_fake_repo("badrepo")
        self._write_exe(bad_repo / "crm", "#!/bin/sh\necho 'broken'\nexit 1\n")

        ev_parent = self.tmpdir / "shared-ev"
        env = os.environ.copy()
        env["VERIFY_EVIDENCE_DIR"] = str(ev_parent)
        env["VERIFY_PYTHON"] = sys.executable

        p1 = subprocess.run([str(VERIFY_LOOP), str(good_repo)], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(p1.returncode, 0, p1.stdout + p1.stderr)
        p2 = subprocess.run([str(VERIFY_LOOP), str(bad_repo)], env=env, capture_output=True, text=True, timeout=60)
        self.assertNotEqual(p2.returncode, 0)

        self.assertFalse((ev_parent / "transcript.log").exists(), "top-level transcript.log must not exist")
        self.assertFalse((ev_parent / "summary.json").exists(), "top-level summary.json must not exist")
        summaries = sorted(ev_parent.glob("run.*/summary.json"))
        self.assertEqual(len(summaries), 2, f"Expected 2 per-run summary.json files, found {summaries}")
        statuses = {json.loads(s.read_text(encoding="utf-8"))["status"] for s in summaries}
        self.assertEqual(statuses, {"PASS", "FAIL"})

    def test_sigterm_kills_python_and_crm_child(self) -> None:
        slow_repo = self._make_fake_repo("slowrepo")
        pid_file = self.tmpdir / "crm.pid"
        self._write_exe(
            slow_repo / "crm",
            f"#!/usr/bin/env python3\n"
            f"import os, time\n"
            f"open({str(pid_file)!r}, 'w').write(str(os.getpid()))\n"
            f"time.sleep(20)\n",
        )

        ev_parent = self.tmpdir / "sigterm-ev"
        env = os.environ.copy()
        env["VERIFY_EVIDENCE_DIR"] = str(ev_parent)
        env["VERIFY_PYTHON"] = sys.executable

        proc = subprocess.Popen(
            [str(VERIFY_LOOP), str(slow_repo)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        deadline = time.monotonic() + 10.0
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(pid_file.exists(), "slow crm child did not start in time")
        crm_pid = int(pid_file.read_text(encoding="utf-8").strip())

        t0 = time.monotonic()
        proc.send_signal(signal.SIGTERM)
        out, err = proc.communicate(timeout=5)
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 5.0, f"verify-loop.sh took too long to exit on SIGTERM ({elapsed:.2f}s)")
        self.assertEqual(proc.returncode, 143, f"Expected exit 143 on SIGTERM, got {proc.returncode}: {out} {err}")

        # Give OS a brief moment to reap the killed child, then confirm crm child is gone.
        time.sleep(0.1)
        with self.assertRaises(ProcessLookupError, msg=f"crm child pid={crm_pid} is still alive after SIGTERM"):
            os.kill(crm_pid, 0)

        summaries = sorted(ev_parent.glob("run.*/summary.json"))
        self.assertEqual(len(summaries), 1)
        transcript_file = summaries[0].parent / "transcript.log"
        snapshot = transcript_file.read_text(encoding="utf-8")
        time.sleep(0.2)
        self.assertEqual(transcript_file.read_text(encoding="utf-8"), snapshot, "transcript changed after wrapper exited")

    def test_seed_ids_derived_from_modified_demo_json(self) -> None:
        custom_repo = self._make_fake_repo("customdemo")
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        # Remap all IDs and shift follow-up 1's due_at away from 2025-03-15.
        id_map = {c["id"]: c["id"] * 10 for c in seed["contacts"]}
        for c in seed["contacts"]:
            c["id"] = id_map[c["id"]]
        for n in seed["notes"]:
            n["id"] = n["id"] + 50
            n["contact_id"] = id_map[n["contact_id"]]
        for f in seed["followups"]:
            f["id"] = f["id"] + 100
            f["contact_id"] = id_map[f["contact_id"]]
        seed["followups"][0]["due_at"] = "2026-01-10T14:00:00Z"
        (custom_repo / "demo.json").write_text(json.dumps(seed, indent=2) + "\n", encoding="utf-8")

        ev_parent = self.tmpdir / "custom-ev"
        env = os.environ.copy()
        env["VERIFY_EVIDENCE_DIR"] = str(ev_parent)
        env["VERIFY_PYTHON"] = sys.executable

        proc = subprocess.run(
            [str(VERIFY_LOOP), str(custom_repo)],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, f"verify-loop.sh failed on modified demo.json:\n{proc.stdout}\n{proc.stderr}")

    def test_demo_json_with_over_twenty_contacts(self) -> None:
        large_repo = self._make_fake_repo("largedemo")
        seed = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        max_id = max(c["id"] for c in seed["contacts"])
        for i in range(21):
            seed["contacts"].append({
                "id": max_id + i + 1,
                "kind": "person",
                "name": f"Extra Seed Contact {i + 1}",
                "email": f"extra{i + 1}@example.com",
                "created_at": "2025-01-01T00:00:00Z",
            })
        (large_repo / "demo.json").write_text(json.dumps(seed, indent=2) + "\n", encoding="utf-8")

        ev_parent = self.tmpdir / "large-ev"
        env = os.environ.copy()
        env["VERIFY_EVIDENCE_DIR"] = str(ev_parent)
        env["VERIFY_PYTHON"] = sys.executable

        proc = subprocess.run(
            [str(VERIFY_LOOP), str(large_repo)],
            env=env,
            capture_output=True,
            text=True,
            timeout=90,
        )
        self.assertEqual(proc.returncode, 0, f"verify-loop.sh failed on 25-contact demo.json:\n{proc.stdout}\n{proc.stderr}")

    def test_early_sigterm_cleans_raw_work_dir(self) -> None:
        fakerepo = self._make_fake_repo("earlyterm")
        shim_bin = self.tmpdir / "early-term-shim"
        shim_bin.mkdir()
        recorded_work = self.tmpdir / "raw_work.path"
        real_basename = shutil.which("basename") or "/usr/bin/basename"

        # basename is called after RAW_WORK_DIR=$(mktemp -d ...) and before WORK_DIR= is set.
        # Send SIGTERM to verify-loop.sh (grandparent of $(basename ...)) right inside that window.
        self._write_exe(
            shim_bin / "basename",
            f"#!/bin/sh\n"
            f"case \"$1\" in\n"
            f"  */verify-agent-crm-work.*)\n"
            f"    if [ ! -f {shlex.quote(str(recorded_work))} ]; then\n"
            f"      printf '%s\\n' \"$1\" > {shlex.quote(str(recorded_work))}\n"
            f"      kill -TERM \"$TEST_WRAPPER_PID\" 2>/dev/null || true\n"
            f"      sleep 0.2\n"
            f"    fi\n"
            f"    ;;\n"
            f"esac\n"
            f"exec {shlex.quote(real_basename)} \"$@\"\n",
        )

        ev_parent = self.tmpdir / "early-term-ev"
        env = os.environ.copy()
        env["PATH"] = f"{shim_bin}:{env.get('PATH', '/usr/bin:/bin')}"
        env["VERIFY_EVIDENCE_DIR"] = str(ev_parent)
        env["VERIFY_PYTHON"] = sys.executable

        # Run via bash so TEST_WRAPPER_PID equals the exact verify-loop.sh PID (exec replaces bash).
        cmd = f'export TEST_WRAPPER_PID="$$"; exec {shlex.quote(str(VERIFY_LOOP))} {shlex.quote(str(fakerepo))}'
        proc = subprocess.run(["bash", "-c", cmd], env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 143, f"Expected exit 143 on early SIGTERM, got {proc.returncode}: {proc.stdout} {proc.stderr}")
        self.assertTrue(recorded_work.exists(), "basename shim never observed RAW_WORK_DIR")
        leaked_dir = Path(recorded_work.read_text(encoding="utf-8").strip())
        self.assertFalse(leaked_dir.exists(), f"RAW_WORK_DIR leaked after early SIGTERM: {leaked_dir}")

    def test_caller_agent_crm_env_vars_scrubbed_and_temp_db_untouched(self) -> None:
        fakerepo = self._make_fake_repo("envscrub")
        caller_db_dir = self.tmpdir / "caller-db"
        caller_db_dir.mkdir()
        caller_db = caller_db_dir / "existing.db"

        init_env = os.environ.copy()
        init_env["AGENT_CRM_DB"] = str(caller_db)
        init_env.pop("AGENT_CRM_ACTOR", None)
        init_env.pop("AGENT_CRM_EXPECT_MODE", None)
        init_proc = subprocess.run(
            [sys.executable, str(CRM_BIN), "init"],
            cwd=str(REPO_ROOT),
            env=init_env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(
            init_proc.returncode,
            0,
            f"Failed to initialise caller temp DB:\n{init_proc.stdout}\n{init_proc.stderr}",
        )
        self.assertTrue(caller_db.is_file())
        before_bytes = caller_db.read_bytes()

        ev_parent = self.tmpdir / "env-scrub-ev"
        env = os.environ.copy()
        env["VERIFY_EVIDENCE_DIR"] = str(ev_parent)
        env["VERIFY_PYTHON"] = sys.executable
        env["AGENT_CRM_DB"] = str(caller_db)
        env["AGENT_CRM_ACTOR"] = "caller-actor"
        env["AGENT_CRM_EXPECT_MODE"] = "real"

        proc = subprocess.run(
            [str(VERIFY_LOOP), str(fakerepo)],
            cwd=str(fakerepo),
            env=env,
            capture_output=True,
            text=True,
            timeout=90,
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"verify-loop.sh failed with caller AGENT_CRM_* env vars set:\n{proc.stdout}\n{proc.stderr}",
        )
        self.assertEqual(
            caller_db.read_bytes(),
            before_bytes,
            "verify-loop.sh modified caller's AGENT_CRM_DB file",
        )


if __name__ == "__main__":
    unittest.main()
