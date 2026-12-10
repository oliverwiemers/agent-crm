import type { CommandDef } from '../src/core/registry.ts';

/**
 * Finds the command lines in an answer that name a sensitive command or a send without the flags it needs (I-hint rule of the final fix
 * wave): `--attest-human` for a sensitive command or a send, and `--reason` where the command requires one. A command line is the text from
 * `acrm ` (or `/…/acrm `) to the next backtick, newline or end of the string. Help texts (`summary`, `description`, `examples`) and the skill
 * file (`text`) are not hints and are not read.
 */
const NOT_HINTS = new Set(['summary', 'description', 'examples', 'text']);

export function ungatedLines(value: unknown, defs: CommandDef[]): string[] {
  const names = defs.map((d) => d.name).sort((a, b) => b.length - a.length);
  const problems: string[] = [];
  const check = (text: string): void => {
    for (const m of text.matchAll(/(?:^|[^\w-])acrm ((?:(?!acrm )[^`\n])*)/g)) {
      const rest = m[1]!;
      const name = names.find((n) => rest.startsWith(n) && (rest.length === n.length || /[\s,;?.)]/.test(rest[n.length]!)));
      if (name === undefined) continue;
      const def = defs.find((d) => d.name === name)!;
      const line = `acrm ${rest}`.replace(/[\s,;]+$/, '');
      if ((def.sensitive || def.sends) && !line.includes('--attest-human')) problems.push(`${line}  (no --attest-human)`);
      if (def.requiresReason && !line.includes('--reason')) problems.push(`${line}  (no --reason)`);
    }
  };
  const walk = (v: unknown): void => {
    if (typeof v === 'string') check(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (!NOT_HINTS.has(k)) walk(x);
  };
  walk(value);
  return problems;
}
