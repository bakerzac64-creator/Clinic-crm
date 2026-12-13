/**
 * Next.js calls onRequestError for every uncaught server error (pages, server
 * actions, API routes). It goes to reportError: a JSON log line, plus an email
 * alert when ERROR_ALERT_EMAIL is set. See src/lib/errors.ts.
 */
export async function onRequestError(
  err: unknown,
  request: { path: string; method: string },
  context: { routerKind: string; routePath: string; routeType: string },
) {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { reportError } = await import('./lib/errors');
  const digest = (err as { digest?: string } | null)?.digest;
  // routePath is the pattern (/clients/[id]), so ids and tokens in the real path stay out of reports.
  await reportError(err, { where: `${request.method} ${context.routePath} (${context.routeType})`, digest });
}
