import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { cutText } from '../core/validate.ts';
import { crudCommands, getRow, upsertCommand } from './entities.ts';
import type { EntitySpec } from './entities.ts';

type Row = Record<string, unknown>;

/** The values a template can name, and where each comes from. */
export const PLACEHOLDERS = ['first_name', 'last_name', 'name', 'email', 'title', 'company', 'deal'] as const;
type Placeholder = (typeof PLACEHOLDERS)[number];
const SOURCE: Record<Placeholder, string> = {
  first_name: 'the person', last_name: 'the person', name: 'the person', email: 'the person', title: 'the person', company: 'the company', deal: 'the deal',
};
const LINK: Record<string, string> = { 'the person': '--person-id', 'the company': '--company-id', 'the deal': '--deal-id' };
/** `{{name}}` or `{{name|fallback}}`, with optional spaces inside the braces. */
const SLOT = /\{\{\s*([^}|\s]*)\s*(?:\|([^}]*))?\}\}/g;
const MAX_TEMPLATE_CHARS = 200_000;

/** Refuses text that names a placeholder acrm does not know, so a typo is found when the template is saved, not when it is used. */
function checkPlaceholders(field: string, text: unknown): void {
  if (typeof text !== 'string') return;
  for (const m of text.matchAll(SLOT)) {
    if (!(PLACEHOLDERS as readonly string[]).includes(m[1]!)) {
      throw new AcrmError('validation', `${field} names {{${cutText(m[1]!, 40)}}}, which is not a placeholder`, `use one of ${PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ')}; a fallback goes after a bar, such as {{company|your team}}`);
    }
  }
}

export const templateSpec: EntitySpec = {
  name: 'template', table: 'email_templates', idPrefix: 'tpl', searchField: 'name',
  addExample: '--name intro --subject "Hello {{first_name}}" --body-text "Hi {{first_name}}, good to meet you at {{company|the conference}}."',
  fields: [
    { name: 'name', type: 'string', required: true, unique: true, filter: true, maxLength: 63, pattern: '^[a-z0-9][a-z0-9-]{0,62}$', description: 'lower-case letters, digits and hyphens; `email draft --template <name>` uses it' },
    { name: 'subject', type: 'string', required: true, maxLength: 998, description: `one line; may hold placeholders: ${PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ')}, each with an optional fallback such as {{first_name|there}}` },
    { name: 'body_text', type: 'string', required: true, maxLength: MAX_TEMPLATE_CHARS, description: 'the plain-text body; may hold the same placeholders' },
    { name: 'body_html', type: 'string', maxLength: MAX_TEMPLATE_CHARS, nullable: true, description: 'an optional HTML body; the values filled in are escaped' },
  ],
  beforeWrite(_ctx, _existing, values) {
    if (typeof values.subject === 'string' && /[\r\n]/.test(values.subject)) throw new AcrmError('validation', 'subject must be one line', 'remove the line breaks from --subject');
    for (const field of ['subject', 'body_text', 'body_html']) checkPlaceholders(field, values[field]);
    return values;
  },
};

export const templateCommands: CommandDef[] = [...crudCommands(templateSpec), upsertCommand(templateSpec, 'name')];

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The values for one email: from the person, the company (given, or the person's) and the deal. Empty values are missing. */
function valuesFor(db: DatabaseSync, links: { person_id?: string | null; company_id?: string | null; deal_id?: string | null }): Partial<Record<Placeholder, string>> {
  const person = typeof links.person_id === 'string' ? getRow(db, 'people', links.person_id) : undefined;
  const companyId = typeof links.company_id === 'string' ? links.company_id : typeof person?.company_id === 'string' ? person.company_id : null;
  const company = companyId !== null ? getRow(db, 'companies', companyId) : undefined;
  const deal = typeof links.deal_id === 'string' ? getRow(db, 'deals', links.deal_id) : undefined;
  const words = typeof person?.name === 'string' ? person.name.trim().split(/\s+/) : [];
  const out: Partial<Record<Placeholder, string>> = {
    first_name: words[0], last_name: words.length > 1 ? words[words.length - 1] : undefined, name: person?.name as string | undefined,
    email: person?.email as string | undefined, title: person?.title as string | undefined, company: company?.name as string | undefined, deal: deal?.title as string | undefined,
  };
  for (const k of PLACEHOLDERS) if (typeof out[k] !== 'string' || out[k] === '') delete out[k];
  return out;
}

function fill(text: string, values: Partial<Record<Placeholder, string>>, template: string, html: boolean): string {
  return text.replace(SLOT, (_all, key: string, fallback: string | undefined) => {
    const value = values[key as Placeholder] ?? fallback;
    if (value === undefined) {
      const from = SOURCE[key as Placeholder];
      throw new AcrmError('validation', `the template "${template}" uses {{${key}}}, and ${from} of this email gives none`,
        `link ${from} with ${LINK[from]} (or give it the missing value), add a fallback to the template such as {{${key}|...}}, or write --subject and --body-text yourself`, { placeholder: key });
    }
    return html ? escapeHtml(value) : value;
  });
}

/** The subject and bodies of the named template, filled for this email. */
export function renderTemplate(db: DatabaseSync, name: string, links: { person_id?: string | null; company_id?: string | null; deal_id?: string | null }): { subject: string; body_text: string; body_html: string | null } {
  const tpl = db.prepare('SELECT * FROM email_templates WHERE name = ?').get(name) as Row | undefined;
  if (!tpl) throw new AcrmError('not_found', `no template named "${cutText(name, 100)}"`, 'run `acrm template list` to see the templates, or add one with `acrm template add`');
  const values = valuesFor(db, links);
  return {
    subject: fill(String(tpl.subject), values, name, false),
    body_text: fill(String(tpl.body_text), values, name, false),
    body_html: typeof tpl.body_html === 'string' ? fill(tpl.body_html, values, name, true) : null,
  };
}
