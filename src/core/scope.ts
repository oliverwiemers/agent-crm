// Agent scopes: which commands, and which arguments of them, one agent may use. Checked by the pipeline for every call and by `batch` for
// every entry, so it holds on the command line, over MCP and inside a batch alike.
import { AcrmError } from './errors.ts';
import { line } from './hint.ts';
import type { CommandDef, Registry } from './registry.ts';
import { nearest } from './suggest.ts';
import { cutText } from './validate.ts';

/** `allow` empty means every command the role permits; a call matching any `deny` rule is refused whatever `allow` says. */
export interface Scope { allow: string[]; deny: string[] }

/** One or two command words (each may be `*`), and for a deny rule optionally one argument as a flag: `person *`, `* delete`, `* --force`. */
const RULE = /^(\*|[a-z][a-z0-9-]*)(?: (\*|[a-z][a-z0-9-]*))?(?: --([a-z][a-z0-9-]*))?$/;
export const MAX_RULES = 100;
/** Always allowed: an agent can always see who it is and what its scope lets it do. */
const ALWAYS_ALLOWED = new Set(['agent whoami']);

interface Rule { words: string[]; arg: string | null }

function parse(rule: string): Rule | null {
  const m = RULE.exec(rule);
  if (!m) return null;
  return { words: m[2] === undefined ? [m[1]!] : [m[1]!, m[2]], arg: m[3] === undefined ? null : m[3].replaceAll('-', '_') };
}

/** `*` alone matches every command; otherwise the words match one for one, `*` matching any word. */
function commandMatches(rule: Rule, command: string): boolean {
  if (rule.words.length === 1 && rule.words[0] === '*') return true;
  const words = command.split(' ');
  return words.length === rule.words.length && rule.words.every((w, i) => w === '*' || w === words[i]);
}

function given(args: unknown, name: string): boolean {
  return typeof args === 'object' && args !== null && !Array.isArray(args) && Object.hasOwn(args, name) && (args as Record<string, unknown>)[name] !== undefined;
}

/** The rule that refuses this call, or null when the scope lets it through. `args` are the arguments as the caller sent them (before defaults). */
export function scopeRefusal(scope: Scope, command: string, args: unknown): { rule: string; kind: 'deny' | 'allow' } | null {
  if (ALWAYS_ALLOWED.has(command)) return null;
  for (const text of scope.deny) {
    const rule = parse(text);
    // A stored rule that no longer parses refuses everything: a damaged scope must not open up.
    if (rule === null) return { rule: text, kind: 'deny' };
    if (commandMatches(rule, command) && (rule.arg === null || given(args, rule.arg))) return { rule: text, kind: 'deny' };
  }
  if (scope.allow.length === 0) return null;
  for (const text of scope.allow) {
    const rule = parse(text);
    if (rule !== null && rule.arg === null && commandMatches(rule, command)) return null;
  }
  return { rule: 'allow', kind: 'allow' };
}

export function scopeError(agent: string, command: string, refusal: { rule: string; kind: 'deny' | 'allow' }): AcrmError {
  const why = refusal.kind === 'deny' ? `its scope refuses it (rule "${refusal.rule}")` : 'its scope allows only the commands it lists';
  return new AcrmError('permission_denied', `"${agent}" may not run "${command}": ${why}`,
    `do not try another way; \`acrm agent whoami\` shows your scope. If the person wants this agent to do it, an admin changes the scope with \`${line('agent scope', `${agent} --allow <rule> --deny <rule>`)}\``,
    { reason: 'scope', rule: refusal.kind === 'deny' ? `deny ${refusal.rule}` : 'allow' });
}

/** Reads a stored scope. Null is no scope; anything that is not a well-formed scope refuses every command. */
export function readScope(text: string | null): Scope | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v === 'object' && v !== null && Array.isArray((v as Scope).allow) && Array.isArray((v as Scope).deny)
      && (v as Scope).allow.every((r) => typeof r === 'string') && (v as Scope).deny.every((r) => typeof r === 'string')) {
      return { allow: [...(v as Scope).allow], deny: [...(v as Scope).deny] };
    }
  } catch { /* falls through */ }
  return { allow: [], deny: ['*'] };
}

/** The rule with each word that matches no command word in its place replaced by the nearest one, or null when nothing is close. */
function suggestRule(rule: Rule, names: string[]): string | null {
  const words = rule.words.map((word, i) => {
    if (word === '*') return word;
    const choices = [...new Set(names.map((n) => n.split(' ')).filter((w) => w.length === rule.words.length).map((w) => w[i]!))];
    return choices.includes(word) ? word : nearest(word, choices);
  });
  if (words.some((w) => w === null)) return null;
  const suggestion = words.join(' ');
  return names.some((n) => commandMatches({ words: words as string[], arg: null }, n)) ? suggestion : null;
}

/**
 * Checks and normalises rules as `agent scope` receives them: spaces collapsed, lower case, each rule matching at least one command, an argument
 * only in a deny rule and only one that a matching command declares, no rule twice.
 */
export function normaliseRules(registry: Registry, rules: string[], kind: 'allow' | 'deny'): string[] {
  const out: string[] = [];
  const commands = registry.list();
  for (const raw of rules) {
    const text = raw.trim().replace(/\s+/g, ' ').toLowerCase().replace(/ --([a-z0-9_-]+)$/, (_all, flag: string) => ` --${flag.replaceAll('_', '-')}`);
    const rule = parse(text);
    if (rule === null) {
      throw new AcrmError('validation', `"${cutText(raw, 100)}" is not a scope rule`, 'write one or two command words, each may be *, and in a deny rule optionally one flag: "person *", "* delete", "email send", "* --force"');
    }
    if (rule.arg !== null && kind === 'allow') {
      throw new AcrmError('validation', `the allow rule "${text}" names an argument`, `allow rules name commands only; to refuse an argument, add a deny rule such as "${text}"`);
    }
    const matched: CommandDef[] = commands.filter((d) => commandMatches(rule, d.name));
    if (matched.length === 0) {
      const close = suggestRule(rule, commands.map((d) => d.name));
      throw new AcrmError('validation', `the rule "${text}" matches no command`, close ? `did you mean "${close}"? \`acrm help\` lists the commands` : '`acrm help` lists the commands');
    }
    if (rule.arg !== null && !matched.some((d) => Object.hasOwn(d.args.properties ?? {}, rule.arg!))) {
      throw new AcrmError('validation', `no command that "${rule.words.join(' ')}" matches takes --${rule.arg.replaceAll('_', '-')}`, '`acrm help <command>` lists a command\'s arguments');
    }
    if (!out.includes(text)) out.push(text);
  }
  if (out.length > MAX_RULES) throw new AcrmError('validation', `at most ${MAX_RULES} ${kind} rules are allowed`, 'use * to cover several commands with one rule');
  return out;
}
