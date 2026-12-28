import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { BadgePercent, Clock3, IndianRupee, Phone, PhoneCall, Sparkles, Target, Timer, UserRound, Users, Wallet } from 'lucide-react';
import api from '../api/client';
import { DataTable, FirmBadge, StatusBadge, formatValue, Page, SkeletonRows } from '../components/ui';
import { messageFrom, useApp } from '../context/AppContext';

const STAT_ICONS = {
  leads: Users,
  fresh: Sparkles,
  assigned: Users,
  connectedLeads: PhoneCall,
  positive: Target,
  staff: UserRound,
  working: UserRound,
  calls: Phone,
  connected: PhoneCall,
  talk: Timer,
  overdue: Clock3,
  unique: Phone,
  expected: IndianRupee,
  weighted: IndianRupee,
  pipeline: IndianRupee,
  confirmed: Wallet,
  collected: Wallet,
  pending: Wallet,
  conversion: BadgePercent,
};

const titles = {
  OWNER: 'Owner overview',
  SUPER_ADMIN: 'Operations overview',
  ADMIN: 'Branch performance',
  TEAM_LEADER: 'Team performance',
  STAFF: 'My day',
};

const PRESETS = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['week', 'This week'],
  ['month', 'This month'],
];

export default function DashboardPage() {
  const { toast } = useApp();
  const navigate = useNavigate();
  const [preset, setPreset] = useState('today');
  const [day, setDay] = useState('');
  const [data, setData] = useState(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetRole, setSheetRole] = useState('');
  const [sheetFirm, setSheetFirm] = useState('');
  const [sheetPage, setSheetPage] = useState(1);
  const [sheetRows, setSheetRows] = useState([]);
  const [sheetMeta, setSheetMeta] = useState({ page: 1, pages: 1, total: 0, label: 'Today' });
  const [sheetLoading, setSheetLoading] = useState(false);
  const [leadRoles, setLeadRoles] = useState([]);
  const [leadFirms, setLeadFirms] = useState([]);
  const [statuses, setStatuses] = useState([]);
  const [workingOpen, setWorkingOpen] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams();
    if (preset === 'date' && day) params.set('date', day);
    else if (preset !== 'today') params.set('preset', preset);
    setData(null);
    api.get(`/api/v1/dashboards/me?${params}`).then((response) => setData(response.data.data)).catch((error) => toast(messageFrom(error), 'error'));
  }, [preset, day]);

  useEffect(() => {
    if (!sheetOpen) return undefined;
    api.get('/api/v1/meta').then((response) => {
      setLeadRoles(response.data.data.leadRoles || []);
      setLeadFirms(response.data.data.leadFirms || []);
      setStatuses(response.data.data.statuses || []);
    }).catch(() => {});
    return undefined;
  }, [sheetOpen]);

  useEffect(() => {
    if (!sheetOpen) return undefined;
    const params = new URLSearchParams();
    if (preset === 'date' && day) params.set('date', day);
    else if (preset !== 'today') params.set('preset', preset);
    if (sheetRole) params.set('leadRole', sheetRole);
    if (sheetFirm) params.set('firm', sheetFirm);
    params.set('page', String(sheetPage));
    params.set('limit', '50');
    setSheetLoading(true);
    api.get(`/api/v1/dashboards/sheet-leads?${params}`)
      .then((response) => {
        setSheetRows(response.data.data || []);
        setSheetMeta(response.data.meta || { page: 1, pages: 1, total: 0 });
      })
      .catch((error) => toast(messageFrom(error), 'error'))
      .finally(() => setSheetLoading(false));
    return undefined;
  }, [sheetOpen, preset, day, sheetRole, sheetFirm, sheetPage]);
  if (!data) return <SkeletonRows />;
  const android = data.calls?.bySource?.android_sync?.calls || 0;
  const periodLabel = data.period?.label || 'Today';
  return (
    <Page
      title={titles[data.role] || 'Dashboard'}
      subtitle={`Showing ${periodLabel.toLowerCase()} from the database. ${android ? `${android} calls in this period are device-verified.` : 'No Android-synced calls in this period. Demo and manual calls are labeled separately.'}`}
    >
      <div className="toolbar" role="group" aria-label="Dashboard date">
        <div className="segment segment-scroll">
          {PRESETS.map(([key, label]) => (
            <button key={key} className={`btn ${preset === key ? '' : 'secondary'}`} type="button" onClick={() => { setDay(''); setPreset(key); }}>{label}</button>
          ))}
        </div>
        <label className="field toolbar-date">
          <span>Day</span>
          <input
            type="date"
            aria-label="Choose a day"
            value={preset === 'date' ? day : (preset === 'today' ? (data.period?.date || '') : '')}
            onChange={(event) => { setDay(event.target.value); setPreset(event.target.value ? 'date' : 'today'); }}
          />
        </label>
      </div>
      <div className="grid stats">
        {data.cards.map((card) => {
          const Icon = STAT_ICONS[card.key] || Target;
          const body = (
            <>
              <div className="stat-top">
                <div className="stat-label">{card.label}</div>
                <span className="stat-icon" aria-hidden="true"><Icon size={16} /></span>
              </div>
              <div className="stat-value">{formatValue(card)}</div>
              {card.hint && <div className="muted">{card.hint}</div>}
            </>
          );
          if (!card.openSheet && !card.openWorking) {
            return <article key={card.key} className="card stat-card">{body}</article>;
          }
          return (
            <button
              key={card.key}
              className="card stat-card stat-button"
              type="button"
              aria-expanded={card.openWorking ? workingOpen : sheetOpen}
              onClick={() => {
                if (card.openWorking) {
                  setWorkingOpen(true);
                  window.setTimeout(() => document.getElementById('working-today')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
                  return;
                }
                setSheetPage(1);
                setSheetOpen(true);
                window.setTimeout(() => document.getElementById('sheet-leads')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
              }}
            >
              {body}
            </button>
          );
        })}
      </div>
      {workingOpen && (
        <article className="card panel-card" id="working-today">
          <h3 className="panel-title">Working today · {data.workingToday?.dateKey || 'today'}</h3>
          <p className="muted panel-note">Staff and team leaders who chose Yes on “Are you working today?” when they opened the CRM. {data.workingToday?.count || 0} working.</p>
          <div className="list-rows">
            {(data.workingToday?.staff || []).map((person) => (
              <div key={person.id} className="list-row">
                <span>{person.name}{person.employeeId ? ` · ${person.employeeId}` : ''}</span>
                <strong>{person.role === 'TEAM_LEADER' ? 'Team leader' : 'Staff'} · {person.saidYes ? 'Said yes' : 'Marked present'}{person.at ? ` · ${new Date(person.at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}` : ''}</strong>
              </div>
            ))}
          </div>
          {!data.workingToday?.staff?.length && <p className="muted">Nobody has said yes yet today.</p>}
          <button className="btn secondary" type="button" onClick={() => setWorkingOpen(false)}>Close</button>
        </article>
      )}
      {sheetOpen && (
        <article className="card panel-card" id="sheet-leads">
          <h3 className="panel-title">Leads created {String(sheetMeta.label || periodLabel).toLowerCase()} · Google Sheet</h3>
          <p className="muted panel-note">These are the leads that arrived from the Google Sheet in this period. Leads added by hand, Excel, or any other source are not in this list. {sheetMeta.total || 0} leads.</p>
          <div className="filters lead-filters">
            <label className="field"><span>Client</span>
              <select aria-label="Sheet client" value={sheetRole} onChange={(event) => { setSheetPage(1); setSheetRole(event.target.value); }}>
                <option value="">All clients</option>
                {leadRoles.map((role) => <option key={role.key} value={role.key}>{role.label}</option>)}
              </select>
            </label>
            <label className="field"><span>Firm</span>
              <select aria-label="Sheet firm" value={sheetFirm} onChange={(event) => { setSheetPage(1); setSheetFirm(event.target.value); }}>
                <option value="">All firms</option>
                {leadFirms.map((firm) => <option key={firm.key} value={firm.key}>{firm.label}</option>)}
              </select>
            </label>
            <button className="btn secondary" type="button" onClick={() => setSheetOpen(false)}>Close</button>
          </div>
          <DataTable
            columns={[
              { key: 'name', label: 'Name', render: (row) => row.name },
              { key: 'phone', label: 'Phone', render: (row) => row.phone || '—' },
              { key: 'client', label: 'Client', render: (row) => leadRoles.find((role) => role.key === row.leadRole)?.label || row.leadRole || '—' },
              { key: 'firm', label: 'Firm', render: (row) => <FirmBadge firm={row.firm} firms={leadFirms} /> },
              { key: 'status', label: 'Status', render: (row) => <StatusBadge status={row.status} label={statuses.find((item) => item.key === row.status)?.label} /> },
              { key: 'assigned', label: 'Assigned', render: (row) => row.assignedName || 'Not assigned' },
            ]}
            rows={sheetRows}
            loading={sheetLoading}
            empty="No Google Sheet leads in this period"
            page={sheetMeta.page}
            pages={sheetMeta.pages}
            onPage={setSheetPage}
            onRow={(row) => navigate(`/leads/${row._id}`)}
          />
        </article>
      )}
      <div className="grid two stack-gap">
        <article className="card panel-card">
          <h3 className="panel-title">Leads by status</h3>
          <div className="chart-box">
            <ResponsiveContainer>
              <BarChart data={data.charts.statuses}>
                <XAxis dataKey="name" hide />
                <YAxis allowDecimals={false} />
                <Tooltip />
                <Bar dataKey="value" fill="#002546" radius={6} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </article>
        <article className="card panel-card">
          <h3 className="panel-title">Calls {periodLabel.toLowerCase()} by source</h3>
          <div className="chart-box">
            <ResponsiveContainer>
              <BarChart data={data.charts.callsBySource}>
                <XAxis dataKey="name" />
                <YAxis allowDecimals={false} />
                <Tooltip />
                <Bar dataKey="calls" fill="#FE893C" radius={6} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <p className="muted panel-note">{data.note}</p>
        </article>
      </div>
      <div className="grid two stack-gap">
        <article className="card panel-card">
          <h3 className="panel-title">Source performance</h3>
          <div className="list-rows">
            {(data.tables.sourcePerformance || []).map((row) => (
              <div key={row._id} className="list-row">
                <span>{row._id || 'Unknown'}</span>
                <strong>{row.leads} leads · {row.won} won</strong>
              </div>
            ))}
          </div>
        </article>
        <article className="card panel-card">
          <h3 className="panel-title">Top performers</h3>
          <div className="list-rows">
            {(data.tables.topPerformers || []).filter((row) => row.points > 0).map((row) => (
              <div key={row.staffId} className="list-row">
                <span>#{row.rank} {row.name}</span>
                <strong>{row.points} points</strong>
              </div>
            ))}
          </div>
          {!data.tables.topPerformers?.some((row) => row.points > 0) && <p className="muted">Rankings appear when staff have activity in this period.</p>}
        </article>
      </div>
    </Page>
  );
}
