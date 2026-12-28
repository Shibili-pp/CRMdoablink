import { useEffect, useState } from 'react';
import { Trophy } from 'lucide-react';
import api from '../api/client';
import { DataTable, Modal, Page, SkeletonRows, day, duration, money } from '../components/ui';
import { messageFrom, useApp } from '../context/AppContext';

const PRESETS = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['week', 'This week'],
  ['month', 'This month'],
];

const ITEMS = [
  ['calls', 'Calls', (actual) => actual.calls],
  ['talk', 'Talk time', (actual) => duration(actual.talkSeconds)],
  ['pipeline', 'New pipeline', (actual) => actual.pipeline],
  ['amount', 'Amount received', (actual) => money(actual.amount)],
  ['followup', 'Follow-ups on time', (actual) => (actual.followupsDue ? `${actual.followupsOnTime} of ${actual.followupsDue}` : 'None due')],
  ['wasted', 'Wasted time', (actual) => duration(actual.wastedSeconds)],
];

const itemColumns = ITEMS.map(([key, label, show]) => ({
  key,
  label,
  render: (row) => (row.actual ? (
    <span className="point-cell">
      <span>{show(row.actual)}</span>
      {row.items[key] !== null && <span className="muted">{row.items[key]} pts</span>}
    </span>
  ) : '—'),
}));

export default function LeaderboardPage() {
  const { toast, user } = useApp();
  const [query, setQuery] = useState('preset=today');
  const [view, setView] = useState('people');
  const [result, setResult] = useState(null);
  const [person, setPerson] = useState(null);
  const [details, setDetails] = useState(null);

  useEffect(() => {
    let active = true;
    setResult(null);
    api.get(`/api/v1/leaderboard?${query}${view === 'teams' ? '&view=team' : ''}`).then((response) => {
      if (active) setResult({ rows: response.data.data, period: response.data.meta.period });
    }).catch((error) => {
      if (!active) return;
      setResult({ rows: [], period: { ...Object.fromEntries(new URLSearchParams(query)) } });
      toast(messageFrom(error), 'error');
    });
    return () => { active = false; };
  }, [query, view]);

  useEffect(() => {
    if (!person) return undefined;
    let active = true;
    setDetails(null);
    api.get(`/api/v1/leaderboard/${person.staffId}?${query}`).then((response) => {
      if (active) setDetails(response.data.data);
    }).catch((error) => {
      if (!active) return;
      setPerson(null);
      toast(messageFrom(error), 'error');
    });
    return () => { active = false; };
  }, [person]);

  const [dates, setDates] = useState({ from: '', to: '' });
  useEffect(() => {
    if (result?.period?.from) setDates({ from: result.period.from, to: result.period.to });
  }, [result]);

  const chooseDate = (key, value) => {
    if (!value) return;
    const next = { ...dates, [key]: value };
    // Keeps From before To when only one of them is changed.
    if (next.from > next.to) next[key === 'from' ? 'to' : 'from'] = value;
    setDates(next);
    setQuery(`startDate=${next.from}&endDate=${next.to}`);
  };

  const rows = result?.rows || [];
  const best = view === 'people' ? rows.filter((row) => row.rank === 1 && row.points > 0) : [];
  const own = user?.role === 'STAFF';
  const canOpen = (row) => !own || row.staffId === user.id;

  return (
    <Page title="Leaderboard" subtitle="Each working day is worth 100 points. Money above the daily target earns bonus points.">
      <div className="toolbar" role="group" aria-label="Leaderboard dates">
        <div className="segment segment-scroll">
          {PRESETS.map(([key, label]) => (
            <button key={key} className={`btn ${query === `preset=${key}` ? '' : 'secondary'}`} type="button" onClick={() => setQuery(`preset=${key}`)}>{label}</button>
          ))}
        </div>
        <div className="field-row">
          <label className="field"><span>From</span>
            <input type="date" aria-label="From date" value={dates.from} onChange={(event) => chooseDate('from', event.target.value)} />
          </label>
          <label className="field"><span>To</span>
            <input type="date" aria-label="To date" value={dates.to} onChange={(event) => chooseDate('to', event.target.value)} />
          </label>
        </div>
        <button className="btn secondary" type="button" onClick={() => setView(view === 'teams' ? 'people' : 'teams')}>{view === 'teams' ? 'Show people' : 'Show teams'}</button>
      </div>

      {!result && <SkeletonRows />}
      {result && best.length > 0 && (
        <article className="card best-card">
          <Trophy size={28} aria-hidden="true" />
          <div>
            <span className="muted">{best.length > 1 ? 'Best performers' : 'Best performer'}</span>
            <h3>{best.map((row) => row.name).join(', ')}</h3>
          </div>
          <strong>{best[0].points} points</strong>
        </article>
      )}
      {result && view === 'teams' && (
        <DataTable rows={rows} empty="No teams to rank" columns={[
          { key: 'rank', label: 'Rank' },
          { key: 'team', label: 'Team' },
          { key: 'members', label: 'Members' },
          { key: 'points', label: 'Points', render: (row) => <strong>{row.points}</strong> },
          { key: 'average', label: 'Points per member' },
        ]} />
      )}
      {result && view === 'people' && (
        <>
          <p className="muted">{own ? 'Open your own row to see your points for each day.' : 'Open a row to see the points for each day.'}</p>
          <DataTable rows={rows} empty="No staff to rank" onRow={(row) => canOpen(row) && setPerson(row)} rowClass={(row) => (own && canOpen(row) ? 'own-row' : '')} columns={[
            { key: 'rank', label: 'Rank' },
            { key: 'name', label: 'Name', render: (row) => (canOpen(row) ? <button className="link-button" type="button">{row.name}</button> : row.name) },
            { key: 'team', label: 'Team', render: (row) => row.team || '—' },
            { key: 'points', label: 'Points', render: (row) => <strong>{row.points}</strong> },
            { key: 'average', label: 'Average per day', render: (row) => `${row.average} (${row.days} ${row.days === 1 ? 'day' : 'days'})` },
            ...(own ? [] : itemColumns),
          ]} />
        </>
      )}

      {person && (
        <Modal title={`${person.name}: daily points`} onClose={() => setPerson(null)}>
          {!details ? <SkeletonRows /> : (
            <>
              <p className="muted">{details.points} points in {details.days} working {details.days === 1 ? 'day' : 'days'}, {details.average} a day on average. If no follow-up was due, its points are shared among the other items.</p>
              <DataTable rows={details.rows} empty="No work recorded on these dates" columns={[
                { key: 'date', label: 'Date', render: (row) => day(`${row.date}T12:00:00+05:30`) },
                { key: 'points', label: 'Points', render: (row) => <strong>{row.points}</strong> },
                ...itemColumns,
              ]} />
            </>
          )}
        </Modal>
      )}
    </Page>
  );
}
