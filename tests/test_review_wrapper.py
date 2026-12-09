from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
from typing import Dict, List, Optional, Tuple
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
REVIEW_SCRIPT = REPO_ROOT / "scripts" / "review.sh"
AGENTS_MD = REPO_ROOT / "AGENTS.md"

EXPECTED_NEW_MODEL_RULE_LINE = (
    "Model rule (2026-12-09): Claude Code with --model opus on the Mac Mini implements; "
    "Claude Opus reviews once per change via scripts/review.sh; never Fable; no grok CLI."
)
EXPECTED_SUPERSEDED_MARKER_LINE = (
    "Superseded 2026-12-09. Previous rule from 2026-12-08, kept for history:"
)
EXPECTED_OLD_MODEL_RULE_LINE = (
    "Model rule: Neon xHigh via agy implements; Claude Opus reviews once per change "
    "via scripts/review.sh; if agy's Gemini quota runs out, use Claude Opus inside agy "
    "for coding and review; never Fable; no grok CLI."
)
EXPECTED_READONLY_TOOLS = ["Read", "Grep", "Glob"]
EXPECTED_PERMISSION_MODE = "dontAsk"
MODEL_OVERRIDE_ENV_VARS = (
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
)

CLAUDE_CMD_RE = re.compile(
    r"^\s*(?:(?:if|elif|then|else|do|!|exec|env)\s+)*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*claude(?:\s|$)"
)
CLAUDE_MODEL_OPUS_RE = re.compile(r"\bclaude\s+--model\s+opus(?:\s|$)")
MODEL_FLAG_RE = re.compile(
    r"(?<![\w-])--model(?:=|\s+)([^\s\"';&|)]+|\"[^\"]*\"|'[^']*')"
)
BARE_MODEL_FLAG_RE = re.compile(r"(?<![\w-])--model(?![\w-])")
FALLBACK_MODEL_FLAG_RE = re.compile(r"(?<![\w-])--fallback-model(?![\w-])")
TOOLS_FLAG_RE = re.compile(r"(?<![\w-])--tools(?:\s+|=)")
PERMISSION_MODE_DONTASK_RE = re.compile(
    r"(?<![\w-])--permission-mode(?:\s+|=)(?:\"dontAsk\"|'dontAsk'|dontAsk)(?:\s|$)"
)


def _logical_non_comment_lines(script_text: str) -> List[str]:
    """Return non-empty, non-comment logical lines with backslash continuations joined."""
    joined = re.sub(r"\\\r?\n", " ", script_text)
    result: List[str] = []
    for raw_line in joined.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        result.append(raw_line)
    return result


def _extract_claude_invocations(script_text: str) -> List[str]:
    """Return shell command segments that invoke `claude`."""
    invocations: List[str] = []
    for line in _logical_non_comment_lines(script_text):
        for segment in re.split(r"&&|\|\||\$\(|(?<![<>])&(?!>)|[;|()]", line):
            seg = segment.strip()
            if CLAUDE_CMD_RE.match(seg):
                invocations.append(seg)
    return invocations


def _check_wrapper_text(script_text: str) -> List[str]:
    """Statically verify model-enforcement invariants in review.sh text."""
    problems: List[str] = []
    non_comment = _logical_non_comment_lines(script_text)
    invocations = _extract_claude_invocations(script_text)

    if not invocations:
        problems.append("No `claude` invocation line found in wrapper script.")
    elif len(invocations) > 1:
        problems.append(
            f"Expected exactly 1 `claude` invocation (no fallback), found {len(invocations)}: {invocations}"
        )

    for inv in invocations:
        if not CLAUDE_MODEL_OPUS_RE.search(inv):
            problems.append(f"`claude` invocation must contain `claude --model opus`: {inv!r}")
        if not TOOLS_FLAG_RE.search(inv):
            problems.append(f"`claude` invocation must restrict tools with `--tools`: {inv!r}")
        if not PERMISSION_MODE_DONTASK_RE.search(inv):
            problems.append(
                f"`claude` invocation must set `--permission-mode dontAsk`: {inv!r}"
            )
        if "fable" in inv.lower():
            problems.append(f"`fable` must not appear in a `claude` invocation: {inv!r}")

    for line in non_comment:
        if "fable" in line.lower():
            problems.append(f"`fable` must not appear in executable wrapper code: {line.strip()!r}")
        if FALLBACK_MODEL_FLAG_RE.search(line):
            problems.append(f"Fallback model flag is forbidden: {line.strip()!r}")

    bare_model_count = len(BARE_MODEL_FLAG_RE.findall(script_text))
    flag_matches = MODEL_FLAG_RE.findall(script_text)
    if bare_model_count != len(flag_matches):
        problems.append(
            f"Found `--model` without a valid value ({bare_model_count} occurrences, {len(flag_matches)} with values)."
        )
    if not flag_matches:
        problems.append("No `--model opus` flag found anywhere in wrapper script.")
    for raw_val in flag_matches:
        val = raw_val.strip("\"'")
        if val != "opus":
            problems.append(f"Forbidden `--model` value {raw_val!r}; only `opus` is allowed.")

    return problems


def _read_nul_argv(path: Path) -> List[str]:
    raw = path.read_bytes()
    if not raw:
        return []
    parts = raw.split(b"\0")
    if parts and parts[-1] == b"":
        parts = parts[:-1]
    return [part.decode("utf-8") for part in parts]


def _extract_single_flag_values(argv: List[str], flag: str) -> List[str]:
    """Return value token(s) following a single occurrence of `flag` before the next option."""
    eq_prefix = f"{flag}="
    eq_matches = [a for a in argv if a.startswith(eq_prefix)]
    indices = [i for i, a in enumerate(argv) if a == flag]
    if eq_matches and indices:
        raise AssertionError(f"Duplicate `{flag}` flag forms in argv={argv!r}")
    if eq_matches:
        if len(eq_matches) != 1:
            raise AssertionError(f"Expected single `{flag}`, got argv={argv!r}")
        return [eq_matches[0][len(eq_prefix) :]]
    if len(indices) != 1:
        raise AssertionError(
            f"Expected single `{flag}` in argv={argv!r}, found {len(indices)}"
        )
    start = indices[0] + 1
    values: List[str] = []
    for tok in argv[start:]:
        if tok.startswith("-"):
            break
        values.append(tok)
    if not values:
        raise AssertionError(f"Missing value after `{flag}` in argv={argv!r}")
    return values


def _split_tool_names(raw_values: List[str]) -> List[str]:
    tools: List[str] = []
    for raw in raw_values:
        for part in re.split(r"[,\s]+", raw):
            if part:
                tools.append(part)
    return tools


def _setup_temp_repo_and_stub(tmp_path: Path) -> Tuple[Path, Path, Path, Path, Path, Path, Dict[str, str]]:
    """Create an isolated git repo with origin/main + tracked/untracked edits and a stub `claude`."""
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()

    def git(*args: str) -> None:
        subprocess.run(
            ["git", *args],
            cwd=repo_dir,
            check=True,
            capture_output=True,
            text=True,
        )

    git("init")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test User")
    git("config", "commit.gpgsign", "false")
    git("config", "tag.gpgsign", "false")

    (repo_dir / "tracked.txt").write_text("base line\n", encoding="utf-8")
    git("add", "tracked.txt")
    git("commit", "-m", "initial commit")
    git("update-ref", "refs/remotes/origin/main", "HEAD")

    # Add a committed branch change, a working-tree tracked edit, and an untracked file.
    (repo_dir / "branch_commit.txt").write_text("committed on branch\n", encoding="utf-8")
    git("add", "branch_commit.txt")
    git("commit", "-m", "branch commit")
    (repo_dir / "tracked.txt").write_text("base line\ntracked change\n", encoding="utf-8")
    (repo_dir / "new_untracked.txt").write_text("hello untracked\n", encoding="utf-8")

    stub_bin = tmp_path / "bin"
    stub_bin.mkdir()
    stub_claude = stub_bin / "claude"
    args_file = tmp_path / "stub_args.bin"
    call_count_file = tmp_path / "stub_calls.txt"
    diff_capture_file = tmp_path / "captured_diff.txt"
    diff_path_file = tmp_path / "captured_diff_path.txt"

    stub_claude.write_text(
        "#!/bin/sh\n"
        "set -eu\n"
        "if [ -n \"${STUB_CALL_COUNT_FILE:-}\" ]; then\n"
        "    printf '1\\n' >> \"$STUB_CALL_COUNT_FILE\"\n"
        "fi\n"
        "if [ -n \"${STUB_ARGS_FILE:-}\" ]; then\n"
        "    printf '%s\\0' \"$@\" > \"$STUB_ARGS_FILE\"\n"
        "fi\n"
        "if [ -n \"${STUB_DIFF_CAPTURE_FILE:-}\" ]; then\n"
        "    for arg in \"$@\"; do\n"
        "        for p in $(printf '%s\\n' \"$arg\" | grep -Eo '/tmp/[A-Za-z0-9._-]+' || true); do\n"
        "            if [ -f \"$p\" ]; then\n"
        "                cp \"$p\" \"$STUB_DIFF_CAPTURE_FILE\"\n"
        "                printf '%s' \"$p\" > \"$STUB_DIFF_PATH_FILE\"\n"
        "                break 2\n"
        "            fi\n"
        "        done\n"
        "    done\n"
        "fi\n"
        "printf '%s\\n' \"${STUB_STDOUT:-stub review output}\"\n"
        "exit \"${STUB_EXIT_CODE:-0}\"\n",
        encoding="utf-8",
    )
    stub_claude.chmod(0o755)

    env = os.environ.copy()
    env["PATH"] = f"{stub_bin}{os.pathsep}{env.get('PATH', '')}"
    env["STUB_ARGS_FILE"] = str(args_file)
    env["STUB_CALL_COUNT_FILE"] = str(call_count_file)
    env["STUB_DIFF_CAPTURE_FILE"] = str(diff_capture_file)
    env["STUB_DIFF_PATH_FILE"] = str(diff_path_file)
    for var in ("CLAUDE_MODEL", *MODEL_OVERRIDE_ENV_VARS):
        env.pop(var, None)

    resolved_claude = shutil.which("claude", path=env["PATH"])
    if not resolved_claude or Path(resolved_claude).resolve() != stub_claude.resolve():
        raise AssertionError(
            f"Stub claude did not shadow PATH: expected {stub_claude}, got {resolved_claude}"
        )

    return repo_dir, stub_claude, args_file, call_count_file, diff_capture_file, diff_path_file, env


class ReviewWrapperTest(unittest.TestCase):
    def _assert_strict_readonly_opus_argv(self, argv: List[str]) -> None:
        model_indices = [i for i, a in enumerate(argv) if a == "--model"]
        self.assertEqual(model_indices, [0], f"Expected single leading `--model`, got argv={argv!r}")
        self.assertGreater(len(argv), 1)
        self.assertEqual(argv[1], "opus", f"Expected `--model opus`, got argv={argv!r}")
        self.assertFalse(
            any(a.startswith("--model=") for a in argv),
            f"Unexpected `--model=...` argument in argv={argv!r}",
        )
        self.assertFalse(
            any("fable" in a.lower() for a in argv),
            f"`fable` must not appear in claude argv: {argv!r}",
        )

        tools_values = _extract_single_flag_values(argv, "--tools")
        self.assertEqual(
            len(tools_values),
            1,
            f"Expected single value for `--tools`, got {tools_values!r} in argv={argv!r}",
        )
        tools_list = _split_tool_names(tools_values)
        self.assertEqual(
            sorted(tools_list),
            sorted(EXPECTED_READONLY_TOOLS),
            f"`--tools` must allow only {EXPECTED_READONLY_TOOLS}, got {tools_list!r} (argv={argv!r})",
        )
        self.assertEqual(
            len(tools_list),
            len(EXPECTED_READONLY_TOOLS),
            f"Duplicate tool names in `--tools`: {tools_list!r}",
        )

        allowed_values = _extract_single_flag_values(argv, "--allowedTools")
        self.assertEqual(
            len(allowed_values),
            1,
            f"Expected single value for `--allowedTools`, got {allowed_values!r} in argv={argv!r}",
        )
        allowed_list = _split_tool_names(allowed_values)
        self.assertEqual(
            sorted(allowed_list),
            sorted(EXPECTED_READONLY_TOOLS),
            f"`--allowedTools` must allow only {EXPECTED_READONLY_TOOLS}, got {allowed_list!r}",
        )
        for forbidden in ("Bash", "Edit", "Write", "Agent", "Workflow"):
            self.assertFalse(
                any(forbidden.lower() in item.lower() for item in tools_list + allowed_list),
                f"Forbidden tool {forbidden!r} appeared in tools={tools_list!r} / allowedTools={allowed_list!r}",
            )

        perm_values = _extract_single_flag_values(argv, "--permission-mode")
        self.assertEqual(
            perm_values,
            [EXPECTED_PERMISSION_MODE],
            f"Expected `--permission-mode {EXPECTED_PERMISSION_MODE}`, got {perm_values!r} in argv={argv!r}",
        )

    def test_review_script_exists_and_is_executable(self) -> None:
        self.assertTrue(REVIEW_SCRIPT.is_file(), f"Missing review wrapper: {REVIEW_SCRIPT}")
        mode = REVIEW_SCRIPT.stat().st_mode
        self.assertTrue(mode & stat.S_IXUSR, f"Review wrapper is not user-executable: {oct(mode)}")
        self.assertTrue(os.access(REVIEW_SCRIPT, os.X_OK), f"Review wrapper is not executable: {REVIEW_SCRIPT}")

    def test_review_script_static_model_enforcement(self) -> None:
        script_text = REVIEW_SCRIPT.read_text(encoding="utf-8")
        problems = _check_wrapper_text(script_text)
        if problems:
            self.fail("Review wrapper static checks failed:\n- " + "\n- ".join(problems))

    def test_static_checker_rejects_missing_or_wrong_model_and_fable(self) -> None:
        good = REVIEW_SCRIPT.read_text(encoding="utf-8")
        self.assertEqual(_check_wrapper_text(good), [])

        missing_model = good.replace("claude --model opus ", "claude ", 1)
        self.assertNotEqual(missing_model, good)
        self.assertTrue(_check_wrapper_text(missing_model))

        sonnet_model = good.replace("--model opus", "--model sonnet")
        self.assertTrue(_check_wrapper_text(sonnet_model))

        fable_model = good.replace("--model opus", "--model fable")
        self.assertTrue(_check_wrapper_text(fable_model))

        fable_in_invocation = good.replace(
            'claude --model opus -p "$REVIEW_PROMPT"',
            'claude --model opus -p "fable $REVIEW_PROMPT"',
            1,
        )
        self.assertNotEqual(fable_in_invocation, good)
        self.assertTrue(
            any("fable" in p.lower() for p in _check_wrapper_text(fable_in_invocation))
        )

        missing_tools = good.replace(' --tools "$READONLY_TOOLS"', "", 1)
        self.assertNotEqual(missing_tools, good)
        self.assertTrue(
            any("--tools" in p for p in _check_wrapper_text(missing_tools))
        )

        missing_perm_mode = good.replace(" --permission-mode dontAsk", "", 1)
        self.assertNotEqual(missing_perm_mode, good)
        self.assertTrue(
            any("--permission-mode" in p for p in _check_wrapper_text(missing_perm_mode))
        )

        fallback_invocation = good + '\nclaude --model sonnet -p "fallback"\n'
        self.assertTrue(_check_wrapper_text(fallback_invocation))

    def test_stub_claude_receives_model_opus_readonly_tools_and_permission_mode_when_env_unset(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="test-review-wrapper.") as tmp:
            tmp_path = Path(tmp)
            (
                repo_dir,
                _stub_claude,
                args_file,
                call_count_file,
                diff_capture_file,
                diff_path_file,
                env,
            ) = _setup_temp_repo_and_stub(tmp_path)

            status_before = subprocess.run(
                ["git", "status", "--porcelain"],
                cwd=repo_dir,
                check=True,
                capture_output=True,
                text=True,
            ).stdout

            output_file = tmp_path / "out" / "review.txt"
            proc = subprocess.run(
                [str(REVIEW_SCRIPT), str(output_file)],
                cwd=repo_dir,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(
                proc.returncode,
                0,
                f"review.sh failed (rc={proc.returncode})\nstdout: {proc.stdout}\nstderr: {proc.stderr}",
            )

            self.assertTrue(args_file.is_file(), "Stub claude was not invoked.")
            calls = call_count_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(calls), 1, f"Expected stub claude to be called once, got {len(calls)}")

            argv = _read_nul_argv(args_file)
            self._assert_strict_readonly_opus_argv(argv)

            self.assertIn("-p", argv)
            prompt_idx = argv.index("-p") + 1
            self.assertLess(prompt_idx, len(argv))
            prompt = argv[prompt_idx]
            for expected_term in ("blocker", "major", "minor", "nit", "file:line", "read-only", "/tmp"):
                self.assertIn(expected_term, prompt, f"Review prompt missing {expected_term!r}")

            output_text = output_file.read_text(encoding="utf-8")
            self.assertIn("stub review output", output_text)
            self.assertTrue(
                output_text.splitlines()[-1] == "CLAUDE_EXIT=0",
                f"Expected trailing CLAUDE_EXIT=0, got:\n{output_text}",
            )

            self.assertTrue(diff_capture_file.is_file(), "Temp diff file was not readable during claude run.")
            captured_diff = diff_capture_file.read_text(encoding="utf-8")
            self.assertIn("branch_commit.txt", captured_diff)
            self.assertIn("+committed on branch", captured_diff)
            self.assertIn("tracked.txt", captured_diff)
            self.assertIn("+tracked change", captured_diff)
            self.assertIn("new_untracked.txt", captured_diff)
            self.assertIn("+hello untracked", captured_diff)

            captured_diff_path = Path(diff_path_file.read_text(encoding="utf-8"))
            self.assertFalse(
                captured_diff_path.exists(),
                f"Temp diff file should be cleaned up on exit: {captured_diff_path}",
            )

            status_after = subprocess.run(
                ["git", "status", "--porcelain"],
                cwd=repo_dir,
                check=True,
                capture_output=True,
                text=True,
            ).stdout
            self.assertEqual(status_before, status_after, "review.sh must not change git state.")

    def test_refuses_non_opus_model_override_env_vars(self) -> None:
        for env_var in MODEL_OVERRIDE_ENV_VARS:
            for bad_model in ("fable", "sonnet", "haiku", "claude-sonnet-4-6"):
                with self.subTest(env_var=env_var, value=bad_model):
                    with tempfile.TemporaryDirectory(prefix="test-review-guard.") as tmp:
                        tmp_path = Path(tmp)
                        (
                            repo_dir,
                            _stub_claude,
                            args_file,
                            call_count_file,
                            _diff_capture_file,
                            _diff_path_file,
                            env,
                        ) = _setup_temp_repo_and_stub(tmp_path)
                        env[env_var] = bad_model
                        output_file = tmp_path / "review.txt"

                        proc = subprocess.run(
                            [str(REVIEW_SCRIPT), str(output_file)],
                            cwd=repo_dir,
                            env=env,
                            capture_output=True,
                            text=True,
                            check=False,
                        )
                        self.assertEqual(
                            proc.returncode,
                            1,
                            f"Expected exit 1 for {env_var}={bad_model!r}, got {proc.returncode}",
                        )
                        self.assertIn(
                            env_var,
                            proc.stderr,
                            f"Expected {env_var} in stderr, got: {proc.stderr!r}",
                        )
                        self.assertFalse(
                            args_file.exists(),
                            f"Stub claude must NOT be called when {env_var}={bad_model!r}",
                        )
                        self.assertFalse(
                            call_count_file.exists(),
                            f"Stub claude call count file must NOT exist for {env_var}={bad_model!r}",
                        )
                        self.assertFalse(
                            output_file.exists(),
                            f"Output file should not be created when {env_var}={bad_model!r} is rejected",
                        )

        # Mixed case: one var is Opus, another is non-Opus -> still refuse without calling stub.
        with self.subTest(case="mixed_opus_and_sonnet"):
            with tempfile.TemporaryDirectory(prefix="test-review-guard-mixed.") as tmp:
                tmp_path = Path(tmp)
                (
                    repo_dir,
                    _stub_claude,
                    args_file,
                    call_count_file,
                    _diff_capture_file,
                    _diff_path_file,
                    env,
                ) = _setup_temp_repo_and_stub(tmp_path)
                env["ANTHROPIC_MODEL"] = "claude-opus-4-6"
                env["CLAUDE_CODE_SUBAGENT_MODEL"] = "sonnet"
                output_file = tmp_path / "review.txt"

                proc = subprocess.run(
                    [str(REVIEW_SCRIPT), str(output_file)],
                    cwd=repo_dir,
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 1)
                self.assertIn("CLAUDE_CODE_SUBAGENT_MODEL", proc.stderr)
                self.assertFalse(args_file.exists())
                self.assertFalse(call_count_file.exists())
                self.assertFalse(output_file.exists())

    def test_allows_opus_model_override_env_vars(self) -> None:
        for env_var in MODEL_OVERRIDE_ENV_VARS:
            for good_model in ("opus", "claude-opus-4-6", "CLAUDE-OPUS-4-5"):
                with self.subTest(env_var=env_var, value=good_model):
                    with tempfile.TemporaryDirectory(prefix="test-review-opus.") as tmp:
                        tmp_path = Path(tmp)
                        (
                            repo_dir,
                            _stub_claude,
                            args_file,
                            call_count_file,
                            _diff_capture_file,
                            _diff_path_file,
                            env,
                        ) = _setup_temp_repo_and_stub(tmp_path)
                        env[env_var] = good_model
                        output_file = tmp_path / "review.txt"

                        proc = subprocess.run(
                            [str(REVIEW_SCRIPT), str(output_file)],
                            cwd=repo_dir,
                            env=env,
                            capture_output=True,
                            text=True,
                            check=False,
                        )
                        self.assertEqual(
                            proc.returncode,
                            0,
                            f"{env_var}={good_model!r} failed: stderr={proc.stderr!r}",
                        )
                        calls = call_count_file.read_text(encoding="utf-8").splitlines()
                        self.assertEqual(len(calls), 1)
                        argv = _read_nul_argv(args_file)
                        self._assert_strict_readonly_opus_argv(argv)

        with self.subTest(case="all_three_opus"):
            with tempfile.TemporaryDirectory(prefix="test-review-opus-all.") as tmp:
                tmp_path = Path(tmp)
                (
                    repo_dir,
                    _stub_claude,
                    args_file,
                    call_count_file,
                    _diff_capture_file,
                    _diff_path_file,
                    env,
                ) = _setup_temp_repo_and_stub(tmp_path)
                env["ANTHROPIC_MODEL"] = "opus"
                env["ANTHROPIC_DEFAULT_OPUS_MODEL"] = "claude-opus-4-6"
                env["CLAUDE_CODE_SUBAGENT_MODEL"] = "Claude-Opus-4-6"
                output_file = tmp_path / "review.txt"

                proc = subprocess.run(
                    [str(REVIEW_SCRIPT), str(output_file)],
                    cwd=repo_dir,
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, f"stderr: {proc.stderr}")
                calls = call_count_file.read_text(encoding="utf-8").splitlines()
                self.assertEqual(len(calls), 1)
                argv = _read_nul_argv(args_file)
                self._assert_strict_readonly_opus_argv(argv)

    def test_propagates_claude_nonzero_exit_without_fallback_and_accepts_base_ref(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-review-exit.") as tmp:
            tmp_path = Path(tmp)
            (
                repo_dir,
                _stub_claude,
                args_file,
                call_count_file,
                _diff_capture_file,
                _diff_path_file,
                env,
            ) = _setup_temp_repo_and_stub(tmp_path)
            env["STUB_EXIT_CODE"] = "7"
            env["STUB_STDOUT"] = "claude failure output"
            output_file = tmp_path / "review.txt"

            proc = subprocess.run(
                [str(REVIEW_SCRIPT), str(output_file), "HEAD"],
                cwd=repo_dir,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 7, f"Expected propagated exit code 7, got {proc.returncode}")
            calls = call_count_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(calls), 1, "Wrapper must not retry or fall back to another model.")
            argv = _read_nul_argv(args_file)
            self.assertEqual(argv[:2], ["--model", "opus"])
            output_text = output_file.read_text(encoding="utf-8")
            self.assertIn("claude failure output", output_text)
            self.assertEqual(output_text.splitlines()[-1], "CLAUDE_EXIT=7")

    def test_agents_md_records_model_rule_and_review_wrapper(self) -> None:
        self.assertTrue(AGENTS_MD.is_file(), f"Missing AGENTS.md at {AGENTS_MD}")
        lines = AGENTS_MD.read_text(encoding="utf-8").splitlines()
        for expected, label in (
            (EXPECTED_NEW_MODEL_RULE_LINE, "new 2026-12-09 model rule line"),
            (EXPECTED_SUPERSEDED_MARKER_LINE, "Superseded 2026-12-09 marker line"),
            (EXPECTED_OLD_MODEL_RULE_LINE, "old 2026-12-08 model rule line"),
        ):
            self.assertEqual(
                lines.count(expected),
                1,
                f"AGENTS.md must contain the exact {label} exactly once: {expected!r}",
            )
        new_idx = lines.index(EXPECTED_NEW_MODEL_RULE_LINE)
        marker_idx = lines.index(EXPECTED_SUPERSEDED_MARKER_LINE)
        old_idx = lines.index(EXPECTED_OLD_MODEL_RULE_LINE)
        self.assertLess(
            new_idx, marker_idx, "New model rule must come before the Superseded marker."
        )
        self.assertLess(
            marker_idx, old_idx, "Superseded marker must come before the old model rule."
        )
        model_rule_lines = [
            line
            for line in lines
            if re.search(r"\bmodel[\s_-]*rules?\b", line, re.IGNORECASE)
        ]
        self.assertEqual(
            model_rule_lines,
            [
                EXPECTED_NEW_MODEL_RULE_LINE,
                EXPECTED_OLD_MODEL_RULE_LINE,
            ],
            f"AGENTS.md must contain no other model-rule line: {model_rule_lines!r}",
        )
        fable_lines = [line for line in lines if "fable" in line.lower()]
        self.assertEqual(
            fable_lines,
            [EXPECTED_NEW_MODEL_RULE_LINE, EXPECTED_OLD_MODEL_RULE_LINE],
            f"AGENTS.md must not mention Fable outside the model rule lines: {fable_lines!r}",
        )
        rule_lines = {
            EXPECTED_NEW_MODEL_RULE_LINE,
            EXPECTED_SUPERSEDED_MARKER_LINE,
            EXPECTED_OLD_MODEL_RULE_LINE,
        }
        self.assertTrue(
            any(
                line not in rule_lines and "scripts/review.sh" in line
                for line in lines
            ),
            "AGENTS.md must point to scripts/review.sh as the review wrapper.",
        )


if __name__ == "__main__":
    unittest.main()
