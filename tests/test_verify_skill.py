from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from typing import List
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
SKILL_MD = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "SKILL.md"
VERIFY_LOOP = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "verify-loop.sh"
CRM_BIN = REPO_ROOT / "crm"
DEMO_JSON = REPO_ROOT / "demo.json"


def _extract_skill_sh_blocks(section_heading: str) -> List[str]:
    text = SKILL_MD.read_text(encoding="utf-8")
    pattern = re.compile(rf"^#{{2,3}} {re.escape(section_heading)}\s*$", re.MULTILINE)
    match = pattern.search(text)
    if not match:
        raise AssertionError(f"Section '##/### {section_heading}' not found in {SKILL_MD}")
    rest = text[match.end():]
    next_heading = re.search(r"^#{2,3} ", rest, re.MULTILINE)
    section_body = rest[: next_heading.start()] if next_heading else rest
    blocks = re.findall(r"```sh\n(.*?)```", section_body, re.DOTALL)
    if not blocks:
        raise AssertionError(f"No ```sh blocks found under '{section_heading}' in {SKILL_MD}")
    return blocks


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

    def test_agent_crm_db_mktemp_d_launch_and_cleanup_safe(self) -> None:
        fakerepo = self._make_fake_repo("dbmode")
        db_launch = _extract_skill_sh_blocks("Launch")[1]
        db_cleanup = _extract_skill_sh_blocks("Cleanup")[1]

        shells = ["bash"]
        if shutil.which("zsh"):
            shells.append("zsh")

        # 1. Passing Launch + verify-loop.sh + Cleanup exits 0 in bash and zsh, cleans DB_DIR, keeps evidence.
        for shell in shells:
            script = (
                "set -u\n"
                f"{db_launch}\n"
                'printf "LAUNCH_DB_DIR=%s\\nLAUNCH_DB=%s\\nLAUNCH_EV=%s\\n" "$DB_DIR" "$AGENT_CRM_DB" "$EVIDENCE_DIR"\n'
                f"{shlex.quote(str(VERIFY_LOOP))} {shlex.quote(str(fakerepo))} >/dev/null\n"
                f"{db_cleanup}\n"
            )
            env = os.environ.copy()
            env.pop("VERIFY_EVIDENCE_DIR", None)
            env.pop("VERIFY_EVIDENCE_ROOT", None)
            env.pop("EVIDENCE_DIR", None)
            env["VERIFY_PYTHON"] = sys.executable
            proc = subprocess.run([shell, "-c", script], cwd=str(fakerepo), env=env, capture_output=True, text=True, timeout=90)
            self.assertEqual(proc.returncode, 0, f"{shell} DB-mode Launch+verify-loop+Cleanup failed:\n{proc.stdout}\n{proc.stderr}")
            kv = {}
            for line in proc.stdout.splitlines():
                if line.startswith("LAUNCH_"):
                    k, v = line.split("=", 1)
                    kv[k] = v
            self.assertNotIn("XXXXXX", kv["LAUNCH_DB"])
            self.assertFalse(Path(kv["LAUNCH_DB_DIR"]).exists(), f"DB_DIR was not removed: {kv['LAUNCH_DB_DIR']}")
            self.assertFalse((fakerepo / "data").exists())
            ev_dir = Path(kv["LAUNCH_EV"])
            try:
                transcripts = list(ev_dir.glob("run.*/transcript.log"))
                self.assertEqual(len(transcripts), 1, f"Expected 1 run.*/transcript.log in {ev_dir}")
                self.assertGreater(transcripts[0].stat().st_size, 0)
            finally:
                shutil.rmtree(ev_dir, ignore_errors=True)

        # 2. Second Launch in the same shell does NOT nest EVIDENCE_DIR (unset and pre-set VERIFY_EVIDENCE_DIR).
        preset_parent = self.tmpdir / "dbmode-preset-ev"
        for preset in (None, str(preset_parent)):
            nested_check = (
                "set -u\n"
                f"{db_launch}\n"
                'EV1="$EVIDENCE_DIR"; DB1="$DB_DIR"\n'
                'rm -rf "$DB1"\n'
                f"{db_launch}\n"
                'EV2="$EVIDENCE_DIR"; DB2="$DB_DIR"\n'
                'rm -rf "$DB2"\n'
                'printf "EV1=%s\\nEV2=%s\\n" "$EV1" "$EV2"\n'
            )
            env = os.environ.copy()
            env.pop("VERIFY_EVIDENCE_ROOT", None)
            env.pop("EVIDENCE_DIR", None)
            if preset is None:
                env.pop("VERIFY_EVIDENCE_DIR", None)
            else:
                env["VERIFY_EVIDENCE_DIR"] = preset
            proc = subprocess.run(["bash", "-c", nested_check], cwd=str(fakerepo), env=env, capture_output=True, text=True, timeout=30)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            ev_map = dict(line.split("=", 1) for line in proc.stdout.splitlines() if line.startswith("EV"))
            ev1 = Path(ev_map["EV1"])
            ev2 = Path(ev_map["EV2"])
            try:
                self.assertNotEqual(ev1, ev2)
                self.assertFalse(str(ev2).startswith(str(ev1) + os.sep), f"Second Launch nested EV2={ev2} inside EV1={ev1}")
                self.assertEqual(ev1.parent, ev2.parent)
            finally:
                shutil.rmtree(ev1, ignore_errors=True)
                shutil.rmtree(ev2, ignore_errors=True)

        # 3. Failing mktemp must exit non-zero and not write fakerepo/data/crm.db.
        shim_bin = self.tmpdir / "dbmode-shim"
        shim_bin.mkdir()
        self._write_exe(shim_bin / "mktemp", "#!/bin/sh\nexit 1\n")
        env = os.environ.copy()
        env["PATH"] = f"{shim_bin}:{env.get('PATH', '/usr/bin:/bin')}"
        proc_fail = subprocess.run(["bash", "-c", db_launch], cwd=str(fakerepo), env=env, capture_output=True, text=True, timeout=30)
        self.assertNotEqual(proc_fail.returncode, 0)
        self.assertFalse((fakerepo / "data").exists())

        # 4. Extracted DB-mode Cleanup refuses unexpected DB_DIR paths without calling rm.
        rm_shim_bin = self.tmpdir / "dbmode-rm-shim"
        rm_shim_bin.mkdir()
        rm_log = self.tmpdir / "dbmode-rm.log"
        self._write_exe(
            rm_shim_bin / "rm",
            f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {shlex.quote(str(rm_log))}\nexit 0\n",
        )
        dummy_ev = self.tmpdir / "dummy-ev"
        dummy_ev.mkdir()
        (dummy_ev / "transcript.log").write_text("ok\n", encoding="utf-8")
        for bad_dir in ("", "/", str(Path.home()), str(fakerepo), ".", "/tmp/agent-crm-verify.x/.."):
            env = os.environ.copy()
            env["PATH"] = f"{rm_shim_bin}:{env.get('PATH', '/usr/bin:/bin')}"
            env["DB_DIR"] = bad_dir
            env["EVIDENCE_DIR"] = str(dummy_ev)
            proc_bad = subprocess.run(["bash", "-c", db_cleanup], cwd=str(fakerepo), env=env, capture_output=True, text=True, timeout=15)
            self.assertNotEqual(proc_bad.returncode, 0, f"Cleanup accepted bad DB_DIR={bad_dir!r}")
        self.assertFalse(rm_log.exists(), f"rm was invoked on bad DB_DIR: {rm_log.read_text() if rm_log.exists() else ''}")

    def test_workdir_launch_verify_loop_and_cleanup_safe(self) -> None:
        fakerepo = self._make_fake_repo("workmode")
        work_launch = _extract_skill_sh_blocks("Launch")[0]
        doctor = _extract_skill_sh_blocks("Doctor")[0]
        work_cleanup = _extract_skill_sh_blocks("Cleanup")[0]

        shells = ["bash"]
        if shutil.which("zsh"):
            shells.append("zsh")

        for shell in shells:
            script = (
                "set -u\n"
                f"{work_launch}\n"
                'printf "LAUNCH_PWD=%s\\nLAUNCH_WORK_DIR=%s\\nLAUNCH_EV=%s\\n" "$(pwd -P)" "$WORK_DIR" "$EVIDENCE_DIR"\n'
                f"{doctor}\n"
                f"{shlex.quote(str(VERIFY_LOOP))} {shlex.quote(str(fakerepo))} >/dev/null\n"
                f"{work_cleanup}\n"
            )
            env = os.environ.copy()
            env.pop("VERIFY_EVIDENCE_DIR", None)
            env.pop("VERIFY_EVIDENCE_ROOT", None)
            env.pop("EVIDENCE_DIR", None)
            env["VERIFY_PYTHON"] = sys.executable
            proc = subprocess.run([shell, "-c", script], cwd=str(fakerepo), env=env, capture_output=True, text=True, timeout=90)
            self.assertEqual(proc.returncode, 0, f"{shell} work-dir Launch+Doctor+verify-loop+Cleanup failed:\n{proc.stdout}\n{proc.stderr}")
            self.assertIn("doctor ok:", proc.stdout)
            kv = {}
            for line in proc.stdout.splitlines():
                if line.startswith("LAUNCH_"):
                    k, v = line.split("=", 1)
                    kv[k] = v
            self.assertEqual(
                Path(kv["LAUNCH_PWD"]).resolve(),
                Path(kv["LAUNCH_WORK_DIR"]).resolve(),
                f"Launch did not move into WORK_DIR: pwd={kv['LAUNCH_PWD']} work={kv['LAUNCH_WORK_DIR']}",
            )
            self.assertNotEqual(
                Path(kv["LAUNCH_PWD"]).resolve(),
                fakerepo.resolve(),
                f"Launch ended inside repo root: {kv['LAUNCH_PWD']}",
            )
            self.assertFalse(Path(kv["LAUNCH_WORK_DIR"]).exists(), f"WORK_DIR was not removed: {kv['LAUNCH_WORK_DIR']}")
            self.assertFalse((fakerepo / "data").exists())
            ev_dir = Path(kv["LAUNCH_EV"])
            try:
                transcripts = list(ev_dir.glob("run.*/transcript.log"))
                self.assertEqual(len(transcripts), 1)
                self.assertGreater(transcripts[0].stat().st_size, 0)
            finally:
                shutil.rmtree(ev_dir, ignore_errors=True)

        # Doctor refuses running from the repo root even when a valid temp WORK_DIR exists.
        valid_work = self.tmpdir / "valid-work"
        valid_work.mkdir()
        shutil.copy2(CRM_BIN, valid_work / "crm")
        (valid_work / "crm").chmod((valid_work / "crm").stat().st_mode | stat.S_IXUSR)
        shutil.copy2(DEMO_JSON, valid_work / "demo.json")
        init_work = subprocess.run([str(valid_work / "crm"), "init"], cwd=str(valid_work), capture_output=True, text=True, timeout=15)
        self.assertEqual(init_work.returncode, 0, init_work.stdout + init_work.stderr)

        env_repo_cwd = os.environ.copy()
        env_repo_cwd["REPO_DIR"] = str(fakerepo)
        env_repo_cwd["WORK_DIR"] = str(valid_work)
        env_repo_cwd.pop("AGENT_CRM_DB", None)
        proc_doc_cwd = subprocess.run(["bash", "-c", doctor], cwd=str(fakerepo), env=env_repo_cwd, capture_output=True, text=True, timeout=15)
        self.assertNotEqual(proc_doc_cwd.returncode, 0, "Doctor accepted running from the repo root")
        self.assertIn("Refusing to run from repo root", proc_doc_cwd.stderr)

        # Doctor also refuses running from the repo root in AGENT_CRM_DB mode.
        valid_db_dir = self.tmpdir / "valid-db-dir"
        valid_db_dir.mkdir()
        env_db_cwd = os.environ.copy()
        env_db_cwd["REPO_DIR"] = str(fakerepo)
        env_db_cwd.pop("WORK_DIR", None)
        env_db_cwd["DB_DIR"] = str(valid_db_dir)
        env_db_cwd["AGENT_CRM_DB"] = str(valid_db_dir / "crm.db")
        init_db = subprocess.run([str(fakerepo / "crm"), "init"], cwd=str(fakerepo), env=env_db_cwd, capture_output=True, text=True, timeout=15)
        self.assertEqual(init_db.returncode, 0, init_db.stdout + init_db.stderr)
        proc_doc_db_cwd = subprocess.run(["bash", "-c", doctor], cwd=str(fakerepo), env=env_db_cwd, capture_output=True, text=True, timeout=15)
        self.assertNotEqual(proc_doc_db_cwd.returncode, 0, "Doctor accepted running from repo root in AGENT_CRM_DB mode")
        self.assertIn("Refusing to run from repo root", proc_doc_db_cwd.stderr)
        proc_doc_db_ok = subprocess.run(["bash", "-c", doctor], cwd=str(valid_db_dir), env=env_db_cwd, capture_output=True, text=True, timeout=15)
        self.assertEqual(proc_doc_db_ok.returncode, 0, f"Doctor failed from DB_DIR:\n{proc_doc_db_ok.stdout}\n{proc_doc_db_ok.stderr}")
        self.assertIn("doctor ok:", proc_doc_db_ok.stdout)

        # Doctor refuses targeting working-tree data/crm.db.
        env_doc = os.environ.copy()
        env_doc["REPO_DIR"] = str(fakerepo)
        env_doc.pop("WORK_DIR", None)
        env_doc["AGENT_CRM_DB"] = str(fakerepo / "data" / "crm.db")
        proc_doc_bad = subprocess.run(["bash", "-c", doctor], cwd=str(self.tmpdir), env=env_doc, capture_output=True, text=True, timeout=15)
        self.assertNotEqual(proc_doc_bad.returncode, 0, "Doctor accepted working-tree data/crm.db")
        self.assertIn("Refusing to drive working tree DB", proc_doc_bad.stderr)

        # Second Launch in same shell must not nest EVIDENCE_DIR.
        preset_parent = self.tmpdir / "workmode-preset-ev"
        for preset in (None, str(preset_parent)):
            nested_check = (
                "set -u\n"
                f"{work_launch}\n"
                'EV1="$EVIDENCE_DIR"; W1="$WORK_DIR"\n'
                'cd "$REPO_DIR"\n'
                'rm -rf "$W1"\n'
                f"{work_launch}\n"
                'EV2="$EVIDENCE_DIR"; W2="$WORK_DIR"\n'
                'cd "$REPO_DIR"\n'
                'rm -rf "$W2"\n'
                'printf "EV1=%s\\nEV2=%s\\n" "$EV1" "$EV2"\n'
            )
            env = os.environ.copy()
            env.pop("VERIFY_EVIDENCE_ROOT", None)
            env.pop("EVIDENCE_DIR", None)
            if preset is None:
                env.pop("VERIFY_EVIDENCE_DIR", None)
            else:
                env["VERIFY_EVIDENCE_DIR"] = preset
            proc = subprocess.run(["bash", "-c", nested_check], cwd=str(fakerepo), env=env, capture_output=True, text=True, timeout=30)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            ev_map = dict(line.split("=", 1) for line in proc.stdout.splitlines() if line.startswith("EV"))
            ev1 = Path(ev_map["EV1"])
            ev2 = Path(ev_map["EV2"])
            try:
                self.assertNotEqual(ev1, ev2)
                self.assertFalse(str(ev2).startswith(str(ev1) + os.sep), f"Second Launch nested EV2={ev2} inside EV1={ev1}")
                self.assertEqual(ev1.parent, ev2.parent)
            finally:
                shutil.rmtree(ev1, ignore_errors=True)
                shutil.rmtree(ev2, ignore_errors=True)

        # Extracted work-dir Cleanup refuses unexpected WORK_DIR paths without calling rm.
        rm_shim_bin = self.tmpdir / "workmode-rm-shim"
        rm_shim_bin.mkdir()
        rm_log = self.tmpdir / "workmode-rm.log"
        self._write_exe(
            rm_shim_bin / "rm",
            f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {shlex.quote(str(rm_log))}\nexit 0\n",
        )
        dummy_ev = self.tmpdir / "work-dummy-ev"
        dummy_ev.mkdir()
        (dummy_ev / "transcript.log").write_text("ok\n", encoding="utf-8")
        for bad_dir in ("", "/", str(Path.home()), str(fakerepo), ".", "/tmp/verify-agent-crm-work.x/.."):
            env = os.environ.copy()
            env["PATH"] = f"{rm_shim_bin}:{env.get('PATH', '/usr/bin:/bin')}"
            env["WORK_DIR"] = bad_dir
            env["EVIDENCE_DIR"] = str(dummy_ev)
            proc_bad = subprocess.run(["bash", "-c", work_cleanup], cwd=str(fakerepo), env=env, capture_output=True, text=True, timeout=15)
            self.assertNotEqual(proc_bad.returncode, 0, f"Cleanup accepted bad WORK_DIR={bad_dir!r}")
        self.assertFalse(rm_log.exists(), f"rm was invoked on bad WORK_DIR: {rm_log.read_text() if rm_log.exists() else ''}")

    def test_log_cmd_creates_evidence_dir_and_quotes_args(self) -> None:
        log_cmd_block = _extract_skill_sh_blocks("Evidence")[0]
        shells = ["bash"]
        if shutil.which("zsh"):
            shells.append("zsh")

        for shell in shells:
            ev_dir = self.tmpdir / f"nonexistent-{shell}" / "manual-ev"
            script = (
                f"{log_cmd_block}\n"
                'log_cmd contact-add printf "%s\\n" "Ada Lovelace" "--email" "ada@example.com"\n'
            )
            env = os.environ.copy()
            env["EVIDENCE_DIR"] = str(ev_dir)
            proc = subprocess.run([shell, "-c", script], env=env, capture_output=True, text=True, timeout=15)
            self.assertEqual(proc.returncode, 0, f"{shell} log_cmd failed: {proc.stderr}")
            transcript = (ev_dir / "transcript.log").read_text(encoding="utf-8")
            cmd_line = next(line for line in transcript.splitlines() if line.startswith("$ "))
            parsed = shlex.split(cmd_line[2:])
            self.assertEqual(parsed, ["printf", "%s\\n", "Ada Lovelace", "--email", "ada@example.com"])


if __name__ == "__main__":
    unittest.main()
