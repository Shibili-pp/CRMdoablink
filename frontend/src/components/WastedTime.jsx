import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../api/client';
import { messageFrom, useApp } from '../context/AppContext';
import { Badge, DataTable, Field, Modal } from './ui';

export const WASTED_STATUS = {
  none: ['No reason given', 'warning'],
  pending: ['Waiting for review', 'warning'],
  reasonable: ['Reasonable', 'success'],
  not_reasonable: ['Not reasonable', 'priority-high'],
};

export function span(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours) return `${hours} hr ${minutes} min`;
  if (minutes) return total % 60 ? `${minutes} min ${total % 60} sec` : `${minutes} min`;
  return `${total} sec`;
}

export function at(value, withDate = true) {
  if (!value) return '—';
  return new Date(value).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit',
    ...(withDate ? { day: '2-digit', month: 'short', year: 'numeric' } : {}),
  });
}

export function WastedStatus({ status }) {
  const [label, tone] = WASTED_STATUS[status] || WASTED_STATUS.none;
  return <Badge tone={tone}>{label}</Badge>;
}

// The reasons already given, plus the admin decision buttons.
export function GapReview({ gap, onDone, showReasons = true }) {
  const { can, toast } = useApp();
  const [choice, setChoice] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const label = choice && WASTED_STATUS[choice][0];

  const open = (status) => {
    setNote(gap.adminNote || '');
    setChoice(status);
  };

  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      const response = await api.post(`/api/v1/wasted-time/${gap.id}/review`, { status: choice, note: note.trim() });
      toast(response.data.message);
      setChoice('');
      await onDone?.();
    } catch (error) {
      toast(messageFrom(error), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="gap-review">
      {showReasons && gap.reason && <span>Staff: {gap.reason}</span>}
      {showReasons && gap.adminNote && <span>Admin: {gap.adminNote}</span>}
      {can('staff.manage') && !gap.open && (
        <span className="actions">
          {gap.status !== 'reasonable' && <button className="btn" type="button" onClick={() => open('reasonable')}>Reasonable</button>}
          {gap.status !== 'not_reasonable' && <button className="btn secondary" type="button" onClick={() => open('not_reasonable')}>Not reasonable</button>}
        </span>
      )}
      {choice && createPortal(
        <Modal title={`Mark as ${label.toLowerCase()}`} onClose={() => setChoice('')}>
          <form onSubmit={save}>
            <p className="muted">{gap.staffName}, {at(gap.from)} to {at(gap.to, false)}, {span(gap.seconds)}</p>
            <Field label="Reason (optional). The employee can see it.">
              <input aria-label="Admin reason" value={note} maxLength={500} autoFocus onChange={(event) => setNote(event.target.value)} />
            </Field>
            <div className="btn-row" style={{ marginTop: 12 }}>
              <button className="btn secondary" type="button" onClick={() => setChoice('')}>Cancel</button>
              <button className="btn" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
            </div>
          </form>
        </Modal>,
        document.body
      )}
    </div>
  );
}

export function gapClass(gap) {
  if (!gap) return '';
  return gap.status === 'reasonable' ? 'gap-row gap-ok' : 'gap-row';
}

// Adds a highlighted row for each wasted time, placed by when it began. Lists are newest first.
export function withGaps(calls) {
  const time = (row) => new Date(row.gap ? row.gap.from : row.startedAt).getTime();
  return calls
    .flatMap((call) => (call.wasted ? [{ id: `gap-${call._id}`, gap: call.wasted, staff: call.staff }, call] : [call]))
    .sort((left, right) => time(right) - time(left));
}

const GAP_CELLS = {
  startedAt: (gap) => at(gap.from),
  endedAt: (gap) => at(gap.to, false),
  contactName: (gap) => <strong className="gap-text">{gap.status === 'reasonable' ? 'Reasonable time' : 'Wasted time'}{gap.open ? ' (still counting)' : ''}</strong>,
  durationSeconds: (gap) => <strong className="gap-text">{span(gap.seconds)}</strong>,
  employee: (gap) => gap.staffName,
  callType: (gap) => <WastedStatus status={gap.status} />,
};

// `actionKey` is the column that holds the review buttons on a wasted-time row.
export function gapColumns(columns, actionKey, onDone) {
  return columns.map((column) => ({
    ...column,
    render: (row) => {
      if (row.gap && column.key === actionKey) return <GapReview gap={row.gap} onDone={onDone} />;
      if (row.gap) return GAP_CELLS[column.key]?.(row.gap) ?? '';
      return column.render ? column.render(row) : row[column.key];
    },
  }));
}

export function WastedTimePanel({ query, staffId, onStaff, onReviewed }) {
  const { toast } = useApp();
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [version, setVersion] = useState(0);

  useEffect(() => { setPage(1); }, [query, staffId, status]);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(query);
    params.set('page', page);
    params.set('limit', 25);
    if (staffId) params.set('staff', staffId);
    if (status) params.set('status', status);
    api.get(`/api/v1/wasted-time?${params.toString()}`)
      .then((response) => { if (active) setResult({ ...response.data.data, meta: response.data.meta }); })
      .catch((error) => toast(messageFrom(error), 'error'));
    return () => { active = false; };
  }, [query, staffId, status, page, version]);

  const reviewed = () => {
    setVersion((value) => value + 1);
    onReviewed?.();
  };

  if (!result) return <p className="muted">Loading…</p>;
  return (
    <>
      <div className="banner">
        {result.period.label}: {span(result.totals.seconds)} wasted, {result.totals.count} times.
        {' '}Time counts as wasted when a call ends and no call is made or answered for more than {result.minutes} min during working hours.
      </div>
      <DataTable rows={result.staff.map((row) => ({ ...row, id: row.staffId }))} empty="No wasted time in this period" onRow={onStaff ? (row) => onStaff(row.staffId) : undefined} columns={[
        { key: 'name', label: 'Staff' },
        { key: 'count', label: 'Times wasted' },
        { key: 'seconds', label: 'Wasted time', render: (row) => span(row.seconds) },
        { key: 'reasonableSeconds', label: 'Accepted as reasonable', render: (row) => span(row.reasonableSeconds) },
      ]} />
      <div className="filters" style={{ marginTop: 14 }}>
        <label className="field"><span>Review status</span>
          <select aria-label="Review status" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All</option>
            {Object.entries(WASTED_STATUS).map(([key, [label]]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
      </div>
      <DataTable rows={result.rows} rowClass={(row) => gapClass(row)} empty="No wasted time matches this filter" page={result.meta?.page} pages={result.meta?.pages} onPage={setPage} columns={[
        { key: 'from', label: 'From', render: (row) => at(row.from) },
        { key: 'to', label: 'To', render: (row) => (row.open ? `${at(row.to, false)} (still counting)` : at(row.to, false)) },
        { key: 'seconds', label: 'Wasted', render: (row) => span(row.seconds) },
        { key: 'staffName', label: 'Staff' },
        { key: 'status', label: 'Status', render: (row) => <WastedStatus status={row.status} /> },
        { key: 'reason', label: 'Reason and review', render: (row) => (row.reason || row.adminNote || !row.open ? <GapReview gap={row} onDone={reviewed} /> : '—') },
      ]} />
    </>
  );
}
