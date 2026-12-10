import { CHANNEL_LABELS, type TaskRow } from '@/lib/tasks';
import { dateTime } from '@/lib/format';

/**
 * The bell in the top bar: how many people are waiting on a reply from a
 * person, and a short list of them. It's a filter on the to-do list, not a
 * separate inbox. Plain <details>, so it works without JavaScript.
 */
export function NeedsReplyBell({ count, items, tz }: { count: number; items: TaskRow[]; tz: string }) {
  const label = count === 0 ? 'Nobody is waiting on a reply' : `${count} ${count === 1 ? 'person needs' : 'people need'} a reply`;
  return (
    <details className="bell">
      <summary aria-label={label} title={label}>
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        {count > 0 && <span className="bell-count">{count > 99 ? '99+' : count}</span>}
      </summary>
      <div className="bell-panel card">
        <strong>Needs a reply</strong>
        {items.length === 0 ? (
          <p className="small muted" style={{ margin: '6px 0 0' }}>All caught up. When the AI hands someone over, or a call is missed, they show up here.</p>
        ) : (
          <ul className="bell-list">
            {items.map((t) => (
              <li key={t.id}>
                <a href={t.client_id ? `/clients/${t.client_id}#texts` : '/todo?show=needs-reply'}>{t.title}</a>
                <div className="small muted">
                  {t.channel ? CHANNEL_LABELS[t.channel] : 'To-do'} · {dateTime(t.updated_at, tz)}
                </div>
              </li>
            ))}
          </ul>
        )}
        <a className="small" href="/todo?show=needs-reply">See all in To-do</a>
      </div>
    </details>
  );
}
