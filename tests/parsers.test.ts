import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseFreshaAppointmentsCsv, parseFreshaClientsCsv } from '@/lib/fresha/csv';
import { htmlToText, isDailySummary, parseClientMessages, parseFreshaBookingEmail, readInboundEmail } from '@/lib/fresha/email';
import {
  mapFreshaStatus, parseDurationMinutes, parseLocalDateTime, parseMoneyCents, zonedTimeToUtc,
} from '@/lib/fresha/parse-utils';
import { normalizeAuPhone, normalizeEmail } from '@/lib/phone';
import { findClinicalWording } from '@/lib/clinical';
import { computeLifecycle } from '@/lib/lifecycle';
import { can, permissionsFor } from '@/lib/permissions';
import { availableHoursPerWeek, weekWindow } from '@/lib/dashboard';

const fx = (f: string) => readFileSync(join(__dirname, 'fixtures', f), 'utf8');
const BNE = 'Australia/Brisbane';
const REF = new Date('2026-11-29T05:00:00Z');

describe('phone and email normalisation', () => {
  it.each([
    ['0491 570 006', '+61491570006'],
    ['+61 491 570 156', '+61491570156'],
    ['491570157', '+61491570157'],
    ['(07) 3123 4567', '+61731234567'],
    ['0011 64 21 555 1234', '+64215551234'],
    ['+61 (0) 491 570 158', '+61491570158'],
  ])('%s → %s', (input, out) => expect(normalizeAuPhone(input)).toBe(out));
  it('rejects junk', () => {
    expect(normalizeAuPhone('n/a')).toBeNull();
    expect(normalizeAuPhone('123')).toBeNull();
  });
  it('lowercases emails and rejects invalid ones', () => {
    expect(normalizeEmail(' PAT@Example.com ')).toBe('pat@example.com');
    expect(normalizeEmail('nope')).toBeNull();
  });
});

describe('date, money and duration parsing', () => {
  it('reads Brisbane wall time as UTC+10', () => {
    expect(parseLocalDateTime('25 Nov 2026', '9:00am', BNE)?.toISOString()).toBe('2026-11-24T23:00:00.000Z');
    expect(parseLocalDateTime('26/11/2026', '14:30', BNE)?.toISOString()).toBe('2026-11-26T04:30:00.000Z');
    expect(parseLocalDateTime('2026-12-02', '10:00 AM', BNE)?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    expect(parseLocalDateTime('Tuesday, 2 December 2026 at 10:00am', null, BNE)?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });
  it('handles Sydney daylight saving', () => {
    expect(zonedTimeToUtc(2026, 12, 1, 9, 0, 'Australia/Sydney').toISOString()).toBe('2026-11-30T22:00:00.000Z'); // AEDT +11
    expect(zonedTimeToUtc(2026, 6, 1, 9, 0, 'Australia/Sydney').toISOString()).toBe('2026-05-31T23:00:00.000Z'); // AEST +10
  });
  it('infers the year when an email omits it', () => {
    expect(parseLocalDateTime('Wed, 2 Dec', '10:00am', BNE, REF)?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    expect(parseLocalDateTime('Mon, 5 Jan', '9am', BNE, REF)?.getUTCFullYear()).toBe(2027);
  });
  it('rejects non-dates', () => expect(parseLocalDateTime('not a date', '10:00', BNE)).toBeNull());
  it('parses money and durations', () => {
    expect(parseMoneyCents('$1,050.00')).toBe(105000);
    expect(parseMoneyCents('A$55')).toBe(5500);
    expect(parseMoneyCents('')).toBeNull();
    expect(parseDurationMinutes('50min')).toBe(50);
    expect(parseDurationMinutes('1h 30min')).toBe(90);
    expect(parseDurationMinutes('1h')).toBe(60);
    expect(parseDurationMinutes('0:50')).toBe(50);
  });
  it('maps Fresha statuses', () => {
    expect(mapFreshaStatus('Completed')).toBe('completed');
    expect(mapFreshaStatus('No-show')).toBe('no_show');
    expect(mapFreshaStatus('Cancelled')).toBe('cancelled');
    expect(mapFreshaStatus('Confirmed')).toBe('booked');
    expect(mapFreshaStatus('Arrived')).toBe('booked');
  });
});

describe('Fresha client CSV', () => {
  const r = parseFreshaClientsCsv(fx('fresha-clients.csv'), BNE);
  it('keeps contact fields and drops notes, gender and other columns', () => {
    expect(r.missingColumns).toEqual([]);
    expect(r.ignoredColumns).toEqual(expect.arrayContaining(['Note', 'Gender', 'Blocked']));
    expect(r.rows).toHaveLength(4);
    const testy = r.rows[0];
    expect(testy).toMatchObject({
      externalId: '900001', firstName: 'Testy', lastName: 'McTestface', phoneE164: '+61755501234',
      email: 'testy@example.com', dob: '1980-02-14', source: 'Google', marketingEmail: true, marketingSms: false,
    });
    expect(JSON.stringify(testy)).not.toMatch(/back injury|medication/);
  });
  it('falls back to Full Name and lower-cases email', () => {
    expect(r.rows[1].email).toBe('pat.sample@example.com');
    expect(r.rows[1].marketingSms).toBe(true);
    expect(r.rows[2]).toMatchObject({ firstName: 'Jordan', lastName: 'Placeholder' });
  });
  it('reports a missing-column error for the wrong file', () => {
    expect(parseFreshaClientsCsv('a,b,c\n1,2,3\n', BNE).missingColumns.length).toBeGreaterThan(0);
  });
});

describe('Fresha appointments CSV', () => {
  const r = parseFreshaAppointmentsCsv(fx('fresha-appointments.csv'), BNE);
  it('skips the report title line and maps columns', () => {
    expect(r.missingColumns).toEqual([]);
    expect(r.rows).toHaveLength(3);
    expect(r.rows[0]).toMatchObject({
      ref: 'A1001', clientName: 'Testy McTestface', service: '50 min session', resource: 'Chamber 1',
      durationMin: 50, status: 'completed', priceCents: 10500,
    });
    expect(r.rows[0].startsAt.toISOString()).toBe('2026-11-24T23:00:00.000Z');
    expect(r.rows[1]).toMatchObject({ status: 'cancelled', cancelReason: 'Client unwell' });
    expect(r.rows[2]).toMatchObject({ ref: 'A1003', durationMin: 60, priceCents: 105000, status: 'booked' });
  });
  it('reports rows it could not read', () => {
    expect(r.errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/date/), expect.stringMatching(/No client/),
    ]);
  });
});

describe('Fresha exports as downloaded on 30 Nov 2026 (fake rows, real headers)', () => {
  it('reads the full client list export and drops everything but contact fields', () => {
    const r = parseFreshaClientsCsv(fx('fresha-clients-2026-export.csv'), BNE);
    expect(r.missingColumns).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(r.ignoredColumns).toEqual(expect.arrayContaining(['Blocked', 'Block Reason', 'Gender', 'Address', 'Staff alert', 'Tags', 'Post Code']));
    expect(r.rows[0]).toMatchObject({
      externalId: '900000001', firstName: 'Alex', lastName: 'Testcase', phoneE164: '+61491570101',
      email: 'alex.testcase@example.com', dob: '1980-05-14', source: null, marketingEmail: true, marketingSms: false,
    });
    expect(r.rows[1]).toMatchObject({ phoneE164: '+61491570102', dob: null, source: 'Walk-In', marketingEmail: false, marketingSms: true });
    expect(r.rows[2]).toMatchObject({ firstName: 'Casey', lastName: null, email: 'casey@example.com' });
  });
  it('reads the appointments list export', () => {
    const r = parseFreshaAppointmentsCsv(fx('fresha-appointments-2026-export.csv'), BNE);
    expect(r.missingColumns).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(r.rows.map((x) => [x.ref, x.status, x.resource, x.durationMin, x.priceCents])).toEqual([
      ['1A2B3C4D', 'booked', 'Chamber 1', 55, 10500],
      ['5E6F7A8B', 'completed', 'Chamber 2', 60, 5500],
      ['9C0D1E2F', 'no_show', 'Chamber 2', 30, 0],
    ]);
    expect(r.rows[0].startsAt.toISOString()).toBe('2026-12-01T23:00:00.000Z');
    expect(r.rows[2].startsAt.toISOString()).toBe('2026-11-26T03:30:00.000Z');
  });
});

describe('Fresha booking notification emails', () => {
  it('reads a new online booking (label on one line, value on the next)', () => {
    const text = fx('email-new-booking.txt');
    const [subject, ...body] = text.split('\n');
    const p = parseFreshaBookingEmail({ subject, from: 'Fresha <no-reply@fresha.com>', text: body.join('\n') }, BNE, REF);
    expect(p).toMatchObject({
      kind: 'created', ref: 'B7XK2Q9', clientName: 'Pat Sample', clientEmail: 'pat.sample@example.com',
      clientPhoneE164: '+61755505678', service: '50 min session', teamMember: 'Owner', resource: 'Chamber 2',
      durationMin: 50, priceCents: 10500, missing: [],
    });
    expect(p.startsAt?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });
  it('reads a cancellation with Label: value lines', () => {
    const text = fx('email-cancelled.txt');
    const [subject, ...body] = text.split('\n');
    const p = parseFreshaBookingEmail({ subject, from: null, text: body.join('\n') }, BNE, REF);
    expect(p).toMatchObject({ kind: 'cancelled', ref: 'B7XK2Q9', clientName: 'Pat Sample' });
    expect(p.startsAt?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });
  it('reads an HTML reschedule and prefers the new time', () => {
    const p = parseFreshaBookingEmail(readInboundEmail({ subject: 'Appointment rescheduled', html: fx('email-rescheduled.html') }), BNE, REF);
    expect(p).toMatchObject({ kind: 'rescheduled', ref: 'R55TT01', clientName: 'Jordan Placeholder', service: '30 min session', resource: 'Chamber 1' });
    expect(p.startsAt?.toISOString()).toBe('2026-12-05T05:30:00.000Z');
  });
  it('reads a raw MIME message with quoted-printable and encoded subject', () => {
    const e = readInboundEmail(fx('email-raw.eml'));
    expect(e.subject).toBe('New booking: Testy McTestface');
    const p = parseFreshaBookingEmail(e, BNE, REF);
    expect(p).toMatchObject({ kind: 'created', ref: 'Q1W2E3', clientName: 'Testy McTestface', service: '30 min session' });
    expect(p.startsAt?.toISOString()).toBe('2026-12-05T22:00:00.000Z');
  });
  it('falls back to the subject sentence', () => {
    const p = parseFreshaBookingEmail({ subject: 'Sam Example booked 30 min session for Sat, 6 Dec at 9:00am', from: null, text: 'Ref #ZZ9911' }, BNE, REF);
    expect(p).toMatchObject({ kind: 'created', clientName: 'Sam Example', service: '30 min session', ref: 'ZZ9911' });
    expect(p.startsAt?.toISOString()).toBe('2026-12-05T23:00:00.000Z');
  });
  it('marks unrelated emails as unknown', () => {
    const p = parseFreshaBookingEmail({ subject: 'Your Fresha invoice', from: null, text: 'Thanks for your payment' }, BNE, REF);
    expect(p.kind).toBe('unknown');
  });
  it('ignores client message notifications even when the message says cancel or booked', () => {
    const p = parseFreshaBookingEmail(
      readInboundEmail({ subject: 'New client message in Demo Hyperbaric Clinic', html: fx('email-client-message.html') }), BNE, REF);
    expect(p.kind).toBe('unknown');
  });
  it('reads Fresha\'s real "New appointment" layout (no labels, no ref)', () => {
    const e = readInboundEmail({ subject: 'New appointment', from: 'Demo Recovery Centre <mail@updates.fresha.com>', html: fx('fresha-new-appointment-FAKE.html') });
    const p = parseFreshaBookingEmail(e, BNE, REF);
    expect(p).toMatchObject({
      kind: 'created', ref: null, clientName: 'Robin Fixture', clientEmail: 'robin.fixture@example.com',
      clientPhoneE164: '+61491570156', service: 'Hyperbaric Session Chamber 1', teamMember: 'Chamber 1 Seated Hyperbarics Seated',
      missing: [],
    });
    expect(p.startsAt?.toISOString()).toBe('2026-12-10T01:00:00.000Z'); // 11:00am Brisbane
  });
  it('unwraps a notification the clinic forwarded by hand', () => {
    const e = readInboundEmail(fx('fresha-new-appointment-forwarded-FAKE.txt'));
    expect(e.subject).toBe('New appointment');
    expect(e.from).toContain('mail@updates.fresha.com');
    expect(e.text).not.toMatch(/iPhone|owner@demo-clinic/);
    const p = parseFreshaBookingEmail(e, BNE, REF);
    expect(p).toMatchObject({ kind: 'created', clientName: 'Robin Fixture', clientEmail: 'robin.fixture@example.com', clientPhoneE164: '+61491570156' });
    expect(p.startsAt?.toISOString()).toBe('2026-12-10T01:00:00.000Z');
  });
  it('takes the inner subject from an Outlook-style "Fwd:" with labels on their own lines', () => {
    const e = readInboundEmail({
      subject: 'Fwd: New appointment',
      text: 'FYI\n-----Original Message-----\nFrom:\nFresha <mail@updates.fresha.com>\nSubject:\nNew appointment\n\nThe following appointment has been cancelled\n'
        + 'Hyperbaric Session with Chamber 2\nFriday, 11 Dec 2026, 2:30pm\nCustomer details:\nRobin Fixture\nrobin.fixture@example.com',
    });
    expect(e.subject).toBe('New appointment');
    const p = parseFreshaBookingEmail(e, BNE, REF);
    expect(p).toMatchObject({ kind: 'cancelled', clientName: 'Robin Fixture', service: 'Hyperbaric Session', teamMember: 'Chamber 2' });
    expect(p.startsAt?.toISOString()).toBe('2026-12-11T04:30:00.000Z');
  });
  it('reads Fresha client messages (and never as a booking)', () => {
    const e = readInboundEmail({ subject: 'New client messages in Demo Recovery Centre', html: fx('fresha-client-messages-FAKE.html') });
    expect(parseFreshaBookingEmail(e, BNE, REF).kind).toBe('unknown');
    expect(parseClientMessages(e)).toEqual([{
      clientName: 'Robin Fixture',
      message: 'Hi, I’ve just rung and left a message. Wondering if I could reschedule to 11am. Plus I would like to book a friend in at the same time. Thank you',
    }]);
    // The older single-message wording reads too.
    const old = readInboundEmail({ subject: 'New client message in Demo Hyperbaric Clinic', html: fx('email-client-message.html') });
    expect(parseClientMessages(old)).toMatchObject([{ clientName: 'Pat Sample' }]);
  });
  it('recognises the daily summary as totals only', () => {
    const e = readInboundEmail({ subject: 'Daily summary for Demo Recovery Centre - 9 Dec 2026', html: fx('fresha-daily-summary-FAKE.html') });
    expect(isDailySummary(e.subject, e.text)).toBe(true);
    expect(isDailySummary('', e.text)).toBe(true);
    expect(parseFreshaBookingEmail(e, BNE, REF).kind).toBe('unknown');
  });
  it('converts HTML to text with entities', () => {
    expect(htmlToText('<p>A &amp; B</p>C&nbsp;D')).toBe('A & B\nC D');
  });
});

describe('clinical wording guard', () => {
  it('flags clinical notes', () => {
    expect(findClinicalWording('Has chronic back injury, on medication')).toEqual(expect.arrayContaining(['medication', 'injury or procedure']));
    expect(findClinicalWording('Diagnosed with diabetes')).toEqual(expect.arrayContaining(['diagnosis', 'condition name']));
  });
  it('lets ordinary notes through', () => {
    expect(findClinicalWording('Prefers 7am, parks out the back, found us via swim club')).toEqual([]);
  });
});

describe('lifecycle stages', () => {
  const now = new Date('2026-11-29T00:00:00Z');
  const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
  it.each([
    [{ completed: 0, upcoming: 0, lastVisitAt: null }, 'lead'],
    [{ completed: 0, upcoming: 1, lastVisitAt: null }, 'first_booking'],
    [{ completed: 1, upcoming: 0, lastVisitAt: ago(5) }, 'first_booking'],
    [{ completed: 1, upcoming: 1, lastVisitAt: ago(5) }, 'active'],
    [{ completed: 4, upcoming: 0, lastVisitAt: ago(20) }, 'active'],
    [{ completed: 4, upcoming: 0, lastVisitAt: ago(60) }, 'lapsed'],
    [{ completed: 4, upcoming: 0, lastVisitAt: ago(200) }, 'lost'],
    [{ completed: 4, upcoming: 1, lastVisitAt: ago(200) }, 'active'],
  ] as const)('%o → %s', (stats, stage) => expect(computeLifecycle(stats, now)).toBe(stage));
});

describe('roles and permissions', () => {
  it('owner can do everything, marketing cannot see contact details or revenue', () => {
    expect(can('owner', 'export.all')).toBe(true);
    expect(can('marketing', 'clients.contact_details')).toBe(false);
    expect(can('marketing', 'revenue.view')).toBe(false);
    expect(can('front_desk', 'revenue.view')).toBe(false);
    expect(can('practitioner', 'leads.read')).toBe(false);
  });
  it('owners can toggle the overridable permissions only', () => {
    expect(can('front_desk', 'revenue.view', { 'revenue.view': true })).toBe(true);
    expect(permissionsFor('marketing', { 'export.all': true }).has('export.all')).toBe(false);
  });
});

describe('dashboard maths', () => {
  it('available hours = open hours × chambers', () => {
    const hours = { mon: [['08:00', '18:00']], tue: [['08:00', '18:00']], wed: [['08:00', '18:00']], thu: [['08:00', '18:00']], fri: [['08:00', '18:00']], sat: [['08:00', '13:00']] } as Record<string, [string, string][]>;
    expect(availableHoursPerWeek([hours], [3])).toBe(165);
  });
  it('weeks start Monday midnight in clinic time', () => {
    const w = weekWindow(BNE, 0, new Date('2026-11-29T05:00:00Z')); // Sunday 3pm Brisbane
    expect(w.start.toISOString()).toBe('2026-11-22T14:00:00.000Z'); // Mon 23 Nov 00:00 AEST
    expect(w.end.toISOString()).toBe('2026-11-29T14:00:00.000Z');
  });
});

describe('Fresha appointments CSV, current report columns (Nov 2026)', () => {
  // Header row copied from the pilot clinic's Appointments list export; rows are invented.
  const r = parseFreshaAppointmentsCsv(fx('fresha-appointments-2026.csv'), BNE);
  it('maps Appt. ref., Appt. slot, Duration (mins) and Net sales', () => {
    expect(r.missingColumns).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(r.rows[0]).toMatchObject({
      ref: 'R2001', clientName: 'Testy McTestface', resource: 'Chamber 1', service: '50 min session',
      durationMin: 50, status: 'completed', priceCents: 10500,
    });
    expect(r.rows[0].startsAt.toISOString()).toBe('2026-11-24T23:00:00.000Z');
    expect(r.rows[1]).toMatchObject({ ref: 'R2002', status: 'cancelled', cancelReason: 'Client unwell' });
    expect(r.rows[1].startsAt.toISOString()).toBe('2026-11-26T04:30:00.000Z');
    expect(r.ignoredColumns).toEqual(expect.arrayContaining(['Category', 'Created by', 'Fees charged', 'Prepayments']));
  });
});

describe('Fresha samples copied from the pilot clinic screens (fake people)', () => {
  it('reads the Appointments list format: combined dates, "1h 0min", "A$ 35.00", chambers as team members', () => {
    const r = parseFreshaAppointmentsCsv(fx('fresha-appointments-screen-sample.csv'), BNE);
    expect(r.missingColumns).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(r.rows).toHaveLength(5);
    expect(r.rows[0]).toMatchObject({
      ref: 'A1B2C3D4', clientName: 'Test Person One', resource: 'Chamber 1', status: 'booked',
      durationMin: 60, priceCents: 3500, service: 'Hyperbaric O2H2 Chamber 2',
    });
    expect(r.rows[0].startsAt.toISOString()).toBe('2026-11-27T06:00:00.000Z'); // 4:00pm AEST
    expect(r.rows[0].createdAt?.toISOString()).toBe('2026-11-23T06:05:00.000Z');
    expect(r.rows[1]).toMatchObject({ status: 'completed', resource: 'Chamber 2', priceCents: 10500 });
    expect(r.rows[2]).toMatchObject({ status: 'cancelled', resource: 'Chamber 3', durationMin: 90, cancelReason: 'Client request' });
    expect(r.rows[3]).toMatchObject({ status: 'no_show' });
    expect(r.rows[3].startsAt.toISOString()).toBe('2026-11-24T03:35:00.000Z');
  });
  it('reads the Clients list columns', () => {
    const r = parseFreshaClientsCsv(fx('fresha-clients-screen-sample.csv'), BNE);
    expect(r.missingColumns).toEqual([]);
    expect(r.rows[0]).toMatchObject({ firstName: 'Test Person', lastName: 'One', email: 'test.one@example.com', phoneE164: '+61400000001' });
    expect(r.rows[1].email).toBeNull();
    expect(r.ignoredColumns).toEqual(expect.arrayContaining(['Reviews', 'Sales']));
  });
  it('accepts ISO dates too', () => {
    const csv = 'Appt. ref.,Client,Scheduled date,Duration (mins),Status\nX1,Test Person,2026-11-27T16:00:00,60,Confirmed\n';
    expect(parseFreshaAppointmentsCsv(csv, BNE).rows[0].startsAt.toISOString()).toBe('2026-11-27T06:00:00.000Z');
  });
});

describe('ISO timestamps with an offset', () => {
  it('are taken as instants', () => {
    expect(parseLocalDateTime('2026-11-27T16:00:00+10:00', null, BNE)?.toISOString()).toBe('2026-11-27T06:00:00.000Z');
    expect(parseLocalDateTime('2026-11-27T06:00:00Z', null, BNE)?.toISOString()).toBe('2026-11-27T06:00:00.000Z');
  });
});
