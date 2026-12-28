import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import api, { downloadFile } from '../api/client';
import { Badge, DataTable, Field, Page, duration } from '../components/ui';
import { WastedTimePanel, at, gapClass, gapColumns, withGaps } from '../components/WastedTime';
import AddLeadFromCall from '../components/AddLeadFromCall';
import CallAudio from '../components/CallAudio';
import NumberHistory from '../components/NumberHistory';
import { messageFrom, useApp } from '../context/AppContext';

const SECTIONS = [
  ['overview', 'Overview'],
  ['history', 'Call History'],
  ['wasted', 'Wasted Time'],
  ['recordings', 'Call Recordings'],
  ['employees', 'Employee Performance'],
  ['targets', 'Calling Targets'],
  ['integrations', 'Integration Settings'],
  ['contacts', 'Contacts'],
  ['devices', 'Devices'],
];

const PRESETS = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['last7', 'Last 7 days'],
  ['last30', 'Last 30 days'],
  ['month', 'This month'],
];

const STATUSES = [
  ['connected', 'Connected'],
  ['missed', 'Missed'],
  ['rejected', 'Rejected'],
  ['busy', 'Busy'],
  ['failed', 'Failed'],
  ['no_answer', 'No answer'],
  ['not_connected', 'Not connected'],
];

const DIRECTIONS = { incoming: 'Incoming', outgoing: 'Outgoing', missed: 'Missed' };

const CALL_TARGETS = new Set(['daily_calls', 'daily_connected_calls', 'call_duration']);

function clock(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const CALL_DETAIL_ROLES = new Set(['OWNER', 'SUPER_ADMIN', 'ADMIN', 'TEAM_LEADER', 'STAFF']);

function rangeQuery(preset, from, to) {
  const params = new URLSearchParams();
  if (preset === 'range') {
    if (from) params.set('startDate', from);
    if (to) params.set('endDate', to);
  } else if (preset !== 'today') params.set('preset', preset);
  return params;
}

export default function CallsPage() {
  const { toast, can, user } = useApp();
  const navigate = useNavigate();
  const [section, setSection] = useState('overview');
  const [preset, setPreset] = useState('today');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [analytics, setAnalytics] = useState(null);
  const [calls, setCalls] = useState([]);
  const [callMeta, setCallMeta] = useState({ page: 1, pages: 1 });
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [staffId, setStaffId] = useState('');
  const [people, setPeople] = useState([]);
  const [sort, setSort] = useState('total');
  const [employeeQuery, setEmployeeQuery] = useState('');
  const [person, setPerson] = useState(null);
  const [recordings, setRecordings] = useState([]);
  const [contacts, setContacts] = useState([]);
  const [devices, setDevices] = useState([]);
  const [targets, setTargets] = useState([]);
  const [integrations, setIntegrations] = useState(null);
  const [note, setNote] = useState({});
  const [manual, setManual] = useState({ phone: '', contactName: '', callType: 'outgoing', status: 'connected', durationMinutes: 1, startedAt: new Date().toISOString().slice(0, 16), notes: '' });
  const [detailOpen, setDetailOpen] = useState(user?.role === 'STAFF');
  const [detailCalls, setDetailCalls] = useState([]);
  const [detailMeta, setDetailMeta] = useState({ page: 1, pages: 1 });
  const [detailPage, setDetailPage] = useState(1);
  const [show, setShow] = useState('calls');
  const [reviews, setReviews] = useState(0);
  const [historyOf, setHistoryOf] = useState('');
  const [addFor, setAddFor] = useState(null);
  const reviewed = () => setReviews((value) => value + 1);
  const canOpenCalls = CALL_DETAIL_ROLES.has(user?.role);

  const params = () => {
    const next = rangeQuery(preset, from, to);
    if (staffId && section !== 'employees') next.set('staff', staffId);
    if (query && section === 'history') next.set('q', query);
    return next;
  };

  useEffect(() => {
    if (!can('staff.view')) return;
    api.get('/api/v1/users?limit=100').then((response) => {
      setPeople((response.data.data || []).filter((row) => row.role === 'STAFF' || row.role === 'TEAM_LEADER'));
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const queryString = params().toString();
    if (section === 'overview' || section === 'employees') {
      api.get(`/api/v1/calls/analytics?${queryString}`).then((response) => setAnalytics(response.data.data)).catch((error) => toast(messageFrom(error), 'error'));
    }
    if (section === 'history') {
      api.get(`/api/v1/calls?limit=25&page=${page}&${queryString}`).then((response) => {
        setCalls(response.data.data || []);
        setCallMeta(response.data.meta || { page: 1, pages: 1 });
      }).catch((error) => toast(messageFrom(error), 'error'));
    }
  }, [section, preset, from, to, staffId, page, query, employeeQuery, reviews]);

  useEffect(() => {
    if (!detailOpen || section !== 'overview' || !canOpenCalls) return undefined;
    const queryString = params().toString();
    api.get(`/api/v1/calls?limit=25&page=${detailPage}&${queryString}`).then((response) => {
      setDetailCalls(response.data.data || []);
      setDetailMeta(response.data.meta || { page: 1, pages: 1 });
    }).catch((error) => toast(messageFrom(error), 'error'));
    return undefined;
  }, [detailOpen, section, preset, from, to, staffId, detailPage, canOpenCalls, reviews]);

  useEffect(() => {
    if (section === 'recordings') {
      api.get(`/api/v1/call-recordings?limit=100`).then((response) => setRecordings(response.data.data || [])).catch(() => setRecordings([]));
    }
    if (section === 'contacts') api.get('/api/v1/contacts?limit=30').then((response) => setContacts(response.data.data || [])).catch(() => {});
    if (section === 'devices') api.get('/api/v1/android/devices').then((response) => setDevices(response.data.data || [])).catch(() => {});
    if (section === 'targets') api.get('/api/v1/targets?limit=100').then((response) => setTargets((response.data.data || []).filter((row) => CALL_TARGETS.has(row.type)))).catch(() => {});
    if (section === 'integrations') api.get('/api/v1/calling/integrations').then((response) => setIntegrations(response.data.data)).catch((error) => toast(messageFrom(error), 'error'));
  }, [section]);

  const openEmployee = (id) => {
    setSection('person');
    const queryString = rangeQuery(preset, from, to).toString();
    api.get(`/api/v1/calls/staff/${id}?${queryString}`).then((response) => setPerson(response.data.data)).catch((error) => toast(messageFrom(error), 'error'));
  };

  const saveManual = async (event) => {
    event.preventDefault();
    try {
      await api.post('/api/v1/calls/manual', {
        phone: manual.phone,
        contactName: manual.contactName,
        callType: manual.callType,
        status: manual.status,
        notes: manual.notes,
        startedAt: new Date(manual.startedAt).toISOString(),
        durationSeconds: Math.round(Number(manual.durationMinutes) * 60),
      });
      toast('Manual call saved. It is not an Android call log.');
      setPage(1);
    } catch (error) { toast(messageFrom(error), 'error'); }
  };

  const saveNote = async (id) => {
    try {
      await api.post(`/api/v1/calls/${id}/notes`, { text: note[id] || '' });
      toast('Call note saved');
      setCalls((rows) => rows.map((row) => (String(row._id) === String(id) ? { ...row, notes: note[id] } : row)));
    } catch (error) { toast(messageFrom(error), 'error'); }
  };

  const createLead = async (id) => {
    try {
      const response = await api.post(`/api/v1/contacts/${id}/create-lead`);
      toast(`Lead ${response.data.data.leadCode} created from this contact only`);
    } catch (error) { toast(messageFrom(error), 'error'); }
  };

  const summary = analytics?.summary;
  const rangeText = rangeQuery(preset, from, to).toString();
  const wastedPanel = <WastedTimePanel query={rangeText} staffId={staffId} onStaff={can('staff.view') ? setStaffId : undefined} onReviewed={reviewed} />;
  const numberCell = (row) => (canOpenCalls && row.phoneDisplay ? (
    <button className="link-button" type="button" title="Show every call with this number" onClick={() => setHistoryOf(row._id)}>{row.phoneDisplay}</button>
  ) : row.phoneDisplay);
  // Says where the number already is, or offers to add it to Lead Management.
  const noLeadCell = (row) => {
    if (row.otherLead) return row.otherLead.owner ? `Lead of ${row.otherLead.owner}` : 'Lead in the bucket';
    if (!row.canAddLead || !can('leads.create')) return 'Not a lead';
    return <button className="btn" type="button" onClick={() => setAddFor({ id: row._id, phoneDisplay: row.phoneDisplay, contactName: row.contactName?.trim() })}>Add to Lead Management</button>;
  };
  const showFilter = (
    <label className="field"><span>Show</span>
      <select aria-label="Show calls or wasted time" value={show} onChange={(event) => setShow(event.target.value)}>
        <option value="calls">Calls and wasted time</option>
        <option value="wasted">Only wasted time</option>
      </select>
    </label>
  );
  const employees = [...(analytics?.staff || [])]
    .filter((row) => !employeeQuery || row.name.toLowerCase().includes(employeeQuery.trim().toLowerCase()))
    .sort((a, b) => (b[sort] || 0) - (a[sort] || 0));

  return (
    <Page title="Calling analytics" subtitle="Counts come from stored call records. Android, manual and demo rows stay labeled separately." actions={
      <>
        {(section === 'overview' || section === 'employees') && <button className="btn secondary" type="button" onClick={() => downloadFile(`/api/v1/calls/employees/export?${params().toString()}`, 'calling-employees.xlsx').then(() => toast('Excel downloaded')).catch((error) => toast(messageFrom(error), 'error'))}>Excel</button>}
      </>
    }>
      {historyOf && <NumberHistory callId={historyOf} onClose={() => setHistoryOf('')} onAdded={reviewed} />}
      {addFor && <AddLeadFromCall call={addFor} onClose={() => setAddFor(null)} onAdded={() => { setAddFor(null); reviewed(); }} />}
      <div className="toolbar" role="tablist" aria-label="Calling sections">
        <div className="segment segment-scroll">
          {SECTIONS.map(([key, label]) => (
            <button key={key} className={`btn ${section === key ? '' : 'secondary'}`} type="button" aria-pressed={section === key} onClick={() => setSection(key)}>{label}</button>
          ))}
        </div>
      </div>
      {['overview', 'history', 'wasted', 'employees', 'person'].includes(section) && (
        <div className="toolbar" role="group" aria-label="Call dates">
          <div className="segment segment-scroll">
            {PRESETS.map(([key, label]) => (
              <button key={key} className={`btn ${preset === key ? '' : 'secondary'}`} type="button" onClick={() => { setFrom(''); setTo(''); setPreset(key); setPage(1); }}>{label}</button>
            ))}
          </div>
          <div className="field-row">
            <label className="field"><span>From</span>
              <input type="date" aria-label="From date" value={preset === 'range' ? from : (analytics?.period?.from || from)} onChange={(event) => { setFrom(event.target.value); setTo(preset === 'range' ? to : (analytics?.period?.to || event.target.value)); setPreset('range'); setPage(1); }} />
            </label>
            <label className="field"><span>To</span>
              <input type="date" aria-label="To date" value={preset === 'range' ? to : (analytics?.period?.to || to)} onChange={(event) => { setFrom(preset === 'range' ? from : (analytics?.period?.from || event.target.value)); setTo(event.target.value); setPreset('range'); setPage(1); }} />
            </label>
          </div>
          {can('staff.view') && section !== 'person' && (
            <label className="field"><span>Employee</span>
              <select aria-label="Employee" value={staffId} onChange={(event) => { setStaffId(event.target.value); setPage(1); }}>
                <option value="">All employees</option>
                {people.map((personRow) => <option key={personRow.id} value={personRow.id}>{personRow.name}</option>)}
              </select>
            </label>
          )}
        </div>
      )}

      {section === 'overview' && summary && (
        <>
          <div className="banner">
            {summary.total
              ? `${analytics.note} Active employees: ${analytics.activeEmployees || 0}. Connection rate: ${summary.connectionRate || 0}%.`
              : 'No calls are stored for this date. Installing this website does not give access to the phone call log, so your SIM history is not fetched. Open a lead, tap Call, and save the result after the call. That saved result is what appears here.'}
          </div>
          <div className="grid stats">
            {[
              ['Total calls', summary.total, 'Every stored call in this period'],
              ['Outgoing', summary.outgoing, 'Calls placed by the team'],
              ['Incoming', summary.incoming, 'Calls received'],
              ['Connected', summary.connected, 'Calls that were answered'],
              ['Missed', summary.missed, 'Missed calls'],
              ['Rejected', summary.rejected, 'Calls the other side rejected'],
              ['Talk time', duration(summary.totalDuration), 'Sum of stored durations'],
              ['Average call', duration(summary.averageDuration), 'Average of connected calls'],
              ['Unique numbers', summary.uniqueNumbers, 'Distinct phone numbers'],
              ['Active employees', analytics.activeEmployees || 0, 'Employees with at least one call'],
              ['Connection rate', `${summary.connectionRate || 0}%`, 'Connected calls divided by total calls'],
            ].map(([label, value, hint]) => {
              const open = label === 'Total calls' && canOpenCalls;
              return (
                <article
                  key={label}
                  className={`card ${open ? 'stat-button' : ''}`}
                  title={open ? 'Open each call in this period' : hint}
                  role={open ? 'button' : undefined}
                  tabIndex={open ? 0 : undefined}
                  onClick={open ? () => { setDetailOpen(true); setDetailPage(1); } : undefined}
                  onKeyDown={open ? (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setDetailOpen(true); setDetailPage(1); } } : undefined}
                >
                  <div className="stat-label">{label}</div>
                  <div className={`stat-value ${typeof value === 'string' ? 'compact' : ''}`}>{value}</div>
                </article>
              );
            })}
          </div>
          {detailOpen && canOpenCalls && (
            <article className="card panel-card">
              <div className="modal-head">
                <h3 className="panel-title">Calls in this period</h3>
                <button className="btn secondary" type="button" onClick={() => setDetailOpen(false)}>Close</button>
              </div>
              <div className="filters">{showFilter}</div>
              {show === 'wasted' ? wastedPanel : <DataTable rows={withGaps(detailCalls)} rowClass={(row) => gapClass(row.gap)} empty="No calls in this period" page={detailMeta.page} pages={detailMeta.pages} onPage={setDetailPage} columns={gapColumns([
                { key: 'startedAt', label: 'Started', render: (row) => clock(row.startedAt) },
                { key: 'endedAt', label: 'Ended', render: (row) => at(row.endedAt, false) },
                { key: 'contactName', label: 'Contact name', render: (row) => row.contactName?.trim() || 'Not saved in phone' },
                { key: 'phoneDisplay', label: 'Contact number', render: numberCell },
                { key: 'callType', label: 'Direction', render: (row) => DIRECTIONS[row.callType] },
                { key: 'durationSeconds', label: 'Duration', render: (row) => duration(row.durationSeconds) },
                { key: 'audio', label: 'Recording', render: (row) => (row.audioId ? <CallAudio id={row.audioId} label={`recording of ${row.phoneDisplay}`} /> : '—') },
                { key: 'employee', label: 'Staff', render: (row) => row.staff?.name || '—' },
                { key: 'assignedLead', label: user?.role === 'STAFF' ? 'My lead' : 'Lead assigned to this staff', render: (row) => row.assignedLead ? (
                  <span className="actions">
                    <span>{row.assignedLead.leadCode} {row.assignedLead.name}</span>
                    <button className="btn secondary" type="button" onClick={() => navigate(`/leads/${row.assignedLead.id}`)}>View</button>
                  </span>
                ) : noLeadCell(row) },
              ], 'assignedLead', reviewed)} />}
            </article>
          )}
          <div className="grid two" style={{ marginTop: 14 }}>
            <article className="card">
              <h3>Calls by hour</h3>
              <div className="chart-box"><ResponsiveContainer><BarChart data={analytics.hourly || []}><XAxis dataKey="hour" /><YAxis allowDecimals={false} /><Tooltip /><Bar dataKey="count" fill="#002546" radius={6} /></BarChart></ResponsiveContainer></div>
            </article>
            <article className="card">
              <h3>Daily calls</h3>
              <div className="chart-box"><ResponsiveContainer><BarChart data={analytics.daily || []}><XAxis dataKey="date" /><YAxis allowDecimals={false} /><Tooltip /><Bar dataKey="count" fill="#FE893C" radius={6} /></BarChart></ResponsiveContainer></div>
            </article>
          </div>
        </>
      )}

      {section === 'history' && (
        <>
          <div className="filters">
            <label className="field"><span>Search</span>
              <input aria-label="Search calls" placeholder="Name or phone" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} />
            </label>
            {showFilter}
          </div>
          {can('calls.manual') && (
            <form className="form-grid card" onSubmit={saveManual}>
              <Field label="Phone"><input value={manual.phone} onChange={(event) => setManual({ ...manual, phone: event.target.value })} required /></Field>
              <Field label="Contact name"><input value={manual.contactName} onChange={(event) => setManual({ ...manual, contactName: event.target.value })} /></Field>
              <Field label="Direction"><select aria-label="Direction" value={manual.callType} onChange={(event) => setManual({ ...manual, callType: event.target.value })}><option value="outgoing">Outgoing</option><option value="incoming">Incoming</option><option value="missed">Missed</option></select></Field>
              <Field label="Status"><select aria-label="Call status" value={manual.status} onChange={(event) => setManual({ ...manual, status: event.target.value })}>{STATUSES.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
              <Field label="Minutes"><input type="number" min="0" aria-label="Duration in minutes" value={manual.durationMinutes} onChange={(event) => setManual({ ...manual, durationMinutes: event.target.value })} /></Field>
              <Field label="When"><input type="datetime-local" aria-label="Call time" value={manual.startedAt} onChange={(event) => setManual({ ...manual, startedAt: event.target.value })} /></Field>
              <Field label="Note" full><input value={manual.notes} onChange={(event) => setManual({ ...manual, notes: event.target.value })} /></Field>
              <div className="full"><button className="btn" type="submit">Save manual call</button></div>
            </form>
          )}
          {show === 'wasted' ? wastedPanel : <DataTable rows={withGaps(calls)} rowClass={(row) => gapClass(row.gap)} empty="No calls in your view" page={callMeta.page} pages={callMeta.pages} onPage={setPage} columns={gapColumns([
            { key: 'startedAt', label: 'Started', render: (row) => clock(row.startedAt) },
            { key: 'endedAt', label: 'Ended', render: (row) => at(row.endedAt, false) },
            { key: 'contactName', label: 'Contact', render: (row) => row.contactName || row.lead?.name || '—' },
            { key: 'phoneDisplay', label: 'Phone', render: numberCell },
            { key: 'employee', label: 'Employee', render: (row) => row.staff?.name || '—' },
            { key: 'lead', label: 'Lead', render: (row) => {
              const lead = row.assignedLead || (user?.role !== 'STAFF' && row.lead);
              return lead ? <button className="btn ghost" type="button" onClick={() => navigate(`/leads/${lead.id || lead._id}`)}>{lead.leadCode}</button> : noLeadCell(row);
            } },
            { key: 'callType', label: 'Direction', render: (row) => DIRECTIONS[row.callType] },
            { key: 'status', label: 'Status', render: (row) => <Badge>{row.status}</Badge> },
            { key: 'durationSeconds', label: 'Duration', render: (row) => duration(row.durationSeconds) },
            { key: 'audio', label: 'Recording', render: (row) => (row.audioId ? <CallAudio id={row.audioId} label={`recording of ${row.phoneDisplay}`} /> : '—') },
            { key: 'source', label: 'Source', render: (row) => <Badge tone={row.dataSource === 'android_sync' ? 'success' : 'warning'}>{row.dataSource}</Badge> },
            { key: 'note', label: 'Note', render: (row) => can('calls.manual') ? (
              <span className="actions">
                <input aria-label={`Note for ${row.phoneDisplay}`} value={note[row._id] ?? row.notes ?? ''} onChange={(event) => setNote({ ...note, [row._id]: event.target.value })} onClick={(event) => event.stopPropagation()} />
                <button className="btn secondary" type="button" onClick={(event) => { event.stopPropagation(); saveNote(row._id); }}>Save</button>
              </span>
            ) : (row.notes || '—') },
          ], 'note', reviewed)} />}
        </>
      )}

      {section === 'wasted' && wastedPanel}

      {section === 'recordings' && (
        <div>
          <p className="muted">These are recordings made by the staff phones. They are deleted after 50 days.</p>
          <DataTable rows={recordings} empty="No recordings in your view" columns={[
            { key: 'when', label: 'Call time', render: (row) => clock(row.callLog?.startedAt || row.createdAt) },
            { key: 'contactName', label: 'Contact', render: (row) => row.callLog?.contactName || row.lead?.name || '—' },
            { key: 'phoneDisplay', label: 'Phone', render: (row) => row.phoneDisplay || '—' },
            { key: 'staff', label: 'Staff', render: (row) => row.staff?.name || '—' },
            { key: 'duration', label: 'Duration', render: (row) => (row.durationSeconds ? duration(row.durationSeconds) : '—') },
            { key: 'audio', label: 'Recording', render: (row) => <CallAudio id={row._id} label={`recording of ${row.phoneDisplay || 'this call'}`} /> },
          ]} />
        </div>
      )}

      {section === 'employees' && (
        <>
          <div className="filters">
            <label className="field"><span>Search</span>
              <input aria-label="Search employees" value={employeeQuery} onChange={(event) => setEmployeeQuery(event.target.value)} />
            </label>
            <label className="field"><span>Sort</span>
              <select aria-label="Sort employees" value={sort} onChange={(event) => setSort(event.target.value)}>
                <option value="total">Total calls</option>
                <option value="connected">Connected</option>
                <option value="duration">Talk time</option>
                <option value="uniqueNumbers">Unique numbers</option>
              </select>
            </label>
          </div>
          <DataTable rows={employees.map((row) => ({ ...row, id: row.staffId }))} empty="No calls for employees in this period" onRow={(row) => openEmployee(row.staffId)} columns={[
            { key: 'name', label: 'Employee' },
            { key: 'total', label: 'Total' },
            { key: 'outgoing', label: 'Outgoing' },
            { key: 'incoming', label: 'Incoming' },
            { key: 'connected', label: 'Connected' },
            { key: 'missed', label: 'Missed' },
            { key: 'duration', label: 'Talk time', render: (row) => duration(row.duration) },
            { key: 'averageDuration', label: 'Average', render: (row) => duration(row.averageDuration) },
            { key: 'uniqueNumbers', label: 'Unique numbers' },
            { key: 'lastCall', label: 'Last call', render: (row) => clock(row.lastCall) },
          ]} />
        </>
      )}

      {section === 'person' && person && (
        <>
          <h2>{person.employee.name}</h2>
          <p className="muted">{person.period.label}. Follow-ups completed: {person.summary.followupsCompleted}.</p>
          <div className="grid stats">
            {[
              ['Total calls', person.summary.total],
              ['Connected', person.summary.connected],
              ['Missed', person.summary.missed],
              ['Talk time', duration(person.summary.totalDuration)],
              ['Average', duration(person.summary.averageDuration)],
            ].map(([label, value]) => <article key={label} className="card"><div className="stat-label">{label}</div><div className="stat-value compact">{value}</div></article>)}
          </div>
          <div className="grid two" style={{ marginTop: 14 }}>
            <article className="card">
              <h3>Daily activity</h3>
              <div className="chart-box"><ResponsiveContainer><BarChart data={person.daily}><XAxis dataKey="date" /><YAxis allowDecimals={false} /><Tooltip /><Bar dataKey="count" fill="#002546" radius={6} /></BarChart></ResponsiveContainer></div>
            </article>
            <article className="card">
              <h3>Weekly activity</h3>
              <div className="chart-box"><ResponsiveContainer><BarChart data={person.weekly}><XAxis dataKey="week" /><YAxis allowDecimals={false} /><Tooltip /><Bar dataKey="count" fill="#FE893C" radius={6} /></BarChart></ResponsiveContainer></div>
            </article>
          </div>
          <article className="card" style={{ marginTop: 14 }}>
            <h3>Most contacted leads</h3>
            {person.leads.map((lead) => <p key={lead.leadId}><button className="btn ghost" type="button" onClick={() => navigate(`/leads/${lead.leadId}`)}>{lead.leadCode} {lead.name}</button> · {lead.calls} calls · {duration(lead.duration)}</p>)}
            {!person.leads.length && <p className="muted">No matched leads in this period.</p>}
          </article>
        </>
      )}

      {section === 'targets' && (
        <div>
          <p className="muted">Call targets are the daily call, connected-call and talk-time targets already configured in Targets. They are not hardcoded.</p>
          {targets.map((target) => (
            <article key={target._id} className="card" style={{ marginBottom: 8 }}>
              <strong>{target.name}</strong>
              <p>{target.label} · {target.staff?.name || target.team?.name || target.branch?.name || 'Company'}</p>
              <p>{target.progress?.actual ?? 0} of {target.progress?.goal ?? target.value} · {target.progress?.percentage ?? 0}%</p>
            </article>
          ))}
          {!targets.length && <p>No calling targets are configured yet. Add a daily call, connected call, or talk-time target from Targets.</p>}
        </div>
      )}

      {section === 'integrations' && integrations && (
        <div className="grid two">
          {Object.entries(integrations).map(([key, item]) => (
            <article key={key} className="card">
              <h3>{key}</h3>
              <Badge tone={item.ready ? 'success' : 'warning'}>{item.ready ? 'Ready' : 'Not connected'}</Badge>
              <p>{item.detail}</p>
            </article>
          ))}
        </div>
      )}

      {section === 'contacts' && <DataTable rows={contacts} empty="No contacts have been synced" columns={[
        { key: 'name', label: 'Name' },
        { key: 'phone', label: 'Phone' },
        { key: 'matchStatus', label: 'Match' },
        { key: 'action', label: '', render: (row) => row.matchStatus !== 'matched' && can('leads.create') ? <button className="btn secondary" type="button" onClick={() => createLead(row._id)}>Create lead</button> : (row.lead?.leadCode || '') },
      ]} />}

      {section === 'devices' && (
        <div className="card">
          <p className="muted">Devices are registered by the Android app. The browser does not read a phone’s call log, and it does not record both sides of a cellular call.</p>
          {devices.map((device) => (
            <p key={device._id}><strong>{device.deviceName}</strong> · {device.status} · call log {device.permissionSnapshot?.callLog || 'unknown'} · contacts {device.contactsSyncEnabled ? 'on' : 'off'}</p>
          ))}
          {!devices.length && <p>No devices registered for your view.</p>}
        </div>
      )}
    </Page>
  );
}
