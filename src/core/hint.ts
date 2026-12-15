/**
 * Command lines that hints, `next` texts and instructions show to agents. A line that names a sensitive command or a send always carries the
 * attestation flag (and the reason flag when the command needs one), so an agent that copies it asks the person first.
 */
export const ATTEST_FLAG = '--attest-human "<the person\'s words>"';
export const REASON_FLAG = '--reason "<why>"';

/** How a person registers an agent; it runs in a terminal only, never over MCP. */
export const SETUP_LINE = 'acrm setup --agent-name <name> --harness <name> --skill skip';

/** What a command line needs to know about the command it names. A CommandDef fits. */
export interface Gated { name: string; sensitive?: boolean; sends?: boolean; requiresReason?: boolean }

/**
 * Every command that needs the person's words or a reason, as hints name them. A test holds this table equal to the registry, so a command
 * that becomes sensitive cannot be named in a hint without its flags.
 */
export const GATED: Record<string, Gated> = Object.fromEntries(([
  { name: 'account connect', sensitive: true },
  { name: 'account finish', sensitive: true },
  { name: 'account disconnect', sensitive: true },
  { name: 'agent limit', sensitive: true },
  { name: 'agent scope', sensitive: true },
  { name: 'agent update', sensitive: true },
  { name: 'audit revert', requiresReason: true },
  { name: 'email resolve', sensitive: true, requiresReason: true },
  { name: 'email send', sends: true, requiresReason: true },
  { name: 'key issue', sensitive: true },
  { name: 'key revoke', sensitive: true },
  { name: 'person erase', sensitive: true, requiresReason: true },
  { name: 'policy set', sensitive: true, requiresReason: true },
  { name: 'suppression remove', sensitive: true, requiresReason: true },
  { name: 'update', sensitive: true },
] satisfies Gated[]).map((g) => [g.name, g]));

/** The command line for the command called `name`: {@link commandLine} with its flags from {@link GATED}. */
export const line = (name: string, rest = ''): string => commandLine(GATED[name] ?? { name }, rest);

/** `acrm <name> <rest>`, plus `--reason` and `--attest-human` where the command requires them and `rest` does not already give them. */
export function commandLine(def: Gated, rest = ''): string {
  const parts = [`acrm ${def.name}`];
  if (rest !== '') parts.push(rest);
  if (def.requiresReason && !rest.includes('--reason')) parts.push(REASON_FLAG);
  if ((def.sensitive || def.sends) && !rest.includes('--attest-human')) parts.push(ATTEST_FLAG);
  return parts.join(' ');
}
