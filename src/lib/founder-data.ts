import 'server-only';
import type { Db } from './db';
import type { FounderClinic } from './founder';

export interface FounderTask { id: string; clinic_id: string | null; clinic_name: string | null; title: string; due_on: string | null; done_at: Date | null; created_at: Date }
export interface FounderNote { id: string; kind: string; body: string; created_at: Date; author: string | null }

/** Runs as crm_platform (withPlatform). */
export const loadFounderClinics = (db: Db) => db.query<FounderClinic>('SELECT * FROM platform_founder_clinics()');

export function loadFounderTasks(db: Db, opts: { clinicId?: string; includeDone?: boolean } = {}) {
  return db.query<FounderTask>(
    `SELECT t.id, t.clinic_id, NULL::text AS clinic_name, t.title, to_char(t.due_on, 'YYYY-MM-DD') AS due_on, t.done_at, t.created_at
     FROM founder_tasks t
     WHERE ($1::uuid IS NULL OR t.clinic_id = $1) AND ($2 OR t.done_at IS NULL)
     ORDER BY t.done_at NULLS FIRST, t.due_on NULLS LAST, t.created_at`,
    [opts.clinicId ?? null, !!opts.includeDone],
  );
}

export function loadFounderNotes(db: Db, clinicId: string) {
  return db.query<FounderNote>(
    `SELECT id, kind, body, created_at, NULL::text AS author FROM founder_notes WHERE clinic_id = $1 ORDER BY created_at DESC LIMIT 100`,
    [clinicId],
  );
}
