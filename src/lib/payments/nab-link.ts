/**
 * NAB automated reporting: NAB Connect puts the clinic's daily EFTPOS
 * transaction file (EB165) on NAB's SFTP server, and Tendwise collects it
 * each morning. Nothing for the clinic to upload.
 *
 * Tendwise-wide settings (one SSH key for all clinics, given to NAB at setup):
 *   NAB_SFTP_PRIVATE_KEY   OpenSSH/PEM private key (or base64 of it)
 *   NAB_SFTP_PUBLIC_KEY    the matching public key, shown to clinics to pass to NAB
 *   OUTBOUND_IPS           Tendwise's fixed outbound IP address(es), for NAB's allow-list
 * Per clinic (from NAB's onboarding confirmation): host, port, username, folder.
 */
import SftpClient from 'ssh2-sftp-client';
import { decrypt, encrypt } from '../crypto';
import type { Db } from '../db';
import { parsePaymentsCsv } from './csv';
import { looksLikeNabFile, parseNabFile } from './nab-file';
import { recordPayments, type RecordStats } from './record';

export interface NabSftpSettings {
  host: string;
  port: number;
  username: string;
  folder: string;
}

/** The little an SFTP client must do for us (swapped for a fake in tests). */
export interface SftpLike {
  connect(o: { host: string; port: number; username: string; privateKey: string | Buffer; readyTimeout?: number }): Promise<unknown>;
  list(dir: string): Promise<{ name: string; type: string; size: number; modifyTime: number }[]>;
  get(path: string): Promise<string | NodeJS.WritableStream | Buffer>;
  end(): Promise<unknown>;
}

export function nabPrivateKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const k = env.NAB_SFTP_PRIVATE_KEY?.trim();
  if (!k) return null;
  return k.includes('PRIVATE KEY') ? k.replace(/\\n/g, '\n') : Buffer.from(k, 'base64').toString('utf8');
}

export async function loadNabLink(db: Db) {
  const r = await db.one<{ credentials_enc: string | null; status: string; last_sync_at: Date | null; last_error: string | null }>(
    `SELECT credentials_enc, status, last_sync_at, last_error FROM integrations WHERE type = 'nab_file'`,
  );
  if (!r) return null;
  return {
    status: r.status, lastSyncAt: r.last_sync_at, lastError: r.last_error,
    settings: r.credentials_enc ? (JSON.parse(decrypt(r.credentials_enc)) as NabSftpSettings) : null,
  };
}

export async function saveNabLink(db: Db, clinicId: string, s: NabSftpSettings | null): Promise<void> {
  if (!s) {
    await db.query(`UPDATE integrations SET status = 'not_connected', credentials_enc = NULL, updated_at = now() WHERE type = 'nab_file'`);
    return;
  }
  await db.query(
    `INSERT INTO integrations (clinic_id, type, credentials_enc, status, last_error) VALUES ($1, 'nab_file', $2, 'connected', NULL)
     ON CONFLICT (clinic_id, type) DO UPDATE SET credentials_enc = EXCLUDED.credentials_enc, status = 'connected', last_error = NULL, updated_at = now()`,
    [clinicId, encrypt(JSON.stringify(s))],
  );
}

const MAX_FILES = 14;

/** Collects files not seen before, reads them, and records the payments. */
export async function syncNabFile(
  db: Db, clinicId: string,
  deps: { client?: () => SftpLike; privateKey?: string | null; tz?: string } = {},
): Promise<RecordStats | null> {
  const row = await db.one<{ credentials_enc: string | null; sync_cursor: string | null }>(
    `SELECT credentials_enc, sync_cursor FROM integrations WHERE type = 'nab_file' AND status = 'connected'`,
  );
  if (!row?.credentials_enc) return null;
  const key = deps.privateKey !== undefined ? deps.privateKey : nabPrivateKey();
  const fail = async (msg: string) => {
    await db.query(`UPDATE integrations SET last_error = $1, last_sync_at = now() WHERE type = 'nab_file'`, [msg.slice(0, 300)]);
    return null;
  };
  if (!key) return fail('Tendwise’s NAB key isn’t set up yet.');
  const s = JSON.parse(decrypt(row.credentials_enc)) as NabSftpSettings;
  const tz = deps.tz ?? (await db.one<{ timezone: string }>('SELECT timezone FROM clinics WHERE id = $1', [clinicId]))?.timezone ?? 'Australia/Brisbane';
  const seen: string[] = row.sync_cursor ? JSON.parse(row.sync_cursor) : [];
  const sftp = deps.client ? deps.client() : (new SftpClient() as unknown as SftpLike);
  const total: RecordStats = { rows: 0, created: 0, duplicates: 0, matched: 0, unmatched: 0, refunds: 0 };
  try {
    await sftp.connect({ host: s.host, port: s.port, username: s.username, privateKey: key, readyTimeout: 20000 });
    const dir = s.folder || '/';
    const files = (await sftp.list(dir))
      .filter((f) => f.type === '-' && !seen.includes(f.name) && f.size < 20 * 1024 * 1024)
      .sort((a, b) => a.modifyTime - b.modifyTime)
      .slice(0, MAX_FILES);
    for (const f of files) {
      const body = await sftp.get(`${dir.replace(/\/$/, '')}/${f.name}`);
      const text = Buffer.isBuffer(body) ? body.toString('latin1') : String(body);
      const events = looksLikeNabFile(text) ? parseNabFile(text, tz).rows : parsePaymentsCsv(text, tz).rows;
      const r = await recordPayments(db, clinicId, events, { provider: 'nab', via: 'file' });
      for (const k of Object.keys(total) as (keyof RecordStats)[]) total[k] += r[k];
      seen.push(f.name);
    }
    await db.query(
      `UPDATE integrations SET sync_cursor = $1, last_sync_at = now(), last_error = NULL WHERE type = 'nab_file'`,
      [JSON.stringify(seen.slice(-120))],
    );
    return total;
  } catch (e) {
    await db.query(`UPDATE integrations SET sync_cursor = $1 WHERE type = 'nab_file'`, [JSON.stringify(seen.slice(-120))]);
    return fail(`Couldn’t collect NAB’s file: ${e instanceof Error ? e.message : 'unknown error'}`);
  } finally {
    await sftp.end().catch(() => undefined);
  }
}
