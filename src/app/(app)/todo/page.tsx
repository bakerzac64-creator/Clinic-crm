import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { CHANNEL_LABELS, loadOpenTasks } from '@/lib/tasks';
import { markTaskDoneAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function TodoPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const s = await requireClinicUser('clients.read');
  const onlyNeedsReply = (await searchParams).show === 'needs-reply';
  const tasks = await tenantDb(s, (db) => loadOpenTasks(db, { needsReplyOnly: onlyNeedsReply }));
  const canTick = s.permissions.has('tasks.write');
  const tz = s.clinic.timezone;
  return (
    <>
      <div className="page-head">
        <div>
          <h1 style={{ margin: 0 }}>To-do</h1>
          <p className="small muted" style={{ margin: 0 }}>
            People waiting on a person come first: the AI handed them over, or a call was missed. Replying by text on their page ticks it off.
          </p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <a className={onlyNeedsReply ? 'badge grey' : 'badge'} href="/todo">Everything</a>
          <a className={onlyNeedsReply ? 'badge' : 'badge grey'} href="/todo?show=needs-reply">Needs a reply</a>
        </div>
      </div>
      <div className="card">
        {tasks.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>{onlyNeedsReply ? 'Nobody is waiting on a reply.' : 'Nothing to do. Nice.'}</p>
        ) : (
          <ul className="todo-list">
            {tasks.map((t) => (
              <li key={t.id} className={t.kind === 'needs_reply' ? 'needs-reply' : ''}>
                <div>
                  {t.kind === 'needs_reply' && <span className="badge danger">Needs a reply</span>}{' '}
                  {t.client_id ? <a href={`/clients/${t.client_id}#texts`}>{t.title}</a> : t.title}
                  <div className="small muted">
                    {t.channel ? `${CHANNEL_LABELS[t.channel]} · ` : ''}
                    {t.kind === 'needs_reply' ? `waiting since ${dateTime(t.updated_at, tz)}` : t.due_at ? `due ${dateTime(t.due_at, tz)}` : 'no due date'}
                  </div>
                </div>
                {canTick && (
                  <form action={markTaskDoneAction}>
                    <input type="hidden" name="task_id" value={t.id} />
                    <button className="small secondary" type="submit">Done</button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
