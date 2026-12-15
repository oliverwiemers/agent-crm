import type { Clock } from './clock.ts';
import type { ErrorCode } from './errors.ts';
import type { IdSource } from './ids.ts';

export type Role = 'reader' | 'writer' | 'admin';
export type SendMode = 'off' | 'ask' | 'auto';
export interface Globals { as?: string; reason?: string; session?: string; idempotencyKey?: string; attestHuman?: string; fields?: string[]; pretty?: boolean }
/** `terminal` is set by the CLI for a command with `terminalConfirm`: whether the person typed back the code at a terminal, typed another, or there was no terminal. */
export interface Invocation { command: string; args: Record<string, unknown>; globals: Globals; interface: 'cli' | 'mcp' | 'system'; evidence?: Record<string, unknown>; terminal?: 'confirmed' | 'declined' | 'absent' }
export type Envelope =
  | { ok: true; data: unknown; op?: string }
  | { ok: false; error: { code: ErrorCode; message: string; hint: string; details?: unknown }; op?: string };
/** `auth` says how the caller was identified: by its key, by its name alone (an agent with no key), or as the system agent (setup). */
/** `scope` is the agent's allow and deny rules (src/core/scope.ts), null for none. `externalText`: the agent reads outside text, so what it writes is marked external. */
export interface Actor { id: string; name: string; kind: string; role: Role; emailSend: SendMode | null; auth: 'key' | 'name' | 'system'; scope: { allow: string[]; deny: string[] } | null; externalText: boolean }
export interface Paths { home: string; appDir: string; dbPath: string; secretsDir: string; backupsDir: string; exportsDir: string }
export interface AccountRow { id: string; provider: 'gmail' | 'outlook'; address: string; client_id: string; tenant: string | null; is_default: boolean; status: 'connected' | 'needs_reauth' | 'disconnected' }
export interface OutboundMessage { from: string; to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; html: string | null; messageId: string; date: string }
export type SendResult =
  | { kind: 'sent'; providerMessageId: string | null; threadId: string | null }
  | { kind: 'failed'; message: string; reauth: boolean }
  | { kind: 'unknown'; message: string };
/** `signal` is aborted when the outbox stops waiting (its time limit, or once it has its answer): from then on no provider request may start. */
export interface MailGateway { deliver(rt: Runtime, account: AccountRow, msg: OutboundMessage, signal: AbortSignal): Promise<SendResult> }
export interface Deps { clock: Clock; ids: IdSource; fetch: typeof fetch; sleep(ms: number): Promise<void>; mail: MailGateway; openUrl(url: string): boolean; spawnDetached(nodeArgs: string[]): void }
export interface Runtime { env: Record<string, string | undefined>; paths: Paths; deps: Deps }
