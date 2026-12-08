#!/usr/bin/env python3
"""Generate evidence.md and evidence.json tying the feature map to a verify-loop run."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import platform
import re
import shlex
import subprocess
import sys
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple


DEFAULT_FEATURES_DIR = Path(__file__).resolve().parent.parent / "features"
MAX_ENVELOPE_CHARS = 4000

SECTION_HEADER_RE = re.compile(r"^## (\S+) \[feature=([^\]]*)\] \[entry=([^\]]*)\]\s*$")
TASKS_HEADING_RE = re.compile(r"^## Tasks\s*$")
NEXT_H2_RE = re.compile(r"^## ")
RESULT_LINE_RE = re.compile(r"^result=(PASS|FAIL|SKIP):\s*(.*)$")

SINGLE_WORD_COMMANDS = frozenset({"init", "status", "reset", "audit", "verify-audit", "backup"})
SUBCMD_TOKEN_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_-]*$")
ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$")
FLAG_TOKEN_RE = re.compile(r"^(--[A-Za-z0-9][A-Za-z0-9_-]*)(?:=.*)?$")
CRM_CLAIM_START_RE = re.compile(r"(?:^|(?<=[\s,;(`]))\./crm(?=$|[\s,;)`])")
NEXT_CRM_BOUNDARY_RE = re.compile(r"\s+(?:(?:and|or)\s+)?`?\./crm(?=$|[\s,;)`])")
EXIT_GROUP_RE = re.compile(
    r"\bexit(?:\s+code)?\s+`?(\d+)`?((?:\s*(?:or|/|\|)\s*`?\d+`?)*)",
    re.IGNORECASE,
)
COMMAND_FIELD_RE = re.compile(
    r'\bcommand\s*:\s*((?:"[^"]*"|null)(?:\s*`?\s*\|\s*`?\s*(?:"[^"]*"|null))*)',
)
ERROR_CODE_RE = re.compile(
    r'\berror\.code\s*:\s*("[^"]*"(?:\s*`?\s*\|\s*`?\s*"[^"]*")*)',
)
OK_FIELD_RE = re.compile(r"(?<![A-Za-z0-9_.])ok\s*:\s*(true|false)\b")
BACKTICK_SPAN_RE = re.compile(r"`([^`]+)`")
KEY_COLON_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*:")
JSON_STRING_RE = re.compile(r'"(?:[^"\\]|\\.)*"')
JSON_NUMBER_RE = re.compile(r"-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?")
LITERAL_END_CHARS = frozenset(",}]);|")
HANDLED_ENVELOPE_KEYS = frozenset({"ok", "command", "error.code"})


def _strip_backticks(value: str) -> str:
    s = value.strip()
    if len(s) >= 2 and s.startswith("`") and s.endswith("`") and s.count("`") == 2:
        return s[1:-1].strip()
    return s


def _split_table_row(line: str) -> List[str]:
    cells = re.split(r"(?<!\\)\|", line.strip()[1:-1])
    return [c.strip().replace(r"\|", "|") for c in cells]


def _is_separator_row(cells: Sequence[str]) -> bool:
    return bool(cells) and all(re.fullmatch(r":?-{3,}:?", c.strip()) for c in cells)


def parse_feature_file(md_path: Path) -> List[Dict[str, Any]]:
    """Parse the '## Tasks' markdown table from a feature map file."""
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()
    in_tasks = False
    header: Optional[List[str]] = None
    tasks: List[Dict[str, Any]] = []

    for lineno, line in enumerate(lines, start=1):
        if not in_tasks:
            if TASKS_HEADING_RE.match(line):
                in_tasks = True
            continue
        if NEXT_H2_RE.match(line):
            break
        stripped = line.strip()
        if not (stripped.startswith("|") and stripped.endswith("|")):
            continue
        cells = _split_table_row(stripped)
        if header is None:
            header = [c.lower() for c in cells]
            continue
        if _is_separator_row(cells):
            continue
        if len(cells) < 5:
            raise ValueError(f"{md_path}:{lineno}: expected 5 table columns, got {len(cells)}")
        task_id = _strip_backticks(cells[0])
        wants_to = cells[1].strip()
        command = _strip_backticks(cells[2])
        expected_envelope = cells[3].strip()
        raw_steps = [s.strip() for s in cells[4].split(",") if s.strip()]
        proof_steps = [_strip_backticks(s) for s in raw_steps if _strip_backticks(s)]
        tasks.append(
            {
                "task": task_id,
                "feature_file": md_path.name,
                "wants_to": wants_to,
                "command": command,
                "expected_envelope": expected_envelope,
                "proof_steps": proof_steps,
            }
        )
    return tasks


def load_feature_map(features_dir: Path) -> List[Dict[str, Any]]:
    """Load all tasks from feature markdown files (excluding README.md)."""
    if not features_dir.is_dir():
        raise FileNotFoundError(f"Features directory does not exist: {features_dir}")
    md_files = sorted(p for p in features_dir.glob("*.md") if p.name != "README.md")
    tasks: List[Dict[str, Any]] = []
    for md_path in md_files:
        tasks.extend(parse_feature_file(md_path))
    return tasks


def _truncate_text(text: str, limit: int = MAX_ENVELOPE_CHARS) -> Tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    omitted = len(text) - limit
    return f"{text[:limit]}\n... [truncated: {omitted} chars omitted; original length {len(text)} chars]", True


def parse_transcript(transcript_path: Path) -> Dict[str, List[Dict[str, Any]]]:
    """Parse transcript.log '## <step> [feature=..] [entry=..]' blocks by step name."""
    text = transcript_path.read_text(encoding="utf-8")
    by_step: Dict[str, List[Dict[str, Any]]] = {}

    current: Optional[Dict[str, Any]] = None
    capture_field: Optional[str] = None
    capture_lines: List[str] = []

    def finish_field() -> None:
        nonlocal capture_field, capture_lines
        if current is not None and capture_field is not None:
            while capture_lines and capture_lines[-1] == "":
                capture_lines.pop()
            current[capture_field] = "\n".join(capture_lines)
        capture_field = None
        capture_lines = []

    def finish_current() -> None:
        nonlocal current
        finish_field()
        if current is not None:
            by_step.setdefault(current["step"], []).append(current)
            current = None

    for line in text.splitlines():
        header_match = SECTION_HEADER_RE.match(line)
        if header_match:
            finish_current()
            current = {
                "step": header_match.group(1),
                "feature_id": header_match.group(2),
                "entry_point": header_match.group(3),
                "command": "",
                "exit_code": "",
                "stdout": "",
                "stderr": "",
            }
            continue

        if current is None:
            continue

        if line.startswith("finished_at=") or line.startswith("overall="):
            finish_current()
            continue

        if RESULT_LINE_RE.match(line):
            finish_current()
            continue

        if capture_field is None and line.startswith("$ "):
            current["command"] = line[2:]
            continue

        if capture_field is None and line.startswith("exit_code="):
            current["exit_code"] = line[len("exit_code=") :]
            continue

        if line.startswith("stdout=") and capture_field is None:
            capture_field = "stdout"
            capture_lines = [line[len("stdout=") :]]
            continue

        if line.startswith("stderr=") and capture_field in (None, "stdout"):
            finish_field()
            capture_field = "stderr"
            capture_lines = [line[len("stderr=") :]]
            continue

        if capture_field is not None:
            capture_lines.append(line)

    finish_current()
    return by_step


def _safe_shlex_split(text: str) -> List[str]:
    try:
        return shlex.split(text)
    except ValueError:
        return text.split()


def _is_crm_binary(token: str) -> bool:
    return token in ("./crm", "crm") or token.endswith("/crm")


def _extract_command_tokens(argv: Sequence[str]) -> Tuple[str, ...]:
    """Extract normalized (group[, subcommand][, --help|-h]) tokens from crm argv."""
    if not argv:
        return ()
    first = argv[0]
    if first in ("--help", "-h"):
        return (first,)
    help_flag = next((tok for tok in argv if tok in ("--help", "-h")), None)
    if first.startswith("-") or first.startswith("<") or first.startswith("["):
        return (help_flag,) if help_flag else ()
    group = first
    if group in SINGLE_WORD_COMMANDS:
        return (group, help_flag) if help_flag else (group,)
    if len(argv) >= 2 and SUBCMD_TOKEN_RE.fullmatch(argv[1]):
        return (group, argv[1], help_flag) if help_flag else (group, argv[1])
    return (group, help_flag) if help_flag else (group,)


def _format_command_tokens(tokens: Tuple[str, ...]) -> str:
    if not tokens:
        return "./crm"
    return "./crm " + " ".join(tokens)


def _slice_command_chunk(text: str, start: int) -> str:
    in_quote: Optional[str] = None
    i = start
    n = len(text)
    while i < n:
        ch = text[i]
        if in_quote is not None:
            if ch == in_quote:
                in_quote = None
            elif ch == "\\" and in_quote == '"' and i + 1 < n:
                i += 1
            i += 1
            continue
        if ch in ("'", '"'):
            in_quote = ch
            i += 1
            continue
        if ch in ("`", ",", ";", ")"):
            break
        if text[i : i + 2] in ("&&", "||"):
            break
        if i > start and ch.isspace() and NEXT_CRM_BOUNDARY_RE.match(text, i):
            break
        i += 1
    return text[start:i].strip()


def _tokenize_outside_brackets(text: str) -> List[Tuple[str, bool]]:
    """Split text into (token, was_quoted) pairs, ignoring content inside [...] outside quotes."""
    tokens: List[Tuple[str, bool]] = []
    buf: List[str] = []
    token_started = False
    token_quoted = False
    depth = 0
    in_quote: Optional[str] = None
    i = 0
    n = len(text)

    def flush() -> None:
        nonlocal buf, token_started, token_quoted
        if token_started:
            tokens.append(("".join(buf), token_quoted))
            buf = []
            token_started = False
            token_quoted = False

    while i < n:
        ch = text[i]
        if in_quote is not None:
            if ch == in_quote:
                in_quote = None
            elif ch == "\\" and in_quote == '"' and i + 1 < n:
                i += 1
                if depth == 0:
                    buf.append(text[i])
            else:
                if depth == 0:
                    buf.append(ch)
            i += 1
            continue
        if ch in ("'", '"'):
            in_quote = ch
            if depth == 0 and not token_started:
                token_started = True
                token_quoted = True
            i += 1
            continue
        if ch == "[":
            if depth == 0:
                flush()
            depth += 1
            i += 1
            continue
        if ch == "]":
            if depth > 0:
                depth -= 1
            i += 1
            continue
        if depth > 0:
            i += 1
            continue
        if ch.isspace():
            flush()
            i += 1
            continue
        token_started = True
        buf.append(ch)
        i += 1

    flush()
    return tokens


def _extract_required_flags(tokenized_argv: Sequence[Tuple[str, bool]]) -> Tuple[str, ...]:
    """Extract required `--flag` names from unbracketed, unquoted argv tokens (excluding `--actor`)."""
    flags: List[str] = []
    for tok, was_quoted in tokenized_argv:
        if was_quoted:
            continue
        if tok == "--":
            break
        match = FLAG_TOKEN_RE.match(tok)
        if not match:
            continue
        flag_name = match.group(1)
        if flag_name == "--actor":
            continue
        if flag_name not in flags:
            flags.append(flag_name)
    return tuple(flags)


def parse_command_flag_claims(command_cell: str) -> List[Tuple[Tuple[str, ...], Tuple[str, ...]]]:
    """Extract all `(cmd_tokens, required_flags)` claims from a task's Command cell.

    Policy: if a Command cell lists multiple `./crm ...` invocations (whether in
    separate backticked spans or separated by commas / `and` / `;` / `&&`),
    ALL of them are extracted in order (deduplicated by `(cmd_tokens, required_flags)`)
    and every claimed command must have a matching invocation with all its required
    flags. Non-bracketed `--flag` tokens are required except `--actor`.
    If the Command cell contains no `./crm` token, returns [].
    """
    claims: List[Tuple[Tuple[str, ...], Tuple[str, ...]]] = []
    for match in CRM_CLAIM_START_RE.finditer(command_cell):
        chunk = _slice_command_chunk(command_cell, match.start())
        tokenized = _tokenize_outside_brackets(chunk)
        if not tokenized or tokenized[0][0] != "./crm":
            continue
        argv = [tok for tok, _ in tokenized[1:]]
        cmd_tokens = _extract_command_tokens(argv)
        req_flags = _extract_required_flags(tokenized[1:])
        pair = (cmd_tokens, req_flags)
        if pair not in claims:
            claims.append(pair)
    return claims


def parse_command_claims(command_cell: str) -> List[Tuple[str, ...]]:
    """Extract all `./crm <group> [<sub>]` command claims from a task's Command cell."""
    claims: List[Tuple[str, ...]] = []
    for cmd_tokens, _req_flags in parse_command_flag_claims(command_cell):
        if cmd_tokens not in claims:
            claims.append(cmd_tokens)
    return claims


def _extract_recorded_crm_argv(raw_command: str) -> Optional[List[str]]:
    """Extract argv tokens after the `crm` binary from a recorded transcript command line.

    Strips `(cd ... && ...)` wrappers, leading env assignments (`VAR=...`) or
    `env [-u VAR]`, absolute paths to a `crm` copy, and trailing `)`.
    Returns None if the recorded line is not a `crm` invocation.
    """
    s = raw_command.strip()
    if not s:
        return None
    while s.startswith("(") and s.endswith(")"):
        s = s[1:-1].strip()
    while s.endswith(")") and s.count("(") < s.count(")"):
        s = s[:-1].strip()
    tokens = _safe_shlex_split(s)
    while tokens and tokens[0] == "cd" and "&&" in tokens:
        tokens = tokens[tokens.index("&&") + 1 :]
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if ENV_ASSIGN_RE.match(tok):
            idx += 1
            continue
        if tok == "env":
            idx += 1
            while idx < len(tokens):
                if tokens[idx] == "-u" and idx + 1 < len(tokens):
                    idx += 2
                elif ENV_ASSIGN_RE.match(tokens[idx]):
                    idx += 1
                else:
                    break
            continue
        break
    tokens = tokens[idx:]
    if not tokens:
        return None
    if os.path.basename(tokens[0]).startswith("python") and len(tokens) > 1 and _is_crm_binary(tokens[1]):
        tokens = tokens[1:]
    if not _is_crm_binary(tokens[0]):
        return None
    return tokens[1:]


def _extract_recorded_flags(argv: Sequence[str]) -> Set[str]:
    """Extract all `--flag` names present as whole tokens (or `--flag=value`) in recorded argv."""
    flags: Set[str] = set()
    for tok in argv:
        if tok == "--":
            break
        match = FLAG_TOKEN_RE.match(tok)
        if match:
            flags.add(match.group(1))
    return flags


def normalize_recorded_command(raw_command: str) -> Optional[Tuple[str, ...]]:
    """Normalize a transcript command line to `./crm` group/subcommand tokens."""
    argv = _extract_recorded_crm_argv(raw_command)
    if argv is None:
        return None
    return _extract_command_tokens(argv)


def _json_value_key(val: Any) -> Tuple[str, Any]:
    if isinstance(val, bool):
        return ("bool", val)
    if val is None:
        return ("null", None)
    if isinstance(val, (int, float)):
        return ("num", float(val))
    return ("str", val)


def _json_values_equal(actual: Any, expected: Any) -> bool:
    if isinstance(expected, bool) or isinstance(actual, bool):
        return type(actual) is type(expected) and actual == expected
    if expected is None or actual is None:
        return actual is None and expected is None
    if isinstance(expected, (int, float)) and isinstance(actual, (int, float)):
        return actual == expected
    return type(actual) is type(expected) and actual == expected


def _parse_one_literal(span: str, pos: int) -> Tuple[bool, Any, int]:
    """Parse one JSON literal (string, bool, null, number) at span[pos], rejecting placeholders."""
    n = len(span)
    if pos >= n:
        return False, None, pos

    if span[pos] == '"':
        sm = JSON_STRING_RE.match(span, pos)
        if not sm:
            return False, None, pos
        end = sm.end()
        if end < n and not span[end].isspace() and span[end] not in LITERAL_END_CHARS:
            return False, None, pos
        try:
            val = json.loads(sm.group(0))
        except ValueError:
            return False, None, pos
        if isinstance(val, str) and len(val) >= 2 and val.startswith("<") and val.endswith(">"):
            return False, None, end
        return True, val, end

    for kw, pyval in (("true", True), ("false", False), ("null", None)):
        if span.startswith(kw, pos):
            end = pos + len(kw)
            if end == n or span[end].isspace() or span[end] in LITERAL_END_CHARS:
                return True, pyval, end

    if span[pos] == "-" or span[pos].isdigit():
        nm = JSON_NUMBER_RE.match(span, pos)
        if nm:
            end = nm.end()
            if end == n or span[end].isspace() or span[end] in LITERAL_END_CHARS:
                try:
                    val = json.loads(nm.group(0))
                except ValueError:
                    return False, None, pos
                return True, val, end

    return False, None, pos


def _parse_literal_pairs_from_span(span: str) -> List[Tuple[str, Tuple[Any, ...]]]:
    """Scan one backticked span left-to-right for literal `key: value` pairs."""
    pairs: List[Tuple[str, Tuple[Any, ...]]] = []
    i = 0
    n = len(span)
    while i < n:
        ch = span[i]
        if ch == '"':
            sm = JSON_STRING_RE.match(span, i)
            i = sm.end() if sm else i + 1
            continue
        prev_is_ident = i > 0 and (span[i - 1].isalnum() or span[i - 1] in ("_", "."))
        if not prev_is_ident and (ch.isalpha() or ch == "_"):
            km = KEY_COLON_RE.match(span, i)
            if km:
                key = km.group(1)
                j = km.end()
                while j < n and span[j].isspace():
                    j += 1
                ok, first_val, pos = _parse_one_literal(span, j)
                if ok:
                    vals: List[Any] = [first_val]
                    valid_chain = True
                    while True:
                        k = pos
                        while k < n and span[k].isspace():
                            k += 1
                        if k < n and span[k] == "|":
                            k += 1
                            while k < n and span[k].isspace():
                                k += 1
                            ok2, next_val, pos2 = _parse_one_literal(span, k)
                            if not ok2:
                                valid_chain = False
                                pos = pos2
                                break
                            vals.append(next_val)
                            pos = pos2
                        else:
                            break
                    if valid_chain and key not in HANDLED_ENVELOPE_KEYS:
                        dedup_vals: List[Any] = []
                        seen_keys: Set[Tuple[str, Any]] = set()
                        for v in vals:
                            vk = _json_value_key(v)
                            if vk not in seen_keys:
                                seen_keys.add(vk)
                                dedup_vals.append(v)
                        pairs.append((key, tuple(dedup_vals)))
                    i = pos
                    continue
                i = j
                continue
        i += 1
    return pairs


def parse_literal_envelope_pairs(expected_envelope: str) -> List[Tuple[str, Tuple[Any, ...]]]:
    """Extract deduplicated literal `(key, allowed_values)` pairs from backticks in Expected envelope."""
    pairs: List[Tuple[str, Tuple[Any, ...]]] = []
    seen: Set[Tuple[str, Tuple[Tuple[str, Any], ...]]] = set()
    for match in BACKTICK_SPAN_RE.finditer(expected_envelope):
        for key, vals in _parse_literal_pairs_from_span(match.group(1)):
            sig = (key, tuple(_json_value_key(v) for v in vals))
            if sig not in seen:
                seen.add(sig)
                pairs.append((key, vals))
    return pairs


def parse_envelope_claims(expected_envelope: str) -> Dict[str, Any]:
    """Parse exit code, ok, command, error.code, and literal pair claims from Expected envelope."""
    exits: Set[int] = set()
    for match in EXIT_GROUP_RE.finditer(expected_envelope):
        exits.add(int(match.group(1)))
        for extra in re.findall(r"\d+", match.group(2)):
            exits.add(int(extra))

    ok_vals: Set[bool] = set()
    for match in OK_FIELD_RE.finditer(expected_envelope):
        ok_vals.add(match.group(1) == "true")

    commands: Set[Optional[str]] = set()
    has_command = False
    for match in COMMAND_FIELD_RE.finditer(expected_envelope):
        has_command = True
        for part in match.group(1).split("|"):
            item = part.strip().strip("`").strip()
            if item == "null":
                commands.add(None)
            elif len(item) >= 2 and item.startswith('"') and item.endswith('"'):
                commands.add(item[1:-1])

    error_codes: Set[str] = set()
    for match in ERROR_CODE_RE.finditer(expected_envelope):
        for code in re.findall(r'"([^"]*)"', match.group(1)):
            error_codes.add(code)

    literal_pairs = parse_literal_envelope_pairs(expected_envelope)

    return {
        "exit_codes": exits if exits else None,
        "ok": ok_vals if ok_vals else None,
        "commands": commands if has_command else None,
        "error_codes": error_codes if error_codes else None,
        "literal_pairs": literal_pairs if literal_pairs else None,
    }


def _resolve_key_path(node: Any, parts: Sequence[str]) -> List[Any]:
    if not parts:
        return [node]
    if isinstance(node, dict):
        if parts[0] in node:
            return _resolve_key_path(node[parts[0]], parts[1:])
        return []
    if isinstance(node, list):
        out: List[Any] = []
        for item in node:
            out.extend(_resolve_key_path(item, parts))
        return out
    return []


def _find_key_values_recursive(obj: Any, key: str) -> List[Any]:
    """Recursively collect all values for `key` (or dotted path) across nested dicts and lists."""
    parts = key.split(".")
    first = parts[0]
    rest = parts[1:]
    found: List[Any] = []

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            if first in node:
                if not rest:
                    found.append(node[first])
                else:
                    found.extend(_resolve_key_path(node[first], rest))
            for val in node.values():
                walk(val)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(obj)
    return found


def _literal_pair_matches(payload: Dict[str, Any], key: str, allowed_values: Sequence[Any]) -> bool:
    found = _find_key_values_recursive(payload, key)
    if not found:
        return False
    return any(
        _json_values_equal(actual, expected)
        for actual in found
        for expected in allowed_values
    )


def _parse_json_object(stdout: str) -> Optional[Dict[str, Any]]:
    stripped = stdout.strip()
    if not stripped:
        return None
    try:
        parsed = json.loads(stripped)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _parse_exit_code(raw_exit: str) -> Optional[int]:
    try:
        return int(raw_exit.strip())
    except (ValueError, AttributeError):
        return None


def _invocation_matches_envelope(inv: Dict[str, Any], env_claims: Dict[str, Any]) -> bool:
    if env_claims["exit_codes"] is not None:
        exit_int = _parse_exit_code(inv.get("exit_code", ""))
        if exit_int is None or exit_int not in env_claims["exit_codes"]:
            return False

    needs_json = (
        env_claims["ok"] is not None
        or env_claims["commands"] is not None
        or env_claims["error_codes"] is not None
        or env_claims["literal_pairs"] is not None
    )
    if not needs_json:
        return True

    payload = _parse_json_object(inv.get("stdout", ""))
    if payload is None:
        return False

    if env_claims["ok"] is not None:
        ok_val = payload.get("ok")
        if not isinstance(ok_val, bool) or ok_val not in env_claims["ok"]:
            return False

    if env_claims["commands"] is not None:
        if "command" not in payload or payload["command"] not in env_claims["commands"]:
            return False

    if env_claims["error_codes"] is not None:
        err = payload.get("error")
        if not isinstance(err, dict) or err.get("code") not in env_claims["error_codes"]:
            return False

    if env_claims["literal_pairs"] is not None:
        for key, allowed_values in env_claims["literal_pairs"]:
            if not _literal_pair_matches(payload, key, allowed_values):
                return False

    return True


def _serialize_expected_claims(env_claims: Dict[str, Any]) -> Dict[str, Any]:
    cmds = env_claims["commands"]
    if cmds is None:
        serialized_cmds: Optional[List[Optional[str]]] = None
    else:
        serialized_cmds = sorted(cmds, key=lambda v: (v is not None, "" if v is None else v))
    lit_pairs = env_claims["literal_pairs"]
    if lit_pairs is None:
        serialized_literals: Optional[List[Dict[str, Any]]] = None
    else:
        serialized_literals = [
            {"key": key, "values": list(values)}
            for key, values in lit_pairs
        ]
    return {
        "exit_codes": sorted(env_claims["exit_codes"]) if env_claims["exit_codes"] is not None else None,
        "ok": sorted(env_claims["ok"]) if env_claims["ok"] is not None else None,
        "commands": serialized_cmds,
        "error_codes": sorted(env_claims["error_codes"]) if env_claims["error_codes"] is not None else None,
        "literal_pairs": serialized_literals,
    }


def _format_expected_claims(env_claims: Dict[str, Any]) -> str:
    parts: List[str] = []
    if env_claims["exit_codes"] is not None:
        exits = " or ".join(str(x) for x in sorted(env_claims["exit_codes"]))
        parts.append(f"exit {exits}")
    if env_claims["ok"] is not None:
        oks = "|".join("true" if x else "false" for x in sorted(env_claims["ok"]))
        parts.append(f"ok={oks}")
    if env_claims["commands"] is not None:
        ordered = sorted(env_claims["commands"], key=lambda v: (v is not None, "" if v is None else v))
        cmds = "|".join("null" if x is None else json.dumps(x) for x in ordered)
        parts.append(f"command={cmds}")
    if env_claims["error_codes"] is not None:
        codes = "|".join(json.dumps(x) for x in sorted(env_claims["error_codes"]))
        parts.append(f"error.code={codes}")
    if env_claims["literal_pairs"] is not None:
        for key, allowed_values in env_claims["literal_pairs"]:
            vals = "|".join(json.dumps(x) for x in allowed_values)
            parts.append(f"{key}={vals}")
    return ", ".join(parts) if parts else "no envelope claims"


def _summarize_observed_commands(candidates: Sequence[Dict[str, Any]], limit: int = 3) -> str:
    if not candidates:
        return "none"
    summaries: List[str] = []
    for item in candidates[:limit]:
        cmd = item["inv"].get("command", "")
        summaries.append(f"(step={item['step']}, cmd=`{cmd}`)")
    if len(candidates) > limit:
        summaries.append(f"... +{len(candidates) - limit} more")
    return "; ".join(summaries)


def _summarize_observed_invocations(
    candidates: Sequence[Dict[str, Any]],
    env_claims: Optional[Dict[str, Any]] = None,
    limit: int = 3,
) -> str:
    if not candidates:
        return "none"
    lit_pairs = env_claims.get("literal_pairs") if env_claims is not None else None
    summaries: List[str] = []
    for item in candidates[:limit]:
        inv = item["inv"]
        bits = [f"step={item['step']}", f"exit={inv.get('exit_code', '')}"]
        payload = _parse_json_object(inv.get("stdout", ""))
        if payload is None:
            bits.append("stdout=non-JSON")
        else:
            if "ok" in payload:
                bits.append(f"ok={json.dumps(payload['ok'])}")
            if "command" in payload:
                bits.append(f"command={json.dumps(payload['command'])}")
            err = payload.get("error")
            if isinstance(err, dict) and "code" in err:
                bits.append(f"error.code={json.dumps(err['code'])}")
            if lit_pairs:
                for key, allowed_values in lit_pairs:
                    if not _literal_pair_matches(payload, key, allowed_values):
                        found = _find_key_values_recursive(payload, key)
                        if not found:
                            bits.append(f"{key}=<missing>")
                        else:
                            seen_vals: List[str] = []
                            for v in found[:2]:
                                s = json.dumps(v)
                                if s not in seen_vals:
                                    seen_vals.append(s)
                            bits.append(f"{key}=" + "|".join(seen_vals))
        summaries.append("(" + ", ".join(bits) + ")")
    if len(candidates) > limit:
        summaries.append(f"... +{len(candidates) - limit} more")
    return "; ".join(summaries)


def evaluate_task_claims(
    task: Dict[str, Any],
    task_status: str,
    step_statuses_by_name: Dict[str, str],
    raw_invocations_by_step: Dict[str, List[Dict[str, Any]]],
) -> Dict[str, Any]:
    """Check that a PASS task's proof steps actually ran its claimed command, flags, and envelope."""
    claimed_specs = parse_command_flag_claims(task["command"])
    env_claims = parse_envelope_claims(task["expected_envelope"])
    claimed_cmd_strs = [_format_command_tokens(cc) for cc, _ in claimed_specs]
    claimed_cmd_flags = [
        {"command": _format_command_tokens(cc), "required_flags": list(rf)}
        for cc, rf in claimed_specs
    ]
    expected_serialized = _serialize_expected_claims(env_claims)

    if task_status == "SKIP":
        return {
            "status": "SKIP",
            "passed": None,
            "claimed_commands": claimed_cmd_strs,
            "claimed_command_flags": claimed_cmd_flags,
            "expected": expected_serialized,
            "matched": [],
            "detail": "skipped (task status is SKIP)",
            "problem": None,
        }

    if task_status != "PASS":
        return {
            "status": "SKIP",
            "passed": None,
            "claimed_commands": claimed_cmd_strs,
            "claimed_command_flags": claimed_cmd_flags,
            "expected": expected_serialized,
            "matched": [],
            "detail": f"not evaluated (task status is {task_status})",
            "problem": None,
        }

    candidates: List[Dict[str, Any]] = []
    for step_name in task["proof_steps"]:
        if step_statuses_by_name.get(step_name) == "SKIP":
            continue
        for inv in raw_invocations_by_step.get(step_name, []):
            argv = _extract_recorded_crm_argv(inv.get("command", ""))
            candidates.append(
                {
                    "step": step_name,
                    "inv": inv,
                    "norm_cmd": _extract_command_tokens(argv) if argv is not None else None,
                    "flags": _extract_recorded_flags(argv) if argv is not None else set(),
                }
            )

    steps_label = ", ".join(task["proof_steps"])
    has_env_claims = any(v is not None for v in env_claims.values())

    if not claimed_specs:
        if not has_env_claims:
            return {
                "status": "PASS",
                "passed": True,
                "claimed_commands": [],
                "claimed_command_flags": [],
                "expected": expected_serialized,
                "matched": [],
                "detail": "no CLI command or envelope claims (stat-only / non-CLI check)",
                "problem": None,
            }
        for item in candidates:
            if _invocation_matches_envelope(item["inv"], env_claims):
                inv = item["inv"]
                matched_entry = {
                    "claimed_command": None,
                    "required_flags": [],
                    "step": item["step"],
                    "command": inv["command"],
                    "exit_code": inv["exit_code"],
                }
                return {
                    "status": "PASS",
                    "passed": True,
                    "claimed_commands": [],
                    "claimed_command_flags": [],
                    "expected": expected_serialized,
                    "matched": [matched_entry],
                    "detail": (
                        f"matched invocation in step `{item['step']}`: "
                        f"`{inv['command']}` (exit {inv['exit_code']})"
                    ),
                    "problem": None,
                }
        problem = (
            f"no recorded invocation in proof steps [{steps_label}] matched expected envelope "
            f"({_format_expected_claims(env_claims)}; observed: {_summarize_observed_invocations(candidates, env_claims)})"
        )
        return {
            "status": "FAIL",
            "passed": False,
            "claimed_commands": [],
            "claimed_command_flags": [],
            "expected": expected_serialized,
            "matched": [],
            "detail": f"FAIL — {problem}",
            "problem": problem,
        }

    matched: List[Dict[str, Any]] = []
    failures: List[str] = []
    for cc, req_flags in claimed_specs:
        cc_str = _format_command_tokens(cc)
        cmd_candidates = [c for c in candidates if c["norm_cmd"] == cc]
        if not cmd_candidates:
            failures.append(f"no recorded invocation of `{cc_str}` in proof steps [{steps_label}]")
            continue
        flag_candidates = [c for c in cmd_candidates if all(f in c["flags"] for f in req_flags)]
        display_flags = [f for f in req_flags if f not in cc]
        if not flag_candidates:
            flags_label = ", ".join(f"`{f}`" for f in (display_flags or list(req_flags)))
            failures.append(
                f"no invocation of `{cc_str}` in proof steps [{steps_label}] included required flags "
                f"[{flags_label}] (observed: {_summarize_observed_commands(cmd_candidates)})"
            )
            continue
        hit: Optional[Dict[str, Any]] = None
        for item in flag_candidates:
            if _invocation_matches_envelope(item["inv"], env_claims):
                hit = item
                break
        if hit is None:
            flag_note = (
                f" with required flags [{', '.join(f'`{f}`' for f in display_flags)}]"
                if display_flags
                else ""
            )
            failures.append(
                f"no invocation of `{cc_str}`{flag_note} in proof steps [{steps_label}] matched expected envelope "
                f"({_format_expected_claims(env_claims)}; observed: {_summarize_observed_invocations(flag_candidates, env_claims)})"
            )
            continue
        inv = hit["inv"]
        matched.append(
            {
                "claimed_command": cc_str,
                "required_flags": list(req_flags),
                "step": hit["step"],
                "command": inv["command"],
                "exit_code": inv["exit_code"],
            }
        )

    if failures:
        problem = "; ".join(failures)
        return {
            "status": "FAIL",
            "passed": False,
            "claimed_commands": claimed_cmd_strs,
            "claimed_command_flags": claimed_cmd_flags,
            "expected": expected_serialized,
            "matched": matched,
            "detail": f"FAIL — {problem}",
            "problem": problem,
        }

    if len(matched) == 1:
        m0 = matched[0]
        detail = f"matched invocation in step `{m0['step']}`: `{m0['command']}` (exit {m0['exit_code']})"
    else:
        parts = [
            f"`{m['claimed_command']}` in step `{m['step']}` (exit {m['exit_code']})"
            for m in matched
        ]
        detail = "matched invocations: " + ", ".join(parts)
    return {
        "status": "PASS",
        "passed": True,
        "claimed_commands": claimed_cmd_strs,
        "claimed_command_flags": claimed_cmd_flags,
        "expected": expected_serialized,
        "matched": matched,
        "detail": detail,
        "problem": None,
    }


def _detect_git_commit(source_dir: Optional[str]) -> Optional[str]:
    if not source_dir:
        return None
    try:
        proc = subprocess.run(
            ["git", "-C", source_dir, "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    commit = proc.stdout.strip()
    if not commit:
        return None
    try:
        status_proc = subprocess.run(
            ["git", "-C", source_dir, "status", "--porcelain"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if status_proc.returncode == 0 and status_proc.stdout.strip():
            commit = f"{commit}-dirty"
    except (OSError, subprocess.SubprocessError):
        pass
    return commit


def _step_status(step_record: Optional[Dict[str, Any]]) -> str:
    if step_record is None:
        return "NOT RUN"
    if step_record.get("skipped"):
        return "SKIP"
    if step_record.get("passed"):
        return "PASS"
    return "FAIL"


def _aggregate_task_status(step_statuses: Sequence[str]) -> str:
    if not step_statuses:
        return "NOT RUN"
    if any(s == "FAIL" for s in step_statuses):
        return "FAIL"
    if any(s == "NOT RUN" for s in step_statuses):
        return "NOT RUN"
    if any(s == "SKIP" for s in step_statuses):
        return "SKIP"
    return "PASS"


def _fence_lang(stdout: str, truncated: bool) -> str:
    if truncated:
        return "text"
    stripped = stdout.strip()
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            json.loads(stripped)
            return "json"
        except ValueError:
            return "text"
    return "text"


def _escape_md_cell(value: str) -> str:
    return value.replace("|", r"\|")


def build_report(features_dir: Path, evidence_dir: Path) -> Tuple[Dict[str, Any], str, int]:
    summary_path = evidence_dir / "summary.json"
    transcript_path = evidence_dir / "transcript.log"
    if not summary_path.is_file():
        raise FileNotFoundError(f"summary.json not found: {summary_path}")
    if not transcript_path.is_file():
        raise FileNotFoundError(f"transcript.log not found: {transcript_path}")

    tasks = load_feature_map(features_dir)
    if not tasks:
        raise ValueError(f"No feature map tasks found in {features_dir}")

    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    transcript_by_step = parse_transcript(transcript_path)

    step_records_by_name: Dict[str, Dict[str, Any]] = {}
    for rec in summary.get("steps", []):
        name = rec.get("step")
        if isinstance(name, str):
            step_records_by_name[name] = rec

    loop_status = str(summary.get("status") or "UNKNOWN")
    source_dir = summary.get("source_dir")
    source_commit = _detect_git_commit(source_dir if isinstance(source_dir, str) else None)
    python_version = platform.python_version()
    started_at = summary.get("started_at")
    finished_at = summary.get("finished_at")
    failure = summary.get("failure")

    task_reports: List[Dict[str, Any]] = []
    counts = {"pass": 0, "fail": 0, "skip": 0, "not_run": 0, "total": len(tasks)}
    problems: List[str] = []

    for task in tasks:
        step_entries: List[Dict[str, Any]] = []
        statuses: List[str] = []
        step_statuses_by_name: Dict[str, str] = {}
        if not task["proof_steps"]:
            problems.append(f"task {task['task']}: has no proof steps listed")
        for step_name in task["proof_steps"]:
            rec = step_records_by_name.get(step_name)
            st = _step_status(rec)
            statuses.append(st)
            step_statuses_by_name[step_name] = st
            raw_invocations = transcript_by_step.get(step_name, [])
            invocations: List[Dict[str, Any]] = []
            for inv in raw_invocations:
                out_text, out_trunc = _truncate_text(inv["stdout"])
                err_text, err_trunc = _truncate_text(inv["stderr"])
                invocations.append(
                    {
                        "command": inv["command"],
                        "exit_code": inv["exit_code"],
                        "stdout": out_text,
                        "stderr": err_text,
                        "truncated": out_trunc or err_trunc,
                    }
                )
            step_entries.append(
                {
                    "step": step_name,
                    "status": st,
                    "detail": rec.get("detail") if isinstance(rec, dict) else None,
                    "invocations": invocations,
                }
            )
            if st == "FAIL":
                problems.append(f"task {task['task']}: proof step '{step_name}' failed")
            elif st == "NOT RUN":
                problems.append(f"task {task['task']}: proof step '{step_name}' did not run")

        task_status = _aggregate_task_status(statuses)
        claim_check = evaluate_task_claims(
            task,
            task_status,
            step_statuses_by_name,
            transcript_by_step,
        )
        if task_status == "PASS" and claim_check["passed"] is False:
            task_status = "FAIL"
            problems.append(f"task {task['task']}: {claim_check['problem']}")

        if task_status == "PASS":
            counts["pass"] += 1
        elif task_status == "FAIL":
            counts["fail"] += 1
        elif task_status == "SKIP":
            counts["skip"] += 1
        else:
            counts["not_run"] += 1

        task_reports.append(
            {
                "task": task["task"],
                "feature_file": task["feature_file"],
                "wants_to": task["wants_to"],
                "command": task["command"],
                "expected_envelope": task["expected_envelope"],
                "proof_steps": list(task["proof_steps"]),
                "status": task_status,
                "claim_check": claim_check,
                "steps": step_entries,
            }
        )

    if loop_status != "PASS":
        problems.append(f"verify-loop status is {loop_status}")

    overall_passed = (
        loop_status == "PASS"
        and counts["fail"] == 0
        and counts["not_run"] == 0
    )
    overall_status = "PASS" if overall_passed else "FAIL"
    exit_code = 0 if overall_passed else 1

    report_data: Dict[str, Any] = {
        "overall_status": overall_status,
        "loop_status": loop_status,
        "failure": failure,
        "python_version": python_version,
        "source_commit": source_commit,
        "started_at": started_at,
        "finished_at": finished_at,
        "counts": counts,
        "problems": problems,
        "tasks": task_reports,
    }

    md_lines: List[str] = [
        "# agent-crm Verification Evidence",
        "",
        f"- **Overall status:** {overall_status}",
        f"- **Loop status:** {loop_status}",
        f"- **Python (report interpreter):** {python_version}",
        (
            f"- **Source commit (checked-out):** `{source_commit}`"
            if source_commit
            else "- **Source commit (checked-out):** unavailable"
        ),
        f"- **Started (UTC):** {started_at or 'unknown'}",
        f"- **Finished (UTC):** {finished_at or 'unknown'}",
    ]
    if failure:
        md_lines.append(f"- **Loop failure:** `{failure}`")
    if problems:
        md_lines.append("")
        md_lines.append("## Problems")
        md_lines.append("")
        for prob in problems:
            md_lines.append(f"- {prob}")

    md_lines.extend(
        [
            "",
            "## Tasks",
            "",
            "| Task | Status | Proof steps |",
            "| --- | --- | --- |",
        ]
    )
    for tr in task_reports:
        proof_cell = ", ".join(f"`{s}`" for s in tr["proof_steps"])
        md_lines.append(f"| `{_escape_md_cell(tr['task'])}` | {tr['status']} | {proof_cell} |")

    md_lines.extend(["", "## Task evidence", ""])
    for tr in task_reports:
        md_lines.append(f"### `{tr['task']}` — {tr['status']}")
        md_lines.append("")
        md_lines.append(f"- **Feature:** `{tr['feature_file']}`")
        md_lines.append(f"- **An agent wants to:** {tr['wants_to']}")
        cmd_display = (
            tr["command"]
            if ("`" in tr["command"] or not tr["command"].startswith("./crm"))
            else f"`{tr['command']}`"
        )
        md_lines.append(f"- **Command:** {cmd_display}")
        md_lines.append(f"- **Expected envelope:** {tr['expected_envelope']}")
        md_lines.append(f"- **Claim check:** {tr['claim_check']['detail']}")
        md_lines.append("")
        for st in tr["steps"]:
            md_lines.append(f"#### Step `{st['step']}` ({st['status']})")
            md_lines.append("")
            if st["detail"]:
                md_lines.append(f"- **Detail:** {st['detail']}")
            if not st["invocations"]:
                if not st["detail"]:
                    md_lines.append("- *No CLI invocations recorded for this step.*")
                md_lines.append("")
                continue
            md_lines.append("")
            for inv in st["invocations"]:
                md_lines.append(f"Command: `{inv['command']}`")
                md_lines.append(f"Exit code: `{inv['exit_code']}`")
                lang = _fence_lang(inv["stdout"], inv["truncated"])
                md_lines.append(f"```{lang}")
                md_lines.append(inv["stdout"])
                md_lines.append("```")
                if inv["stderr"]:
                    md_lines.append("Stderr:")
                    md_lines.append("```text")
                    md_lines.append(inv["stderr"])
                    md_lines.append("```")
                md_lines.append("")

    return report_data, "\n".join(md_lines).rstrip() + "\n", exit_code


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build evidence.md and evidence.json from a feature map and verify-loop output."
    )
    parser.add_argument(
        "--features",
        type=Path,
        default=DEFAULT_FEATURES_DIR,
        help="Directory containing feature map markdown files.",
    )
    parser.add_argument(
        "--evidence-dir",
        type=Path,
        required=True,
        help="Evidence directory containing summary.json and transcript.log.",
    )
    args = parser.parse_args(argv)

    try:
        report_data, report_md, exit_code = build_report(args.features, args.evidence_dir)
        (args.evidence_dir / "evidence.md").write_text(report_md, encoding="utf-8")
        (args.evidence_dir / "evidence.json").write_text(
            json.dumps(report_data, indent=2) + "\n", encoding="utf-8"
        )
    except Exception as exc:
        print(f"FAIL: evidence_report.py: {exc}", file=sys.stderr)
        return 1

    if exit_code != 0:
        report_problems = report_data.get("problems", [])
        if report_problems:
            for prob in report_problems:
                print(f"FAIL: {prob}", file=sys.stderr)
        else:
            print(
                f"FAIL: evidence_report.py: overall_status={report_data.get('overall_status')}",
                file=sys.stderr,
            )
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
