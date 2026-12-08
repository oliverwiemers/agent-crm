from __future__ import annotations

import ast
import importlib.machinery
import importlib.util
from pathlib import Path
import re
import sys
from types import ModuleType
from typing import Dict, List, Set, Tuple
import unittest
from urllib.parse import unquote


REPO_ROOT = Path(__file__).resolve().parent.parent
README_PATH = REPO_ROOT / "README.md"
CRM_PATH = REPO_ROOT / "crm"
VERIFY_LOOP_PATH = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "verify-loop.sh"

# Matches inline markdown links [label](target) while skipping images ![alt](src).
LINK_RE = re.compile(r"(?<!!)\[[^\]]+\]\(([^)]+)\)")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
HARDCODED_COUNT_RE = re.compile(
    r"\b\d+(?:/\d+)?\s+(?:mutants|loop\s+steps|steps|tests)\b",
    re.IGNORECASE,
)


def _load_crm_module() -> ModuleType:
    mod_name = "agent_crm_cli_docs_check"
    loader = importlib.machinery.SourceFileLoader(mod_name, str(CRM_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    if spec is None:
        raise RuntimeError(f"Could not create module spec for {CRM_PATH}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    try:
        loader.exec_module(mod)
    except Exception:
        sys.modules.pop(mod_name, None)
        raise
    return mod


def _github_slug(heading_text: str) -> str:
    """Compute a GitHub-style heading anchor slug.

    Lowercase, drop punctuation except hyphens (and word chars / spaces),
    convert spaces to hyphens.
    """
    # Strip inline markdown links [text](url) -> text and inline code backticks.
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", heading_text)
    text = text.replace("`", "")
    text = text.strip().lower()
    # Keep alphanumeric, spaces, underscores, and hyphens; drop other punctuation.
    text = re.sub(r"[^\w\s-]", "", text)
    text = text.replace(" ", "-")
    return text


def _extract_heading_slugs(md_path: Path) -> Set[str]:
    slugs: Set[str] = set()
    counts: Dict[str, int] = {}
    in_fence = False
    fence_char = ""
    fence_len = 0

    for line in md_path.read_text(encoding="utf-8").splitlines():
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
    return re.sub(r"`[^`]*`", "", line)


def _iter_markdown_links(md_path: Path) -> List[Tuple[int, str]]:
    links: List[Tuple[int, str]] = []
    in_fence = False
    fence_char = ""
    fence_len = 0

    for lineno, line in enumerate(md_path.read_text(encoding="utf-8").splitlines(), start=1):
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
        cleaned = _strip_code_spans(line)
        for m in LINK_RE.finditer(cleaned):
            raw = m.group(1).strip()
            # Drop optional link title: path "title" or path 'title'
            if raw.startswith("<") and ">" in raw:
                target = raw[1 : raw.index(">")]
            else:
                target = raw.split()[0] if raw else ""
            if target:
                links.append((lineno, target))
    return links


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


def _extract_command_reference_entries(readme_text: str) -> List[str]:
    match = re.search(r"^## Command reference\s*$", readme_text, re.MULTILINE)
    if not match:
        return []
    rest = readme_text[match.end() :]
    next_h2 = re.search(r"^## ", rest, re.MULTILINE)
    section = rest[: next_h2.start()] if next_h2 else rest
    entries: List[str] = []
    for line in section.splitlines():
        row_match = re.match(r"^\|\s*`([^`]+)`\s*\|", line.strip())
        if row_match:
            entries.append(row_match.group(1).strip())
    return entries


def _extract_verify_loop_invoked_args(script_path: Path) -> List[Tuple[str, ...]]:
    text = script_path.read_text(encoding="utf-8")
    m = re.search(r"<<'PY'\s*&\n(.*?)\nPY\n", text, re.DOTALL)
    if not m:
        raise AssertionError(
            f"Could not find embedded Python heredoc (<<'PY') in {script_path}; "
            "update _extract_verify_loop_invoked_args in tests/test_docs.py if the script structure changed."
        )
    tree = ast.parse(m.group(1), filename=str(script_path))
    invocations: List[Tuple[str, ...]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "run_crm":
            args_node = None
            if len(node.args) >= 3:
                args_node = node.args[2]
            else:
                for kw in node.keywords:
                    if kw.arg == "args":
                        args_node = kw.value
                        break
            if isinstance(args_node, ast.List):
                tokens: List[str] = []
                for elt in args_node.elts:
                    if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                        tokens.append(elt.value)
                    else:
                        break
                if tokens:
                    invocations.append(tuple(tokens))
    return invocations


class DocsContractTest(unittest.TestCase):
    def test_relative_markdown_links_and_anchors_resolve(self) -> None:
        md_files = _collect_doc_files(include_all_agents=False)
        self.assertTrue(md_files, "Expected at least README.md to check for broken markdown links.")
        heading_cache: Dict[Path, Set[str]] = {}
        failures: List[str] = []

        for md_file in md_files:
            rel_src = md_file.relative_to(REPO_ROOT)
            for lineno, target in _iter_markdown_links(md_file):
                if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target):
                    continue
                path_part, _, anchor = target.partition("#")
                path_part = unquote(path_part)
                anchor = unquote(anchor)

                if path_part:
                    dest = (md_file.parent / path_part).resolve()
                else:
                    dest = md_file.resolve()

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
                    if dest not in heading_cache:
                        heading_cache[dest] = _extract_heading_slugs(dest)
                    if anchor not in heading_cache[dest]:
                        rel_dest = dest.relative_to(REPO_ROOT) if REPO_ROOT in dest.parents or dest == REPO_ROOT else dest
                        failures.append(
                            f"{rel_src}:{lineno}: broken anchor '#{anchor}' in link '{target}' "
                            f"(no matching heading in {rel_dest}). Update the anchor or add the heading."
                        )

        if failures:
            self.fail("Broken markdown links found:\n- " + "\n- ".join(failures))

    def test_readme_documents_all_commands_and_error_codes(self) -> None:
        crm = _load_crm_module()
        readme_text = README_PATH.read_text(encoding="utf-8")
        table_entries = _extract_command_reference_entries(readme_text)
        self.assertTrue(
            table_entries,
            "Could not find any command rows under '## Command reference' in README.md. "
            "Ensure README.md has a '## Command reference' table with backticked command cells.",
        )

        missing_commands: List[str] = []
        for cmd_tokens in crm.COMMANDS:
            cmd_phrase = " ".join(cmd_tokens)
            documented = any(
                entry == cmd_phrase or entry.startswith(cmd_phrase + " ")
                for entry in table_entries
            )
            if not documented:
                missing_commands.append(cmd_phrase)

        missing_errors: List[str] = []
        for code in crm.ERROR_EXIT_CODES:
            if f"`{code}`" not in readme_text:
                missing_errors.append(code)

        problems: List[str] = []
        if missing_commands:
            problems.append(
                "Commands in crm.COMMANDS missing from README.md '## Command reference' table: "
                + ", ".join(missing_commands)
                + ". Add a row for each command to the Command reference table in README.md."
            )
        if missing_errors:
            problems.append(
                "Error codes in crm.ERROR_EXIT_CODES missing from README.md: "
                + ", ".join(missing_errors)
                + ". Document each error code (in backticks) in README.md."
            )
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
            self.fail(
                "Commands in crm.COMMANDS not driven via run_crm(...) in "
                f"{VERIFY_LOOP_PATH.relative_to(REPO_ROOT)}: {', '.join(missing)}. "
                "Add verification step(s) invoking each command in verify-loop.sh."
            )

    def test_no_hardcoded_counts_in_agent_markdown(self) -> None:
        md_files = _collect_doc_files(include_all_agents=True)
        violations: List[str] = []

        for md_file in md_files:
            rel_path = md_file.relative_to(REPO_ROOT)
            for lineno, line in enumerate(md_file.read_text(encoding="utf-8").splitlines(), start=1):
                for m in HARDCODED_COUNT_RE.finditer(line):
                    violations.append(
                        f"{rel_path}:{lineno}: hard-coded count '{m.group(0)}' in line: {line.strip()!r}. "
                        f"Remove numeric mutant/step/test counts from {rel_path}."
                    )

        if violations:
            self.fail("Hard-coded counts found in agent-facing markdown:\n- " + "\n- ".join(violations))


if __name__ == "__main__":
    unittest.main()
