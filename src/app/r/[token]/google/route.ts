import { NextResponse } from 'next/server';
import { withTenant } from '@/lib/db';
import { findReviewLink } from '@/lib/reviews/requests';

export const dynamic = 'force-dynamic';

/** Notes that the Google button was used, then goes to the clinic's Google review page. */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const link = await findReviewLink(token);
  if (!link?.google_review_url) return NextResponse.redirect(new URL(`/r/${token}`, process.env.APP_BASE_URL ?? _req.url));
  await withTenant({ clinicId: link.clinic_id, userId: null }, (db) =>
    db.query(`UPDATE review_requests SET google_clicked_at = coalesce(google_clicked_at, now()) WHERE id = $1`, [link.request_id]),
  );
  return NextResponse.redirect(link.google_review_url);
}
