import type { CommandDef } from '../core/registry.ts';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const GROUP_PEOPLE_CAP = 20;

interface PersonRow { id: string; name: string; email: string | null; company_id: string | null }
interface CompanyRow { id: string; name: string; domain: string }

/** NFKC, lower case, runs of whitespace as one space, trimmed. */
export function normaliseName(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const duplicates: CommandDef = {
  name: 'person duplicates', kind: 'read', role: 'reader',
  summary: `Report people who may be one person, and change nothing: groups that share a name (ignoring case, spacing and width), and people with no company whose email domain is a company's domain. To act: \`person update <id> --company-id <id>\` links one; \`person merge <keep id> --from <duplicate id>\` makes two people one (and \`audit revert\` undoes it). Returns same_name and unlinked_company, each with items, total and truncated; limit caps each list`,
  args: {
    type: 'object', additionalProperties: false,
    properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `the most items in each list; default ${DEFAULT_LIMIT}` } },
  },
  examples: ['acrm person duplicates --as me', 'acrm person duplicates --limit 200 --as me'],
  handler(ctx, args) {
    const limit = (args.limit as number | undefined) ?? DEFAULT_LIMIT;
    const people = ctx.db.prepare('SELECT id, name, email, company_id FROM people ORDER BY created_at, id').all() as unknown as PersonRow[];

    const byName = new Map<string, PersonRow[]>();
    for (const p of people) {
      const key = normaliseName(p.name);
      const group = byName.get(key);
      if (group) group.push(p); else byName.set(key, [p]);
    }
    const groups = [...byName.entries()].filter(([, members]) => members.length > 1)
      .map(([name, members]) => ({
        name, count: members.length,
        people: members.slice(0, GROUP_PEOPLE_CAP).map((p) => ({ id: p.id, name: p.name, email: p.email, company_id: p.company_id })),
      }))
      .sort((a, b) => b.count - a.count || compare(a.name, b.name));

    const companies = ctx.db.prepare('SELECT id, name, domain FROM companies WHERE domain IS NOT NULL ORDER BY created_at, id').all() as unknown as CompanyRow[];
    const byDomain = new Map<string, CompanyRow[]>();
    for (const c of companies) {
      const key = c.domain.toLowerCase();
      const list = byDomain.get(key);
      if (list) list.push(c); else byDomain.set(key, [c]);
    }
    const unlinked: { person: { id: string; name: string; email: string }; company: CompanyRow }[] = [];
    for (const p of people) {
      if (p.email === null || p.company_id !== null) continue;
      const domain = p.email.slice(p.email.lastIndexOf('@') + 1).toLowerCase();
      for (const c of byDomain.get(domain) ?? []) unlinked.push({ person: { id: p.id, name: p.name, email: p.email }, company: { id: c.id, name: c.name, domain: c.domain } });
    }

    return {
      same_name: { items: groups.slice(0, limit), total: groups.length, truncated: groups.length > limit },
      unlinked_company: { items: unlinked.slice(0, limit), total: unlinked.length, truncated: unlinked.length > limit },
    };
  },
};

export const duplicateCommands: CommandDef[] = [duplicates];
