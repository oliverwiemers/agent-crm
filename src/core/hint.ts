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

/** `acrm <name> <rest>`, plus `--reason` and `--attest-human` where the command requires them and `rest` does not already give them. */
export function commandLine(def: Gated, rest = ''): string {
  const parts = [`acrm ${def.name}`];
  if (rest !== '') parts.push(rest);
  if (def.requiresReason && !rest.includes('--reason')) parts.push(REASON_FLAG);
  if ((def.sensitive || def.sends) && !rest.includes('--attest-human')) parts.push(ATTEST_FLAG);
  return parts.join(' ');
}
