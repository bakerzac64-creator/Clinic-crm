'use client';

/** Shown when a screen hits an unexpected error. The error itself is logged and reported on the server. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="auth">
      <div className="card">
        <h1>Something went wrong</h1>
        <p className="muted">
          Sorry, that didn’t work. Nothing you entered has been lost from earlier screens. Try again, and if it keeps happening,
          send us the reference below.
        </p>
        {error.digest && <p className="muted">Reference: <code>{error.digest}</code></p>}
        <p>
          <button type="button" onClick={() => reset()}>Try again</button>{' '}
          <a href="/">Back to start</a>
        </p>
      </div>
    </div>
  );
}
