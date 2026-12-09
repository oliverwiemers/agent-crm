export type ErrorCode = 'usage' | 'validation' | 'reason_required' | 'not_found' | 'not_initialized'
  | 'permission_denied' | 'agent_required' | 'unknown_agent' | 'agent_disabled' | 'approval_required'
  | 'attestation_required' | 'policy_blocked' | 'not_connected' | 'conflict' | 'idempotency_conflict'
  | 'schema_changed' | 'not_revertible' | 'provider_error' | 'internal';

export class AcrmError extends Error {
  readonly code: ErrorCode;
  readonly hint: string;
  readonly details?: unknown;
  constructor(code: ErrorCode, message: string, hint: string, details?: unknown) {
    super(message);
    this.name = 'AcrmError';
    this.code = code;
    this.hint = hint;
    this.details = details;
  }
}

export function exitCodeFor(code: ErrorCode): 1 | 2 | 3 | 4 | 5 {
  switch (code) {
    case 'usage':
    case 'validation':
    case 'reason_required':
      return 2;
    case 'not_found':
      return 3;
    case 'not_initialized':
    case 'permission_denied':
    case 'agent_required':
    case 'unknown_agent':
    case 'agent_disabled':
    case 'approval_required':
    case 'attestation_required':
    case 'policy_blocked':
    case 'not_connected':
      return 4;
    case 'conflict':
    case 'idempotency_conflict':
    case 'schema_changed':
    case 'not_revertible':
      return 5;
    case 'provider_error':
    case 'internal':
      return 1;
  }
}
