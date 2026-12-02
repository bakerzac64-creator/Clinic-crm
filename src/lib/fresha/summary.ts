/**
 * Fresha's "Monthly summary for <business> - <Month YYYY>" email, read into a
 * KPI baseline. Aggregate figures only: the team-member and review sections are
 * skipped, so no person's name is kept.
 *
 * In the HTML each figure and its change sit in separate elements, which run
 * together when the HTML is flattened ("A$11,1500.8% decrease"). So the HTML
 * is split on every tag before reading, and money is matched in strict
 * thousands groups, which also untangles text that was flattened already.
 */
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export interface MonthlySummary {
  business: string | null;
  month: string; // YYYY-MM-01
  salesCents: number | null;
  appointments: number | null;
  avgSaleCents: number | null;
  occupancy: number | null; // 0.24
  clients: number | null;
  newClients: number | null;
  returningClients: number | null;
  salesByChannel: Record<string, number>; // cents
  newBySource: Record<string, number>;
  changes: Partial<Record<'sales' | 'appointments' | 'avgSale' | 'occupancy' | 'clients', number>>; // -0.008 = 0.8% down
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" };

/** Every tag becomes a line break, so values in separate cells or spans stay apart. */
export function summaryLines(input: string): string {
  const text = /<[a-z][^>]*>/i.test(input)
    ? input
        .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
        .replace(/<[^>]+>/g, '\n')
        .replace(/&(#\d+|[a-z]+);/gi, (m, e: string) => (e[0] === '#' ? String.fromCodePoint(+e.slice(1)) : ENT[e.toLowerCase()] ?? m))
    : input;
  return text
    .replace(/[|;:•]/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

const MONEY = 'A\\$\\s?(\\d{1,3}(?:,\\d{3})*(?:\\.\\d{2})?)';
const CHANGE = '(?:\\s*(\\d+(?:\\.\\d+)?)%\\s*(increase|decrease))?';
const cents = (m: string) => Math.round(parseFloat(m.replace(/,/g, '')) * 100);
const int = (m: string) => parseInt(m.replace(/,/g, ''), 10);
const change = (pct?: string, dir?: string) => (pct === undefined ? undefined : (dir === 'decrease' ? -1 : 1) * Math.round(parseFloat(pct) * 10) / 1000);

/** Text between `from` and the first of `to` (or the end). */
function section(text: string, from: RegExp, to: RegExp[]): string {
  const i = text.search(from);
  if (i < 0) return '';
  const rest = text.slice(i).replace(from, '');
  const ends = to.map((r) => rest.search(r)).filter((n) => n >= 0);
  return ends.length ? rest.slice(0, Math.min(...ends)) : rest;
}

export function isMonthlySummary(subject: string, text: string): boolean {
  return /monthly summary for/i.test(subject) || /monthly summary for[\s\S]{0,200}total sales/i.test(text);
}

/** Reads the summary, or returns null when this isn't one. */
export function parseMonthlySummary(subject: string, body: string): MonthlySummary | null {
  const t = summaryLines(body);
  const flat = t.replace(/\n/g, ' ¦ '); // ¦ marks where a line ended

  // Month: "1 - 30 Nov 2026" in the body, else "- November 2026" in the subject.
  let y: number | null = null;
  let m: number | null = null;
  const period = flat.match(/\b\d{1,2}\s*-\s*\d{1,2}\s+([A-Za-z]{3})[a-z]*\s+(\d{4})/);
  const subj = subject.match(/([A-Za-z]{3})[a-z]*\s+(\d{4})\s*$/);
  for (const hit of [period, subj]) {
    if (hit && MONTHS.includes(hit[1].toLowerCase())) { m = MONTHS.indexOf(hit[1].toLowerCase()) + 1; y = +hit[2]; break; }
  }
  if (!y || !m) return null;

  const grab = (re: RegExp) => flat.match(re) ?? undefined;
  const sales = grab(new RegExp(`Total sales[\\s¦]*${MONEY}[\\s¦]*${CHANGE}`, 'i'));
  const appts = grab(new RegExp(`\\bAppointments[\\s¦]+(\\d[\\d,]*)(?![\\d.]*%)[\\s¦]*${CHANGE}`));
  const avg = grab(new RegExp(`Avg\\.? sale[\\s¦]*${MONEY}[\\s¦]*${CHANGE}`, 'i'));
  const occ = grab(new RegExp(`Average occupancy[\\s¦]*(\\d+(?:\\.\\d+)?)%[\\s¦]*${CHANGE}`, 'i'));
  const clients = grab(new RegExp(`Total clients served[\\s¦]*(\\d[\\d,]*)(?![\\d.]*%)[\\s¦]*${CHANGE}`, 'i'));
  const newC = grab(/\bNew clients[\s¦]*\d+(?:\.\d+)?%[\s¦]*(\d[\d,]*)/);
  const retC = grab(/\bReturning clients[\s¦]*\d+(?:\.\d+)?%[\s¦]*(\d[\d,]*)/);
  if (!sales && !appts) return null;

  const label = '([A-Za-z][A-Za-z ]*[A-Za-z])';
  const salesByChannel: Record<string, number> = {};
  const ch = section(flat, /Sales by channel/i, [/\bAppointments\b/, /Avg\.? sale/i]);
  for (const x of ch.matchAll(new RegExp(`${label}[\\s¦]*\\d+(?:\\.\\d+)?%[\\s¦]*${MONEY}`, 'g'))) salesByChannel[x[1].trim()] = cents(x[2]);
  const newBySource: Record<string, number> = {};
  const src = section(flat, /New clients by source/i, [/Fresha marketplace summary/i, /\bReviews\b/, /Top performers/i]);
  for (const x of src.matchAll(new RegExp(`${label}[\\s¦]*\\d+(?:\\.\\d+)?%[\\s¦]*(\\d[\\d,]*)`, 'g'))) newBySource[x[1].trim()] = int(x[2]);

  const changes: MonthlySummary['changes'] = {};
  const put = (k: keyof MonthlySummary['changes'], hit: RegExpMatchArray | undefined, at: number) => {
    const c = hit ? change(hit[at], hit[at + 1]) : undefined;
    if (c !== undefined) changes[k] = c;
  };
  put('sales', sales, 2); put('appointments', appts, 2); put('avgSale', avg, 2); put('occupancy', occ, 2); put('clients', clients, 2);

  return {
    business: subject.match(/monthly summary for (.+?)\s+-\s+[A-Za-z]+\s+\d{4}\s*$/i)?.[1] ?? null,
    month: `${y}-${String(m).padStart(2, '0')}-01`,
    salesCents: sales ? cents(sales[1]) : null,
    appointments: appts ? int(appts[1]) : null,
    avgSaleCents: avg ? cents(avg[1]) : null,
    occupancy: occ ? parseFloat(occ[1]) / 100 : null,
    clients: clients ? int(clients[1]) : null,
    newClients: newC ? int(newC[1]) : null,
    returningClients: retC ? int(retC[1]) : null,
    salesByChannel, newBySource, changes,
  };
}

/** Saves (or replaces) a month's summary. Runs inside a tenant transaction. */
export async function saveMonthlySummary(
  db: { one: <T>(sql: string, p?: unknown[]) => Promise<T | null> }, clinicId: string, s: MonthlySummary, userId: string | null,
): Promise<string> {
  const row = await db.one<{ id: string }>(
    `INSERT INTO monthly_summaries (clinic_id, source, month, sales_cents, appointments, avg_sale_cents, occupancy, clients,
                                    new_clients, returning_clients, sales_by_channel, new_by_source, changes, created_by)
     VALUES ($1, 'fresha', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (clinic_id, source, month) DO UPDATE SET
       sales_cents = EXCLUDED.sales_cents, appointments = EXCLUDED.appointments, avg_sale_cents = EXCLUDED.avg_sale_cents,
       occupancy = EXCLUDED.occupancy, clients = EXCLUDED.clients, new_clients = EXCLUDED.new_clients,
       returning_clients = EXCLUDED.returning_clients, sales_by_channel = EXCLUDED.sales_by_channel,
       new_by_source = EXCLUDED.new_by_source, changes = EXCLUDED.changes, created_by = EXCLUDED.created_by
     RETURNING id`,
    [clinicId, s.month, s.salesCents, s.appointments, s.avgSaleCents, s.occupancy, s.clients, s.newClients, s.returningClients,
     s.salesByChannel, s.newBySource, s.changes, userId],
  );
  return row!.id;
}
