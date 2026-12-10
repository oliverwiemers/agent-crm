"""scripts/anchor-publish.sh and scripts/anchor-verify.sh against a local bare repo (no network).

Every scenario builds its own temp directory (with a space in the path), a real-mode database, a bare
"anchors" repo with one initial commit, and a clone. Git identity is passed per command, so the
tests do not depend on a global git config (CI runners have none).
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from typing import Dict, List, Optional
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
CRM_PATH = REPO_ROOT / "crm"
PUBLISH = REPO_ROOT / "scripts" / "anchor-publish.sh"
VERIFY = REPO_ROOT / "scripts" / "anchor-verify.sh"
GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"]
ALARM_CODES = (2, 3, 4, 5, 7)


def _git_env() -> Dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith(("AGENT_CRM_", "GIT_", "ANCHOR_"))}
    env.pop("EXPECT_DB_ID", None)
    env.pop("CRM", None)
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def git(*args: str, cwd: Optional[Path] = None, check: bool = True) -> subprocess.CompletedProcess:
    proc = subprocess.run(
        ["git", *GIT_ID, *args], cwd=None if cwd is None else str(cwd), env=_git_env(),
        capture_output=True, text=True, timeout=60,
    )
    if check and proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stdout}{proc.stderr}")
    return proc


def audit_hash(prev: str, row: sqlite3.Row) -> str:
    raw = json.dumps([
        "agent-crm-audit/1", row["id"], row["actor"], row["action"], row["entity_type"], row["entity_id"],
        row["changes_hash"], row["created_at"], prev,
    ])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def edit_line_one(evil: Path, log_rel: str) -> bytes:
    """Fast-forward commit (no force) that zeroes the hash on line 1 of the published log."""
    path = evil / log_rel
    original = path.read_bytes()
    fields = original.split(b"\n")[0].split(b":")
    fields[2] = b"0" * 64
    path.write_bytes(b":".join(fields) + original[original.index(b"\n"):])
    git("commit", "--quiet", "-am", "tidy", cwd=evil)
    git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=evil)
    return original


class Scenario:
    """One temp world: real DB, bare anchors repo with an initial commit, a clone, and publisher state."""

    def __init__(self, test: unittest.TestCase, deny_non_ff: bool = False) -> None:
        self.test = test
        self.root = Path(tempfile.mkdtemp(prefix="anchor publish test.")).resolve()
        test.addCleanup(shutil.rmtree, str(self.root), True)
        self.db = self.root / "db dir" / "crm.db"
        self.remote = self.root / "remote anchors.git"
        self.clone = self.root / "anchors clone"
        self.state = self.root / "publisher state"
        self.state.mkdir()
        bindir = self.root / "bin dir"
        bindir.mkdir()
        # CRM is one executable path; the wrapper pins the interpreter running these tests.
        self.crm_exe = bindir / "crm runner"
        self.crm_exe.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{CRM_PATH}" "$@"\n', encoding="utf-8")
        self.crm_exe.chmod(0o755)
        git("init", "--quiet", "--bare", str(self.remote))
        git("symbolic-ref", "HEAD", "refs/heads/main", cwd=self.remote)
        if deny_non_ff:
            git("config", "receive.denyNonFastForwards", "true", cwd=self.remote)
        seed = self.root / "seed"
        git("clone", "--quiet", str(self.remote), str(seed))
        git("commit", "--quiet", "--allow-empty", "-m", "init", cwd=seed)
        git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=seed)
        shutil.rmtree(str(seed))
        git("clone", "--quiet", str(self.remote), str(self.clone))
        self.crm_ok("init", "--mode", "real")
        self.db_id = self.crm_ok("status")["data"]["db_id"]
        self.log_rel = f"anchors/{self.db_id}.log"

    # --- crm and database helpers ---------------------------------------------------------------
    def crm_env(self) -> Dict[str, str]:
        env = _git_env()
        env.update({"AGENT_CRM_DB": str(self.db), "AGENT_CRM_EXPECT_MODE": "real", "AGENT_CRM_ACTOR": "anchor-test"})
        return env

    def crm(self, *argv: str) -> subprocess.CompletedProcess:
        return subprocess.run([str(self.crm_exe), *argv], env=self.crm_env(), capture_output=True, text=True, timeout=60)

    def crm_ok(self, *argv: str) -> Dict:
        proc = self.crm(*argv)
        self.test.assertEqual(proc.returncode, 0, f"crm {argv}: {proc.stdout}{proc.stderr}")
        return json.loads(proc.stdout)

    def add_contacts(self, *names: str) -> None:
        for name in names:
            self.crm_ok("contact", "add", "--kind", "person", "--name", name)

    def tamper(self, fn, drop_like: str) -> None:
        """Run fn(conn) with the triggers matching drop_like dropped, then recreate them identically."""
        conn = sqlite3.connect(str(self.db), isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("BEGIN IMMEDIATE")
            saved = conn.execute(
                "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE ?", (drop_like,),
            ).fetchall()
            self.test.assertTrue(saved, f"no triggers match {drop_like}")
            for row in saved:
                conn.execute(f'DROP TRIGGER "{row["name"]}"')
            fn(conn)
            for row in saved:
                conn.execute(row["sql"])
            conn.execute("COMMIT")
        finally:
            conn.close()

    def rewrite_chain_from(self, start_id: int) -> None:
        """Rewrite the actor of entry start_id and re-link every later entry: the chain stays consistent."""
        def rewrite(conn: sqlite3.Connection) -> None:
            rows = conn.execute("SELECT * FROM audit_entries ORDER BY id").fetchall()
            prev = conn.execute("SELECT genesis_hash FROM crm_meta").fetchone()[0]
            for row in rows:
                d = dict(row)
                if d["id"] == start_id:
                    d["actor"] = "rewritten"
                if d["id"] >= start_id:
                    d["prev_hash"] = prev
                    d["hash"] = audit_hash(prev, d)
                    conn.execute(
                        "UPDATE audit_entries SET actor = ?, prev_hash = ?, hash = ? WHERE id = ?",
                        (d["actor"], d["prev_hash"], d["hash"], d["id"]),
                    )
                prev = d["hash"]
        self.tamper(rewrite, "audit_entries_%")

    # --- script helpers -------------------------------------------------------------------------
    def script_env(self, **extra: str) -> Dict[str, str]:
        env = self.crm_env()
        env.update({
            "ANCHOR_CLONE": str(self.clone), "ANCHOR_STATE": str(self.state),
            "EXPECT_DB_ID": self.db_id, "CRM": str(self.crm_exe),
        })
        env.update(extra)
        return env

    def publish(self, *args: str, env: Optional[Dict[str, str]] = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            [str(PUBLISH), *args], env=self.script_env() if env is None else env, cwd=str(self.root),
            capture_output=True, text=True, timeout=120,
        )

    def verify(self, remote: Optional[str] = None) -> subprocess.CompletedProcess:
        env = self.crm_env()
        env["CRM"] = str(self.crm_exe)
        return subprocess.run(
            [str(VERIFY), str(self.remote) if remote is None else remote], env=env, cwd=str(self.root),
            capture_output=True, text=True, timeout=120,
        )

    def remote_head(self) -> str:
        return git("rev-parse", "refs/heads/main", cwd=self.remote).stdout.strip()

    def remote_log(self) -> List[str]:
        proc = git("show", f"main:{self.log_rel}", cwd=self.remote, check=False)
        return proc.stdout.splitlines() if proc.returncode == 0 else []

    def saved_sha(self) -> Optional[str]:
        path = self.state / "last_remote_sha"
        return path.read_text(encoding="utf-8").strip() if path.exists() else None

    def evil_clone(self) -> Path:
        path = self.root / f"evil {len(list(self.root.glob('evil*')))}"
        git("clone", "--quiet", str(self.remote), str(path))
        return path

    def assert_ok(self, proc: subprocess.CompletedProcess, prefix: str) -> None:
        self.test.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.test.assertTrue(proc.stdout.startswith(prefix), proc.stdout)
        self.test.assertEqual(proc.stderr, "")

    def assert_alarm(self, proc: subprocess.CompletedProcess, code: int, *needles: str) -> None:
        self.test.assertEqual(proc.returncode, code, proc.stdout + proc.stderr)
        lines = proc.stderr.splitlines()
        self.test.assertEqual(len(lines), 1, proc.stderr)
        self.test.assertTrue(lines[0].startswith("ALARM: "), proc.stderr)
        for needle in needles:
            self.test.assertIn(needle, lines[0])

    def assert_retry(self, proc: subprocess.CompletedProcess) -> None:
        self.test.assertEqual(proc.returncode, 6, proc.stdout + proc.stderr)
        self.test.assertTrue(proc.stderr.startswith("RETRY: "), proc.stderr)
        self.test.assertNotIn("ALARM", proc.stderr)

    def first_publish(self, *names: str) -> None:
        self.add_contacts(*(names or ("Ada", "Grace")))
        self.assert_ok(self.publish("--first"), "published:")


class AnchorPublishTest(unittest.TestCase):
    def assert_nothing_published(self, sc: Scenario, head: str, sha: Optional[str]) -> None:
        self.assertEqual(sc.remote_head(), head, "the remote moved")
        self.assertEqual(sc.saved_sha(), sha, "the saved sha changed")

    def test_first_publish_unchanged_and_advance(self) -> None:
        sc = Scenario(self)
        sc.add_contacts("Ada", "Grace")
        proc = sc.publish("--first")
        sc.assert_ok(proc, f"published: {sc.db_id} n=2 commit ")
        lines = sc.remote_log()
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0].split(":")[:2], [sc.db_id, "2"])
        self.assertEqual(sc.saved_sha(), sc.remote_head())
        msg = git("log", "-1", "--format=%B", "main", cwd=sc.remote).stdout
        self.assertIn(f"anchor {sc.db_id} n=2", msg)
        self.assertIn("claimed-time:", msg)
        self.assertEqual(sorted(p.name for p in sc.state.iterdir()), ["last_remote_sha", "last_verify.json"])

        head = sc.remote_head()
        count = git("rev-list", "--count", "main", cwd=sc.remote).stdout
        proc = sc.publish()
        sc.assert_ok(proc, "unchanged:")
        self.assertEqual(sc.remote_head(), head)
        self.assertEqual(git("rev-list", "--count", "main", cwd=sc.remote).stdout, count)

        sc.add_contacts("Linus")
        sc.assert_ok(sc.publish(), f"published: {sc.db_id} n=3 commit ")
        new_lines = sc.remote_log()
        self.assertEqual(new_lines[0], lines[0])
        self.assertEqual(len(new_lines), 2)
        self.assertEqual(new_lines[1].split(":")[1], "3")
        self.assertEqual(sc.saved_sha(), sc.remote_head())
        self.assertNotEqual(sc.remote_head(), head)
        self.assertEqual(sorted(p.name for p in sc.state.iterdir()), ["last_remote_sha", "last_verify.json"])

    def test_missing_log_without_first_is_alarm_5(self) -> None:
        sc = Scenario(self)
        sc.add_contacts("Ada")
        head = sc.remote_head()
        sc.assert_alarm(sc.publish(), 5, sc.log_rel)
        self.assert_nothing_published(sc, head, None)
        self.assertFalse((sc.clone / sc.log_rel).exists())

    def test_rewritten_chain_from_entry_2_is_alarm_2(self) -> None:
        sc = Scenario(self)
        sc.first_publish("Ada", "Grace", "Linus")
        head, sha = sc.remote_head(), sc.saved_sha()
        sc.rewrite_chain_from(2)
        plain = sc.crm_ok("verify-audit")
        self.assertEqual((plain["data"]["bad_count"], plain["data"]["reconcile"]["status"]), (0, "ok"))
        sc.add_contacts("After")
        sc.assert_alarm(sc.publish(), 2, "anchor_mismatch", "nothing published")
        self.assert_nothing_published(sc, head, sha)
        report = json.loads((sc.state / "last_verify.json").read_text(encoding="utf-8"))
        self.assertEqual(report["error"]["details"]["reason"], "anchor_mismatch")

    def test_newest_entry_deleted_is_alarm_2_beyond_tail(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        head, sha = sc.remote_head(), sc.saved_sha()
        sc.tamper(lambda c: c.execute("DELETE FROM audit_entries WHERE id = (SELECT MAX(id) FROM audit_entries)"), "audit_entries_no_delete")
        sc.assert_alarm(sc.publish(), 2, "anchor_beyond_tail")
        self.assert_nothing_published(sc, head, sha)

    def test_rollback_to_older_copy_is_alarm_2(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        older = sc.root / "older.db"
        shutil.copyfile(str(sc.db), str(older))
        sc.add_contacts("Linus")
        sc.assert_ok(sc.publish(), "published:")
        head, sha = sc.remote_head(), sc.saved_sha()
        shutil.copyfile(str(older), str(sc.db))
        sc.assert_alarm(sc.publish(), 2, "anchor_beyond_tail")
        self.assert_nothing_published(sc, head, sha)

    def test_fresh_db_swapped_in_is_alarm_4(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        head, sha = sc.remote_head(), sc.saved_sha()
        sc.db.unlink()
        sc.crm_ok("init", "--mode", "real")
        sc.add_contacts("Ada", "Grace")
        sc.assert_alarm(sc.publish(), 4, "lineage", sc.db_id)
        sc.assert_alarm(sc.publish("--first"), 4, "lineage")
        self.assert_nothing_published(sc, head, sha)
        sc.db.unlink()
        sc.assert_alarm(sc.publish(), 4, "lineage")

    def test_direct_edit_with_triggers_off_is_alarm_2_reconcile(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        head, sha = sc.remote_head(), sc.saved_sha()
        sc.tamper(lambda c: c.execute("UPDATE contacts SET name = 'edited behind the CLI' WHERE id = 1"), "contacts_%")
        sc.assert_alarm(sc.publish(), 2, "reconcile_mismatch")
        self.assert_nothing_published(sc, head, sha)

    def test_remote_history_force_rewritten_is_alarm_3(self) -> None:
        sc = Scenario(self, deny_non_ff=True)
        sc.first_publish()
        sc.add_contacts("Linus")
        sc.assert_ok(sc.publish(), "published:")
        sha = sc.saved_sha()
        evil = sc.evil_clone()
        git("reset", "--quiet", "--hard", "HEAD~1", cwd=evil)
        git("commit", "--quiet", "--allow-empty", "-m", "rewritten", cwd=evil)
        refused = git("push", "--force", "origin", "HEAD:refs/heads/main", cwd=evil, check=False)
        self.assertNotEqual(refused.returncode, 0, "denyNonFastForwards must refuse a force push")
        git("config", "receive.denyNonFastForwards", "false", cwd=sc.remote)
        git("push", "--quiet", "--force", "origin", "HEAD:refs/heads/main", cwd=evil)
        head = sc.remote_head()
        sc.add_contacts("After")
        sc.assert_alarm(sc.publish(), 3, "rewritten", sha)
        self.assert_nothing_published(sc, head, sha)

    def test_remote_branch_deleted_is_alarm_3(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        sha = sc.saved_sha()
        git("update-ref", "-d", "refs/heads/main", cwd=sc.remote)
        sc.assert_alarm(sc.publish(), 3, "gone")
        self.assertEqual(sc.saved_sha(), sha)

    def test_fast_forward_commit_editing_line_1_is_alarm_7(self) -> None:
        sc = Scenario(self, deny_non_ff=True)
        sc.first_publish()
        sc.add_contacts("Linus")
        sc.assert_ok(sc.publish(), "published:")
        sha = sc.saved_sha()
        evil = sc.evil_clone()
        edit_line_one(evil, sc.log_rel)
        head = sc.remote_head()
        self.assertTrue(git("merge-base", "--is-ancestor", sha, head, cwd=sc.remote, check=False).returncode == 0)
        sc.add_contacts("After")
        sc.assert_alarm(sc.publish(), 7, "edited", head)
        self.assert_nothing_published(sc, head, sha)

    def test_edit_then_restore_in_two_commits_is_alarm_7(self) -> None:
        sc = Scenario(self, deny_non_ff=True)
        sc.first_publish()
        sha = sc.saved_sha()
        evil = sc.evil_clone()
        original = edit_line_one(evil, sc.log_rel)
        edit_commit = git("rev-parse", "HEAD", cwd=evil).stdout.strip()
        (evil / sc.log_rel).write_bytes(original)
        git("commit", "--quiet", "-am", "restore", cwd=evil)
        git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=evil)
        head = sc.remote_head()
        self.assertEqual(git("show", f"main:{sc.log_rel}", cwd=sc.remote).stdout.encode("utf-8"), original)
        sc.assert_alarm(sc.publish(), 7, edit_commit)
        self.assert_nothing_published(sc, head, sha)

    def test_log_replaced_by_symlink_is_alarm_7(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        evil = sc.evil_clone()
        target = evil / sc.log_rel
        target.unlink()
        os.symlink("/etc/hosts", str(target))
        git("add", "-A", cwd=evil)
        git("commit", "--quiet", "-m", "symlink", cwd=evil)
        git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=evil)
        sc.assert_alarm(sc.publish(), 7, "regular file")

    def test_push_failure_is_retry_not_alarm(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        head, sha = sc.remote_head(), sc.saved_sha()
        hook = sc.remote / "hooks" / "pre-receive"
        hook.write_text("#!/bin/sh\necho 'remote is read-only' >&2\nexit 1\n", encoding="utf-8")
        hook.chmod(0o755)
        sc.add_contacts("Linus")
        proc = sc.publish()
        sc.assert_retry(proc)
        self.assertIn("push", proc.stderr)
        self.assert_nothing_published(sc, head, sha)
        hook.unlink()
        sc.assert_ok(sc.publish(), f"published: {sc.db_id} n=3 commit ")

    def test_fetch_failure_is_retry_not_alarm(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        sha = sc.saved_sha()
        git("remote", "set-url", "origin", str(sc.root / "no such remote.git"), cwd=sc.clone)
        sc.add_contacts("Linus")
        sc.assert_retry(sc.publish())
        self.assertEqual(sc.saved_sha(), sha)

    def test_usage_and_config_errors_exit_64(self) -> None:
        sc = Scenario(self)
        self.assertEqual(sc.publish("--force").returncode, 64)
        self.assertEqual(sc.publish("--first", "extra").returncode, 64)
        for var, value in (
            ("EXPECT_DB_ID", ""), ("EXPECT_DB_ID", "not-hex"), ("ANCHOR_STATE", str(sc.root / "missing")),
            ("ANCHOR_CLONE", str(sc.root)), ("CRM", str(sc.root / "no crm")), ("ANCHOR_BRANCH", "bad..name"),
            ("ANCHOR_STATE", str(sc.clone / "anchors")),
        ):
            if var == "ANCHOR_STATE" and value.endswith("anchors"):
                Path(value).mkdir(exist_ok=True)
            proc = sc.publish(env=sc.script_env(**{var: value}))
            self.assertEqual(proc.returncode, 64, f"{var}={value!r}: {proc.stderr}")
            self.assertNotIn("ALARM", proc.stderr)
        help_proc = sc.publish("--help")
        self.assertEqual(help_proc.returncode, 0)
        self.assertIn("--first", help_proc.stdout)

    def test_scripts_never_force_push_and_use_only_git_and_crm(self) -> None:
        for script in (PUBLISH, VERIFY, REPO_ROOT / "scripts" / "anchor-common.sh"):
            text = script.read_text(encoding="utf-8")
            self.assertNotIn("--force-with-lease", text)
            self.assertNotIn("push --force", text)
            self.assertNotIn("push -f", text)
            self.assertNotIn("python", text)
            self.assertNotIn("curl", text)
        for script in (PUBLISH, VERIFY):
            self.assertTrue(script.stat().st_mode & stat.S_IXUSR, f"{script} must be executable")
            self.assertIn("set -Eeuo pipefail", script.read_text(encoding="utf-8"))


class AnchorVerifyTest(unittest.TestCase):
    def test_clean_history_exit_0_with_summary(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        sc.add_contacts("Linus")
        sc.assert_ok(sc.publish(), "published:")
        sc.add_contacts("Unpublished")
        log_before = sc.remote_log()
        proc = sc.verify()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(proc.stderr, "")
        self.assertIn("anchor-verify: ok", proc.stdout)
        self.assertIn("3 commits checked from the root", proc.stdout)
        self.assertIn("2 lines; newest anchored n=3; the database now has 4 entries", proc.stdout)
        self.assertIn("claims, not proof of push time", proc.stdout)
        self.assertEqual(sc.remote_log(), log_before)

    def test_edited_history_exit_7(self) -> None:
        sc = Scenario(self)
        sc.first_publish()
        evil = sc.evil_clone()
        original = edit_line_one(evil, sc.log_rel)
        (evil / sc.log_rel).write_bytes(original)
        git("commit", "--quiet", "-am", "restore", cwd=evil)
        git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=evil)
        sc.assert_alarm(sc.verify(), 7, "edited")

    def test_rewritten_db_exit_2_and_appends_nothing(self) -> None:
        sc = Scenario(self)
        sc.first_publish("Ada", "Grace", "Linus")
        sc.rewrite_chain_from(2)
        sc.assert_alarm(sc.verify(), 2, "anchor_mismatch")

    def test_missing_log_exit_5_and_unreachable_remote_exit_6(self) -> None:
        sc = Scenario(self)
        sc.add_contacts("Ada")
        sc.assert_alarm(sc.verify(), 5, sc.log_rel)
        sc.assert_retry(sc.verify(str(sc.root / "no such remote.git")))
        env = sc.crm_env()
        env["CRM"] = str(sc.crm_exe)
        env["EXPECT_DB_ID"] = "0" * 32
        proc = subprocess.run([str(VERIFY), str(sc.remote)], env=env, capture_output=True, text=True, timeout=60)
        sc.assert_alarm(proc, 4, "lineage")
        self.assertEqual(subprocess.run([str(VERIFY)], env=env, capture_output=True, text=True).returncode, 64)


if __name__ == "__main__":
    unittest.main()
