from __future__ import annotations

import ast
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
from types import ModuleType
from typing import Any, Dict, FrozenSet, Iterator, List, Optional, Sequence, Set, Tuple
import unittest
from urllib.parse import unquote


REPO_ROOT = Path(__file__).resolve().parent.parent
README_PATH = REPO_ROOT / "README.md"
CRM_PATH = REPO_ROOT / "crm"
VERIFY_LOOP_PATH = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "verify-loop.sh"
MUTATION_CHECK_PATH = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "mutation-check.sh"

REF_DEF_RE = re.compile(r"^\s*\[([^\]]+)\]:\s*(.+?)\s*$")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
FENCE_OPEN_RE = re.compile(r"^\s*(`{3,}|~{3,})(.*)$")
FENCE_CLOSE_RE = re.compile(r"^\s*(`{3,}|~{3,})\s*$")
LIST_ITEM_RE = re.compile(r"^(\s*)(?:[-*+]|\d+[.)])(\s+)")
HR_RE = re.compile(r"^\s*([-*_])(?:\s*\1){2,}\s*$")
FLAG_TOKEN_RE = re.compile(r"(?<![\w-])--[a-zA-Z0-9][a-zA-Z0-9-]*(?![\w-])")
FLAG_VALUE_NUM_RE = re.compile(r"(?<![\w-])--[a-zA-Z0-9][a-zA-Z0-9-]*\s+\d+\b")
SNAKE_CASE_RE = re.compile(r"^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$")
BACKTICK_TOKEN_RE = re.compile(r"`([^`]+)`")

URL_RE = re.compile(r"https?://[^\s)>\]\"']+")
DATE_SLASH_RE = re.compile(
    r"\b(?:\d{1,4}/\d{1,2}/\d{1,4}|(?:19|20)\d{2}/\d{1,2}|\d{1,2}/(?:19|20)\d{2})\b"
)
VERSION_REF_RE = re.compile(r"\b(?:Python|SQLite)\s+\d+(?:\.\d+)*\b", re.IGNORECASE)
_COUNT_MODIFIER_RE = (
    r"(?:unit|integration|regression|contract|targeted|loop|mutation|mutant|"
    r"black-box|end-to-end|e2e|smoke|cli|doc|docs|skill|verification|verify|"
    r"safety|guard|path-guard|total|new|existing|automated|passing|failing|"
    r"distinct|named|recorded|r\d+|round-\d+)"
)
_NUMBER_WORD_RE = (
    r"(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|"
    r"thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|"
    r"twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)"
)
_COUNT_CONTEXT_PREFIX_RE = (
    r"(?:all|total|runs?|ran|pass(?:es|ed|ing)?|fail(?:s|ed|ing)?|"
    r"covers?|covered|includes?|included|contains?|has|have|across)"
)
HARDCODED_COUNT_RE = re.compile(
    r"(?:"
    r"(?<![/\w-])(?<!\d\.)(?!50/50(?![/\w-]))(?:([2-9]|[1-9]\d+)/\1|[1-9]\d+/[1-9]\d+)(?!\.\d)(?![/\w-])"
    r"|\b[1-9]\d+\s+of\s+[1-9]\d+\b"
    r"|(?<!\w)`?\d+`?\+?(?:/\d+)?\s+(?:[\w,-]+\s+){0,5}(?:mutants|mutations|mutators)\b"
    r"|\b\d+-mutants?\b"
    r"|\b(?:mutants|mutations|mutators|steps|tests|checks|assertions|cases)\s*[:(]\s*(?:(?:currently|now|total|about|at\s+least|over)\s+)?[~>=<]*\s*\d+\b"
    r"|\b(?:mutant|mutation|mutator|step|test|check|assertion|case)\s+(?:count|total)\s*(?:is|=|:|of)?\s*\d+\b"
    r"|\b[1-9]\d+\s+(?:are|were)\s+caught\b"
    r"|(?<!`)\b[1-9]\d*\+?(?:/\d+)?(?!`)\s+(?:" + _COUNT_MODIFIER_RE + r"\s+){1,2}(?:tests|checks|steps|assertions|mutators|cases)\b(?!/)(?!\s+(?:below|above)\b)"
    r"|\b" + _COUNT_CONTEXT_PREFIX_RE + r"\s+(?<!`)[1-9]\d*\+?(?:/\d+)?(?!`)\s+checks\b(?!/)(?!\s+(?:below|above)\b)"
    r"|(?<!`)\b[1-9]\d*(?:\+|/\d+)(?!`)\s+checks\b(?!/)(?!\s+(?:below|above)\b)"
    r"|(?<!\bat most )(?<!\bup to )(?<!\bto )(?<!\bexit )(?<!`)\b[1-9]\d*\+?(?:/\d+)?(?!`)\s+(?:tests|steps|assertions)\b(?!/)(?!\s+(?:below|above)\b)"
    r"|\b\d+-step\s+(?:[\w,-]+\s+){0,2}loop\b"
    r"|\b\d+\s+(?:round-\d+|R\d+)\s*\+\s*\d+\s+(?:round-\d+|R\d+)\b"
    r"|\b" + _NUMBER_WORD_RE + r"\s+(?:(?:[\w,-]+\s+){0,2}(?:mutants|mutations|mutators)|feature\s+(?:areas|files|recipes|docs|pages)|(?:" + _COUNT_MODIFIER_RE + r"\s+){1,2}(?:tests|checks|steps|assertions|cases))\b"
    r")",
    re.IGNORECASE,
)

# Pinned mutant floor: every mutant name here must remain present in mutation-check.sh
# MUTANTS so deleting any mutant (even on a multi-mutant step) fails test_docs.py.
# New mutants may be added freely; the mutant set only grows.
REQUIRED_MUTANT_NAMES: FrozenSet[str] = frozenset({
    "abbreviated_flags_accepted",
    "actor_accepted_on_audit",
    "actor_accepted_on_contact_show",
    "actor_accepted_on_followup_due",
    "actor_accepted_on_init",
    "actor_flag_untrimmed",
    "actor_override_ignored",
    "anchor_empty_rebaselines",
    "anchor_n_by_row_id",
    "anchor_readonly_creates_missing",
    "anchor_readonly_still_appends",
    "append_audit_skips_prev_hash",
    "audit_by_substring_match",
    "audit_created_at_hardcoded",
    "audit_default_limit_500",
    "audit_default_limit_7",
    "audit_head_ascending",
    "audit_insert_trigger_missing",
    "audit_triggers_not_created",
    "audited_write_skips_rowcount",
    "backup_chmod_0400_skipped",
    "backup_existing_check_removed",
    "backup_head_hash_from_source",
    "backup_in_repo_check_removed",
    "backup_raw_file_copy",
    "backup_refuses_older",
    "backup_same_dir_check_removed",
    "bare_group_prints_help",
    "blank_email_accepted",
    "blank_lines_on_stdout",
    "cadence_boundary_exclusive",
    "cadence_counts_future_notes",
    "cadence_dangling_tier_listed",
    "cadence_days_parser_unbounded",
    "cadence_ignores_tier",
    "cadence_order_cadence_desc",
    "cadence_order_id_desc",
    "cadence_tier_filter_ignored",
    "cadence_truncated_false",
    "cadence_unknown_tier_empty",
    "cadence_uses_contact_created_only",
    "cadence_wrong_order",
    "canonical_check_skipped",
    "classify_skips_table_sql",
    "classify_skips_trigger_sql",
    "close_not_persisted",
    "closing_twice_allowed",
    "contact_add_created_at_hardcoded",
    "contact_add_data_before_audit",
    "contact_list_default_limit_500",
    "contact_list_default_limit_7",
    "contact_list_returns_empty",
    "contact_outputs_drop_tier",
    "contact_show_followups_desc",
    "contact_show_followups_id_asc",
    "contact_show_followups_id_desc",
    "contact_show_followups_tiebreak_id_desc",
    "contact_tier_both_accepted",
    "contact_tier_clear_noop",
    "contact_tier_noop_writes_audit",
    "contact_tier_unaudited",
    "contact_tier_unknown_db_error",
    "contacts_insert_unlicensed",
    "date_only_as_of_midnight",
    "default_as_of_hardcoded",
    "demo_reconcile_reported_ok",
    "duplicate_flags_accepted",
    "empty_changes_on_contact_add",
    "equals_flag_syntax_accepted",
    "every_error_exits_0",
    "expect_mode_ignored",
    "extra_positional_ignored",
    "followup_add_created_at_hardcoded",
    "followup_add_missing_contact_db_error",
    "followup_close_before_created_at",
    "followup_close_closed_at_hardcoded",
    "followup_close_missing_id_already_closed",
    "followup_due_ignores_status",
    "followup_due_strict_lt",
    "followup_due_tiebreak_id_desc",
    "followups_no_delete_removed",
    "full_timestamp_as_of_mangled",
    "full_timestamp_due_mangled",
    "genesis_link_unchecked",
    "init_wipes_existing_db",
    "invalid_calendar_date_accepted",
    "invalid_channel_accepted",
    "invalid_kind_accepted",
    "legacy_check_skipped",
    "licence_no_dense_id",
    "licence_no_from_match",
    "licence_no_json_type",
    "licence_no_key_count",
    "licence_no_ref_exists",
    "licence_no_unique_check",
    "limit_cap_removed",
    "manifest_like_wildcard",
    "migrate_appends_no_entry",
    "migrate_backup_out_optional",
    "migrate_commits_despite_failed_postcheck",
    "migrate_copy_out_of_order",
    "migrate_current_reports_migrated",
    "migrate_keeps_schema_version",
    "migrate_skips_anchor_check",
    "migrate_skips_backup",
    "migrate_skips_chain_check",
    "migrate_skips_crm_meta_rebuild",
    "migrate_skips_head_check",
    "migrate_skips_reconcile_check",
    "name_filter_prefix_only",
    "name_filter_sql_like",
    "no_args_prints_help",
    "no_text_trimming",
    "non_int_id_not_found",
    "noop_writes_audit",
    "note_add_created_at_hardcoded",
    "note_list_before_id_inclusive",
    "note_list_oldest_first",
    "note_list_since_exclusive",
    "note_list_sort_by_created_at",
    "note_list_truncated_false",
    "notes_ordered_descending",
    "notes_update_allowed",
    "outside_repo_lexical_only",
    "outside_repo_no_realpath",
    "plain_note_resets_clock",
    "publish_despite_verify_failure",
    "publish_missing_log_not_alarm",
    "publish_no_ancestry_check",
    "publish_no_append_only_check",
    "publish_no_lineage_pin",
    "publish_push_failure_alarm",
    "publish_unchanged_not_silent",
    "read_creates_db_before_init",
    "real_anchor_outside_repo_removed",
    "real_case_folding_removed",
    "real_file_mode_umask",
    "real_init_seeds_demo",
    "real_nlink_check_removed",
    "real_path_check_removed",
    "real_symlink_check_removed",
    "reconcile_ignores_fields_differ",
    "reconcile_ignores_missing",
    "reconcile_ignores_unaudited",
    "reconcile_skipped_for_real",
    "reconcile_tombstone_matches",
    "relative_db_from_script_dir",
    "reset_alters_seeded_rows",
    "reset_audit_created_at_hardcoded",
    "reset_ignores_mode",
    "reset_without_yes",
    "second_row_trigger_missing",
    "short_help_broken",
    "status_reports_wrong_mode",
    "stdout_noise",
    "subcommand_help_broken",
    "tier_add_exists_db_error",
    "tier_add_unaudited",
    "tier_list_cadence_desc",
    "tier_list_tiebreak_id",
    "tier_set_creates_missing",
    "tier_set_unaudited",
    "verify_always_intact",
    "verify_anchor_appends_new_break",
    "verify_anchor_exact_match",
    "verify_anchor_ignored",
    "verify_anchor_ignores_b",
    "verify_anchor_ignores_r",
    "verify_anchor_skips_beyond_tail",
    "verify_hashes_parsed_changes",
    "verify_no_history_check",
    "verify_skips_prev_link",
    "verify_stops_at_first_break",
    "whitespace_env_actor_accepted",
    "writes_accepted_without_actor",
    "wrong_audit_entity_id",
    "zero_id_accepted",
})

# Recorded verify-loop.sh steps that intentionally lack a dedicated mutant entry in
# mutation-check.sh (e.g. setup/happy-path/harness steps whose regressions fail an
# earlier or adjacent step, or host-isolation checks). Removing a mutant for any
# other step or adding a new loop step without a mutant fails the coverage test.
STEPS_WITHOUT_DEDICATED_MUTANT: FrozenSet[str] = frozenset({
    # Anchor publishing steps whose regressions fail an earlier step first: a publisher that skips
    # pushing or saving the sha fails anchor.first_publish; a crm that misses anchor_beyond_tail fails
    # audit.verify_anchor_truncated (verify_anchor_skips_beyond_tail); a publisher that ignores a failed
    # verify-audit fails anchor.rewrite_detected (publish_despite_verify_failure).
    "anchor.advance",
    "anchor.rollback_detected",
    "anchor.truncation_detected",
    "audit.append_only.after_reset",
    "audit.by_exact",
    "audit.limit",
    "audit.verify_anchor_foreign_db",
    "audit.verify_clean",
    "audit.verify_delete_middle",
    "backup.real_outside",
    "backup.refuse_dangling_symlink",
    "backup.restore_write",
    "contact.list.limit",
    "contact.show.after_close",
    "expect_mode.on_create",
    "followup.add",
    "followup.add.tiebreak",
    "guard.missing_actor",
    "guard.not_found_contact",
    "guard.not_found_show",
    "init.non_crm_file",
    "init.parent_dirs",
    "init.zero_byte",
    "isolation.working_tree",
    "legacy.reset_rebuilds",
    # crm migrate oracles independent of classify: any schema, trigger, or head difference they could see
    # already fails migrate's own pre-COMMIT checks (classify with SQL digests, audit copy), so a mutant
    # breaking them fails migrate.v3_to_v5 / v4_to_v5 / rollback_on_failure first.
    "migrate.anchor_still_valid",
    "migrate.schema_equals_fresh",
    "migrate.triggers_active_after",
    "note.add.default",
    "preinit.db_error_over_not_found",
    "preinit.help_long",
    "preinit.unknown_command",
    "real.copied_into_data_refused",
    "real.init_over_demo_refused",
    "real.missing_or_relative_env_refused",
    "real.reset_refused",
    "real.zero_byte_refused",
    "reset.execute",
    "reset.guard_abbreviated_yes",
    "reset.guard_db_intact",
    "reset.guard_missing_actor",
    "status.damaged_kind",
})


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


def _leading_indent(line: str) -> int:
    col = 0
    for ch in line:
        if ch == " ":
            col += 1
        elif ch == "\t":
            col += 4 - (col % 4)
        else:
            break
    return col


def _iter_non_fenced_lines(text: str) -> Iterator[Tuple[int, str]]:
    in_fence = False
    fence_char = ""
    fence_len = 0
    can_start_indented_code = True
    list_indents: List[int] = []

    for lineno, line in enumerate(text.splitlines(), start=1):
        if in_fence:
            close_match = FENCE_CLOSE_RE.match(line)
            if close_match:
                marker = close_match.group(1)
                if marker[0] == fence_char and len(marker) >= fence_len:
                    in_fence = False
                    can_start_indented_code = True
            continue

        if not line.strip():
            can_start_indented_code = True
            yield lineno, line
            continue

        indent = _leading_indent(line)
        code_threshold = (list_indents[-1] + 4) if list_indents else 4
        if can_start_indented_code and indent >= code_threshold:
            continue

        while list_indents and indent < list_indents[-1]:
            list_indents.pop()

        open_match = FENCE_OPEN_RE.match(line)
        if open_match:
            marker, info = open_match.group(1), open_match.group(2)
            if not (marker[0] == "`" and "`" in info):
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
                continue

        list_match = LIST_ITEM_RE.match(line)
        if list_match:
            content_indent = _leading_indent(list_match.group(0)) + len(list_match.group(0).lstrip(" \t"))
            if not list_indents or content_indent > list_indents[-1]:
                list_indents.append(content_indent)
            else:
                list_indents[-1] = content_indent

        can_start_indented_code = bool(HEADING_RE.match(line))
        yield lineno, line


def _iter_markdown_blocks(text: str) -> Iterator[Tuple[int, str]]:
    """Yield (start_lineno, joined_text) with soft-wrapped lines joined per block."""
    buf: List[str] = []
    start_lineno = 0
    prev_lineno = -1
    in_blockquote = False

    for lineno, line in _iter_non_fenced_lines(text):
        stripped = line.strip()
        if buf and lineno != prev_lineno + 1:
            yield start_lineno, " ".join(buf)
            buf = []
            in_blockquote = False

        if not stripped:
            if buf:
                yield start_lineno, " ".join(buf)
                buf = []
                in_blockquote = False
            prev_lineno = lineno
            continue

        if (
            HEADING_RE.match(line)
            or REF_DEF_RE.match(line)
            or stripped.startswith("|")
            or HR_RE.match(line)
        ):
            if buf:
                yield start_lineno, " ".join(buf)
                buf = []
                in_blockquote = False
            yield lineno, line
            prev_lineno = lineno
            continue

        is_bq = stripped.startswith(">")
        if is_bq:
            bq_text = re.sub(r"^\s*>\s?", "", line).strip()
            if not bq_text:
                if buf:
                    yield start_lineno, " ".join(buf)
                    buf = []
                    in_blockquote = False
                prev_lineno = lineno
                continue
            if not buf or not in_blockquote:
                if buf:
                    yield start_lineno, " ".join(buf)
                start_lineno = lineno
                buf = [bq_text]
                in_blockquote = True
            else:
                buf.append(bq_text)
            prev_lineno = lineno
            continue

        if in_blockquote:
            yield start_lineno, " ".join(buf)
            buf = []
            in_blockquote = False

        if LIST_ITEM_RE.match(line):
            if buf:
                yield start_lineno, " ".join(buf)
            start_lineno = lineno
            buf = [stripped]
            prev_lineno = lineno
            continue

        if not buf:
            start_lineno = lineno
            buf = [stripped]
        else:
            buf.append(stripped)
        prev_lineno = lineno

    if buf:
        yield start_lineno, " ".join(buf)


def _strip_markdown_inline_formatting(text: str) -> str:
    cleaned = re.sub(r"\*+", "", text)
    cleaned = re.sub(r"(?<!\w)_+|_+(?!\w)", "", cleaned)
    return cleaned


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


def _mask_code_spans(line: str) -> str:
    return re.sub(r"(`+).*?\1", lambda m: " " * len(m.group(0)), line)


def _normalize_ref_label(label: str) -> str:
    return re.sub(r"\s+", " ", label.strip()).lower()


def _parse_link_target(raw: str) -> str:
    stripped = raw.strip()
    if not stripped:
        return ""
    if stripped.startswith("<") and ">" in stripped:
        return stripped[1 : stripped.index(">")]
    return stripped.split()[0]


def _scan_line_links(line: str) -> Tuple[List[str], List[str]]:
    """Return (inline_targets, reference_labels) on a single non-fenced markdown line.

    Handles links and images, nested brackets in labels (e.g. [a [b] c](target) or
    [![alt](img.png)](target)), inline code spans inside labels, and full/collapsed
    reference links ([text][ref], [text][], ![alt][ref], ![alt][]).
    """
    masked = _mask_code_spans(line)
    inline_targets: List[str] = []
    ref_labels: List[str] = []
    n = len(masked)
    i = 0

    while i < n:
        ch = masked[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch != "[":
            i += 1
            continue

        # Find the matching ']' allowing nested [...] in the label.
        depth = 0
        j = i
        close_bracket = -1
        while j < n:
            c = masked[j]
            if c == "\\" and j + 1 < n:
                j += 2
                continue
            if c == "[":
                depth += 1
            elif c == "]":
                depth -= 1
                if depth == 0:
                    close_bracket = j
                    break
            j += 1

        if close_bracket == -1:
            i += 1
            continue

        k = close_bracket + 1
        # Inline link or image: [label](target) / ![alt](target)
        if k < n and masked[k] == "(":
            p_depth = 0
            in_angle = False
            j = k
            close_paren = -1
            while j < n:
                c = masked[j]
                if c == "\\" and j + 1 < n:
                    j += 2
                    continue
                if c == "<" and p_depth == 1:
                    in_angle = True
                elif c == ">" and in_angle:
                    in_angle = False
                elif not in_angle:
                    if c == "(":
                        p_depth += 1
                    elif c == ")":
                        p_depth -= 1
                        if p_depth == 0:
                            close_paren = j
                            break
                j += 1

            if close_paren != -1:
                if "![" in masked[i + 1 : close_bracket]:
                    nested_inline, nested_refs = _scan_line_links(line[i + 1 : close_bracket])
                    inline_targets.extend(nested_inline)
                    ref_labels.extend(nested_refs)
                target = _parse_link_target(line[k + 1 : close_paren])
                if target:
                    inline_targets.append(target)
                i = close_paren + 1
                continue

        # Full or collapsed reference link or image: [label][ref] / [label][] / ![alt][ref]
        if k < n and masked[k] == "[":
            j = k + 1
            close_ref = -1
            invalid_ref = False
            while j < n:
                c = masked[j]
                if c == "\\" and j + 1 < n:
                    j += 2
                    continue
                if c == "[":
                    invalid_ref = True
                    break
                if c == "]":
                    close_ref = j
                    break
                j += 1

            if not invalid_ref and close_ref != -1:
                if "![" in masked[i + 1 : close_bracket]:
                    nested_inline, nested_refs = _scan_line_links(line[i + 1 : close_bracket])
                    inline_targets.extend(nested_inline)
                    ref_labels.extend(nested_refs)
                raw_ref = line[k + 1 : close_ref]
                if not raw_ref.strip():
                    raw_ref = line[i + 1 : close_bracket]
                if raw_ref.strip():
                    ref_labels.append(raw_ref)
                i = close_ref + 1
                continue

        i += 1

    return inline_targets, ref_labels


def _resolve_case_exact_path(
    base_dir: Path, path_part: str, repo_root: Optional[Path] = None,
) -> Tuple[Optional[Path], Optional[str]]:
    root_dir = (repo_root if repo_root is not None else REPO_ROOT).resolve()
    is_repo_abs = path_part.startswith("/")
    if is_repo_abs:
        cur = root_dir
        parts = [p for p in path_part.split("/") if p]
    else:
        cur = base_dir.resolve()
        parts = [p for p in path_part.split("/") if p]

    for comp in parts:
        if comp == ".":
            continue
        if comp == "..":
            cur = cur.parent
            continue
        if not cur.is_dir():
            return None, f"parent directory does not exist: {cur}"
        try:
            entries = os.listdir(cur)
        except OSError as exc:
            return None, f"could not list directory {cur}: {exc}"
        if comp not in entries:
            ci_match = next((e for e in entries if e.lower() == comp.lower()), None)
            if ci_match is not None:
                return None, f"case mismatch for '{comp}' (filesystem has '{ci_match}' in {cur})"
            return None, f"target file does not exist: {cur / comp}"
        cur = cur / comp

    dest = cur.resolve()
    if is_repo_abs and dest != root_dir and root_dir not in dest.parents:
        return None, f"root-relative link escapes repository root: {path_part}"
    if not dest.exists():
        return None, f"target file does not exist: {dest}"
    return dest, None


def _find_broken_links_in_text(
    md_path: Path,
    text: str,
    repo_root: Path = REPO_ROOT,
    heading_cache: Optional[Dict[Path, Set[str]]] = None,
) -> List[str]:
    """Find broken relative markdown links, reference links, and heading anchors.

    Tracks list-item indentation so 4-space list-continuation paragraphs are checked
    rather than skipped as indented code blocks. Raw HTML links (e.g. ``<a href>``)
    and bare empty ``#`` anchors are not checked.
    """
    cache = {} if heading_cache is None else heading_cache
    failures: List[str] = []
    rel_src = md_path.relative_to(repo_root) if repo_root in md_path.parents or md_path == repo_root else md_path

    ref_defs: Dict[str, Tuple[int, str]] = {}
    targets: List[Tuple[int, str]] = []
    ref_uses: List[Tuple[int, str]] = []

    for lineno, line in _iter_markdown_blocks(text):
        ref_match = REF_DEF_RE.match(line)
        if ref_match:
            norm_label = _normalize_ref_label(ref_match.group(1))
            target = _parse_link_target(ref_match.group(2))
            if norm_label and target:
                ref_defs.setdefault(norm_label, (lineno, target))
                targets.append((lineno, target))
            continue

        inline_targets, line_refs = _scan_line_links(line)
        for target in inline_targets:
            targets.append((lineno, target))
        for raw_ref in line_refs:
            ref_uses.append((lineno, raw_ref))

    for lineno, raw_ref in ref_uses:
        norm_ref = _normalize_ref_label(raw_ref)
        if norm_ref not in ref_defs:
            failures.append(
                f"{rel_src}:{lineno}: undefined reference link '[{raw_ref}]'. "
                f"Add a matching '[{raw_ref}]: <target>' definition or fix the reference in {rel_src}."
            )

    for lineno, target in targets:
        if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target):
            continue
        path_and_query, _, anchor = target.partition("#")
        path_part, _, _query = path_and_query.partition("?")
        path_part = unquote(path_part)
        anchor = unquote(anchor)

        if path_part:
            dest, path_err = _resolve_case_exact_path(md_path.parent, path_part, repo_root=repo_root)
            if path_err is not None or dest is None:
                failures.append(
                    f"{rel_src}:{lineno}: broken link '{target}' ({path_err}). "
                    f"Fix or remove the link in {rel_src}."
                )
                continue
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
            rel_dest = dest.relative_to(repo_root) if repo_root in dest.parents or dest == repo_root else dest
            if dest.suffix.lower() != ".md":
                failures.append(
                    f"{rel_src}:{lineno}: link '{target}' has anchor '#{anchor}' pointing to a non-markdown file "
                    f"({rel_dest}). Heading anchors are only valid for .md targets."
                )
                continue
            if dest not in cache:
                cache[dest] = _extract_heading_slugs(dest)
            if anchor not in cache[dest]:
                failures.append(
                    f"{rel_src}:{lineno}: broken anchor '#{anchor}' in link '{target}' "
                    f"(no matching heading in {rel_dest}). Update the anchor or add the heading."
                )
    return failures


def _find_hardcoded_counts(text: str, rel_path: str) -> List[str]:
    violations: List[str] = []
    for lineno, block in _iter_markdown_blocks(text):
        cleaned = URL_RE.sub(" ", block)
        cleaned = DATE_SLASH_RE.sub(" ", cleaned)
        cleaned = VERSION_REF_RE.sub(" ", cleaned)
        cleaned = _strip_markdown_inline_formatting(cleaned)
        cleaned = FLAG_VALUE_NUM_RE.sub(" ", cleaned)
        cleaned = re.sub(r"\s+", " ", cleaned)
        for m in HARDCODED_COUNT_RE.finditer(cleaned):
            violations.append(
                f"{rel_path}:{lineno}: hard-coded count '{m.group(0)}' in line: {block.strip()!r}. "
                f"Remove numeric mutant/step/test counts from {rel_path}."
            )
    return violations


def _collect_doc_files(include_all_agents: bool = False, repo_root: Path = REPO_ROOT) -> List[Path]:
    files: List[Path] = [p for p in sorted(repo_root.glob("*.md")) if p.is_file()]
    docs_dir = repo_root / "docs"
    if docs_dir.is_dir():
        files.extend(sorted(docs_dir.rglob("*.md")))
    agents_root = repo_root / ".agents" if include_all_agents else repo_root / ".agents" / "skills"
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


def _strip_parentheticals(text: str) -> str:
    out: List[str] = []
    depth = 0
    for ch in text:
        if ch == "(":
            depth += 1
            if depth == 1:
                out.append(" ")
        elif ch == ")" and depth > 0:
            depth -= 1
        elif depth == 0:
            out.append(ch)
    return "".join(out)


def _extract_crm_json_field_names(crm_path: Path = CRM_PATH) -> Set[str]:
    """Extract snake_case JSON output field names from dict literals inside crm functions."""
    tree = ast.parse(crm_path.read_text(encoding="utf-8"), filename=str(crm_path))
    fields: Set[str] = set()
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef):
            continue
        for sub in ast.walk(node):
            if isinstance(sub, ast.Dict):
                for key in sub.keys:
                    if (
                        isinstance(key, ast.Constant)
                        and isinstance(key.value, str)
                        and SNAKE_CASE_RE.match(key.value)
                    ):
                        fields.add(key.value)
    return fields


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
        body = _strip_parentheticals(m.group(2))
        tokens = set(BACKTICK_TOKEN_RE.findall(body))
        groups.setdefault(exit_num, set()).update(tokens)
    return groups


def _check_readme_contract(
    readme_text: str,
    commands: Dict[Tuple[str, ...], Any],
    error_exit_codes: Dict[str, int],
    known_field_names: Optional[Set[str]] = None,
) -> List[str]:
    """Check README command names, flag names (both directions), and error-code exit groups.

    Flag defaults, numeric ranges (e.g. default 20, 1 to 500), and positional
    argument placeholders (e.g. <id>) are not checked here.
    """
    allowed_fields = (
        _extract_crm_json_field_names() if known_field_names is None else set(known_field_names)
    ) - set(error_exit_codes.keys())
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
    extra_flags: List[str] = []
    for cmd_tokens, spec in commands.items():
        row = rows_by_cmd.get(cmd_tokens)
        if row is None:
            continue
        args_cell = row[1]
        for flag_name in spec.flags:
            if not re.search(rf"(?<![\w-]){re.escape(flag_name)}(?![\w-])", args_cell):
                missing_flags.append(f"{' '.join(cmd_tokens)} {flag_name}")
        for doc_flag in sorted(set(FLAG_TOKEN_RE.findall(args_cell))):
            if doc_flag not in spec.flags:
                extra_flags.append(f"{' '.join(cmd_tokens)} {doc_flag}")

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
    if extra_flags:
        problems.append(
            "Flags in README.md Command reference Arguments cell not present in crm.COMMANDS: "
            + ", ".join(extra_flags)
            + ". Remove stale flags or add matching FlagSpec entries in crm."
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
        unknown_codes: List[str] = []
        for code, expected_exit in error_exit_codes.items():
            if code not in exit_groups.get(expected_exit, set()):
                missing_in_group.append(f"{code} (expected exit {expected_exit})")
            for other_exit, tokens in exit_groups.items():
                if other_exit != expected_exit and code in tokens:
                    wrong_group.append(f"{code} listed under exit {other_exit} (crm uses {expected_exit})")
        for exit_num, tokens in sorted(exit_groups.items()):
            for token in sorted(tokens):
                if (
                    SNAKE_CASE_RE.match(token)
                    and token not in error_exit_codes
                    and token not in allowed_fields
                ):
                    unknown_codes.append(f"{token} (under exit {exit_num})")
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
        if unknown_codes:
            problems.append(
                "Backticked snake_case tokens in README.md exit-code bullets not in crm.ERROR_EXIT_CODES: "
                + ", ".join(unknown_codes)
                + ". Remove stale error codes or rewrite non-error-code identifiers in prose."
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
    if isinstance(node, ast.Try) or (hasattr(ast, "TryStar") and isinstance(node, getattr(ast, "TryStar"))):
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


def _seq_node_to_argv_tuple(seq_node: ast.AST) -> Optional[Tuple[Optional[str], ...]]:
    if not isinstance(seq_node, (ast.List, ast.Tuple)):
        return None
    tokens: List[Optional[str]] = []
    for elt in seq_node.elts:
        if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
            tokens.append(elt.value)
        else:
            tokens.append(None)
    if not tokens or tokens[0] is None:
        return None
    return tuple(tokens)


def _extract_run_crm_invocations_from_expr(
    expr: Optional[ast.AST],
    list_bindings: Dict[str, ast.AST],
    loop_var_bindings: Dict[str, List[ast.AST]],
    out: List[Tuple[Optional[str], ...]],
) -> None:
    if expr is None:
        return
    for node in _iter_live_nodes(expr):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "run_crm":
            argv_node = None
            if len(node.args) >= 3:
                argv_node = node.args[2]
            else:
                for kw in node.keywords:
                    if kw.arg == "argv":
                        argv_node = kw.value
                        break
            if argv_node is None:
                continue
            direct = _seq_node_to_argv_tuple(argv_node)
            if direct is not None:
                out.append(direct)
            elif isinstance(argv_node, ast.Name):
                if argv_node.id in loop_var_bindings:
                    for cand in loop_var_bindings[argv_node.id]:
                        parsed = _seq_node_to_argv_tuple(cand)
                        if parsed is not None:
                            out.append(parsed)
                elif argv_node.id in list_bindings:
                    parsed = _seq_node_to_argv_tuple(list_bindings[argv_node.id])
                    if parsed is not None:
                        out.append(parsed)


def _collect_live_invocations(
    stmts: Sequence[ast.stmt],
    list_bindings: Dict[str, ast.AST],
    loop_var_bindings: Dict[str, List[ast.AST]],
    out: List[Tuple[Optional[str], ...]],
) -> None:
    for stmt in stmts:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        if isinstance(stmt, ast.Assign):
            _extract_run_crm_invocations_from_expr(stmt.value, list_bindings, loop_var_bindings, out)
            for target in stmt.targets:
                if isinstance(target, ast.Name):
                    if isinstance(stmt.value, (ast.List, ast.Tuple)):
                        list_bindings[target.id] = stmt.value
                    else:
                        list_bindings.pop(target.id, None)
            continue
        if isinstance(stmt, ast.AnnAssign):
            _extract_run_crm_invocations_from_expr(stmt.value, list_bindings, loop_var_bindings, out)
            if isinstance(stmt.target, ast.Name):
                if isinstance(stmt.value, (ast.List, ast.Tuple)):
                    list_bindings[stmt.target.id] = stmt.value
                else:
                    list_bindings.pop(stmt.target.id, None)
            continue
        if isinstance(stmt, ast.If):
            _extract_run_crm_invocations_from_expr(stmt.test, list_bindings, loop_var_bindings, out)
            truth = _const_truthiness(stmt.test)
            if truth is True:
                _collect_live_invocations(stmt.body, list_bindings, loop_var_bindings, out)
            elif truth is False:
                _collect_live_invocations(stmt.orelse, list_bindings, loop_var_bindings, out)
            else:
                _collect_live_invocations(stmt.body, dict(list_bindings), loop_var_bindings, out)
                _collect_live_invocations(stmt.orelse, dict(list_bindings), loop_var_bindings, out)
            continue
        if isinstance(stmt, ast.While):
            _extract_run_crm_invocations_from_expr(stmt.test, list_bindings, loop_var_bindings, out)
            truth = _const_truthiness(stmt.test)
            if truth is False:
                _collect_live_invocations(stmt.orelse, list_bindings, loop_var_bindings, out)
            else:
                _collect_live_invocations(stmt.body, dict(list_bindings), loop_var_bindings, out)
                _collect_live_invocations(stmt.orelse, dict(list_bindings), loop_var_bindings, out)
            continue
        if isinstance(stmt, ast.For):
            _extract_run_crm_invocations_from_expr(stmt.iter, list_bindings, loop_var_bindings, out)
            iter_node: ast.AST = stmt.iter
            if isinstance(iter_node, ast.Name) and iter_node.id in list_bindings:
                iter_node = list_bindings[iter_node.id]
            child_loop_vars = dict(loop_var_bindings)
            if isinstance(iter_node, (ast.List, ast.Tuple)):
                if isinstance(stmt.target, ast.Name):
                    child_loop_vars[stmt.target.id] = list(iter_node.elts)
                elif isinstance(stmt.target, (ast.Tuple, ast.List)) and all(
                    isinstance(t, ast.Name) for t in stmt.target.elts
                ):
                    arity = len(stmt.target.elts)
                    for idx, target_name in enumerate(stmt.target.elts):
                        assert isinstance(target_name, ast.Name)
                        vals: List[ast.AST] = []
                        for elt in iter_node.elts:
                            if isinstance(elt, (ast.Tuple, ast.List)) and len(elt.elts) == arity:
                                vals.append(elt.elts[idx])
                        child_loop_vars[target_name.id] = vals
            _collect_live_invocations(stmt.body, dict(list_bindings), child_loop_vars, out)
            _collect_live_invocations(stmt.orelse, dict(list_bindings), loop_var_bindings, out)
            continue
        if isinstance(stmt, ast.Try) or (hasattr(ast, "TryStar") and isinstance(stmt, getattr(ast, "TryStar"))):
            _collect_live_invocations(stmt.body, list_bindings, loop_var_bindings, out)
            _collect_live_invocations(stmt.orelse, list_bindings, loop_var_bindings, out)
            _collect_live_invocations(stmt.finalbody, list_bindings, loop_var_bindings, out)
            continue
        if isinstance(stmt, (ast.With, ast.AsyncWith)):
            for item in stmt.items:
                _extract_run_crm_invocations_from_expr(item.context_expr, list_bindings, loop_var_bindings, out)
            _collect_live_invocations(stmt.body, list_bindings, loop_var_bindings, out)
            continue
        _extract_run_crm_invocations_from_expr(stmt, list_bindings, loop_var_bindings, out)


def _extract_verify_loop_invoked_args_from_source(
    source: str, filename: str = "<verify-loop>",
) -> List[Tuple[Optional[str], ...]]:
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

    invocations: List[Tuple[Optional[str], ...]] = []
    for seg in segments:
        has_live_record_step = any(
            isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "record_step"
            for s in seg
            for n in _iter_live_nodes(s)
        )
        if not has_live_record_step:
            continue
        _collect_live_invocations(seg, {}, {}, invocations)
    return invocations


def _extract_verify_loop_invoked_args(script_path: Path) -> List[Tuple[Optional[str], ...]]:
    text = script_path.read_text(encoding="utf-8")
    m = re.search(r"<<'PY'\s*&\n(.*?)\nPY\n", text, re.DOTALL)
    if not m:
        raise AssertionError(
            f"Could not find embedded Python heredoc (<<'PY') in {script_path}; "
            "update _extract_verify_loop_invoked_args in tests/test_docs.py if the script structure changed."
        )
    return _extract_verify_loop_invoked_args_from_source(m.group(1), filename=str(script_path))


def _parse_valid_invocation(
    inv: Tuple[Optional[str], ...], commands: Dict[Tuple[str, ...], Any],
) -> Optional[Tuple[Tuple[str, ...], Set[str]]]:
    """Return (cmd_tokens, driven_flags) if inv has a valid argv shape, else None.

    Checks argv syntax only: ignores unknown subcommands, unknown --tokens (not in
    spec.flags), -h, duplicate flags, missing flag values, and wrong positional counts.
    Limit: runtime/semantic expected-failure invocations with a valid argv shape
    (e.g. --limit 0, --limit 501, or backup --out /existing) are still counted as driven
    because this static check does not inspect whether the caller asserts exit code 0.
    """
    matches = [k for k in commands if len(inv) >= len(k) and inv[: len(k)] == k]
    if not matches:
        return None
    cmd_tokens = max(matches, key=len)
    spec = commands[cmd_tokens]
    found: Set[str] = set()
    idx = len(cmd_tokens)
    positional_count = 0
    while idx < len(inv):
        tok = inv[idx]
        if isinstance(tok, str) and tok in spec.flags:
            if tok in found:
                return None
            found.add(tok)
            if spec.flags[tok].takes_value:
                if idx + 1 >= len(inv):
                    return None
                idx += 2
                continue
        elif isinstance(tok, str) and (tok.startswith("--") or tok == "-h"):
            return None
        else:
            positional_count += 1
        idx += 1
    expected_positional = 1 if spec.positional else 0
    if positional_count != expected_positional:
        return None
    return cmd_tokens, found


def _check_verify_loop_coverage(
    invocations: Sequence[Tuple[Optional[str], ...]],
    commands: Dict[Tuple[str, ...], Any],
) -> Tuple[List[str], List[str]]:
    driven_commands: Set[Tuple[str, ...]] = set()
    driven_flags_by_cmd: Dict[Tuple[str, ...], Set[str]] = {k: set() for k in commands}
    for inv in invocations:
        parsed = _parse_valid_invocation(inv, commands)
        if parsed is None:
            continue
        cmd_tokens, flags = parsed
        driven_commands.add(cmd_tokens)
        driven_flags_by_cmd[cmd_tokens].update(flags)

    missing_commands: List[str] = []
    missing_flags: List[str] = []
    for cmd_tokens, spec in commands.items():
        if cmd_tokens not in driven_commands:
            missing_commands.append(" ".join(cmd_tokens))
            continue
        for flag_name in spec.flags:
            if flag_name not in driven_flags_by_cmd[cmd_tokens]:
                missing_flags.append(f"{' '.join(cmd_tokens)} {flag_name}")
    return missing_commands, missing_flags


def _extract_verify_loop_step_names_from_source(
    source: str, filename: str = "<verify-loop>",
) -> List[str]:
    tree = ast.parse(source, filename=filename)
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

    steps: List[str] = []
    cur_step: Optional[str] = None
    has_live_record = False
    for stmt in main_try.body:
        new_step: Optional[str] = None
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if (
                    isinstance(target, ast.Tuple)
                    and target.elts
                    and isinstance(target.elts[0], ast.Name)
                    and target.elts[0].id == "current_step"
                    and isinstance(stmt.value, ast.Tuple)
                    and stmt.value.elts
                    and isinstance(stmt.value.elts[0], ast.Constant)
                    and isinstance(stmt.value.elts[0].value, str)
                ):
                    new_step = stmt.value.elts[0].value
                elif (
                    isinstance(target, ast.Name)
                    and target.id == "current_step"
                    and isinstance(stmt.value, ast.Constant)
                    and isinstance(stmt.value.value, str)
                ):
                    new_step = stmt.value.value
        if new_step is not None:
            if cur_step is not None and has_live_record:
                steps.append(cur_step)
            cur_step = new_step
            has_live_record = False
        if any(
            isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "record_step"
            for n in _iter_live_nodes(stmt)
        ):
            has_live_record = True
    if cur_step is not None and has_live_record:
        steps.append(cur_step)
    return steps


def _extract_verify_loop_step_names(script_path: Path = VERIFY_LOOP_PATH) -> List[str]:
    text = script_path.read_text(encoding="utf-8")
    m = re.search(r"<<'PY'\s*&\n(.*?)\nPY\n", text, re.DOTALL)
    if not m:
        raise AssertionError(f"Could not find embedded Python heredoc (<<'PY') in {script_path}")
    return _extract_verify_loop_step_names_from_source(m.group(1), filename=str(script_path))


def _extract_mutation_check_mutants_from_source(
    source: str, filename: str = "<mutation-check>",
) -> Tuple[List[Tuple[str, str, str, str]], Set[str]]:
    tree = ast.parse(source, filename=filename)
    defined_funcs = {
        node.name for node in tree.body if isinstance(node, ast.FunctionDef)
    }
    mutants: List[Tuple[str, str, str, str]] = []
    for node in tree.body:
        target_name: Optional[str] = None
        value_node: Optional[ast.AST] = None
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            target_name = node.target.id
            value_node = node.value
        elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            target_name = node.targets[0].id
            value_node = node.value
        if target_name != "MUTANTS" or not isinstance(value_node, (ast.List, ast.Tuple)):
            continue
        for elt in value_node.elts:
            if not isinstance(elt, (ast.Tuple, ast.List)) or len(elt.elts) != 4:
                raise AssertionError(f"Unexpected MUTANTS entry in {filename}: {ast.dump(elt)}")
            g_node, n_node, s_node, f_node = elt.elts
            if not (
                isinstance(g_node, ast.Constant)
                and isinstance(g_node.value, str)
                and isinstance(n_node, ast.Constant)
                and isinstance(n_node.value, str)
                and isinstance(s_node, ast.Constant)
                and isinstance(s_node.value, str)
                and isinstance(f_node, ast.Name)
            ):
                raise AssertionError(f"Non-literal MUTANTS entry in {filename}: {ast.dump(elt)}")
            mutants.append((g_node.value, n_node.value, s_node.value, f_node.id))
        break
    return mutants, defined_funcs


def _extract_mutation_check_mutants(
    script_path: Path = MUTATION_CHECK_PATH,
) -> Tuple[List[Tuple[str, str, str, str]], Set[str]]:
    text = script_path.read_text(encoding="utf-8")
    m = re.search(r"<<'PY'\n(.*?)\nPY\n", text, re.DOTALL)
    if not m:
        raise AssertionError(f"Could not find embedded Python heredoc (<<'PY') in {script_path}")
    return _extract_mutation_check_mutants_from_source(m.group(1), filename=str(script_path))


def _check_mutant_step_coverage(
    loop_steps: Sequence[str],
    mutants: Sequence[Tuple[str, str, str, str]],
    defined_funcs: Set[str],
    allowlist: FrozenSet[str] = STEPS_WITHOUT_DEDICATED_MUTANT,
    required_mutants: FrozenSet[str] = REQUIRED_MUTANT_NAMES,
) -> List[str]:
    problems: List[str] = []
    loop_set = set(loop_steps)
    seen_names: Set[str] = set()
    dup_names: List[str] = []
    missing_funcs: List[str] = []
    unknown_steps: List[str] = []
    covered_steps: Set[str] = set()

    for _group, name, expected_step, func_name in mutants:
        if name in seen_names:
            dup_names.append(name)
        seen_names.add(name)
        if func_name not in defined_funcs:
            missing_funcs.append(f"{name} -> {func_name}")
        if expected_step not in loop_set:
            unknown_steps.append(f"{name} -> {expected_step}")
        covered_steps.add(expected_step)

    if not mutants:
        problems.append("MUTANTS table in mutation-check.sh is empty.")
    if dup_names:
        problems.append("Duplicate mutant names in MUTANTS: " + ", ".join(sorted(dup_names)))
    if missing_funcs:
        problems.append("Mutators referenced in MUTANTS not defined: " + ", ".join(sorted(missing_funcs)))
    if unknown_steps:
        problems.append(
            "Mutants targeting non-existent verify-loop.sh steps: " + ", ".join(sorted(unknown_steps))
        )

    missing_required = sorted(set(required_mutants) - seen_names)
    if missing_required:
        problems.append(
            "Pinned mutants missing from MUTANTS in mutation-check.sh: "
            + ", ".join(missing_required)
            + ". The mutant set only grows; restore deleted mutants or replace them in REQUIRED_MUTANT_NAMES."
        )

    uncovered_steps = sorted(loop_set - covered_steps - set(allowlist))
    if uncovered_steps:
        problems.append(
            "verify-loop.sh steps missing any mutant in mutation-check.sh: "
            + ", ".join(uncovered_steps)
            + ". Add a mutant for each step (or document why it lacks one in STEPS_WITHOUT_DEDICATED_MUTANT)."
        )

    stale_allowlist_missing = sorted(set(allowlist) - loop_set)
    if stale_allowlist_missing:
        problems.append(
            "STEPS_WITHOUT_DEDICATED_MUTANT contains steps not in verify-loop.sh: "
            + ", ".join(stale_allowlist_missing)
        )

    stale_allowlist_covered = sorted(set(allowlist) & covered_steps)
    if stale_allowlist_covered:
        problems.append(
            "STEPS_WITHOUT_DEDICATED_MUTANT contains steps that now have mutants: "
            + ", ".join(stale_allowlist_covered)
        )

    return problems


DAILY_LOOP_HEADING = "## Daily outreach loop (relationship cadence)"
DAILY_LOOP_COMMANDS = ("init", "cadence.due", "note.list", "followup.due", "note.add", "cadence.due")


def _readme_daily_loop_blocks(readme_text: str) -> Tuple[List[List[str]], List[Dict[str, Any]], str]:
    """Return the ./crm argv lists from the ```sh block, the parsed ```json lines, and the AGENT_CRM_DB path."""
    match = re.search(
        r"^" + re.escape(DAILY_LOOP_HEADING) + r"[ \t]*$(.*?)(?=^## )", readme_text, re.MULTILINE | re.DOTALL,
    )
    if match is None:
        raise AssertionError(f"README.md is missing the '{DAILY_LOOP_HEADING}' section.")
    section = match.group(1)
    sh_blocks = re.findall(r"^```sh[ \t]*\n(.*?)^```[ \t]*$", section, re.MULTILINE | re.DOTALL)
    json_blocks = re.findall(r"^```json[ \t]*\n(.*?)^```[ \t]*$", section, re.MULTILINE | re.DOTALL)
    if len(sh_blocks) != 1 or len(json_blocks) != 1:
        raise AssertionError(f"Expected one ```sh and one ```json block in '{DAILY_LOOP_HEADING}'.")
    db_path = ""
    argvs: List[List[str]] = []
    for line in sh_blocks[0].splitlines():
        line = line.strip()
        if line.startswith("export AGENT_CRM_DB="):
            db_path = line.split("=", 1)[1]
        elif line.startswith("./crm "):
            argvs.append(shlex.split(line)[1:])
        elif line:
            raise AssertionError(f"Unexpected line in the daily-loop ```sh block: {line!r}")
    envelopes = [json.loads(line) for line in json_blocks[0].splitlines() if line.strip()]
    return argvs, envelopes, db_path


def _stable_daily_loop_envelope(envelope: Dict[str, Any], argv: List[str]) -> Dict[str, Any]:
    """Drop the fields the README names as varying between runs: db_path, the added note's created_at,
    and as_of plus overdue_days of a cadence.due run without --as-of (both follow the current time)."""
    stable = json.loads(json.dumps(envelope))
    data = stable.get("data", {})
    if stable.get("command") == "init":
        data.pop("db_path", None)
    if stable.get("command") == "note.add":
        data.get("note", {}).pop("created_at", None)
    if stable.get("command") == "cadence.due" and "--as-of" not in argv:
        data.pop("as_of", None)
        for item in data.get("due", []):
            item.pop("overdue_days", None)
    return stable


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

    def test_collect_doc_files_includes_root_markdown(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-docs-collect.") as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("# Root\n", encoding="utf-8")
            (root / "AGENTS.md").write_text("# Agents\n", encoding="utf-8")
            (root / "CONTRIBUTING.md").write_text("# Contributing\n", encoding="utf-8")
            (root / "notes.txt").write_text("ignored\n", encoding="utf-8")
            (root / "docs").mkdir()
            (root / "docs" / "guide.md").write_text("# Guide\n", encoding="utf-8")

            collected = [p.relative_to(root).as_posix() for p in _collect_doc_files(repo_root=root)]
            self.assertEqual(collected, ["AGENTS.md", "CONTRIBUTING.md", "README.md", "docs/guide.md"])

    def test_link_checker_handles_code_labels_refs_case_nested_brackets_and_non_md_anchors(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-docs-links.") as tmp:
            root = Path(tmp)
            target = root / "SKILL.md"
            target.write_text("# Verify agent-crm\n\n## Limits\n\nBody.\n", encoding="utf-8")
            script = root / "crm"
            script.write_text("#!/usr/bin/env python3\n# limits\n", encoding="utf-8")
            doc = root / "README.md"

            good_text = (
                "See [`SKILL.md`](SKILL.md#limits) and [`SKILL.md`][skill-ref].\n"
                "Nested label [a [b] c](SKILL.md#limits) and script [crm](crm).\n"
                "Soft-wrapped [good\n"
                "link](SKILL.md#limits) and [wrapped\n"
                "ref][skill-ref].\n"
                "Ignore inline code `[fake](missing.md)` and ``[`fake2`](missing2.md)`` and `[x][nope]`.\n"
                "```md\n"
                "```sh\n"
                "[`fenced`](missing3.md#bad)\n"
                "[fenced-ref]: missing4.md\n"
                "[x][fenced-undef]\n"
                "```\n\n"
                "    [indented-code](missing-indented.md)\n"
                "    [indented-ref][missing-indented-ref]\n\n"
                "[skill-ref]: SKILL.md#limits\n"
            )
            self.assertEqual(
                _find_broken_links_in_text(doc, good_text, repo_root=root),
                [],
                "Good code-label, nested-bracket, wrapped, fenced, indented, and reference-style links should pass",
            )

            bad_wrapped_text = "See [a broken\nwrapped link](missing-wrapped.md) for details.\n"
            bad_wrapped_failures = _find_broken_links_in_text(doc, bad_wrapped_text, repo_root=root)
            self.assertEqual(len(bad_wrapped_failures), 1, f"Expected 1 wrapped-link failure, got {bad_wrapped_failures}")
            self.assertIn("missing-wrapped.md", bad_wrapped_failures[0])

            bad_wrapped_ref_text = "See [broken\nwrapped ref][undef-wrapped] for details.\n"
            bad_wrapped_ref_failures = _find_broken_links_in_text(doc, bad_wrapped_ref_text, repo_root=root)
            self.assertEqual(len(bad_wrapped_ref_failures), 1, f"Expected 1 wrapped-ref failure, got {bad_wrapped_ref_failures}")
            self.assertIn("[undef-wrapped]", bad_wrapped_ref_failures[0])

            bad_after_nested_fence = (
                "```md\n"
                "```sh\n"
                "[still-fenced](ignored.md)\n"
                "```\n\n"
                "Outside [broken](after-fence.md).\n"
            )
            bad_after_fence_failures = _find_broken_links_in_text(doc, bad_after_nested_fence, repo_root=root)
            self.assertEqual(len(bad_after_fence_failures), 1, f"Expected 1 post-fence failure, got {bad_after_fence_failures}")
            self.assertIn("after-fence.md", bad_after_fence_failures[0])

            bad_path_text = "See [`SKILL.md`](does-not-exist.md) for details.\n"
            bad_path_failures = _find_broken_links_in_text(doc, bad_path_text, repo_root=root)
            self.assertEqual(len(bad_path_failures), 1, f"Expected 1 failure, got {bad_path_failures}")
            self.assertIn("does-not-exist.md", bad_path_failures[0])

            bad_case_text = "See [skill](skill.md) for details.\n"
            bad_case_failures = _find_broken_links_in_text(doc, bad_case_text, repo_root=root)
            self.assertEqual(len(bad_case_failures), 1, f"Expected 1 case failure, got {bad_case_failures}")
            self.assertIn("skill.md", bad_case_failures[0])

            bad_anchor_text = "See [`SKILL.md`](SKILL.md#does-not-guarantee) for details.\n"
            bad_anchor_failures = _find_broken_links_in_text(doc, bad_anchor_text, repo_root=root)
            self.assertEqual(len(bad_anchor_failures), 1, f"Expected 1 failure, got {bad_anchor_failures}")
            self.assertIn("#does-not-guarantee", bad_anchor_failures[0])

            bad_non_md_anchor = "See [crm](crm#limits) for details.\n"
            bad_non_md_failures = _find_broken_links_in_text(doc, bad_non_md_anchor, repo_root=root)
            self.assertEqual(len(bad_non_md_failures), 1, f"Expected 1 non-md anchor failure, got {bad_non_md_failures}")
            self.assertIn("non-markdown", bad_non_md_failures[0])

            bad_nested_text = "See [a [b] c](missing.md) for details.\n"
            bad_nested_failures = _find_broken_links_in_text(doc, bad_nested_text, repo_root=root)
            self.assertEqual(len(bad_nested_failures), 1, f"Expected 1 nested-bracket failure, got {bad_nested_failures}")
            self.assertIn("missing.md", bad_nested_failures[0])

            bad_undef_ref = "See [x][nope] and [y][].\n"
            bad_undef_failures = _find_broken_links_in_text(doc, bad_undef_ref, repo_root=root)
            self.assertEqual(len(bad_undef_failures), 2, f"Expected 2 undefined-ref failures, got {bad_undef_failures}")
            self.assertTrue(any("[nope]" in f for f in bad_undef_failures))
            self.assertTrue(any("[y]" in f for f in bad_undef_failures))

            bad_ref_text = (
                "See [x][bad-path] and [`y`][bad-anchor].\n\n"
                "[bad-path]: missing-ref.md\n"
                "[bad-anchor]: SKILL.md#wrong-anchor\n"
            )
            bad_ref_failures = _find_broken_links_in_text(doc, bad_ref_text, repo_root=root)
            self.assertEqual(len(bad_ref_failures), 2, f"Expected 2 failures, got {bad_ref_failures}")
            self.assertTrue(any("missing-ref.md" in f for f in bad_ref_failures))
            self.assertTrue(any("#wrong-anchor" in f for f in bad_ref_failures))

            bad_list_cont_text = "- item\n\n    See [x](missing-list-cont.md).\n"
            bad_list_cont_failures = _find_broken_links_in_text(doc, bad_list_cont_text, repo_root=root)
            self.assertEqual(
                len(bad_list_cont_failures),
                1,
                f"Expected 1 list-continuation failure, got {bad_list_cont_failures}",
            )
            self.assertIn("missing-list-cont.md", bad_list_cont_failures[0])

            bad_ordered_cont_text = "1. item\n\n    See [y](missing-ordered-cont.md).\n"
            bad_ordered_cont_failures = _find_broken_links_in_text(doc, bad_ordered_cont_text, repo_root=root)
            self.assertEqual(
                len(bad_ordered_cont_failures),
                1,
                f"Expected 1 ordered list-continuation failure, got {bad_ordered_cont_failures}",
            )
            self.assertIn("missing-ordered-cont.md", bad_ordered_cont_failures[0])

            good_indented_after_list = (
                "- item\n\n"
                "      [indented-code-in-list](ignored-in-list.md)\n\n"
                "Normal paragraph.\n\n"
                "    [indented-after-list](ignored-after-list.md)\n"
            )
            self.assertEqual(
                _find_broken_links_in_text(doc, good_indented_after_list, repo_root=root),
                [],
                "True indented code blocks inside or after lists should remain ignored",
            )

            # Leading '/' resolves against repo_root (not filesystem root), images are checked, and ?query is stripped.
            (root / "docs").mkdir()
            design = root / "docs" / "design.md"
            design.write_text("# Design\n\n## Verify\n\nDetails.\n", encoding="utf-8")
            (root / "img").mkdir()
            (root / "img" / "diagram.png").write_bytes(b"PNG")
            nested_doc = root / "docs" / "nested.md"
            nested_doc.write_text("# Nested\n", encoding="utf-8")

            good_root_img_query = (
                "Root-relative [design](/docs/design.md#verify) and [skill](/SKILL.md#limits).\n"
                "Query params [skill-rel](../SKILL.md?plain=1#limits), [design](/docs/design.md?plain=1#verify), "
                "and [self](?plain=1#nested).\n"
                "Images ![diag](/img/diagram.png), ![rel](../img/diagram.png?raw=true), "
                "![ref][diag-ref], [![badge](/img/diagram.png)](/SKILL.md#limits), "
                "and external ![ext](https://example.com/pic.png).\n\n"
                "[diag-ref]: /img/diagram.png\n"
            )
            self.assertEqual(
                _find_broken_links_in_text(nested_doc, good_root_img_query, repo_root=root),
                [],
                "Root-relative repo links, valid image paths, and ?query links should pass",
            )

            bad_fs_root = "See [hosts](/etc/hosts) and [escape](/../etc/hosts).\n"
            bad_fs_failures = _find_broken_links_in_text(nested_doc, bad_fs_root, repo_root=root)
            self.assertEqual(len(bad_fs_failures), 2, f"Expected 2 root-relative failures, got {bad_fs_failures}")
            self.assertTrue(any("/etc/hosts" in f for f in bad_fs_failures))
            self.assertTrue(any("/../etc/hosts" in f for f in bad_fs_failures))

            bad_images = (
                "Inline ![missing](img/missing.png), root ![missing2](/img/nope.png), "
                "ref ![missing3][bad-img], linked [![missing4](img/bad-badge.png)](SKILL.md#limits).\n\n"
                "[bad-img]: img/missing-ref.png\n"
            )
            bad_img_failures = _find_broken_links_in_text(doc, bad_images, repo_root=root)
            self.assertEqual(len(bad_img_failures), 4, f"Expected 4 broken-image failures, got {bad_img_failures}")
            self.assertTrue(any("img/missing.png" in f for f in bad_img_failures))
            self.assertTrue(any("/img/nope.png" in f for f in bad_img_failures))
            self.assertTrue(any("img/missing-ref.png" in f for f in bad_img_failures))
            self.assertTrue(any("img/bad-badge.png" in f for f in bad_img_failures))

            bad_query_anchor = "See [bad](SKILL.md?plain=1#no-such-anchor) and [missing](missing.md?plain=1).\n"
            bad_qa_failures = _find_broken_links_in_text(doc, bad_query_anchor, repo_root=root)
            self.assertEqual(len(bad_qa_failures), 2, f"Expected 2 ?query failures, got {bad_qa_failures}")
            self.assertTrue(any("#no-such-anchor" in f for f in bad_qa_failures))
            self.assertTrue(any("missing.md?plain=1" in f for f in bad_qa_failures))

    def test_readme_documents_all_commands_and_error_codes(self) -> None:
        crm = _load_crm_module()
        readme_text = README_PATH.read_text(encoding="utf-8")
        problems = _check_readme_contract(readme_text, crm.COMMANDS, crm.ERROR_EXIT_CODES)
        if problems:
            self.fail("\n".join(problems))

    def test_readme_install_for_agents_expected_output_parses(self) -> None:
        readme_text = README_PATH.read_text(encoding="utf-8")
        match = re.search(r"^## Install for agents[ \t]*$(.*?)(?=^## )", readme_text, re.MULTILINE | re.DOTALL)
        self.assertIsNotNone(match, "README.md is missing the '## Install for agents' section.")
        blocks = re.findall(r"^```json[ \t]*\n(.*?)^```[ \t]*$", match.group(1), re.MULTILINE | re.DOTALL)
        self.assertEqual(len(blocks), 1, "Expected one ```json expected-output block in '## Install for agents'.")
        lines = [line for line in blocks[0].splitlines() if line.strip()]
        self.assertTrue(lines, "The ```json block in '## Install for agents' is empty.")
        for line in lines:
            envelope = json.loads(line)
            self.assertIs(envelope.get("ok"), True, line)

    def test_readme_daily_loop_expected_output_parses(self) -> None:
        argvs, envelopes, db_path = _readme_daily_loop_blocks(README_PATH.read_text(encoding="utf-8"))
        self.assertTrue(db_path.startswith("/tmp/"), f"The daily loop must use a /tmp database, got {db_path!r}")
        self.assertEqual(len(argvs), len(envelopes), "One JSON line per ./crm command in the daily-loop section.")
        self.assertEqual(tuple(e.get("command") for e in envelopes), DAILY_LOOP_COMMANDS)
        for envelope in envelopes:
            self.assertIs(envelope.get("ok"), True, envelope)
            self.assertEqual(envelope.get("mode"), "demo", envelope)
        self.assertEqual(envelopes[0]["data"]["db_path"], db_path)
        self.assertEqual(argvs[1], ["cadence", "due", "--as-of", "2025-03-04"])
        self.assertEqual(argvs[5], ["cadence", "due", "--tier", "key"], "The last step must run without --as-of so the plain note is in range.")
        first_due, plain_note, now_due = envelopes[1]["data"], envelopes[4]["data"]["note"], envelopes[5]["data"]
        self.assertEqual([(i["contact"]["name"], i["overdue_days"]) for i in first_due["due"]], [("Mina Patel", 19)])
        self.assertEqual(first_due["due"][0]["last_note"]["id"], 2)
        self.assertEqual(first_due["due"][0]["last_note"]["channel"], "call")
        self.assertEqual([f["id"] for f in first_due["due"][0]["open_followups"]], [1])
        self.assertEqual(plain_note["channel"], "note")
        # The plain note is at or before the run-time as_of, so it is in range and still must not reset the clock.
        self.assertLessEqual(plain_note["created_at"], now_due["as_of"])
        self.assertEqual([i["contact"]["name"] for i in now_due["due"]], ["Mina Patel"])
        mina = now_due["due"][0]
        self.assertEqual(mina["last_note"]["id"], 2, "A plain note must not reset the cadence clock.")
        self.assertEqual(mina["last_interaction_at"], "2025-02-10T15:45:00Z")
        self.assertEqual(mina["due_at"], "2025-02-13T15:45:00Z")
        notes = envelopes[2]["data"]["notes"]
        self.assertEqual([n["id"] for n in notes], sorted((n["id"] for n in notes), reverse=True))

    def test_readme_daily_loop_reproduces_on_a_temp_db(self) -> None:
        argvs, envelopes, db_path = _readme_daily_loop_blocks(README_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory(prefix="test-docs-daily-loop.") as tmp:
            env = {k: v for k, v in os.environ.items() if not k.startswith("AGENT_CRM_")}
            env["AGENT_CRM_DB"] = os.path.join(tmp, "crm.db")
            for argv, expected in zip(argvs, envelopes):
                proc = subprocess.run(
                    [sys.executable, str(CRM_PATH), *argv], env=env, capture_output=True, text=True, timeout=60,
                )
                self.assertEqual(proc.returncode, 0, f"{argv}: {proc.stdout}{proc.stderr}")
                actual = json.loads(proc.stdout)
                if actual.get("command") == "init":
                    self.assertEqual(actual["data"]["db_path"], env["AGENT_CRM_DB"])
                self.assertEqual(
                    _stable_daily_loop_envelope(actual, argv), _stable_daily_loop_envelope(expected, argv),
                    f"README daily-loop output for ./crm {' '.join(argv)} no longer matches a real run.",
                )
        self.assertTrue(db_path)

    def test_readme_contract_rejects_stale_flags_and_unknown_error_codes(self) -> None:
        crm = _load_crm_module()
        readme_text = README_PATH.read_text(encoding="utf-8")

        bogus_flag_readme = readme_text.replace(
            "| `status` | None |",
            "| `status` | `--bogus-flag` |",
            1,
        )
        self.assertNotEqual(bogus_flag_readme, readme_text)
        flag_problems = _check_readme_contract(bogus_flag_readme, crm.COMMANDS, crm.ERROR_EXIT_CODES)
        self.assertTrue(
            any("status --bogus-flag" in p for p in flag_problems),
            f"Expected stale flag failure, got {flag_problems}",
        )

        exit_bullet_marker = "- Exit code `2` returns `invalid_args`"
        for bad_clause in (
            "- Exit code `2` returns `invalid_args`, `ghost_code`",
            "- Exit code `2` returns `invalid_args` and `ghost_code`",
            "- Exit code `2` returns `invalid_args` as well as `ghost_code`",
        ):
            bogus_code_readme = readme_text.replace(exit_bullet_marker, bad_clause, 1)
            self.assertNotEqual(bogus_code_readme, readme_text)
            code_problems = _check_readme_contract(bogus_code_readme, crm.COMMANDS, crm.ERROR_EXIT_CODES)
            self.assertTrue(
                any("ghost_code" in p for p in code_problems),
                f"Expected unknown error-code failure for {bad_clause!r}, got {code_problems}",
            )

        # Known JSON output fields (like anchor `db_id`) in non-parenthetical exit-bullet text pass.
        exit1_db_id_marker = "or anchor `db_id` / real anchor-path check fails"
        self.assertIn(exit1_db_id_marker, readme_text)
        self.assertEqual(
            _check_readme_contract(readme_text, crm.COMMANDS, crm.ERROR_EXIT_CODES),
            [],
            "README with non-parenthetical known field `db_id` in exit-code bullet should pass",
        )

        # Unknown non-parenthetical snake_case tokens fail even outside returns/or/comma clauses.
        bogus_prose_token_readme = readme_text.replace(
            exit1_db_id_marker,
            "or anchor `db_id` / `bogus_field` check fails",
            1,
        )
        self.assertNotEqual(bogus_prose_token_readme, readme_text)
        bogus_prose_problems = _check_readme_contract(
            bogus_prose_token_readme, crm.COMMANDS, crm.ERROR_EXIT_CODES
        )
        self.assertTrue(
            any("bogus_field" in p for p in bogus_prose_problems),
            f"Expected unknown non-parenthetical snake_case token failure, got {bogus_prose_problems}",
        )

        # Parenthetical mentions must not fail as error codes.
        prose_mention_readme = readme_text.replace(
            "when chain, anchor, or reconcile verification fails",
            "when chain, anchor, or reconcile verification fails (unlike `invalid_args` or `some_field`)",
            1,
        )
        self.assertNotEqual(prose_mention_readme, readme_text)
        self.assertEqual(
            _check_readme_contract(prose_mention_readme, crm.COMMANDS, crm.ERROR_EXIT_CODES),
            [],
            "Parenthetical prose mentions in exit-code bullets should not trigger false positives",
        )

    def test_verify_loop_drives_every_command(self) -> None:
        crm = _load_crm_module()
        invocations = _extract_verify_loop_invoked_args(VERIFY_LOOP_PATH)
        self.assertTrue(
            invocations,
            f"No run_crm(...) command invocations found in {VERIFY_LOOP_PATH}. "
            "Check that verify-loop.sh invokes commands via run_crm.",
        )

        missing_commands, missing_flags = _check_verify_loop_coverage(invocations, crm.COMMANDS)

        if missing_commands or missing_flags:
            display_path = (
                VERIFY_LOOP_PATH.relative_to(REPO_ROOT)
                if REPO_ROOT in VERIFY_LOOP_PATH.parents or VERIFY_LOOP_PATH == REPO_ROOT
                else VERIFY_LOOP_PATH
            )
            parts: List[str] = []
            if missing_commands:
                parts.append(
                    f"Commands in crm.COMMANDS not driven via run_crm(...) in {display_path}: "
                    + ", ".join(missing_commands)
                )
            if missing_flags:
                parts.append(
                    f"Flags in crm.COMMANDS not driven via run_crm(...) in {display_path}: "
                    + ", ".join(missing_flags)
                )
            self.fail("\n".join(parts))

    def test_verify_loop_coverage_ignores_invalid_argv_shape_invocations(self) -> None:
        """Syntactic argv-shape failures (unknown flags/subcommands) do not count as driven.

        Note: runtime/semantic expected failures that use a valid argv shape (such as
        --limit 0 or backup --out /existing) are not filtered out by this static check.
        """
        crm = _load_crm_module()
        invocations = _extract_verify_loop_invoked_args(VERIFY_LOOP_PATH)
        # Drop all real backup invocations and leave only an invalid-flag expected failure.
        only_bad_backup = [inv for inv in invocations if not inv or inv[0] != "backup"]
        only_bad_backup.append(("backup", "--out", "/tmp/x.db", "--actor", "x"))
        only_bad_backup.append(("contact", "delete", "1"))
        missing_commands, _missing_flags = _check_verify_loop_coverage(only_bad_backup, crm.COMMANDS)
        self.assertIn("backup", missing_commands)

    def test_mutation_check_covers_verify_loop_steps(self) -> None:
        loop_steps = _extract_verify_loop_step_names(VERIFY_LOOP_PATH)
        self.assertTrue(loop_steps, f"No recorded steps found in {VERIFY_LOOP_PATH}")
        mutants, defined_funcs = _extract_mutation_check_mutants(MUTATION_CHECK_PATH)
        problems = _check_mutant_step_coverage(loop_steps, mutants, defined_funcs)
        if problems:
            self.fail("\n".join(problems))

    def test_mutant_step_coverage_rejects_deleted_mutant_and_stale_step(self) -> None:
        loop_steps = _extract_verify_loop_step_names(VERIFY_LOOP_PATH)
        mutants, defined_funcs = _extract_mutation_check_mutants(MUTATION_CHECK_PATH)

        # Deleting the sole mutant for a covered step must fail.
        without_status_demo = [m for m in mutants if m[2] != "status.demo"]
        self.assertLess(len(without_status_demo), len(mutants))
        deleted_problems = _check_mutant_step_coverage(loop_steps, without_status_demo, defined_funcs)
        self.assertTrue(
            any("status.demo" in p for p in deleted_problems),
            f"Expected missing-mutant failure for status.demo, got {deleted_problems}",
        )

        # Deleting even one mutant from a multi-mutant step must fail via REQUIRED_MUTANT_NAMES.
        without_one_multi = [m for m in mutants if m[1] != "backup_raw_file_copy"]
        self.assertEqual(len(without_one_multi), len(mutants) - 1)
        multi_problems = _check_mutant_step_coverage(loop_steps, without_one_multi, defined_funcs)
        self.assertTrue(
            any("backup_raw_file_copy" in p for p in multi_problems),
            f"Expected pinned-mutant floor failure for backup_raw_file_copy, got {multi_problems}",
        )

        # Adding a new mutant (superset of REQUIRED_MUTANT_NAMES) must pass.
        with_added = list(mutants) + [("R5", "brand_new_mutant", mutants[0][2], mutants[0][3])]
        self.assertEqual(
            _check_mutant_step_coverage(loop_steps, with_added, defined_funcs),
            [],
            "Adding a new mutant on an existing step should pass the mutant floor check",
        )

        # Pointing a mutant at a non-existent step must fail.
        with_stale = list(mutants) + [("R1", "fake_mutant", "nonexistent.step", mutants[0][3])]
        stale_problems = _check_mutant_step_coverage(loop_steps, with_stale, defined_funcs)
        self.assertTrue(
            any("nonexistent.step" in p for p in stale_problems),
            f"Expected stale-step failure, got {stale_problems}",
        )

    def test_verify_loop_extractor_handles_argv_keyword_loops_and_ignores_dead_branches(self) -> None:
        sample = (
            "run_crm('outside', 'f', ['outside'])\n"
            "try:\n"
            "    def unused():\n"
            "        run_crm('unused', 'f', ['unused'])\n"
            "    current_step, current_feature, current_entry = 's1', 'f1', './crm init'\n"
            "    run_crm(current_step, current_feature, argv=['init', '--mode', 'real'])\n"
            "    run_crm(current_step, current_feature, ['verify-audit', '--anchor-file', str(p), '--anchor-new'])\n"
            "    cmds = [\n"
            "        (['note', 'add', '--contact', str(cid), '--body', 'X', '--actor', 'ops'], 'note.add'),\n"
            "    ]\n"
            "    for argv_c, expected_cmd in cmds:\n"
            "        run_crm(current_step, current_feature, argv_c)\n"
            "    if False:\n"
            "        run_crm('dead1', 'f1', ['backup', '--out', 'x'])\n"
            "        for dead_argv in (['reset', '--yes'],):\n"
            "            run_crm('dead_loop', 'f1', dead_argv)\n"
            "    if 0:\n"
            "        run_crm('dead2', 'f1', ['status'])\n"
            "    if True:\n"
            "        run_crm(current_step, current_feature, ['audit', '--limit', '2'])\n"
            "    else:\n"
            "        run_crm('dead3', 'f1', ['reset'])\n"
            "    record_step(current_step, current_feature, current_entry, True, 'ok')\n"
            "    current_step, current_feature, current_entry = 'unrecorded', 'f2', './crm backup'\n"
            "    run_crm(current_step, current_feature, ['verify-audit'])\n"
            "except Exception:\n"
            "    run_crm('err', 'f', ['contact', 'list'])\n"
        )
        invocations = _extract_verify_loop_invoked_args_from_source(sample)
        self.assertEqual(
            invocations,
            [
                ("init", "--mode", "real"),
                ("verify-audit", "--anchor-file", None, "--anchor-new"),
                ("note", "add", "--contact", None, "--body", "X", "--actor", "ops"),
                ("audit", "--limit", "2"),
            ],
        )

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
            "Passing 102/102 shows targeted detection",
            "102 targeted, contract-breaking mutants",
            "22 round-1 + 21 round-2",
            "65 steps",
            "412 unit tests",
            "65-step loop",
            "all 102 mutations are caught",
            "`102` targeted mutants",
            "**102** mutants",
            "102 mutation checks",
            "65 loop checks",
            "catches 102 of 102",
            "102 targeted\nmutants",
            "400+ tests",
            "a 102-mutant suite",
            "mutants: 102",
            "mutants (102)",
            "mutant count is 102",
            "102 are caught",
            "9 steps",
            "all 9 checks",
            "65 assertions",
            "steps: 9",
            "tests (412)",
            "checks: 9",
            "mutants (currently 102)",
            "mutant total: 102",
            "102 targeted mutators",
            "65 recorded steps",
            "each of the 102 targeted cases",
            "nine feature areas",
            "twelve mutants",
        ]
        for phrase in positive_cases:
            matches = _find_hardcoded_counts(f"Prose with {phrase} here.\n", "<positive>")
            self.assertTrue(matches, f"Expected hard-coded count detector to catch {phrase!r}")

        negative_cases = [
            "Python 3 tests pass cleanly.\n",
            "See 5 tests/test_crm.py for examples.\n",
            "See https://example.com/runs/102/102 for details.\n",
            "Updated on 2026/12/08 and 12/08/2026 (2026/12).\n",
            "Uses 200x concurrent-write consistency stress test.\n",
            "We split 50/50 between read and write paths.\n",
            "The service runs 24/7 in production.\n",
            "Check exit codes 0/1 in the wrapper.\n",
            "Wait 5 seconds before running tests.\n",
            "Run chmod 600 the copy before the tests.\n",
            "Creates files with `0600`/`0700` permissions.\n",
            "Exit code 1 means tests failed.\n",
            "Returns 2 when tests are skipped.\n",
            "Wait 10 seconds between checks.\n",
            "Use --limit 500 checks sparingly.\n",
            "Set mode 600 before the checks.\n",
            "On failure, exit `1` checks the error code.\n",
            "Allow at most 100 checks per batch.\n",
            "Supports 1 to 500 checks in one call.\n",
            "Run the 3 checks below before shipping.\n",
            "```sh\nRan 412 tests in 1.234s\n102/102\n```\n",
            "~~~\n102 targeted mutants\n~~~\n",
        ]
        for text in negative_cases:
            matches = _find_hardcoded_counts(text, "<negative>")
            self.assertEqual(matches, [], f"Did not expect violation for {text!r}, got {matches}")


if __name__ == "__main__":
    unittest.main()
