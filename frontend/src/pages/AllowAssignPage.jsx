import { useEffect, useMemo, useState } from 'react';
import api from '../api/client';
import { Badge, DataTable, Page } from '../components/ui';
import { messageFrom, useApp } from '../context/AppContext';

export default function AllowAssignPage() {
  const { toast, user } = useApp();
  const canOpen = user?.role === 'OWNER' || user?.role === 'SUPER_ADMIN';
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [allow, setAllow] = useState(null);
  const [masterOn, setMasterOn] = useState(false);
  const [buckets, setBuckets] = useState({ sheet: 0, rnp: 0, utc: 0, bulk: 0 });
  const [shares, setShares] = useState(null);
  const [staff, setStaff] = useState([]);

  const load = () => {
    if (!canOpen) return;
    setLoading(true);
    api.get('/api/v1/lead-assignments/allow')
      .then((response) => {
        const data = response.data.data || {};
        setAllow(data.allow || null);
        setMasterOn(Boolean(data.master?.enabled));
        setBuckets(data.buckets || { sheet: 0, rnp: 0, utc: 0, bulk: 0 });
        setShares(data.shares || null);
        setStaff((data.staff || []).map((row) => ({ ...row, present: Boolean(row.present) })));
      })
      .catch((error) => toast(messageFrom(error), 'error'))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, [canOpen]);

  const presentIds = useMemo(
    () => staff.filter((row) => row.present && !row.onLeave).map((row) => row.id),
    [staff],
  );

  const totals = useMemo(() => staff.reduce((acc, row) => {
    if (!row.present) return acc;
    acc.sheet += row.plan?.sheet || 0;
    acc.rnp += row.plan?.rnp || 0;
    acc.utc += row.plan?.utc || 0;
    acc.bulk += row.plan?.bulk || 0;
    return acc;
  }, { sheet: 0, rnp: 0, utc: 0, bulk: 0 }), [staff]);

  const toggle = (id) => {
    setStaff((rows) => rows.map((row) => (row.id === id ? { ...row, present: !row.present } : row)));
  };

  const setAllPresent = (value) => {
    setStaff((rows) => rows.map((row) => (row.onLeave ? { ...row, present: false } : { ...row, present: value })));
  };

  const allowAssign = async () => {
    if (!presentIds.length) return toast('Mark at least one present staff member', 'error');
    setSaving(true);
    try {
      const response = await api.post('/api/v1/lead-assignments/allow', { presentStaffIds: presentIds });
      toast(response.data.message || 'Assigning allowed');
      load();
    } catch (error) {
      toast(messageFrom(error), 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!canOpen) {
    return (
      <Page title="Allow assigning" subtitle="Only Owner and Super Admin can allow morning auto-assign.">
        <p className="muted">Ask Owner or Super Admin to open this page and allow today’s assigning.</p>
      </Page>
    );
  }

  return (
    <Page
      title="Allow assigning"
      subtitle="At 11:00, select who is working and click OK. Sheet leads waiting since morning are shared across that group. The first person who says Yes does not take all of them."
      actions={(
        <>
          <button className="btn secondary" type="button" onClick={load} disabled={loading || saving}>Refresh</button>
          <button className="btn" type="button" onClick={allowAssign} disabled={loading || saving || !masterOn || !presentIds.length}>
            {saving ? 'Sharing…' : (allow?.allowed ? 'Share again' : 'OK, share leads')}
          </button>
        </>
      )}
    >
      <div className="grid stats" style={{ marginBottom: 14 }}>
        <article className="card"><strong>{buckets.sheet}</strong><span className="muted">Sheet in bucket</span></article>
        <article className="card"><strong>{buckets.rnp}</strong><span className="muted">RNP in bucket</span></article>
        <article className="card"><strong>{buckets.utc}</strong><span className="muted">UTC in bucket</span></article>
        <article className="card"><strong>{buckets.bulk}</strong><span className="muted">Unassigned bulk</span></article>
        <article className="card"><strong>{presentIds.length}</strong><span className="muted">Present staff</span></article>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <p style={{ marginBottom: 8 }}>
          {masterOn
            ? <Badge tone="success">Auto assigning ON</Badge>
            : <Badge tone="danger">Auto assigning OFF</Badge>}
          {' '}
          {masterOn
            ? 'Master switch is on — mark present staff and Allow below.'
            : 'Turn Auto assigning ON in the side menu before allowing today’s mix. Sundays stay OFF automatically and resume Monday if it was ON.'}
        </p>
        {allow?.allowed ? (
          <p>
            <Badge tone="success">Shared today</Badge>
            {' '}
            {allow.dateKey}
            {allow.allowedBy?.name ? ` · by ${allow.allowedBy.name}` : ''}
            {allow.morningRunAt ? ` · last run ${new Date(allow.morningRunAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` : ''}
          </p>
        ) : (
          <p><Badge tone="warning">Waiting for 11:00 share</Badge> Sheet leads stay in the bucket until you select the working staff and click OK.</p>
        )}
        {shares && (
          <p className="muted" style={{ marginTop: 8 }}>
            Mix after sheet: RNP {Math.round((shares.rnp || 0) * 100)}% · UTC {Math.round((shares.utc || 0) * 100)}% · Unassigned {Math.round((shares.bulkUnassigned || 0) * 100)}% · Manual TL+ {Math.round((shares.reservedManual || 0) * 100)}%
          </p>
        )}
        <p className="muted" style={{ marginTop: 6 }}>
          Planned for present staff now: sheet {totals.sheet} · RNP {totals.rnp} · UTC {totals.utc} · bulk {totals.bulk}
        </p>
      </div>

      <div className="reassign-bar">
        <button className="btn secondary" type="button" onClick={() => setStaff((rows) => rows.map((row) => ({ ...row, present: row.selfCheck === true && !row.onLeave })))}>Select all working</button>
        <button className="btn secondary" type="button" onClick={() => setAllPresent(true)}>Select all staff</button>
        <button className="btn secondary" type="button" onClick={() => setAllPresent(false)}>Clear</button>
        <span className="muted">{presentIds.length} present · leave rows stay absent</span>
      </div>

      <DataTable
        className="lead-book"
        loading={loading}
        rows={staff}
        empty="No staff with managing clients"
        columns={[
          {
            key: 'present',
            label: 'Present',
            render: (row) => (
              <input
                type="checkbox"
                aria-label={`Present ${row.name}`}
                checked={Boolean(row.present) && !row.onLeave}
                disabled={row.onLeave}
                onChange={() => toggle(row.id)}
              />
            ),
          },
          { key: 'name', label: 'Staff', render: (row) => (
            <span>
              {row.name}
              {row.onLeave ? <Badge tone="danger"> Leave</Badge> : null}
              {row.selfCheck === true ? <Badge tone="success"> Working</Badge> : null}
              {row.selfCheck === false ? <Badge tone="danger"> Off</Badge> : null}
              {row.selfCheck == null && !row.onLeave ? <Badge tone="warning"> Pending</Badge> : null}
              {row.autoAssignApplicable === false ? <Badge tone="danger"> Auto N/A</Badge> : null}
              {!(row.managingClients || []).length ? <Badge tone="warning"> No client</Badge> : null}
            </span>
          ) },
          { key: 'role', label: 'Role', render: (row) => row.role === 'TEAM_LEADER' ? 'Team leader' : 'Staff' },
          { key: 'hours', label: 'Work hours', render: (row) => `${row.workStart}–${row.workEnd}` },
          { key: 'clients', label: 'Managing clients', render: (row) => (row.managingClients || []).join(', ') || '—' },
          { key: 'today', label: 'Sheet today', render: (row) => row.sheetAssignedToday ?? 0 },
          { key: 'carry', label: 'Hold carry', render: (row) => row.carryFresh ?? 0 },
          { key: 'left', label: 'Auto left', render: (row) => row.autoRemaining ?? 0 },
          { key: 'sheet', label: 'Sheet', render: (row) => row.plan?.sheet ?? 0 },
          { key: 'rnp', label: 'RNP', render: (row) => row.plan?.rnp ?? 0 },
          { key: 'utc', label: 'UTC', render: (row) => row.plan?.utc ?? 0 },
          { key: 'bulk', label: 'Unassigned', render: (row) => row.plan?.bulk ?? 0 },
        ]}
      />
    </Page>
  );
}
