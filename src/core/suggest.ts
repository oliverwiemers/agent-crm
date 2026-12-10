import { AcrmError } from './errors.ts';
import type { Registry } from './registry.ts';
import { line } from './hint.ts';
import { cutText } from './validate.ts';

/** Levenshtein distance between two strings. */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row.push(Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** The candidate closest to `word`, or null when none is close enough to be a plausible typo. A candidate that begins with `word` also counts. */
export function nearest(word: string, candidates: string[]): string | null {
  if (word.length > 100) return null;
  const limit = Math.max(2, Math.floor(word.length / 3));
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const prefix = word.length >= 3 && candidate.startsWith(word);
    const distance = prefix ? 0 : editDistance(word, candidate);
    if (distance <= limit && (distance < bestDistance || (distance === bestDistance && best !== null && candidate.length < best.length))) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** One command word: the shape every token of a command name must have, before any registry lookup. */
export const COMMAND_WORD = /^[a-z][a-z0-9-]*$/;
const clip = (text: string): string => (text.length > 60 ? `${cutText(text, 60)}...` : text);

/** The command-line hint for an unknown command: the nearest name, or the verbs of a group. */
function commandHint(registry: Registry, first: string, second: string | undefined): string {
  const names = registry.list().map((d) => d.name);
  const groups = [...new Set(names.filter((n) => n.includes(' ')).map((n) => n.split(' ')[0]!))];
  const verbsOf = (group: string): string => `\`${group}\` needs a verb: ${names.filter((n) => n.startsWith(`${group} `)).map((n) => line(n)).join(', ')}`;
  const general = 'run `acrm help` to list the commands';
  if (second !== undefined && !second.startsWith('-')) {
    const full = nearest(`${first} ${second}`, names);
    if (full) return `did you mean \`${line(full)}\`? ${general}`;
  }
  if (groups.includes(first)) return `${verbsOf(first)}; ${general}`;
  const close = nearest(first, [...names, ...groups]);
  if (close === null) return general;
  return groups.includes(close) && !names.includes(close) ? `did you mean \`${close}\`? ${verbsOf(close)}; ${general}` : `did you mean \`${line(close)}\`? ${general}`;
}

/**
 * The refusal for a command name the registry does not have. The command line, the MCP server and the pipeline all produce it here,
 * so the three give the same message and the same "did you mean" for the same name. `name` is the command as given: one or two words.
 */
export function unknownCommand(registry: Registry, name: string): AcrmError {
  const words = name.split(' ');
  const second = words[1] !== undefined && COMMAND_WORD.test(words[1]) ? words[1] : undefined;
  return new AcrmError('usage', `unknown command: ${clip(name)}`, commandHint(registry, words[0]!, second));
}
