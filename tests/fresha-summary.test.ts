import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isMonthlySummary, parseMonthlySummary } from '@/lib/fresha/summary';

const SUBJECT = 'Monthly summary for Sample Float Studio - October 2026';
const html = readFileSync(new URL('./fixtures/fresha-monthly-summary-FAKE.html', import.meta.url), 'utf8');

describe('Fresha monthly summary email', () => {
  it('reads the figures and their change on last month from the HTML', () => {
    const s = parseMonthlySummary(SUBJECT, html)!;
    expect(s).toMatchObject({
      business: 'Sample Float Studio', month: '2026-10-01', salesCents: 948000, appointments: 152, avgSaleCents: 8860,
      occupancy: 0.21, clients: 51, newClients: 15, returningClients: 36,
    });
    expect(s.changes).toEqual({ sales: 0.016, appointments: -0.034, avgSale: 0.02, occupancy: -0.005, clients: 0.02 });
    expect(s.salesByChannel).toEqual({ Offline: 702000, 'Book now link': 196000, Marketing: 30000, 'Fresha Marketplace': 20000, Social: 0 });
    expect(s.newBySource).toEqual({ Offline: 11, 'Book now link': 3, 'Fresha Marketplace': 1, Social: 0 });
    // Team members and reviewers are never kept.
    expect(JSON.stringify(s)).not.toMatch(/Sam Example|Alex Example|Room 1/);
  });

  it('reads the same email as plain text with separators', () => {
    const text = 'Monthly summary for Sample Float Studio 1 - 31 Oct 2026 vs. previous month | Total sales A$9,480 1.6% increase | '
      + 'Sales by channel: Offline 4.2% A$7,020; Book now link 12.5% A$1,960 | Appointments 152 3.4% decrease | Avg. sale A$88.60 2.0% increase | '
      + 'Team: Average occupancy 21% 0.5% decrease | Clients: Total clients served 51 2.0% increase | Clients by type: New clients 5% 15; Returning clients 1.1% 36 | '
      + 'New clients by source: Offline 10% 11; Book now link 25% 3 | Fresha marketplace summary: Total new online clients 120';
    expect(isMonthlySummary('', text)).toBe(true);
    const s = parseMonthlySummary('', text)!;
    expect(s).toMatchObject({ month: '2026-10-01', salesCents: 948000, appointments: 152, occupancy: 0.21, newClients: 15, returningClients: 36 });
    expect(s.salesByChannel).toEqual({ Offline: 702000, 'Book now link': 196000 });
  });

  it('untangles money that ran into its change, and leaves an ambiguous count blank instead of guessing', () => {
    const s = parseMonthlySummary(SUBJECT, 'Total sales A$9,4801.6% increase Appointments 1523.4% decrease Avg. sale A$88.602.0% increase')!;
    expect(s.salesCents).toBe(948000);
    expect(s.changes.sales).toBe(0.016);
    expect(s.avgSaleCents).toBe(8860);
    expect(s.appointments).toBeNull();
  });

  it('ignores other emails', () => {
    expect(isMonthlySummary('New booking: Sam, Tue 3 Nov', 'Booking ref 123')).toBe(false);
    expect(parseMonthlySummary('Hello', 'nothing here')).toBeNull();
  });
});
