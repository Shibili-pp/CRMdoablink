import { useEffect, useState } from 'react';
import api from '../api/client';
import { Field } from './ui';
import { messageFrom, useApp } from '../context/AppContext';

const TARGETS = [
  ['pipeline', 'New pipeline leads for full points', 1000],
  ['amount', 'Amount received (₹) for full points', 100000000],
  ['wastedMinutes', 'Wasted minutes that give zero points', 600],
];

const numbers = (values) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Number(value)]));

export default function PointsSetting() {
  const { toast } = useApp();
  const [items, setItems] = useState(null);
  const [weights, setWeights] = useState({});
  const [targets, setTargets] = useState({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get('/api/v1/leaderboard/setting').then((response) => {
      setItems(response.data.data.items);
      setWeights(response.data.data.weights);
      setTargets(response.data.data.targets);
    }).catch((error) => toast(messageFrom(error), 'error'));
  }, []);

  if (!items) return null;
  const total = Object.values(numbers(weights)).reduce((sum, value) => sum + value, 0);

  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    try {
      const { pipeline, amount, wastedMinutes } = numbers(targets);
      const response = await api.put('/api/v1/leaderboard/setting', { weights: numbers(weights), targets: { pipeline, amount, wastedMinutes } });
      toast(response.data.message);
    } catch (error) {
      toast(messageFrom(error), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="card lead-block">
      <h3>Daily points</h3>
      <p className="muted">A change applies from today. Earlier days keep their old points. The daily targets of {targets.calls} calls and {targets.talk} minutes of talk time are set on the Targets page.</p>
      <form onSubmit={save}>
        <div className="form-grid">
          {TARGETS.map(([key, label, max]) => (
            <Field key={key} label={label}>
              <input aria-label={label} type="number" min="1" max={max} step="1" value={targets[key]} onChange={(event) => setTargets({ ...targets, [key]: event.target.value })} required />
            </Field>
          ))}
        </div>
        <h4>Points for each item</h4>
        <div className="form-grid">
          {items.map(({ key, label }) => (
            <Field key={key} label={label}>
              <input aria-label={`${label} points`} type="number" min="0" max="100" step="1" value={weights[key]} onChange={(event) => setWeights({ ...weights, [key]: event.target.value })} required />
            </Field>
          ))}
        </div>
        <p className={total === 100 ? 'muted' : 'hour-short'}>Total: {total}. It must be 100.</p>
        <button className="btn lead-wide" type="submit" disabled={busy || total !== 100}>Save points</button>
      </form>
    </article>
  );
}
