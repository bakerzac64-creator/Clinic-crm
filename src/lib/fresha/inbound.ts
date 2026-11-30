import { audit } from '../audit';
import { withTenant } from '../db';
import { parseFreshaBookingEmail, readInboundEmail, type ParsedBookingEmail } from './email';
import { applyBookingEmail, type EmailApplyResult } from './import';

/** Parses one Fresha notification email for a clinic, applies it and logs it. Raw bodies are not stored. */
export async function processInboundEmail(
  clinicId: string,
  input: Parameters<typeof readInboundEmail>[0],
  opts: { userId?: string | null; dryRun?: boolean } = {},
): Promise<{ parsed: ParsedBookingEmail; result: EmailApplyResult | null }> {
  return withTenant({ clinicId, userId: opts.userId ?? null }, async (db) => {
    const clinic = await db.one<{ timezone: string }>('SELECT timezone FROM clinics WHERE id = $1', [clinicId]);
    if (!clinic) throw new Error('Clinic not found');
    const email = readInboundEmail(input);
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
