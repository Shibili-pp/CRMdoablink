import { useEffect, useRef, useState } from 'react';
import api from '../api/client';
import { messageFrom, useApp } from '../context/AppContext';
import { at, span } from './WastedTime';

// Shown each time staff open the CRM, not while they are working in it.
export default function WastedTimePrompt() {
  const { user, toast } = useApp();
  const [data, setData] = useState(null);
  const [reasons, setReasons] = useState({});
  const [shared, setShared] = useState('');
  const [saving, setSaving] = useState(false);
  const showing = useRef(false);
  showing.current = Boolean(data);

  useEffect(() => {
    if (user?.role !== 'STAFF') return undefined;
    const load = () => {
      if (document.visibilityState !== 'visible' || showing.current) return;
      api.get('/api/v1/wasted-time/pending').then((response) => {
        if (response.data.data?.rows?.length) setData(response.data.data);
      }).catch(() => {});
    };
    load();
    document.addEventListener('visibilitychange', load);
    return () => document.removeEventListener('visibilitychange', load);
  }, [user?.id, user?.role]);

  if (user?.role !== 'STAFF' || !data) return null;

  const items = data.rows
    .map((row) => ({ id: row.id, reason: (reasons[row.id] || shared).trim() }))
    .filter((row) => row.reason.length >= 3);

  const close = () => {
    setData(null);
    setReasons({});
    setShared('');
  };

  const submit = async (event) => {
    event.preventDefault();
    if (saving || !items.length) return;
    setSaving(true);
    try {
      const response = await api.post('/api/v1/wasted-time/reasons', { items });
      toast(response.data.message);
      close();
    } catch (error) {
      toast(messageFrom(error), 'error');
      if (error.response?.status === 409) close();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="alert-lock hour-lock" role="alertdialog" aria-modal="true" aria-labelledby="wasted-title">
      <form className="modal" onSubmit={submit}>
        <h2 id="wasted-title">You wasted {span(data.seconds)}</h2>
        <p className="muted">No call was made or answered during these {data.rows.length} {data.rows.length === 1 ? 'time' : 'times'}. Enter the reason. Admin will review it.</p>
        {data.rows.length > 1 && (
          <label className="field">
            <span>One reason for all of them (optional)</span>
            <input value={shared} maxLength={500} onChange={(event) => setShared(event.target.value)} placeholder="Example: Lunch break" />
          </label>
        )}
        <div className="wasted-list">
          {data.rows.map((row) => (
            <label className="field" key={row.id}>
              <span>{at(row.from)} to {at(row.to, false)} <strong className="hour-short">{span(row.seconds)}</strong></span>
              <input value={reasons[row.id] || ''} maxLength={500} onChange={(event) => setReasons({ ...reasons, [row.id]: event.target.value })} placeholder={shared.trim() || 'Reason'} />
            </label>
          ))}
        </div>
        <div className="btn-row">
          <button className="btn secondary" type="button" onClick={close} disabled={saving}>Later</button>
          <button className="btn" type="submit" disabled={saving || !items.length}>{saving ? 'Sending…' : 'Send reason'}</button>
        </div>
      </form>
    </div>
  );
}
