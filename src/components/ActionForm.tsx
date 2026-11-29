'use client';

import { startTransition, useActionState } from 'react';
import { useFormStatus } from 'react-dom';

export type ActionResult = { error?: string; ok?: string; warning?: string; link?: { href: string; label: string } } | undefined;

function Submit({ label, pendingLabel, busy }: { label: string; pendingLabel?: string; busy: boolean }) {
  const { pending: formPending } = useFormStatus();
  const pending = busy || formPending;
  return (
    <button type="submit" disabled={pending}>
      {pending ? (pendingLabel ?? 'Working…') : label}
    </button>
  );
}

/** A form bound to a server action that returns { error | ok | warning }. */
export function ActionForm({
  action,
  submitLabel,
  pendingLabel,
  children,
  encType,
}: {
  action: (prev: ActionResult, form: FormData) => Promise<ActionResult>;
  submitLabel: string;
  pendingLabel?: string;
  children: React.ReactNode;
  encType?: 'multipart/form-data';
}) {
  const [state, formAction, isPending] = useActionState(action, undefined);
  return (
    <form
      encType={encType}
      // Submit manually so React doesn't reset the fields (keeps input after a warning or error).
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        startTransition(() => formAction(fd));
      }}
    >
      {state?.error && (
        <div className="notice error">
          {state.error} {state.link && <a href={state.link.href}>{state.link.label}</a>}
        </div>
      )}
      {state?.warning && <div className="notice warn">{state.warning}</div>}
      {state?.ok && <div className="notice ok" style={{ whiteSpace: 'pre-wrap' }}>{state.ok}</div>}
      {children}
      <Submit label={submitLabel} pendingLabel={pendingLabel} busy={isPending} />
    </form>
  );
}
