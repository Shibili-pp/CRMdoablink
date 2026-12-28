import { useEffect, useState } from 'react';
import api from '../api/client';
import { DataTable, Page } from '../components/ui';
import { GapReview, WastedStatus, at, gapClass, span } from '../components/WastedTime';
import { messageFrom, useApp } from '../context/AppContext';

const TABS = [['pending', 'Waiting'], ['reasonable', 'Reasonable'], ['not_reasonable', 'Not reasonable'], ['', 'All']];

export default function RequestsPage() {
  const { toast } = useApp();
  const [status, setStatus] = useState('pending');
  const [staffId, setStaffId] = useState('');
  const [people, setPeople] = useState([]);
  const [page, setPage] = useState(1);
  const [state, setState] = useState({ rows: [], meta: {}, loading: true });

  const load = () => api.get(`/api/v1/wasted-time/requests?limit=25&page=${page}&status=${status}&staff=${staffId}`)
    .then((response) => setState({ rows: response.data.data || [], meta: response.data.meta || {}, loading: false }))
    .catch((error) => {
      setState({ rows: [], meta: {}, loading: false });
      toast(messageFrom(error), 'error');
    });

  useEffect(() => { load(); }, [status, staffId, page]);
  useEffect(() => {
    api.get('/api/v1/users?limit=100')
      .then((response) => setPeople((response.data.data || []).filter((row) => row.role === 'STAFF')))
      .catch(() => {});
  }, []);

  const reviewed = () => {
    if (status && state.rows.length === 1 && page > 1) setPage(page - 1);
    else load();
  };

  return (
    <Page title="Requests" subtitle="Reasons staff gave for wasted time. Only time you mark not reasonable shows in the EOD report.">
      <div className="toolbar">
        <div className="segment segment-scroll" role="group" aria-label="Request status">
          {TABS.map(([key, label]) => (
            <button key={key} className={`btn ${status === key ? '' : 'secondary'}`} type="button" aria-pressed={status === key} onClick={() => { setStatus(key); setPage(1); }}>{label}</button>
          ))}
        </div>
        <label className="field"><span>Staff</span>
          <select aria-label="Staff" value={staffId} onChange={(event) => { setStaffId(event.target.value); setPage(1); }}>
            <option value="">All staff</option>
            {people.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        </label>
      </div>
      <DataTable loading={state.loading} rows={state.rows} rowClass={gapClass} empty="No requests here" page={state.meta.page} pages={state.meta.pages} onPage={setPage} columns={[
        { key: 'staffName', label: 'Staff' },
        { key: 'from', label: 'Wasted time', render: (row) => `${at(row.from)} to ${at(row.to, false)}` },
        { key: 'seconds', label: 'Total', render: (row) => span(row.seconds) },
        { key: 'reason', label: 'Staff reason', render: (row) => row.reason || '—' },
        { key: 'adminNote', label: 'Admin reason', render: (row) => row.adminNote || '—' },
        { key: 'status', label: 'Status', render: (row) => <WastedStatus status={row.status} /> },
        { key: 'review', label: 'Review', render: (row) => <GapReview gap={row} onDone={reviewed} showReasons={false} /> },
      ]} />
    </Page>
  );
}
