import type { Db } from './db';

export type AuditAction =
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.locked'
  | 'auth.logout'
  | 'auth.mfa_enabled'
  | 'auth.mfa_failed'
  | 'session.revoked'
  | 'clinic.switched'
  | 'client.created'
  | 'client.updated'
  | 'lead.created'
  | 'lead.stage_changed'
  | 'call_consent.granted'
  | 'call_consent.withdrawn'
  | 'import.fresha_clients'
  | 'import.fresha_appointments'
  | 'import.chamber_mapping'
  | 'import.payments'
  | 'payment.matched'
  | 'payment_link.connected'
  | 'payment_link.disconnected'
  | 'inbound_email.processed'
  | 'monthly_summary.saved'
  | 'location.updated'
  | 'permission.changed'
  | 'staff.invited'
  | 'staff.invite_revoked'
  | 'staff.joined'
  | 'staff.role_changed'
  | 'staff.disabled'
  | 'staff.enabled'
  | 'staff.removed'
  | 'support.granted'
  | 'support.revoked'
  | 'support.session_started'
  | 'support.session_ended'
  | 'automation.changed'
  | 'automation.run'
  | 'message.approved'
  | 'message.rejected'
  | 'review.feedback_received'
  | 'review.added'
  | 'review.updated'
  | 'review.published'
  | 'review.unpublished'
  | 'review.deleted'
  | 'session_page.changed'
  | 'clinic.settings_changed'
  | 'export.run'
  | 'assistant.asked'
  | 'textback.settings_changed'
  | 'textback.sms_connected'
  | 'textback.faq_changed'
  | 'textback.faq_approved'
  | 'textback.started'
  | 'textback.handoff'
  | 'textback.opted_out'
  | 'marketing_consent.granted'
  | 'marketing_consent.withdrawn'
  | 'campaign.saved'
  | 'campaign.sent'
  | 'campaign.cancelled'
  | 'textback.staff_reply'
  | 'textback.paused'
  | 'textback.resumed'
  | 'textback.booking_link'
  | 'phone_ai.booking_link'
  | 'phone_ai.needs_reply'
  | 'task.done'
  | 'email.opted_out'
  | 'email.opted_in'
  | 'email.bounced'
  | 'email.complaint'
  | 'email.settings_changed'
  | 'email.suppression_cleared'
  | 'clinic.signed_up'
  | 'clinic.plan_changed'
  | 'client.erased'
  | 'clinic.closed'
  | 'clinic.reopened';

/**
 * Append-only audit trail. Pass clinicId = null for platform-level events
 * (e.g. a sign-in before a clinic is chosen). The DB refuses UPDATE/DELETE.
 */
export async function audit(
  db: Db,
  e: {
    clinicId: string | null;
    userId: string | null;
    action: AuditAction;
    entity?: string;
    entityId?: string;
    detail?: Record<string, unknown>;
    ip?: string | null;
    actorKind?: 'user' | 'support' | 'system';
  },
) {
  await db.query(
    `INSERT INTO audit_log (clinic_id, actor_user_id, actor_kind, action, entity, entity_id, detail, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.clinicId, e.userId, e.actorKind ?? 'user', e.action, e.entity ?? null, e.entityId ?? null, e.detail ?? {}, e.ip ?? null],
  );
}
