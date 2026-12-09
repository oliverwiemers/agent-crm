import { Registry } from '../core/registry.ts';
import { agentCommands } from './agents.ts';
import { policyCommands } from './policy.ts';
import { systemCommands } from './system.ts';

/** Every command the CLI and MCP front ends expose. Each later task adds its definitions here. */
export function buildRegistry(): Registry {
  return new Registry([...systemCommands, ...agentCommands, ...policyCommands]);
}
