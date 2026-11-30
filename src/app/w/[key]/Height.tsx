'use client';

import { useEffect } from 'react';

/** Tells the page around the iframe how tall the widget is. */
export function ReportHeight() {
  useEffect(() => {
    if (window.parent === window) return;
    const send = () => window.parent.postMessage({ clinicCrmHeight: document.documentElement.scrollHeight }, '*');
    const ro = new ResizeObserver(send);
    ro.observe(document.body);
    send();
    return () => ro.disconnect();
  }, []);
  return null;
}
