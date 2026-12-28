const { SystemSetting } = require('../models');
const { AppError } = require('../utils/http');
const { dateKeyFromDate } = require('../utils/time');
const { getGeneral } = require('./settings');
const { recordAudit } = require('./audit');
const { workingTarget } = require('./targets');

const KEY = 'dailyPoints';
const ITEMS = [
  { key: 'calls', label: 'Call count' },
  { key: 'talk', label: 'Call duration' },
  { key: 'pipeline', label: 'New pipeline' },
  { key: 'amount', label: 'Amount received' },
  { key: 'followup', label: 'Proper follow-up' },
  { key: 'wasted', label: 'Less wasted time' },
];
const DEFAULT_WEIGHTS = { calls: 15, talk: 20, pipeline: 20, amount: 25, followup: 10, wasted: 10 };
// `wastedMinutes` is where the wasted-time points reach zero.
const DEFAULT_TARGETS = { pipeline: 5, amount: 15000, wastedMinutes: 60 };
// Share of the call target needed before low wasted time earns anything.
const MIN_CALL_SHARE = 0.25;

async function callTargets() {
  const { metrics } = await workingTarget();
  const daily = (key) => metrics.find((row) => row.key === key).daily;
  return { calls: daily('dialAttempts'), talk: daily('talkTime') };
}

// Every change is kept with its date, so earlier days are always scored by the rules of that day.
async function getHistory() {
  const existing = await SystemSetting.findOne({ key: KEY }).lean();
  if (existing) return existing.value.history;
  const { timezone } = await getGeneral();
  const first = {
    from: dateKeyFromDate(new Date(), timezone),
    weights: DEFAULT_WEIGHTS,
    targets: { ...DEFAULT_TARGETS, ...await callTargets() },
  };
  const doc = await SystemSetting.findOneAndUpdate(
    { key: KEY },
    { $setOnInsert: { key: KEY, value: { history: [first] } } },
    { upsert: true, new: true }
  ).lean();
  return doc.value.history;
}

function ruleFor(history, dateKey) {
  return history.reduce((found, row) => (row.from <= dateKey ? row : found), history[0]);
}

async function addRule(change, userId) {
  const history = await getHistory();
  const { timezone } = await getGeneral();
  const from = dateKeyFromDate(new Date(), timezone);
  const current = history[history.length - 1];
  const next = {
    from,
    weights: { ...current.weights, ...change.weights },
    targets: { ...current.targets, ...change.targets },
  };
  const value = { history: [...history.filter((row) => row.from !== from), next] };
  await SystemSetting.updateOne({ key: KEY }, { $set: { value, updatedBy: userId } });
  return { current, next };
}

async function getSetting() {
  const history = await getHistory();
  const { weights, targets } = history[history.length - 1];
  return { data: { items: ITEMS, weights, targets } };
}

async function saveSetting(user, body, meta) {
  const total = Object.values(body.weights).reduce((sum, value) => sum + value, 0);
  if (total !== 100) throw new AppError(`The points must add up to 100. They add up to ${total} now.`, 422);
  const { current, next } = await addRule(body, user._id);
  await recordAudit({
    user: user._id, username: user.username, action: 'settings.update', module: 'settings', recordId: KEY,
    oldValues: { weights: current.weights, targets: current.targets }, newValues: { weights: next.weights, targets: next.targets }, ...meta,
  });
  return { data: { items: ITEMS, weights: next.weights, targets: next.targets }, message: 'Points saved. They apply from today.' };
}

// Called after the daily call targets change on the Targets page.
async function syncCallTargets(user) {
  await addRule({ targets: await callTargets() }, user._id);
}

const round = (value) => Math.round(value * 10) / 10;

/**
 * Scores one day out of 100, plus a bonus of up to the amount weight for money above the target.
 * An item with nothing to measure is null and its points are shared out among the others.
 */
function scoreDay(actual, { weights, targets }) {
  const share = (value, target) => (target > 0 ? Math.min(1, value / target) : null);
  const enoughCalls = actual.calls > 0 && actual.calls >= targets.calls * MIN_CALL_SHARE;
  const ratios = {
    calls: share(actual.calls, targets.calls),
    talk: share(actual.talkSeconds / 60, targets.talk),
    pipeline: share(actual.pipeline, targets.pipeline),
    amount: share(actual.amount, targets.amount),
    followup: actual.followupsDue ? actual.followupsOnTime / actual.followupsDue : null,
    wasted: enoughCalls ? Math.max(0, 1 - actual.wastedSeconds / 60 / targets.wastedMinutes) : 0,
  };
  const measured = ITEMS.reduce((sum, { key }) => sum + (ratios[key] === null ? 0 : weights[key]), 0);
  const points = {};
  ITEMS.forEach(({ key }) => {
    points[key] = ratios[key] === null || !measured ? null : ratios[key] * weights[key] * (100 / measured);
  });
  if (points.amount !== null && actual.amount > targets.amount) {
    points.amount += weights.amount * Math.min(1, actual.amount / targets.amount - 1);
  }
  ITEMS.forEach(({ key }) => { if (points[key] !== null) points[key] = round(points[key]); });
  return { points, total: round(ITEMS.reduce((sum, { key }) => sum + (points[key] || 0), 0)) };
}

module.exports = { ITEMS, round, getHistory, ruleFor, scoreDay, getSetting, saveSetting, syncCallTargets };
