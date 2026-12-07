'use client';

import { useRef, useState, useTransition, type ReactNode } from 'react';
import { boxTitle, isDefaultLayout, moveItem, nextSize, defaultLayout, SIZE_LABELS, type LayoutItem } from '@/lib/dashboard-layout';
import { DASHBOARD_BOXES } from '@/lib/dashboard-layout';
import type { LayoutSaveResult } from '@/app/(app)/dashboard/actions';

const CAN_RESIZE = new Set(DASHBOARD_BOXES.filter((b) => b.sizes.length > 1).map((b) => b.id));

/**
 * The dashboard's boxes, in the person's own layout, with an "Edit dashboard" mode:
 * drag a box (or use ↑ ↓) to move it, switch its width, hide or show it, then Save.
 * Dragging uses pointer events so it works with a mouse, a finger or a pen.
 */
export function DashboardBoard({
  initial,
  boxes,
  canEdit,
  save,
  reset,
  subtitle,
}: {
  initial: LayoutItem[];
  boxes: Record<string, ReactNode>;
  canEdit: boolean;
  save: (layout: LayoutItem[]) => Promise<LayoutSaveResult>;
  reset: () => Promise<LayoutSaveResult>;
  subtitle: string;
}) {
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState<LayoutItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [dragId, setDragId] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const editing = draft !== null;
  // Boxes this person can't see (e.g. revenue without permission) never show, even in edit mode.
  const available = (l: LayoutItem[]) => l.filter((x) => boxes[x.id] !== undefined && boxes[x.id] !== null);
  const layout = available(draft ?? saved);
  const shown = layout.filter((x) => !x.hidden);
  const hidden = layout.filter((x) => x.hidden);

  const update = (fn: (l: LayoutItem[]) => LayoutItem[]) => setDraft((d) => (d ? fn(d) : d));
  const indexOf = (id: string) => (draft ?? []).findIndex((x) => x.id === id);
  // Move among the shown boxes only: swap with the neighbouring shown box.
  const step = (id: string, dir: -1 | 1) => {
    const i = shown.findIndex((x) => x.id === id);
    const other = shown[i + dir];
    if (!other) return;
    update((l) => moveItem(l, indexOf(id), indexOf(other.id)));
  };
  const toggleHidden = (id: string) => update((l) => l.map((x) => (x.id === id ? { ...x, hidden: !x.hidden } : x)));
  const resize = (id: string) => update((l) => l.map((x) => (x.id === id ? { ...x, size: nextSize(id, x.size) } : x)));

  function startDrag(e: React.PointerEvent, id: string) {
    if ((e.target as HTMLElement).closest('button:not(.dash-handle)')) return;
    // Fingers drag by the handle only, so the page still scrolls when you swipe a box.
    if (e.pointerType !== 'mouse' && !(e.target as HTMLElement).closest('.dash-handle')) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDragId(id);
  }
  function onDrag(e: React.PointerEvent) {
    if (!dragId) return;
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-box]');
    const overId = el?.dataset.box;
    if (!overId || overId === dragId || !gridRef.current?.contains(el)) return;
    update((l) => moveItem(l, l.findIndex((x) => x.id === dragId), l.findIndex((x) => x.id === overId)));
  }
  function endDrag() {
    setDragId(null);
  }

  function run(fn: () => Promise<LayoutSaveResult>, done: string) {
    setError(null);
    startTransition(async () => {
      try {
        const r = await fn();
        if (!r.ok) return setError(r.error);
        setSaved(r.layout);
        setDraft(null);
        setNotice(done);
      } catch {
        setError('Couldn’t save just now. Please try again.');
      }
    });
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Dashboard</h1>
          <p className="muted small">{subtitle}</p>
        </div>
        {canEdit && !editing && (
          <button type="button" className="secondary small" onClick={() => { setDraft(saved); setNotice(null); }}>
            Edit dashboard
          </button>
        )}
      </div>

      {editing && (
        <div className="card dash-toolbar">
          <div>
            <strong>Editing your dashboard.</strong>{' '}
            <span className="small muted">Drag a box by ⠿ (or use ↑ ↓) to move it, change its width, or hide it. Only your own dashboard changes.</span>
          </div>
          <div className="dash-toolbar-buttons">
            <button type="button" disabled={pending} onClick={() => run(() => (isDefaultLayout(draft!) ? reset() : save(draft!)), 'Layout saved.')}>{pending ? 'Saving…' : 'Save layout'}</button>
            <button type="button" className="secondary" disabled={pending} onClick={() => { setDraft(null); setError(null); }}>Cancel</button>
            <button
              type="button"
              className="link"
              disabled={pending || (isDefaultLayout(draft!) && isDefaultLayout(saved))}
              onClick={() => setDraft(defaultLayout())}
            >
              Reset to default
            </button>
          </div>
          {error && <div className="notice error" style={{ marginTop: 8 }}>{error}</div>}
        </div>
      )}
      {!editing && notice && <p className="small muted" role="status">{notice}</p>}

      <div ref={gridRef} className={`dash-grid${editing ? ' editing' : ''}`} onPointerMove={onDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
        {shown.map((x, i) =>
          editing ? (
            <div
              key={x.id}
              data-box={x.id}
              className={`dash-box size-${x.size} card dash-tile${dragId === x.id ? ' dragging' : ''}`}
              onPointerDown={(e) => startDrag(e, x.id)}
            >
              <div className="dash-tile-head">
                <button type="button" className="dash-handle" aria-label={`Drag ${boxTitle(x.id)}`} title="Drag to move">⠿</button>
                <strong>{boxTitle(x.id)}</strong>
              </div>
              <div className="dash-tile-actions">
                <button type="button" className="secondary small" aria-label={`Move ${boxTitle(x.id)} up`} disabled={i === 0} onClick={() => step(x.id, -1)}>↑</button>
                <button type="button" className="secondary small" aria-label={`Move ${boxTitle(x.id)} down`} disabled={i === shown.length - 1} onClick={() => step(x.id, 1)}>↓</button>
                {CAN_RESIZE.has(x.id) && (
                  <button type="button" className="secondary small" title="Change width" onClick={() => resize(x.id)}>Width: {SIZE_LABELS[x.size]}</button>
                )}
                <button type="button" className="secondary small" onClick={() => toggleHidden(x.id)}>Hide</button>
              </div>
            </div>
          ) : (
            <div key={x.id} className={`dash-box size-${x.size}`}>{boxes[x.id]}</div>
          ),
        )}
        {!editing && shown.length === 0 && (
          <div className="card dash-box size-full"><p className="muted small" style={{ margin: 0 }}>Every box is hidden. Use “Edit dashboard” to show some again.</p></div>
        )}
      </div>

      {editing && hidden.length > 0 && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>Hidden boxes</h3>
          <div className="dash-hidden">
            {hidden.map((x) => (
              <button key={x.id} type="button" className="secondary small" onClick={() => toggleHidden(x.id)}>+ Show {boxTitle(x.id)}</button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
