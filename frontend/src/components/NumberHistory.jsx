import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api/client';
import { Badge, DataTable, Modal, SkeletonRows, StatusBadge, duration } from './ui';
import { at } from './WastedTime';
import { messageFrom, useApp } from '../context/AppContext';

const RESULTS = {
  outgoing: ['Outgoing', 'Not answered'],
  incoming: ['Incoming', 'Not attended'],
  missed: ['Incoming', 'Not attended'],
};

// Every call with one phone number, opened from any call with that number.
export default function NumberHistory({ callId, onClose }) {
  const { toast, can } = useApp();
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);

  useEffect(() => {
    let active = true;
    api.get(`/api/v1/calls/${callId}/number-history?limit=20&page=${page}`).then((response) => {
      if (active) setResult({ ...response.data.data, meta: response.data.meta });
    }).catch((error) => {
      if (!active) return;
      toast(messageFrom(error), 'error');
      onClose();
    });
    return () => { active = false; };
  }, [callId, page]);

  if (!result) return <Modal title="Call history" onClose={onClose}><SkeletonRows /></Modal>;
  const { summary, leads } = result;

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
      </div>
      <div className="grid stats">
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
      <DataTable rows={result.rows} empty="No calls with this number" page={result.meta.page} pages={result.meta.pages} onPage={setPage} columns={[
        { key: 'startedAt', label: 'Date and time', render: (row) => at(row.startedAt) },
        { key: 'callType', label: 'Direction', render: (row) => RESULTS[row.callType][0] },
        { key: 'attended', label: 'Result', render: (row) => <Badge tone={row.attended ? 'success' : 'danger'}>{row.attended ? 'Answered' : RESULTS[row.callType][1]}</Badge> },
        { key: 'durationSeconds', label: 'Duration', render: (row) => (row.attended ? <CallLength seconds={row.durationSeconds} /> : '—') },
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
