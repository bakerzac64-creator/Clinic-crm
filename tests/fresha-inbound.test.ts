/**
 * Fresha notification emails end to end against the seeded demo DB: the real
 * "New appointment" layout (no booking ref), client messages and the daily
 * summary. Fixtures are made up; only their layout comes from real emails.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, describe } from 'vitest';
import { loadEnv } from '../scripts/env';
import { pool, withTenant, type Db } from '@/lib/db';
import { processInboundEmail } from '@/lib/fresha/inbound';
import { importFreshaAppointments } from '@/lib/fresha/import';

loadEnv();
const d = process.env.DATABASE_URL ? describe : describe.skip;
const fx = (f: string) => readFileSync(join(__dirname, 'fixtures', f), 'utf8');
let hbot: string;
const asClinic = <T,>(fn: (db: Db) => Promise<T>) => withTenant({ clinicId: hbot, userId: null }, fn);

/** A unique made-up person per run, so reruns and parallel files don't collide. */
const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const person = { name: `Robin Fixture${tag}`, email: `robin.${tag}@example.com` };
const appointmentHtml = (heading: string, when: string) =>
  fx('fresha-new-appointment-FAKE.html')
    .replace('has been booked online', heading)
    .replace('Thursday, 10 Dec 2026, 11:00am', when)
    .replaceAll('Robin Fixture', person.name)
    .replaceAll('robin.fixture@example.com', person.email)
    .replace('+61 491 570 156', '')
    // An existing demo service and no team member, so nothing new is added that other tests count
    // (services, chamber mappings).
    .replace('Hyperbaric Session Chamber 1 with Chamber 1 Seated Hyperbarics Seated', '50 min session');

d('Fresha notification emails (demo DB, crm_app role)', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    hbot = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
    await admin.end();
  });
  afterAll(async () => pool().end());

  it('adds an online booking without a ref, matches its cancellation, and adopts the CSV ref later', async () => {
    const booked = await processInboundEmail(hbot, { subject: 'New appointment', html: appointmentHtml('has been booked online', 'Monday, 15 Mar 2027, 11:00am') });
    expect(booked.result).toMatchObject({ status: 'applied' });
    const clientId = booked.result!.clientId!;
    const first = await asClinic((db) => db.one<{ id: string; external_id: string; status: string }>(
      `SELECT id, external_id, status FROM bookings WHERE client_id = $1`, [clientId]));
    expect(first?.external_id).toMatch(/^auto:/);

    // Same email again (e.g. forwarded twice): no second booking.
    await processInboundEmail(hbot, { subject: 'New appointment', html: appointmentHtml('has been booked online', 'Monday, 15 Mar 2027, 11:00am') });
    // The weekly CSV brings the Fresha ref: the same booking takes it on.
    await asClinic((db) => importFreshaAppointments(db, hbot, [{
      ref: `R${tag}`.toUpperCase(), clientExternalId: null, clientName: person.name, clientEmail: person.email, clientPhoneE164: null,
      service: '50 min session', teamMember: null, resourceColumn: null,
      startsAt: new Date('2027-03-15T01:00:00Z'), durationMin: 60, status: 'booked', cancelReason: null, priceCents: null,
    } as Parameters<typeof importFreshaAppointments>[2][number]]));
    // Then the client cancels online: the email has no ref but finds the booking.
    const cancelled = await processInboundEmail(hbot, { subject: 'Appointment cancelled', html: appointmentHtml('has been cancelled', 'Monday, 15 Mar 2027, 11:00am') });
    expect(cancelled.result).toMatchObject({ status: 'applied', bookingId: first!.id });

    const all = await asClinic((db) => db.query<{ id: string; external_id: string; status: string }>(
      `SELECT id, external_id, status FROM bookings WHERE client_id = $1`, [clientId]));
    expect(all).toEqual([{ id: first!.id, external_id: `R${tag}`.toUpperCase(), status: 'cancelled' }]);
  });

  it('turns a client message into a needs-a-reply to-do, without logging the message text', async () => {
    const html = fx('fresha-client-messages-FAKE.html').replaceAll('Robin Fixture', person.name);
    const dry = await processInboundEmail(hbot, { subject: 'New client messages in Demo Recovery Centre', html }, { dryRun: true });
    expect(dry.messages).toHaveLength(1);
    const r = await processInboundEmail(hbot, { subject: 'New client messages in Demo Recovery Centre', html });
    expect(r.result).toMatchObject({ status: 'applied' });
    expect(r.result!.clientId).toBeTruthy(); // matched the client from the booking test by full name
    const task = await asClinic((db) => db.one<{ title: string; kind: string; channel: string; client_id: string }>(
      `SELECT title, kind, channel, client_id FROM tasks WHERE client_id = $1 AND done_at IS NULL`, [r.result!.clientId]));
    expect(task).toMatchObject({ kind: 'needs_reply', channel: 'fresha' });
    expect(task!.title).toMatch(/^Reply in Fresha to Robin Fixture\w+: “Hi, I’ve just rung/);
    const log = await asClinic((db) => db.one<{ parsed: unknown; status: string }>(
      `SELECT parsed, status FROM inbound_emails WHERE subject LIKE 'New client messages%' ORDER BY created_at DESC LIMIT 1`));
    expect(log).toEqual({ parsed: { kind: 'client_message', count: 1 }, status: 'applied' });
  });

  it('logs the daily summary as ignored (totals only)', async () => {
    const r = await processInboundEmail(hbot, { subject: 'Daily summary for Demo Recovery Centre - 9 Dec 2026', html: fx('fresha-daily-summary-FAKE.html') });
    expect(r.parsed).toBeNull();
    expect(r.result).toMatchObject({ status: 'ignored' });
  });
});
