import { Registry } from '../core/registry.ts';
import type { CommandDef } from '../core/registry.ts';
import { LATEST_SCHEMA_VERSION } from '../core/schema-meta.ts';
import { COMMAND_WORD } from '../core/suggest.ts';
import { VERSION } from '../version.ts';

type Loader = () => Promise<CommandDef[]>;

const versionDef: CommandDef = {
  name: 'version', summary: 'Show the acrm, Node and schema versions', kind: 'meta', role: 'none',
  args: { type: 'object', additionalProperties: false },
  examples: ['acrm version'],
  meta: () => ({ version: VERSION, node: process.version, schema_version: LATEST_SCHEMA_VERSION }),
};

/** Exact two-word overrides where a group splits across more than one module. */
const TWO_WORD_LOADERS: Record<string, Loader> = {
  'person duplicates': () => import('./duplicates.ts').then((m) => m.duplicateCommands),
  'person merge': () => import('./merge.ts').then((m) => m.mergeCommands),
  'person erase': () => import('./privacy.ts').then((m) => m.privacyCommands),
  'person export': () => import('./privacy.ts').then((m) => m.privacyCommands),
  'company merge': () => import('./merge.ts').then((m) => m.mergeCommands),
};

/** Commands that need the full registry (e.g. `batch`, `help`, `view *`, `audit revert`). */
const FULL_REGISTRY_FIRST = new Set(['help', 'batch', 'view']);
const FULL_REGISTRY_TWO = new Set(['audit revert']);

/** Single-module loaders keyed by the first command word. */
const GROUP_LOADERS: Record<string, Loader> = {
  version: async () => [versionDef],
  setup: () => import('./system.ts').then((m) => m.systemCommands),
  doctor: () => import('./install.ts').then((m) => m.installCommands),
  update: () => import('./install.ts').then((m) => m.installCommands),
  agent: () => import('./agents.ts').then((m) => m.agentCommands),
  key: () => import('./keys.ts').then((m) => m.keyCommands),
  policy: () => import('./policy.ts').then((m) => m.policyCommands),
  person: () => import('./people.ts').then((m) => m.personCommands),
  company: () => import('./companies.ts').then((m) => m.companyCommands),
  deal: () => import('./deals.ts').then((m) => m.dealCommands),
  pipeline: () => import('./pipelines.ts').then((m) => m.pipelineCommands),
  product: () => import('./products.ts').then((m) => m.productCommands),
  item: () => import('./products.ts').then((m) => m.productCommands),
  automation: () => import('./automations.ts').then((m) => m.automationCommands),
  stakeholder: () => import('./stakeholders.ts').then((m) => m.stakeholderCommands),
  relation: () => import('./stakeholders.ts').then((m) => m.relationCommands),
  activity: () => import('./activities.ts').then((m) => m.activityCommands),
  task: () => import('./tasks.ts').then((m) => m.taskCommands),
  tier: () => import('./tiers.ts').then((m) => m.tierCommands),
  cadence: () => import('./cadence.ts').then((m) => m.cadenceCommands),
  report: () => import('./reports.ts').then((m) => m.reportCommands),
  email: () => import('./email.ts').then((m) => m.emailCommands),
  template: () => import('./templates.ts').then((m) => m.templateCommands),
  field: () => import('./fields.ts').then((m) => m.fieldCommands),
  account: () => import('./accounts.ts').then((m) => m.accountCommands),
  suppression: () => import('./suppressions.ts').then((m) => m.suppressionCommands),
  search: () => import('./search.ts').then((m) => m.searchCommands),
  context: () => import('./search.ts').then((m) => m.searchCommands),
  brief: () => import('./search.ts').then((m) => m.searchCommands),
  audit: () => import('./audit.ts').then((m) => m.auditCommands),
  backup: () => import('./backup.ts').then((m) => m.backupCommands),
  export: () => import('./backup.ts').then((m) => m.backupCommands),
  csv: () => import('./csv.ts').then((m) => m.csvCommands),
};

async function fullRegistry(): Promise<Registry> {
  return (await import('./index.ts')).buildRegistry();
}

/**
 * Loads only the single command module matching `argv` when possible, avoiding parsing all 32 command files on every CLI call.
 * Falls back to the full registry for meta/cross-command operations (`help`, `batch`, `view`, `audit revert`) or unknown commands
 * so typo suggestions and error messages remain identical.
 */
export async function resolveRegistryForArgv(argv: string[]): Promise<Registry> {
  const first = argv[0];
  if (first === undefined || first.startsWith('-') || !COMMAND_WORD.test(first)) return fullRegistry();
  if (FULL_REGISTRY_FIRST.has(first)) return fullRegistry();
  const second = argv[1] !== undefined && COMMAND_WORD.test(argv[1]) ? argv[1] : undefined;
  const twoName = second === undefined ? undefined : `${first} ${second}`;
  if (twoName !== undefined && FULL_REGISTRY_TWO.has(twoName)) return fullRegistry();

  const loader = (twoName !== undefined && Object.hasOwn(TWO_WORD_LOADERS, twoName) ? TWO_WORD_LOADERS[twoName] : undefined)
    ?? (Object.hasOwn(GROUP_LOADERS, first) ? GROUP_LOADERS[first] : undefined);
  if (loader === undefined) return fullRegistry();

  const reg = new Registry(await loader());
  if ((twoName !== undefined && reg.get(twoName) !== undefined) || reg.get(first) !== undefined) return reg;
  return fullRegistry();
}
