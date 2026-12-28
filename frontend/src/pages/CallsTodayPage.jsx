import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Phone } from 'lucide-react';
import api from '../api/client';
import { Badge, DataTable, FirmBadge, Page, PriorityBadge, StatusBadge } from '../components/ui';
import { messageFrom, useApp } from '../context/AppContext';

function clock(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function CallsTodayPage() {
  const { toast, can, user } = useApp();
  const navigate = useNavigate();
  const canFilterStaff = can('staff.view') || ['TEAM_LEADER', 'ADMIN', 'SUPER_ADMIN', 'OWNER'].includes(user?.role);
  const [staffId, setStaffId] = useState('');
  const [people, setPeople] = useState([]);
  const [rows, setRows] = useState([]);
  const [meta, setMeta] = useState({ page: 1, pages: 1, total: 0, summary: null, date: '' });
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [leadRoles, setLeadRoles] = useState([]);
  const [leadFirms, setLeadFirms] = useState([]);
  const [selected, setSelected] = useState([]);
  const [working, setWorking] = useState('');
  const canDelete = can('leads.delete');
  const latestStaff = useRef(staffId);
  latestStaff.current = staffId;

  useEffect(() => {
    if (!canFilterStaff) return;
    api.get('/api/v1/users?limit=100').then((response) => {
      const list = (response.data.data || []).filter((row) => row.role === 'STAFF' || row.role === 'TEAM_LEADER');
      setPeople(list);
    }).catch(() => {});
  }, [canFilterStaff]);

  useEffect(() => {
    api.get('/api/v1/meta').then((response) => {
      setLeadRoles(response.data.data?.leadRoles || []);
      setLeadFirms(response.data.data?.leadFirms || []);
    }).catch(() => {});
  }, []);

  const load = () => {
    setLoading(true);
    const params = new URLSearchParams({ limit: '50', page: String(page) });
    if (staffId) params.set('staff', staffId);
    api.get(`/api/v1/calls/today-queue?${params}`)
      .then((response) => {
        setRows(response.data.data || []);
        setMeta(response.data.meta || { page: 1, pages: 1, total: 0, summary: null });
      })
      .catch((error) => toast(messageFrom(error), 'error'))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, [staffId, page]);
  useEffect(() => { setPage(1); setSelected([]); }, [staffId]);

  const toggleSelected = (id) => setSelected((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));

  const selectAll = async () => {
    setWorking('Selecting…');
    try {
      const response = await api.get(`/api/v1/calls/today-queue/ids${staffId ? `?staff=${staffId}` : ''}`);
      if (latestStaff.current === staffId) setSelected(response.data.data?.ids || []);
    } catch (error) {
      toast(messageFrom(error), 'error');
    } finally {
      setWorking('');
    }
  };

  const deleteSelected = async () => {
    if (!canDelete || !selected.length || working) return;
    const total = selected.length;
    if (!window.confirm(`Delete ${total} selected lead${total === 1 ? '' : 's'}? This includes selected leads on other pages. They are removed from the whole CRM, not only from Calls Today, and cannot be brought back.`)) return;
    let deleted = 0;
    let sent = 0;
    try {
      while (sent < total) {
        setWorking(total > 500 ? `Deleting ${sent} of ${total}…` : 'Deleting…');
        const leadIds = selected.slice(sent, sent + 500);
        const response = await api.post('/api/v1/leads/bulk/delete', { leadIds });
        deleted += response.data.data?.deleted || 0;
        sent += leadIds.length;
      }
      toast(deleted ? `Deleted ${deleted} lead${deleted === 1 ? '' : 's'}` : 'No leads were deleted');
    } catch (error) {
      toast(`${messageFrom(error)}${deleted ? ` ${deleted} were deleted. The rest are still selected.` : ''}`, 'error');
    } finally {
      setSelected(selected.slice(sent));
      setWorking('');
    }
    if (page === 1) load();
    else setPage(1);
  };

  const selectedName = staffId
    ? (people.find((person) => String(person.id || person._id) === String(staffId))?.name || 'Selected staff')
    : (canFilterStaff ? 'All under you' : 'You');
  const summary = meta.summary || {};
  const target = summary.dailyTarget || 120;
  const onList = summary.toCall ?? meta.total ?? 0;
  const roomForAuto = summary.roomForAuto ?? Math.max(0, target - Number(onList || 0));
  const roleLabel = (key) => leadRoles.find((item) => item.key === key)?.label || key || '—';

  const holdAssigned = Boolean(summary.holdAssigned);

  return (
    <Page
      title="Calls today"
      subtitle={holdAssigned
        ? `${selectedName} · Owner Hold assigned is ON · dial list paused · Asia/Kolkata${meta.date ? ` · ${meta.date}` : ''}`
        : `${selectedName} · ${target} calls · sheet leads first · Asia/Kolkata${meta.date ? ` · ${meta.date}` : ''}`}
      actions={<button className="btn secondary" type="button" onClick={load}>Refresh</button>}
    >
      {holdAssigned && (
        <div className="banner" style={{ marginBottom: 14 }}>
          Hold assigned leads is ON. Use Lead Management to set follow-up status, dates, and clean Excel data. Calls Today stays empty until Owner turns Hold OFF.
        </div>
      )}
      {canFilterStaff && (
        <div className="filters">
          <label className="field"><span>Staff</span>
            <select
              aria-label="Staff filter"
              value={staffId}
              disabled={Boolean(working)}
              onChange={(event) => setStaffId(event.target.value)}
            >
              <option value="">All staff under you</option>
              {people.map((person) => (
                <option key={person.id || person._id} value={person.id || person._id}>
                  {person.name} · {person.role === 'TEAM_LEADER' ? 'Team leader' : 'Staff'}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      <div className="grid stats" style={{ marginBottom: 14 }}>
        <article className="card"><strong>{onList || '—'}</strong><span className="muted">To call today</span></article>
        <article className="card"><strong>{summary.freshHold ?? '—'}</strong><span className="muted">Fresh / not contacted</span></article>
        <article className="card"><strong>{summary.rnpHold ?? summary.rnpDue ?? '—'}</strong><span className="muted">RNP hold</span></article>
        <article className="card"><strong>{summary.utcHold ?? '—'}</strong><span className="muted">UTC hold</span></article>
        <article className="card"><strong>{summary.sheetToday ?? '—'}</strong><span className="muted">Sheet today</span></article>
        <article className="card"><strong>{summary.highPriority ?? '—'}</strong><span className="muted">High priority</span></article>
        <article className="card"><strong>{roomForAuto}</strong><span className="muted">Open slots today</span></article>
      </div>

      <section className="lead-section" aria-label="Today call list">
        <h2>Today’s dial list{meta.total != null ? ` (${meta.total})` : ''}</h2>
        <p className="muted">
          Each person gets {target} leads for the day. Google Sheet leads that are still Fresh or Not contacted come first, then untouched leads from Lead Management.
          If 10 of those are called, those slots stay empty today. Lead Management does not fill them until the next day, or a later day when there is room.
          A new Google Sheet lead still enters this list the same day. Leads that were not called stay here today, and any still pending are picked again when a slot opens on another day.
        </p>
      </section>

      {canDelete && (
        <div className="reassign-bar">
          <button className="btn secondary" type="button" onClick={selectAll} disabled={Boolean(working) || loading || !meta.total}>Select all ({meta.total || 0})</button>
          {(working || selected.length > 0) && <span role="status">{working || `${selected.length} selected`}</span>}
          {selected.length > 0 && <button className="btn danger" type="button" disabled={Boolean(working)} onClick={deleteSelected}>Delete {selected.length}</button>}
          {selected.length > 0 && <button className="btn secondary" type="button" disabled={Boolean(working)} onClick={() => setSelected([])}>Clear</button>}
        </div>
      )}

      <DataTable
        className="lead-book"
        loading={loading}
        rows={rows}
        page={meta.page || 1}
        pages={meta.pages || 1}
        onPage={setPage}
        empty={holdAssigned ? 'Dial list paused while Hold assigned is ON' : 'No hold leads to call today'}
        onRow={(row) => navigate(`/leads/${row._id || row.id}`)}
        rowClass={(row) => {
          if (row.fromSheet || row.callQueueTier === 1) return 'lead-inbound';
          if (row.callQueueTier === 2) return 'lead-admin-manual';
          return '';
        }}
        columns={[
          ...(canDelete ? [{
            key: 'pick',
            label: 'Select',
            cellClass: 'lead-pick',
            render: (row) => (
              <input type="checkbox" aria-label={`Select ${row.name}`} checked={selected.includes(row._id)} disabled={Boolean(working)} onClick={(event) => event.stopPropagation()} onChange={() => toggleSelected(row._id)} />
            ),
          }] : []),
          { key: 'assignedAt', label: 'Assigned', render: (row) => clock(row.assignmentDate) },
          ...(canFilterStaff ? [{ key: 'staff', label: 'Staff', render: (row) => row.assignedTo?.name || '—' }] : []),
          { key: 'leadCode', label: 'Lead ID' },
          {
            key: 'name',
            label: 'Name',
            render: (row) => (
              <span className="lead-name-cell">
                <span>{row.name}</span>
                {(row.fromSheet || row.callQueueTier === 1) ? <Badge tone="danger">Inbound lead</Badge> : null}
                {row.callQueueTier === 2 && !row.fromSheet ? <Badge tone="warning">Manual assign</Badge> : null}
              </span>
            ),
          },
          { key: 'priority', label: 'Priority', render: (row) => <PriorityBadge priority={row.priority} /> },
          { key: 'status', label: 'Status', render: (row) => <StatusBadge status={row.status} /> },
          { key: 'leadRole', label: 'Client', render: (row) => roleLabel(row.leadRole) },
          { key: 'firm', label: 'Firm', render: (row) => <FirmBadge firm={row.firm} firms={leadFirms} /> },
          { key: 'phone', label: 'Phone', render: (row) => row.phoneDisplay || '—' },
          { key: 'call', label: 'Call', cellClass: 'lead-call', render: (row) => row.phoneNormalized ? (
            <a
              className="btn call-btn"
              href={`tel:+${row.phoneNormalized}`}
              aria-label={`Call ${row.name}`}
              onClick={(event) => event.stopPropagation()}
            >
              <Phone size={16} /> Call
            </a>
          ) : '—' },
        ]}
      />
    </Page>
  );
}
