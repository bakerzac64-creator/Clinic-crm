'use client';

import { useState } from 'react';
import { ActionForm } from '@/components/ActionForm';
import { detectColumns, FIELD_LABELS, FIELD_ORDER, findHeaderRow, missingRequired, splitCsvLine, type ColumnMap } from '@/lib/payments/columns';
import { PROVIDER_INFO, PROVIDERS, type PaymentProvider } from '@/lib/payments/providers';
import { importPaymentsAction } from './actions';

/**
 * Upload a transaction export. Reads the header row in the browser and shows
 * which column it will use for what, so staff can fix a wrong guess before importing.
 */
export function PaymentUpload({ defaultProvider }: { defaultProvider: PaymentProvider }) {
  const [provider, setProvider] = useState<PaymentProvider>(defaultProvider);
  const [headers, setHeaders] = useState<string[] | null>(null);
  const [map, setMap] = useState<ColumnMap>({});

  async function onFile(f: File | undefined) {
    if (!f) { setHeaders(null); return; }
    const sample = (await f.slice(0, 64 * 1024).text()).replace(/^\uFEFF/, '');
    // NAB's daily file (fixed-width, H then D lines) has no columns to check.
    if (/^H/.test(sample) && /\nD\d{8}/.test(sample)) { setHeaders(null); setProvider('nab'); return; }
    const head = sample.split(/\r?\n/).slice(0, 30).map(splitCsvLine);
    const i = findHeaderRow(head);
    const h = i >= 0 ? head[i] : [];
    setHeaders(h);
    setMap(detectColumns(h));
  }

  const missing = headers ? missingRequired(map) : [];
  return (
    <ActionForm action={importPaymentsAction} submitLabel="Import payments" pendingLabel="Importing…" encType="multipart/form-data">
      <div className="field">
        <label>Who supplies the card machine?</label>
        <select name="provider" value={provider} onChange={(e) => setProvider(e.target.value as PaymentProvider)}>
          {PROVIDERS.map((p) => <option key={p} value={p}>{PROVIDER_INFO[p].label}</option>)}
        </select>
      </div>
      <p className="small muted">{PROVIDER_INFO[provider].exportHelp}</p>
      <div className="field"><input type="file" name="file" accept=".csv,.txt,.dat,text/csv,text/plain" required onChange={(e) => onFile(e.target.files?.[0])} /></div>
      {headers && (
        <details open={missing.length > 0} style={{ marginBottom: 10 }}>
          <summary className="small">Check the columns{missing.length ? ` (couldn’t find: ${missing.join(', ')})` : ''}</summary>
          <input type="hidden" name="mapping" value="on" />
          <table className="small">
            <tbody>
              {FIELD_ORDER.map((f) => (
                <tr key={f}>
                  <td>{FIELD_LABELS[f]}{(f === 'amount' || f === 'date') && ' *'}</td>
                  <td>
                    <select
                      name={`col_${f}`}
                      value={map[f] === undefined ? '' : String(map[f])}
                      onChange={(e) => setMap((m) => {
                        const next = { ...m };
                        if (e.target.value === '') delete next[f];
                        else next[f] = Number(e.target.value);
                        return next;
                      })}
                    >
                      <option value="">—</option>
                      {headers.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="small muted">* Needed. A “Date” column that also holds the time is fine. Card numbers are cut to their last 4 digits.</p>
        </details>
      )}
    </ActionForm>
  );
}
