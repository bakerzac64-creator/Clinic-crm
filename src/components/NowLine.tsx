'use client';

import { useEffect, useState } from 'react';

function minuteNow(tz: string): number {
  const p = new Intl.DateTimeFormat('en-AU', { timeZone: tz, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date());
  const get = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

/** The red "now" line on today's column. Moves every minute without a reload. */
export function NowLine({ tz, fromHour, toHour, hourPx, initial }: { tz: string; fromHour: number; toHour: number; hourPx: number; initial: number }) {
  const [min, setMin] = useState(initial);
  useEffect(() => {
    const t = setInterval(() => setMin(minuteNow(tz)), 60_000);
    return () => clearInterval(t);
  }, [tz]);
  if (min < fromHour * 60 || min > toHour * 60) return null;
  return <div className="cg-now" style={{ top: ((min - fromHour * 60) / 60) * hourPx }} aria-hidden="true" />;
}
