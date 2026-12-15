import { Registry } from '../core/registry.ts';
import { accountCommands } from './accounts.ts';
import { activityCommands } from './activities.ts';
import { agentCommands } from './agents.ts';
import { auditCommands } from './audit.ts';
import { backupCommands } from './backup.ts';
import { batchCommands } from './batch.ts';
import { cadenceCommands } from './cadence.ts';
import { companyCommands } from './companies.ts';
import { dealCommands } from './deals.ts';
import { duplicateCommands } from './duplicates.ts';
import { emailCommands } from './email.ts';
import { installCommands } from './install.ts';
import { keyCommands } from './keys.ts';
import { mergeCommands } from './merge.ts';
import { personCommands } from './people.ts';
import { policyCommands } from './policy.ts';
import { reportCommands } from './reports.ts';
import { searchCommands } from './search.ts';
import { suppressionCommands } from './suppressions.ts';
import { systemCommands } from './system.ts';
import { taskCommands } from './tasks.ts';
import { templateCommands } from './templates.ts';
import { fieldCommands } from './fields.ts';
import { csvCommands } from './csv.ts';
import { privacyCommands } from './privacy.ts';
import { viewCommands } from './views.ts';
import { pipelineCommands } from './pipelines.ts';
import { productCommands } from './products.ts';
import { automationCommands } from './automations.ts';
import { relationCommands, stakeholderCommands } from './stakeholders.ts';
import { tierCommands } from './tiers.ts';

/** Every command the CLI and MCP front ends expose. Each later task adds its definitions here. */
export function buildRegistry(): Registry {
  return new Registry([...systemCommands, ...agentCommands, ...keyCommands, ...policyCommands, ...personCommands, ...duplicateCommands, ...mergeCommands, ...privacyCommands, ...companyCommands, ...dealCommands, ...pipelineCommands, ...productCommands, ...automationCommands, ...stakeholderCommands, ...relationCommands, ...activityCommands, ...taskCommands, ...tierCommands, ...cadenceCommands, ...reportCommands, ...emailCommands, ...templateCommands, ...fieldCommands, ...accountCommands, ...suppressionCommands, ...searchCommands, ...viewCommands, ...auditCommands, ...backupCommands, ...batchCommands, ...csvCommands, ...installCommands]);
}
