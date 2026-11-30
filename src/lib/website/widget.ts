import 'server-only';
import { withAuthDb } from '../db';

export type WidgetSettings = { heading?: string; intro?: string; show_reviews?: boolean };
export type Widget = { widget_id: string; clinic_id: string; clinic_name: string; settings: WidgetSettings; booking_url: string | null };

/** Snippet key → widget and clinic name. Any clinic, no sign-in. */
export async function findWidget(key: string): Promise<Widget | null> {
  if (!/^[a-f0-9]{24}$/.test(key)) return null;
  return withAuthDb(null, (db) => db.one<Widget>('SELECT * FROM widget_by_key($1)', [key]));
}

export function embedSnippet(baseUrl: string, key: string): string {
  return `<script src="${baseUrl.replace(/\/$/, '')}/embed.js" data-key="${key}" async></script>`;
}
