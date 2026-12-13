'use client';

/** Last-resort error screen, used when the main layout itself fails. Must bring its own <html>. */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en-AU">
      <body style={{ fontFamily: '-apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif', maxWidth: 520, margin: '15vh auto', padding: '0 20px', color: '#1d2b2b' }}>
        <h1>Something went wrong</h1>
        <p>Sorry, the CRM hit a problem loading this page. Please try again in a moment.</p>
        {error.digest && <p>Reference: <code>{error.digest}</code></p>}
        <p>
          <button type="button" onClick={() => reset()}>Try again</button>{' '}
          <a href="/">Back to start</a>
        </p>
      </body>
    </html>
  );
}
