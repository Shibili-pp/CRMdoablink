import { useEffect, useMemo, useRef, useState } from 'react';
import api from '../api/client';
import { Badge } from './ui';
import { messageFrom, useApp } from '../context/AppContext';

export default function MorningSharePrompt() {
  const { user, toast } = useApp();
  const [open, setOpen] = useState(false);
  const [staff, setStaff] = useState([]);
  const [masterOn, setMasterOn] = useState(false);
  const [sheetCount, setSheetCount] = useState(0);
  const [dateKey, setDateKey] = useState('');
  const [saving, setSaving] = useState(false);
  const openRef = useRef(false);

  const load = () => {
    if (!user || !['OWNER', 'SUPER_ADMIN'].includes(user.role)) return;
    api.get('/api/v1/lead-assignments/morning-share')
      .then((response) => {
        const gate = response.data.data || {};
        if (!gate.show) {
          openRef.current = false;
          setOpen(false);
          return null;
        }
        setDateKey(gate.dateKey || '');
        if (openRef.current) return null;
        return api.get('/api/v1/lead-assignments/allow');
      })
      .then((response) => {
        if (!response) return;
        const data = response.data.data || {};
        if (data.allow?.allowed) {
          openRef.current = false;
          setOpen(false);
          return;
        }
        setMasterOn(Boolean(data.master?.enabled));
        setSheetCount(data.buckets?.sheet || 0);
        setStaff((data.staff || []).map((row) => ({
          ...row,
          present: Boolean(row.selfCheck) && !row.onLeave,
        })));
        openRef.current = true;
        setOpen(true);
      })
      .catch(() => {});
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 60000);
    return () => clearInterval(timer);
  }, [user?.id, user?.role]);

  const presentIds = useMemo(
    () => staff.filter((row) => row.present && !row.onLeave).map((row) => row.id),
    [staff],
  );

  if (!open) return null;

  const toggle = (id) => {
    setStaff((rows) => rows.map((row) => (row.id === id ? { ...row, present: !row.present } : row)));
  };

  const share = async () => {
    if (!presentIds.length) {
      toast('Select at least one working staff member', 'error');
      return;
    }
    setSaving(true);
    try {
      const response = await api.post('/api/v1/lead-assignments/allow', { presentStaffIds: presentIds });
      toast(response.data.message || 'Leads shared');
      openRef.current = false;
      setOpen(false);
    } catch (error) {
      toast(messageFrom(error), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="alert-lock hour-lock" role="alertdialog" aria-modal="true" aria-labelledby="morning-share-title">
      <div className="modal">
        <p className="muted">Morning share · {dateKey} · 11:00 · Asia/Kolkata</p>
        <h2 id="morning-share-title">Who is working today?</h2>
        <p className="muted">
          {sheetCount} Google Sheet lead{sheetCount === 1 ? '' : 's'} are waiting.
          Select the staff who are working, then click OK. The leads are shared across that group.
          The first person who said Yes does not take all of them.
        </p>
        {!masterOn && <p className="muted">Turn Auto assigning ON in the side menu before sharing.</p>}
        <div className="btn-row">
          <button
            className="btn secondary"
            type="button"
            onClick={() => setStaff((rows) => rows.map((row) => ({ ...row, present: row.selfCheck === true && !row.onLeave })))}
          >
            Select all working
          </button>
          <button
            className="btn secondary"
            type="button"
            onClick={() => setStaff((rows) => rows.map((row) => ({ ...row, present: !row.onLeave })))}
          >
            Select all staff
          </button>
        </div>
        <div className="morning-share-list">
          {staff.map((row) => (
            <label key={row.id} className="morning-share-row">
              <input
                type="checkbox"
                checked={Boolean(row.present) && !row.onLeave}
                disabled={row.onLeave}
                onChange={() => toggle(row.id)}
              />
              <span>
                <strong>{row.name}</strong>
                <span className="muted"> · {row.role === 'TEAM_LEADER' ? 'Team leader' : 'Staff'}</span>
                {row.onLeave ? <Badge tone="danger"> Leave</Badge> : null}
                {row.selfCheck === true ? <Badge tone="success"> Working</Badge> : null}
                {row.selfCheck === false ? <Badge tone="danger"> Off</Badge> : null}
                {row.selfCheck == null && !row.onLeave ? <Badge tone="warning"> Not answered</Badge> : null}
                {!(row.managingClients || []).length ? <Badge tone="warning"> No client</Badge> : null}
              </span>
            </label>
          ))}
          {!staff.length && <p className="muted">No staff found.</p>}
        </div>
        <div className="btn-row">
          <button className="btn" type="button" disabled={saving || !masterOn || !presentIds.length} onClick={share}>
            {saving ? 'Sharing…' : `OK, share to ${presentIds.length}`}
          </button>
        </div>
      </div>
    </div>
  );
}
