import { audit } from '../audit';
import { withTenant } from '../db';
import { raiseNeedsReply } from '../tasks';
import { isDailySummary, parseClientMessages, parseFreshaBookingEmail, readInboundEmail, type ClientMessage, type ParsedBookingEmail } from './email';
import { applyBookingEmail, findClient, type EmailApplyResult } from './import';
import { isMonthlySummary, parseMonthlySummary, saveMonthlySummary, type MonthlySummary } from './summary';

/** Parses one Fresha notification email for a clinic, applies it and logs it. Raw bodies are not stored. */
export async function processInboundEmail(
  clinicId: string,
  input: Parameters<typeof readInboundEmail>[0],
  opts: { userId?: string | null; dryRun?: boolean } = {},
): Promise<{
  parsed: ParsedBookingEmail | null; result: EmailApplyResult | null; summary?: MonthlySummary | null; messages?: ClientMessage[];
}> {
  return withTenant({ clinicId, userId: opts.userId ?? null }, async (db) => {
    const clinic = await db.one<{ timezone: string }>('SELECT timezone FROM clinics WHERE id = $1', [clinicId]);
    if (!clinic) throw new Error('Clinic not found');
    const email = readInboundEmail(input);

    // Fresha's monthly summary: figures for the dashboard baseline, not a booking.
    if (isMonthlySummary(email.subject, email.text)) {
      const summary = parseMonthlySummary(email.subject, email.html ?? email.text);
      if (opts.dryRun) return { parsed: null, result: null, summary };
      const id = summary ? await saveMonthlySummary(db, clinicId, summary, opts.userId ?? null) : null;
      await db.query(
        `INSERT INTO inbound_emails (clinic_id, source, subject, parsed, status, error) VALUES ($1, 'fresha', $2, $3, $4, $5)`,
        [clinicId, email.subject.slice(0, 300), summary ? { kind: 'monthly_summary', month: summary.month } : { kind: 'monthly_summary' },
         summary ? 'applied' : 'failed', summary ? null : 'Couldn’t read the monthly figures'],
      );
      await audit(db, {
        clinicId, userId: opts.userId ?? null, actorKind: opts.userId ? 'user' : 'system', action: 'monthly_summary.saved',
        entity: 'monthly_summary', entityId: id ?? undefined, detail: { month: summary?.month ?? null },
      });
      return { parsed: null, result: null, summary };
    }
    const log = (parsed: object, status: EmailApplyResult['status'], error: string | null) => db.query(
      `INSERT INTO inbound_emails (clinic_id, source, subject, parsed, status, error) VALUES ($1, 'fresha', $2, $3, $4, $5)`,
      [clinicId, email.subject.slice(0, 300), parsed, status, error],
    );

    // Fresha's daily summary: totals only (no appointment list, nothing to sync).
    if (isDailySummary(email.subject, email.text)) {
      const result: EmailApplyResult = {
        status: 'ignored', bookingId: null, clientId: null,
        message: 'Fresha daily summary: totals only, no appointment list, so nothing to sync',
      };
      if (!opts.dryRun) await log({ kind: 'daily_summary' }, 'ignored', null);
      return { parsed: null, result };
    }

    // A client wrote to the clinic in Fresha: someone needs to reply there.
    const messages = parseClientMessages(email);
    if (messages.length || /new client messages?\b/i.test(email.subject)) {
      if (!messages.length) {
        const result: EmailApplyResult = { status: 'failed', bookingId: null, clientId: null, message: 'Couldn’t read the client message' };
        if (!opts.dryRun) await log({ kind: 'client_message' }, 'failed', result.message);
        return { parsed: null, result, messages };
      }
      let clientId: string | null = null;
      for (const m of messages) {
        clientId = await findClient(db, { fullName: m.clientName });
        if (opts.dryRun) continue;
        await raiseNeedsReply(db, {
          clinicId, clientId, channel: 'fresha',
          title: `Reply in Fresha to ${m.clientName}: “${m.message.length > 120 ? m.message.slice(0, 119) + '…' : m.message}”`,
        });
      }
      const names = [...new Set(messages.map((m) => m.clientName))].join(', ');
      const result: EmailApplyResult = {
        status: 'applied', bookingId: null, clientId: messages.length === 1 ? clientId : null,
        message: `${opts.dryRun ? 'Would add' : 'Added'} a needs-a-reply to-do for ${names}`,
      };
      if (!opts.dryRun) {
        // Message text stays out of the log (it's on the to-do, which staff tick off).
        await log({ kind: 'client_message', count: messages.length }, 'applied', null);
        await audit(db, {
          clinicId, userId: opts.userId ?? null, actorKind: opts.userId ? 'user' : 'system', action: 'inbound_email.processed',
          entity: 'client', entityId: result.clientId ?? undefined, detail: { kind: 'client_message', count: messages.length },
        });
      }
      return { parsed: null, result, messages };
    }

    const parsed = parseFreshaBookingEmail(email, clinic.timezone);
    if (opts.dryRun) return { parsed, result: null };

    let result: EmailApplyResult;
    try {
      result = await applyBookingEmail(db, clinicId, parsed);
    } catch (e) {
      result = { status: 'failed', bookingId: null, clientId: null, message: (e as Error).message };
    }
    // Keep the parsed fields (no raw body, which may hold more than we want to store).
    await db.query(
      `INSERT INTO inbound_emails (clinic_id, source, subject, parsed, status, error, booking_id)
       VALUES ($1, 'fresha', $2, $3, $4, $5, $6)`,
      [clinicId, email.subject.slice(0, 300), { ...parsed, clientEmail: parsed.clientEmail ? '[redacted]' : null }, result.status,
       result.status === 'applied' ? null : result.message, result.bookingId],
    );
    await audit(db, {
      clinicId, userId: opts.userId ?? null, actorKind: opts.userId ? 'user' : 'system', action: 'inbound_email.processed',
      entity: 'booking', entityId: result.bookingId ?? undefined, detail: { kind: parsed.kind, status: result.status },
    });
    return { parsed, result };
  });
}
