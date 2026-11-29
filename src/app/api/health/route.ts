import { NextResponse } from 'next/server';
import { pool } from '@/lib/db';

/** Load balancer health check. Touches the DB but returns no data. */
export async function GET() {
  try {
    await pool().query('SELECT 1');
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
