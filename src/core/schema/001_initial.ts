import type { Migration } from '../migrations.ts';

const TS = 'created_at TEXT NOT NULL, updated_at TEXT NOT NULL';

// All foreign keys are RESTRICT: handlers clear references explicitly (spec section 6).
const SCHEMA_SQL = `
CREATE TABLE companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  domain TEXT UNIQUE,
  tags TEXT NOT NULL DEFAULT '[]',
  custom TEXT NOT NULL DEFAULT '{}',
  ${TS}
);
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  role TEXT NOT NULL,
  email_send TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  ${TS}
);
CREATE TABLE people (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  phone TEXT,
  title TEXT,
  company_id TEXT REFERENCES companies(id) ON DELETE RESTRICT,
  tags TEXT NOT NULL DEFAULT '[]',
  custom TEXT NOT NULL DEFAULT '{}',
  do_not_email INTEGER NOT NULL DEFAULT 0,
  ${TS}
);
CREATE TABLE deals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  company_id TEXT REFERENCES companies(id) ON DELETE RESTRICT,
  person_id TEXT REFERENCES people(id) ON DELETE RESTRICT,
  stage TEXT NOT NULL,
  amount REAL,
  currency TEXT,
  expected_close TEXT,
  closed_at TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  custom TEXT NOT NULL DEFAULT '{}',
  ${TS}
);
CREATE TABLE email_accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  address TEXT NOT NULL,
  client_id TEXT NOT NULL,
  tenant TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  ${TS},
  UNIQUE (provider, address)
);
CREATE TABLE emails (
  id TEXT PRIMARY KEY,
  account_id TEXT REFERENCES email_accounts(id) ON DELETE RESTRICT,
  to_addrs TEXT NOT NULL,
  cc_addrs TEXT NOT NULL DEFAULT '[]',
  bcc_addrs TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  body_html TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  person_id TEXT REFERENCES people(id) ON DELETE RESTRICT,
  company_id TEXT REFERENCES companies(id) ON DELETE RESTRICT,
  deal_id TEXT REFERENCES deals(id) ON DELETE RESTRICT,
  provider_message_id TEXT,
  provider_thread_id TEXT,
  message_id_header TEXT,
  error TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  sent_at TEXT,
  sent_via TEXT,
  self_reported INTEGER NOT NULL DEFAULT 0,
  created_by_agent TEXT REFERENCES agents(id) ON DELETE RESTRICT,
  ${TS}
);
CREATE TABLE activities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  person_id TEXT REFERENCES people(id) ON DELETE RESTRICT,
  company_id TEXT REFERENCES companies(id) ON DELETE RESTRICT,
  deal_id TEXT REFERENCES deals(id) ON DELETE RESTRICT,
  email_id TEXT REFERENCES emails(id) ON DELETE RESTRICT,
  created_by_agent TEXT REFERENCES agents(id) ON DELETE RESTRICT,
  ${TS}
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  person_id TEXT REFERENCES people(id) ON DELETE RESTRICT,
  company_id TEXT REFERENCES companies(id) ON DELETE RESTRICT,
  deal_id TEXT REFERENCES deals(id) ON DELETE RESTRICT,
  assigned_agent TEXT REFERENCES agents(id) ON DELETE RESTRICT,
  completed_at TEXT,
  ${TS}
);
CREATE TABLE suppressions (
  id TEXT PRIMARY KEY,
  reason TEXT,
  ${TS}
);
CREATE TABLE policy (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  ${TS}
);
CREATE TABLE idempotency (
  key TEXT PRIMARY KEY,
  agent_id TEXT,
  command TEXT,
  args_hash TEXT,
  envelope TEXT,
  created_at TEXT
);
CREATE TABLE audit_op (
  seq INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  ts TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  session TEXT,
  interface TEXT NOT NULL,
  command TEXT NOT NULL,
  args TEXT,
  reason TEXT,
  attest_human TEXT,
  ok INTEGER NOT NULL,
  error_code TEXT,
  result_summary TEXT,
  parent_op TEXT,
  evidence TEXT,
  schema_version INTEGER NOT NULL,
  change_count INTEGER NOT NULL,
  prev_hash TEXT,
  hash TEXT NOT NULL
);
CREATE TABLE audit_change (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL,
  tbl TEXT NOT NULL,
  row_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  "before" TEXT,
  "after" TEXT
);
CREATE TABLE access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  session TEXT,
  interface TEXT,
  command TEXT,
  args TEXT,
  result_summary TEXT,
  evidence TEXT
);
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE INDEX audit_change_op ON audit_change(op_id);
CREATE INDEX audit_change_row ON audit_change(tbl, row_id);
CREATE INDEX access_log_ts ON access_log(ts);
CREATE INDEX people_company ON people(company_id);
CREATE INDEX deals_company ON deals(company_id);
CREATE INDEX deals_person ON deals(person_id);
CREATE INDEX deals_stage ON deals(stage);
CREATE INDEX activities_person ON activities(person_id);
CREATE INDEX activities_company ON activities(company_id);
CREATE INDEX activities_deal ON activities(deal_id);
CREATE INDEX activities_email ON activities(email_id);
CREATE INDEX tasks_person ON tasks(person_id);
CREATE INDEX tasks_company ON tasks(company_id);
CREATE INDEX tasks_deal ON tasks(deal_id);
CREATE INDEX tasks_status_due ON tasks(status, due_at);
CREATE INDEX emails_status ON emails(status);
CREATE INDEX emails_person ON emails(person_id);
CREATE INDEX emails_company ON emails(company_id);
CREATE INDEX emails_deal ON emails(deal_id);
`;

const POLICY_SEED: [string, unknown][] = [
  ['email.send_mode', 'ask'],
  ['email.daily_cap', 25],
  ['email.max_recipients', 5],
  ['deals.stages', ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']],
  ['deals.default_currency', 'USD'],
  ['audit.read_retention_days', 90],
];

export const initial: Migration = {
  version: 1,
  name: 'initial',
  steps: [
    { kind: 'schema', sql: SCHEMA_SQL },
    {
      kind: 'data',
      run(db, now) {
        db.prepare('INSERT INTO agents(id,name,kind,role,email_send,disabled,created_at,updated_at) VALUES(?,?,?,?,NULL,0,?,?)')
          .run('agt_system', 'system', 'system', 'admin', now, now);
        const ins = db.prepare('INSERT INTO policy(id,value,created_at,updated_at) VALUES(?,?,?,?)');
        for (const [key, value] of POLICY_SEED) ins.run(key, JSON.stringify(value), now, now);
      },
    },
  ],
};
