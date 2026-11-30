'use client';

import { usePathname } from 'next/navigation';
import { useActionState, useState } from 'react';
import { sendFeedbackAction } from './feedback-action';

/** In-app feedback / bug report into the super-admin inbox. Never attach client details. */
export function FeedbackButton() {
  const [open, setOpen] = useState(false);
  const page = usePathname();
  const [state, action] = useActionState(sendFeedbackAction, undefined);
  if (!open) {
    return (
      <button className="link small" type="button" onClick={() => setOpen(true)} style={{ textAlign: 'left' }}>
        Send feedback
      </button>
    );
  }
  return (
    <form action={action} className="stack" style={{ gap: 6 }}>
      {state?.ok ? (
        <div className="notice ok">Thanks, sent.</div>
      ) : (
        <>
          {state?.error && <div className="notice error">{state.error}</div>}
          <input type="hidden" name="page" value={page} />
          <textarea name="message" placeholder="What’s working, what’s broken? Please don’t include client details." required style={{ minHeight: 70 }} />
          <div className="row">
            <button type="submit" className="small">Send</button>
            <button type="button" className="small secondary" onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </>
      )}
    </form>
  );
}
