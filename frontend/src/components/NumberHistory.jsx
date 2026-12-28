import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api/client';
import { Badge, DataTable, Modal, SkeletonRows, StatusBadge, duration } from './ui';
import AddLeadFromCall from './AddLeadFromCall';
import CallAudio from './CallAudio';
import { at } from './WastedTime';
import { messageFrom, useApp } from '../context/AppContext';

const RESULTS = {
  outgoing: ['Outgoing', 'Not answered'],
  incoming: ['Incoming', 'Not attended'],
  missed: ['Incoming', 'Not attended'],
};

const PERIODS = [['', 'All dates'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['last7', 'Last 7 days'], ['last30', 'Last 30 days']];
const ALL_DATES = { preset: '', startDate: '', endDate: '' };

// Every call with one phone number, opened from any call with that number.
export default function NumberHistory({ callId, onClose, onAdded }) {
  const { toast, can } = useApp();
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [dates, setDates] = useState(ALL_DATES);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [version, setVersion] = useState(0);

  const choose = (next) => { setDates({ ...ALL_DATES, ...next }); setPage(1); };

  useEffect(() => {
    let active = true;
    setLoading(true);
    const params = new URLSearchParams({ limit: '20', page: String(page) });
    Object.entries(dates).forEach(([key, value]) => { if (value) params.set(key, value); });
    api.get(`/api/v1/calls/${callId}/number-history?${params}`).then((response) => {
      if (active) setResult({ ...response.data.data, meta: response.data.meta });
    }).catch((error) => {
      if (!active) return;
      toast(messageFrom(error), 'error');
      onClose();
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [callId, page, dates, version]);

  if (!result) return <Modal title="Call history" onClose={onClose}><SkeletonRows /></Modal>;
  if (adding) {
    return (
      <AddLeadFromCall
        call={{ id: callId, phoneDisplay: result.phoneDisplay, contactName: result.contactName }}
        onClose={() => setAdding(false)}
        onAdded={() => { setAdding(false); setVersion((value) => value + 1); onAdded?.(); }}
      />
    );
  }
  const { summary, leads } = result;
  const picked = Boolean(dates.startDate || dates.endDate);

  return (
    <Modal title={result.phoneDisplay} onClose={onClose}>
      {result.contactName && <p className="muted">Saved in phone as {result.contactName}</p>}
      <div className="number-leads">
        {leads.map((lead) => (
          <div key={lead.id} className="list-row">
            <span>
              <strong>{lead.name}</strong> {lead.leadCode} <StatusBadge status={lead.status} label={lead.statusLabel} />
              <span className="muted"> {lead.assignedTo ? `Assigned to ${lead.assignedTo}` : 'Not assigned'}</span>
            </span>
            {can('leads.view') && <button className="btn" type="button" onClick={() => navigate(`/leads/${lead.id}`)}>Open in Lead Management</button>}
          </div>
        ))}
        {!leads.length && <p className="muted">{result.hiddenLead ? 'This number belongs to a lead you do not have access to.' : 'This number is not a lead in the CRM.'}</p>}
        {result.canAddLead && can('leads.create') && <div className="actions"><button className="btn" type="button" onClick={() => setAdding(true)}>Add to Lead Management</button></div>}
      </div>
      <div className="toolbar" role="group" aria-label="History dates">
        <div className="segment segment-scroll">
          {PERIODS.map(([key, label]) => (
            <button key={label} className={`btn ${!picked && dates.preset === key ? '' : 'secondary'}`} type="button" aria-pressed={!picked && dates.preset === key} onClick={() => choose({ preset: key })}>{label}</button>
          ))}
        </div>
        <div className="field-row">
          <label className="field"><span>From</span>
            <input type="date" aria-label="History from date" value={dates.startDate} max={dates.endDate || undefined} onChange={(event) => choose({ startDate: event.target.value, endDate: dates.endDate })} />
          </label>
          <label className="field"><span>To</span>
            <input type="date" aria-label="History to date" value={dates.endDate} min={dates.startDate || undefined} onChange={(event) => choose({ startDate: dates.startDate, endDate: event.target.value })} />
          </label>
        </div>
      </div>
      <div className="grid stats" aria-busy={loading}>
        {[
          ['Total calls', summary.total],
          ['Outgoing', summary.outgoing],
          ['Incoming', summary.incoming],
          ['Not attended', summary.notAttended],
          ['Not answered', summary.notAnswered],
          ['Talk time', duration(summary.talkSeconds)],
        ].map(([label, value]) => (
          <article key={label} className="card">
            <div className="stat-label">{label}</div>
            <div className="stat-value compact">{value}</div>
          </article>
        ))}
      </div>
      <p className="muted">Not attended: they called and nobody picked up. Not answered: staff called and they did not pick up.</p>
      <DataTable rows={result.rows} loading={loading} empty={picked || dates.preset ? 'No calls with this number on these dates' : 'No calls with this number'} page={result.meta.page} pages={result.meta.pages} onPage={setPage} columns={[
        { key: 'startedAt', label: 'Date and time', render: (row) => at(row.startedAt) },
        { key: 'callType', label: 'Direction', render: (row) => RESULTS[row.callType][0] },
        { key: 'attended', label: 'Result', render: (row) => <Badge tone={row.attended ? 'success' : 'danger'}>{row.attended ? 'Answered' : RESULTS[row.callType][1]}</Badge> },
        { key: 'durationSeconds', label: 'Duration', render: (row) => (row.attended ? <CallLength seconds={row.durationSeconds} /> : '—') },
        { key: 'audio', label: 'Recording', render: (row) => (row.audioId ? <CallAudio id={row.audioId} label={`recording of ${at(row.startedAt)}`} /> : (row.attended ? <span className="muted">No recording</span> : '—')) },
        { key: 'staff', label: 'Staff', render: (row) => row.staffName },
        { key: 'notes', label: 'Note', render: (row) => row.notes || '—' },
      ]} />
    </Modal>
  );
}

function CallLength({ seconds }) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes ? `${minutes} min ` : ''}${seconds % 60} sec`;
}
