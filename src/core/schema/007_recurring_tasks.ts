import type { Migration } from '../migrations.ts';

// A task that repeats: `repeat` is N followed by d, w or m (days, weeks, months), null for none. When it is done, the next one is added and
// its id kept in `next_task_id`, so a task done twice never adds two.
const SCHEMA_SQL = `
ALTER TABLE tasks ADD COLUMN repeat TEXT;
ALTER TABLE tasks ADD COLUMN next_task_id TEXT;
`;

export const recurringTasks: Migration = {
  version: 7,
  name: 'recurring-tasks',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
