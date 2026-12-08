from __future__ import annotations

import ast
import importlib.machinery
import importlib.util
from pathlib import Path
import re
import sys
import tempfile
from types import ModuleType
from typing import Any, Dict, Iterator, List, Optional, Sequence, Set, Tuple
import unittest
from urllib.parse import unquote


REPO_ROOT = Path(__file__).resolve().parent.parent
README_PATH = REPO_ROOT / "README.md"
CRM_PATH = REPO_ROOT / "crm"
VERIFY_LOOP_PATH = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "verify-loop.sh"

# Matches inline markdown links [label](target) while skipping images ![alt](src).
# Label allows empty text so code-span labels like [`SKILL.md`](path) stay matched
# after stripping inline code spans.
LINK_RE = re.compile(r"(?<!!)\[[^\]]*\]\(([^)]+)\)")
REF_DEF_RE = re.compile(r"^\s*\[([^\]]+)\]:\s*(.+?)\s*$")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
HARDCODED_COUNT_RE = re.compile(
    r"\b(?:"
    r"\d+(?:/\d+)?\s+(?:[\w-]+\s+){0,3}mutants"
    r"|\d+/\d+\s+(?:score|caught)"
    r"|\d+(?:/\d+)?\s+(?:loop\s+steps|tests)"
    r")\b",
    re.IGNORECASE,
)


def _load_crm_module(crm_path: Optional[Path] = None) -> ModuleType:
    path = CRM_PATH if crm_path is None else crm_path
    mod_name = "agent_crm_cli_docs_check"
    loader = importlib.machinery.SourceFileLoader(mod_name, str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    if spec is None:
        raise RuntimeError(f"Could not create module spec for {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    try:
        loader.exec_module(mod)
    except Exception:
        sys.modules.pop(mod_name, None)
        raise
    return mod


def _iter_non_fenced_lines(text: str) -> Iterator[Tuple[int, str]]:
    in_fence = False
    fence_char = ""
    fence_len = 0

    for lineno, line in enumerate(text.splitlines(), start=1):
        fence_match = FENCE_RE.match(line)
        if fence_match:
            marker = fence_match.group(1)
            if not in_fence:
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len:
                in_fence = False
            continue
        if in_fence:
            continue
        yield lineno, line


def _github_slug(heading_text: str) -> str:
    """Compute a GitHub-style heading anchor slug.

    Lowercase, drop punctuation except hyphens (and word chars / spaces),
    convert spaces to hyphens.
    """
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", heading_text)
    text = text.replace("`", "")
    text = text.strip().lower()
    text = re.sub(r"[^\w\s-]", "", text)
    text = text.replace(" ", "-")
    return text


def _extract_heading_slugs(md_path: Path) -> Set[str]:
    slugs: Set[str] = set()
    counts: Dict[str, int] = {}

    for _lineno, line in _iter_non_fenced_lines(md_path.read_text(encoding="utf-8")):
        m = HEADING_RE.match(line)
        if not m:
            continue
        base = _github_slug(m.group(2))
        seen = counts.get(base, 0)
        counts[base] = seen + 1
        slug = base if seen == 0 else f"{base}-{seen}"
        slugs.add(slug)
    return slugs


def _strip_code_spans(line: str) -> str:
    return re.sub(r"(`+).*?\1", "", line)


def _parse_link_target(raw: str) -> str:
    stripped = raw.strip()
    if not stripped:
        return ""
    if stripped.startswith("<") and ">" in stripped:
        return stripped[1 : stripped.index(">")]
    return stripped.split()[0]


def _iter_markdown_links_from_text(text: str) -> List[Tuple[int, str]]:
    links: List[Tuple[int, str]] = []

    for lineno, line in _iter_non_fenced_lines(text):
        ref_match = REF_DEF_RE.match(line)
        if ref_match:
            target = _parse_link_target(ref_match.group(2))
            if target:
                links.append((lineno, target))
            continue
        cleaned = _strip_code_spans(line)
        for m in LINK_RE.finditer(cleaned):
            target = _parse_link_target(m.group(1))
            if target:
                links.append((lineno, target))
    return links


def _iter_markdown_links(md_path: Path) -> List[Tuple[int, str]]:
    return _iter_markdown_links_from_text(md_path.read_text(encoding="utf-8"))


def _find_broken_links_in_text(
    md_path: Path,
    text: str,
    repo_root: Path = REPO_ROOT,
    heading_cache: Optional[Dict[Path, Set[str]]] = None,
) -> List[str]:
    cache = {} if heading_cache is None else heading_cache
    failures: List[str] = []
    rel_src = md_path.relative_to(repo_root) if repo_root in md_path.parents or md_path == repo_root else md_path

    for lineno, target in _iter_markdown_links_from_text(text):
        if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target):
            continue
        path_part, _, anchor = target.partition("#")
        path_part = unquote(path_part)
        anchor = unquote(anchor)

        if path_part:
            dest = (md_path.parent / path_part).resolve()
        else:
            dest = md_path.resolve()

        if not dest.exists():
            failures.append(
                f"{rel_src}:{lineno}: broken link '{target}' (target file does not exist: {dest}). "
                f"Fix or remove the link in {rel_src}."
            )
            continue

        if anchor:
            if not dest.is_file():
                failures.append(
                    f"{rel_src}:{lineno}: link '{target}' has anchor '#{anchor}' pointing to a non-file target ({dest}). "
                    f"Point the link at a markdown file with a matching heading."
                )
                continue
            if dest not in cache:
                cache[dest] = _extract_heading_slugs(dest)
            if anchor not in cache[dest]:
                rel_dest = dest.relative_to(repo_root) if repo_root in dest.parents or dest == repo_root else dest
                failures.append(
                    f"{rel_src}:{lineno}: broken anchor '#{anchor}' in link '{target}' "
                    f"(no matching heading in {rel_dest}). Update the anchor or add the heading."
                )
    return failures


def _find_hardcoded_counts(text: str, rel_path: str) -> List[str]:
    violations: List[str] = []
    for lineno, line in _iter_non_fenced_lines(text):
        for m in HARDCODED_COUNT_RE.finditer(line):
            violations.append(
                f"{rel_path}:{lineno}: hard-coded count '{m.group(0)}' in line: {line.strip()!r}. "
                f"Remove numeric mutant/step/test counts from {rel_path}."
            )
    return violations


def _collect_doc_files(include_all_agents: bool = False) -> List[Path]:
    files: List[Path] = []
    if README_PATH.is_file():
        files.append(README_PATH)
    docs_dir = REPO_ROOT / "docs"
    if docs_dir.is_dir():
        files.extend(sorted(docs_dir.rglob("*.md")))
    agents_root = REPO_ROOT / ".agents" if include_all_agents else REPO_ROOT / ".agents" / "skills"
    if agents_root.is_dir():
        files.extend(sorted(agents_root.rglob("*.md")))
    return files


def _extract_command_reference_rows(readme_text: str) -> List[Tuple[str, str, str]]:
    match = re.search(r"^## Command reference\s*$", readme_text, re.MULTILINE)
    if not match:
        return []
    rest = readme_text[match.end() :]
    next_h2 = re.search(r"^## ", rest, re.MULTILINE)
    section = rest[: next_h2.start()] if next_h2 else rest
    rows: List[Tuple[str, str, str]] = []
    for line in section.splitlines():
        stripped = line.strip()
        if not (stripped.startswith("|") and stripped.endswith("|")):
            continue
        cells = [c.strip() for c in re.split(r"(?<!\\)\|", stripped[1:-1])]
        if len(cells) < 3:
            continue
        cmd_match = re.match(r"^`([^`]+)`$", cells[0])
        if cmd_match:
            rows.append((cmd_match.group(1).strip(), cells[1], cells[2]))
    return rows


def _command_tokens_from_cell(cmd_cell: str) -> Tuple[str, ...]:
    tokens = cmd_cell.split()
    while tokens and tokens[-1].startswith("<") and tokens[-1].endswith(">"):
        tokens.pop()
    return tuple(tokens)


def _extract_exit_code_groups(readme_text: str) -> Dict[int, Set[str]]:
    match = re.search(r"^### JSON envelope and exit codes\s*$", readme_text, re.MULTILINE)
    if not match:
        return {}
    rest = readme_text[match.end() :]
    next_heading = re.search(r"^#{2,3} ", rest, re.MULTILINE)
    section = rest[: next_heading.start()] if next_heading else rest
    groups: Dict[int, Set[str]] = {}
    for line in section.splitlines():
        m = re.match(r"^\s*-\s+Exit\s+code\s+`(\d+)`(.*)$", line)
        if not m:
            continue
        exit_num = int(m.group(1))
        tokens = set(re.findall(r"`([^`]+)`", m.group(2)))
        groups.setdefault(exit_num, set()).update(tokens)
    return groups


def _check_readme_contract(
    readme_text: str,
    commands: Dict[Tuple[str, ...], Any],
    error_exit_codes: Dict[str, int],
) -> List[str]:
    problems: List[str] = []
    rows = _extract_command_reference_rows(readme_text)
    if not rows:
        return [
            "Could not find any command rows under '## Command reference' in README.md. "
            "Ensure README.md has a '## Command reference' table with backticked command cells."
        ]

    rows_by_cmd: Dict[Tuple[str, ...], Tuple[str, str, str]] = {}
    duplicate_rows: List[str] = []
    extra_commands: List[str] = []

    for row in rows:
        cmd_tokens = _command_tokens_from_cell(row[0])
        if cmd_tokens in rows_by_cmd:
            duplicate_rows.append(" ".join(cmd_tokens))
        else:
            rows_by_cmd[cmd_tokens] = row
        if cmd_tokens not in commands:
            extra_commands.append(row[0])

    missing_commands = [
        " ".join(cmd_tokens)
        for cmd_tokens in commands
        if cmd_tokens not in rows_by_cmd
    ]

    missing_flags: List[str] = []
    for cmd_tokens, spec in commands.items():
        row = rows_by_cmd.get(cmd_tokens)
        if row is None:
            continue
        args_cell = row[1]
        for flag_name in spec.flags:
            if not re.search(rf"(?<![\w-]){re.escape(flag_name)}(?![\w-])", args_cell):
                missing_flags.append(f"{' '.join(cmd_tokens)} {flag_name}")

    if missing_commands:
        problems.append(
            "Commands in crm.COMMANDS missing from README.md '## Command reference' table: "
            + ", ".join(missing_commands)
            + ". Add a row for each command to the Command reference table in README.md."
        )
    if extra_commands:
        problems.append(
            "README.md '## Command reference' rows not present in crm.COMMANDS: "
            + ", ".join(extra_commands)
            + ". Remove stale rows or add matching COMMANDS entries."
        )
    if duplicate_rows:
        problems.append(
            "Duplicate command rows in README.md '## Command reference' table: "
            + ", ".join(duplicate_rows)
        )
    if missing_flags:
        problems.append(
            "Flags in crm.COMMANDS missing from their README.md Command reference row: "
            + ", ".join(missing_flags)
            + ". Document every flag in its command's Arguments and defaults cell."
        )

    exit_groups = _extract_exit_code_groups(readme_text)
    expected_exit_nums = set(error_exit_codes.values())
    if set(exit_groups.keys()) != expected_exit_nums:
        problems.append(
            f"README.md exit-code bullets ({sorted(exit_groups.keys())}) do not match "
            f"crm.ERROR_EXIT_CODES exit values ({sorted(expected_exit_nums)})."
        )
    else:
        missing_in_group: List[str] = []
        wrong_group: List[str] = []
        for code, expected_exit in error_exit_codes.items():
            if code not in exit_groups.get(expected_exit, set()):
                missing_in_group.append(f"{code} (expected exit {expected_exit})")
            for other_exit, tokens in exit_groups.items():
                if other_exit != expected_exit and code in tokens:
                    wrong_group.append(f"{code} listed under exit {other_exit} (crm uses {expected_exit})")
        if missing_in_group:
            problems.append(
                "Error codes missing from their README.md exit-code bullet: "
                + ", ".join(missing_in_group)
            )
        if wrong_group:
            problems.append(
                "Error codes listed under the wrong README.md exit-code bullet: "
                + ", ".join(wrong_group)
            )

    return problems


def _const_truthiness(expr: ast.expr) -> Optional[bool]:
    if isinstance(expr, ast.Constant):
        return bool(expr.value)
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
        inner = _const_truthiness(expr.operand)
        return (not inner) if inner is not None else None
    if isinstance(expr, ast.BoolOp):
        if isinstance(expr.op, ast.And):
            saw_unknown = False
            for val in expr.values:
                t = _const_truthiness(val)
                if t is False:
                    return False
                if t is None:
                    saw_unknown = True
            return None if saw_unknown else True
        if isinstance(expr.op, ast.Or):
            saw_unknown = False
            for val in expr.values:
                t = _const_truthiness(val)
                if t is True:
                    return True
                if t is None:
                    saw_unknown = True
            return None if saw_unknown else False
    return None


def _iter_live_nodes(node: ast.AST) -> Iterator[ast.AST]:
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return
    yield node
    if isinstance(node, ast.If):
        yield from _iter_live_nodes(node.test)
        truth = _const_truthiness(node.test)
        if truth is False:
            for stmt in node.orelse:
                yield from _iter_live_nodes(stmt)
        elif truth is True:
            for stmt in node.body:
                yield from _iter_live_nodes(stmt)
        else:
            for stmt in node.body:
                yield from _iter_live_nodes(stmt)
            for stmt in node.orelse:
                yield from _iter_live_nodes(stmt)
        return
    if isinstance(node, ast.While):
        yield from _iter_live_nodes(node.test)
        truth = _const_truthiness(node.test)
        if truth is False:
            for stmt in node.orelse:
                yield from _iter_live_nodes(stmt)
        else:
            for stmt in node.body:
                yield from _iter_live_nodes(stmt)
            for stmt in node.orelse:
                yield from _iter_live_nodes(stmt)
        return
    if isinstance(node, ast.IfExp):
        yield from _iter_live_nodes(node.test)
        truth = _const_truthiness(node.test)
        if truth is False:
            yield from _iter_live_nodes(node.orelse)
        elif truth is True:
            yield from _iter_live_nodes(node.body)
        else:
            yield from _iter_live_nodes(node.body)
            yield from _iter_live_nodes(node.orelse)
        return
    if isinstance(node, ast.Try):
        for stmt in node.body:
            yield from _iter_live_nodes(stmt)
        for stmt in node.orelse:
            yield from _iter_live_nodes(stmt)
        for stmt in node.finalbody:
            yield from _iter_live_nodes(stmt)
        return
    for child in ast.iter_child_nodes(node):
        yield from _iter_live_nodes(child)


def _assigns_name(stmt: ast.stmt, target_name: str) -> bool:
    if isinstance(stmt, ast.Assign):
        targets: Sequence[ast.AST] = stmt.targets
    elif isinstance(stmt, ast.AnnAssign):
        targets = (stmt.target,)
    else:
        return False
    for target in targets:
        for node in ast.walk(target):
            if isinstance(node, ast.Name) and node.id == target_name:
                return True
    return False


def _extract_verify_loop_invoked_args_from_source(source: str, filename: str = "<verify-loop>") -> List[Tuple[str, ...]]:
    tree = ast.parse(source, filename=filename)

    # Locate the main top-level try block that runs the verification step flows.
    main_try: Optional[ast.Try] = None
    for stmt in tree.body:
        if isinstance(stmt, ast.Try):
            if any(
                isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "record_step"
                for s in stmt.body
                for n in _iter_live_nodes(s)
            ):
                main_try = stmt
                break
    if main_try is None:
        return []

    # Segment main_try.body into step flows delimited by `current_step` assignments.
    segments: List[List[ast.stmt]] = []
    current_segment: Optional[List[ast.stmt]] = None
    for stmt in main_try.body:
        if _assigns_name(stmt, "current_step"):
            if current_segment is not None:
                segments.append(current_segment)
            current_segment = [stmt]
        elif current_segment is not None:
            current_segment.append(stmt)
    if current_segment is not None:
        segments.append(current_segment)

    invocations: List[Tuple[str, ...]] = []
    for seg in segments:
        live_nodes = [n for s in seg for n in _iter_live_nodes(s)]
        has_live_record_step = any(
            isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "record_step"
            for n in live_nodes
        )
        if not has_live_record_step:
            continue
        for node in live_nodes:
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "run_crm":
                argv_node = None
                if len(node.args) >= 3:
                    argv_node = node.args[2]
                else:
                    for kw in node.keywords:
                        if kw.arg == "argv":
                            argv_node = kw.value
                            break
                if isinstance(argv_node, (ast.List, ast.Tuple)):
                    tokens: List[str] = []
                    for elt in argv_node.elts:
                        if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                            tokens.append(elt.value)
                        else:
                            break
                    if tokens:
                        invocations.append(tuple(tokens))
    return invocations


def _extract_verify_loop_invoked_args(script_path: Path) -> List[Tuple[str, ...]]:
    text = script_path.read_text(encoding="utf-8")
    m = re.search(r"<<'PY'\s*&\n(.*?)\nPY\n", text, re.DOTALL)
    if not m:
        raise AssertionError(
            f"Could not find embedded Python heredoc (<<'PY') in {script_path}; "
            "update _extract_verify_loop_invoked_args in tests/test_docs.py if the script structure changed."
        )
    return _extract_verify_loop_invoked_args_from_source(m.group(1), filename=str(script_path))


class DocsContractTest(unittest.TestCase):
    def test_relative_markdown_links_and_anchors_resolve(self) -> None:
        md_files = _collect_doc_files(include_all_agents=False)
        self.assertTrue(md_files, "Expected at least README.md to check for broken markdown links.")
        heading_cache: Dict[Path, Set[str]] = {}
        failures: List[str] = []

        for md_file in md_files:
            failures.extend(
                _find_broken_links_in_text(
                    md_file,
                    md_file.read_text(encoding="utf-8"),
                    repo_root=REPO_ROOT,
                    heading_cache=heading_cache,
                )
            )

        if failures:
            self.fail("Broken markdown links found:\n- " + "\n- ".join(failures))

    def test_link_checker_handles_code_labels_and_reference_links(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-docs-links.") as tmp:
            root = Path(tmp)
            target = root / "SKILL.md"
            target.write_text("# Verify agent-crm\n\n## Limits\n\nBody.\n", encoding="utf-8")
            doc = root / "README.md"

            good_text = (
                "See [`SKILL.md`](SKILL.md#limits) and [`SKILL.md`][skill-ref].\n"
                "Ignore inline code `[fake](missing.md)` and ``[`fake2`](missing2.md)``.\n"
                "```md\n"
                "[`fenced`](missing3.md#bad)\n"
                "[fenced-ref]: missing4.md\n"
                "```\n\n"
                "[skill-ref]: SKILL.md#limits\n"
            )
            self.assertEqual(
                _find_broken_links_in_text(doc, good_text, repo_root=root),
                [],
                "Good code-label and reference-style links should pass",
            )

            bad_path_text = "See [`SKILL.md`](does-not-exist.md) for details.\n"
            bad_path_failures = _find_broken_links_in_text(doc, bad_path_text, repo_root=root)
            self.assertEqual(len(bad_path_failures), 1, f"Expected 1 failure, got {bad_path_failures}")
            self.assertIn("does-not-exist.md", bad_path_failures[0])

            bad_anchor_text = "See [`SKILL.md`](SKILL.md#does-not-guarantee) for details.\n"
            bad_anchor_failures = _find_broken_links_in_text(doc, bad_anchor_text, repo_root=root)
            self.assertEqual(len(bad_anchor_failures), 1, f"Expected 1 failure, got {bad_anchor_failures}")
            self.assertIn("#does-not-guarantee", bad_anchor_failures[0])

            bad_ref_text = (
                "See [x][bad-path] and [`y`][bad-anchor].\n\n"
                "[bad-path]: missing-ref.md\n"
                "[bad-anchor]: SKILL.md#wrong-anchor\n"
            )
            bad_ref_failures = _find_broken_links_in_text(doc, bad_ref_text, repo_root=root)
            self.assertEqual(len(bad_ref_failures), 2, f"Expected 2 failures, got {bad_ref_failures}")
            self.assertTrue(any("missing-ref.md" in f for f in bad_ref_failures))
            self.assertTrue(any("#wrong-anchor" in f for f in bad_ref_failures))

    def test_readme_documents_all_commands_and_error_codes(self) -> None:
        crm = _load_crm_module()
        readme_text = README_PATH.read_text(encoding="utf-8")
        problems = _check_readme_contract(readme_text, crm.COMMANDS, crm.ERROR_EXIT_CODES)
        if problems:
            self.fail("\n".join(problems))

    def test_verify_loop_drives_every_command(self) -> None:
        crm = _load_crm_module()
        invocations = _extract_verify_loop_invoked_args(VERIFY_LOOP_PATH)
        self.assertTrue(
            invocations,
            f"No run_crm(...) command invocations found in {VERIFY_LOOP_PATH}. "
            "Check that verify-loop.sh invokes commands via run_crm.",
        )

        missing: List[str] = []
        for cmd_tokens in crm.COMMANDS:
            n = len(cmd_tokens)
            driven = any(len(inv) >= n and inv[:n] == cmd_tokens for inv in invocations)
            if not driven:
                missing.append(" ".join(cmd_tokens))

        if missing:
            display_path = (
                VERIFY_LOOP_PATH.relative_to(REPO_ROOT)
                if REPO_ROOT in VERIFY_LOOP_PATH.parents or VERIFY_LOOP_PATH == REPO_ROOT
                else VERIFY_LOOP_PATH
            )
            self.fail(
                "Commands in crm.COMMANDS not driven via run_crm(...) in "
                f"{display_path}: {', '.join(missing)}. "
                "Add verification step(s) invoking each command in verify-loop.sh."
            )

    def test_verify_loop_extractor_handles_argv_keyword_and_ignores_dead_branches(self) -> None:
        sample = (
            "run_crm('outside', 'f', ['outside'])\n"
            "try:\n"
            "    def unused():\n"
            "        run_crm('unused', 'f', ['unused'])\n"
            "    current_step, current_feature, current_entry = 's1', 'f1', './crm init'\n"
            "    run_crm(current_step, current_feature, argv=['init'])\n"
            "    if False:\n"
            "        run_crm('dead1', 'f1', ['backup'])\n"
            "    if 0:\n"
            "        run_crm('dead2', 'f1', ['status'])\n"
            "    if True:\n"
            "        run_crm(current_step, current_feature, ['audit'])\n"
            "    else:\n"
            "        run_crm('dead3', 'f1', ['reset'])\n"
            "    record_step(current_step, current_feature, current_entry, True, 'ok')\n"
            "    current_step, current_feature, current_entry = 'unrecorded', 'f2', './crm backup'\n"
            "    run_crm(current_step, current_feature, ['verify-audit'])\n"
            "except Exception:\n"
            "    run_crm('err', 'f', ['contact', 'list'])\n"
        )
        invocations = _extract_verify_loop_invoked_args_from_source(sample)
        self.assertEqual(invocations, [("init",), ("audit",)])

    def test_no_hardcoded_counts_in_agent_markdown(self) -> None:
        md_files = _collect_doc_files(include_all_agents=True)
        violations: List[str] = []

        for md_file in md_files:
            rel_path = str(md_file.relative_to(REPO_ROOT))
            violations.extend(_find_hardcoded_counts(md_file.read_text(encoding="utf-8"), rel_path))

        if violations:
            self.fail("Hard-coded counts found in agent-facing markdown:\n- " + "\n- ".join(violations))

    def test_hardcoded_count_detector_fixtures(self) -> None:
        positive_cases = [
            "102 targeted mutants",
            "the 12 R3 mutants",
            "102/102 score",
            "102/102 caught",
            "65 loop steps",
            "78 tests",
        ]
        for phrase in positive_cases:
            matches = _find_hardcoded_counts(f"Prose with {phrase} here.\n", "<positive>")
            self.assertTrue(matches, f"Expected hard-coded count detector to catch {phrase!r}")

        negative_cases = [
            "Follow these 6 steps to configure your environment.\n",
            "```sh\nRan 412 tests in 1.234s\n```\n",
            "~~~\n102 targeted mutants\n~~~\n",
        ]
        for text in negative_cases:
            matches = _find_hardcoded_counts(text, "<negative>")
            self.assertEqual(matches, [], f"Did not expect violation for {text!r}, got {matches}")


if __name__ == "__main__":
    unittest.main()
