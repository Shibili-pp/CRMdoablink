const { User, CallLog, FollowUp, Lead, Payment, LeadActivity } = require('../models');
const { AppError } = require('../utils/http');
const { dateKeyFromDate, viewRange } = require('../utils/time');
const { getGeneral } = require('./settings');
const { isElevated, staffScope } = require('./access');
const points = require('./points');
const wasted = require('./wasted');

const DAY_MS = 86400000;
const MAX_DAYS = 92;
// The reminder opens when a follow-up falls due, so staff get time to make the call and close it.
const FOLLOWUP_GRACE_MS = 30 * 60000;
// The same payment can be entered on the Pipeline page and again on the Revenue page.
const SAME_PAYMENT_MS = 3 * DAY_MS;

const emptyDay = () => ({
  calls: 0, talkSeconds: 0, pipeline: 0, amount: 0, followupsDue: 0, followupsOnTime: 0, wastedSeconds: 0,
});

/** Payments from both pages, counting one entered in both places once. */
function mergePayments(recorded, confirmed) {
  const unused = [...recorded];
  // Confirming a lead again on the same day corrects the amount, so only the last one counts.
  const last = new Map();
  confirmed.forEach((row) => last.set(`${row.lead}:${row.day}`, row));
  const extra = [...last.values()].filter((row) => {
    const same = unused.findIndex((item) => item.lead === row.lead && item.amount === row.amount
      && Math.abs(item.at - row.at) <= SAME_PAYMENT_MS);
    if (same < 0) return true;
    unused.splice(same, 1);
    return false;
  });
  return [...recorded, ...extra];
}

/** What each person did on each day: Map of staff id to Map of date to totals. */
async function collect(people, range, timezone) {
  const ids = people.map((person) => person._id);
  const result = new Map(ids.map((id) => [String(id), new Map()]));
  const now = new Date();
  const start = range.start;
  const end = range.end < now ? range.end : now;
  if (!ids.length || start >= end) return result;
  const inRange = { $gte: start, $lt: end };
  const nearby = { $gte: new Date(start.getTime() - SAME_PAYMENT_MS), $lt: new Date(end.getTime() + SAME_PAYMENT_MS) };
  const dayOf = (value) => dateKeyFromDate(new Date(value), timezone);
  const at = (staff, key) => {
    const days = result.get(String(staff));
    if (!days) return null;
    if (!days.has(key)) days.set(key, emptyDay());
    return days.get(key);
  };

  const [calls, added, payments, confirmations, followups, moved, gaps] = await Promise.all([
    // Calls typed in by hand are left out, the same as for wasted time.
    CallLog.aggregate([
      { $match: {
        staff: { $in: ids }, startedAt: inRange, dataSource: { $ne: 'manual' },
        $or: [{ callType: 'outgoing' }, { callType: 'incoming', durationSeconds: { $gt: 0 } }],
      } },
      { $group: {
        _id: { staff: '$staff', day: { $dateToString: { date: '$startedAt', format: '%Y-%m-%d', timezone } } },
        calls: { $sum: 1 },
        seconds: { $sum: '$durationSeconds' },
      } },
    ]),
    LeadActivity.find({ type: 'pipeline_added', at: inRange }).select('lead actor at metadata').sort({ at: 1 }).lean(),
    Payment.find({ staff: { $in: ids }, paidAt: nearby }).select('lead staff amount paidAt').lean(),
    LeadActivity.find({ type: 'payment_received', 'newValue.state': 'received', at: nearby }).select('lead at newValue metadata').sort({ at: 1 }).lean(),
    FollowUp.find({ assignedTo: { $in: ids }, status: { $ne: 'cancelled' }, dueAt: inRange })
      .select('assignedTo dueAt completedAt completedOnTime status isDemo').lean(),
    FollowUp.find({ lateDues: { $elemMatch: { staff: { $in: ids }, dueAt: inRange } } }).select('lateDues').lean(),
    wasted.gapsFor(people, start, end, timezone),
  ]);

  calls.forEach((row) => Object.assign(at(row._id.staff, row._id.day), { calls: row.calls, talkSeconds: row.seconds }));

  // Older entries did not store who owned the lead, so those use its current owner.
  const leadIds = [...added, ...confirmations].map((row) => row.lead);
  const [leads, earlier] = await Promise.all([
    Lead.find({ _id: { $in: leadIds } }).select('assignedTo').lean(),
    LeadActivity.distinct('lead', { type: 'pipeline_added', lead: { $in: added.map((row) => row.lead) }, at: { $lt: start } }),
  ]);
  const owners = new Map(leads.map((lead) => [String(lead._id), String(lead.assignedTo || '')]));
  const ownerOf = (row) => row.metadata?.staff || owners.get(String(row.lead)) || '';

  const counted = new Set(earlier.map(String));
  added.forEach((row) => {
    const lead = String(row.lead);
    if (counted.has(lead)) return;
    counted.add(lead);
    const staff = result.has(String(row.actor)) ? String(row.actor) : ownerOf(row);
    const day = at(staff, dayOf(row.at));
    if (day) day.pipeline += 1;
  });

  mergePayments(
    payments.map((row) => ({ lead: String(row.lead), staff: String(row.staff), amount: row.amount, at: row.paidAt })),
    confirmations.map((row) => ({ lead: String(row.lead), staff: ownerOf(row), amount: Number(row.newValue.amount) || 0, at: row.at, day: dayOf(row.at) }))
  ).forEach((row) => {
    if (row.at < start || row.at >= end) return;
    const day = at(row.staff, dayOf(row.at));
    if (day) day.amount += row.amount;
  });

  followups.forEach((row) => {
    const deadline = row.dueAt.getTime() + FOLLOWUP_GRACE_MS;
    const done = row.status === 'completed';
    // Not late yet.
    if (!done && deadline > now.getTime()) return;
    // Written by the system when a demo is closed without one being booked.
    if (done && row.completedAt && row.completedAt.getTime() === row.dueAt.getTime()) return;
    const day = at(row.assignedTo, dayOf(row.dueAt));
    day.followupsDue += 1;
    if (done && (row.isDemo ? row.completedOnTime : row.completedAt && row.completedAt.getTime() <= deadline)) day.followupsOnTime += 1;
  });
  moved.forEach((row) => row.lateDues.forEach((late) => {
    if (late.dueAt < start || late.dueAt >= end) return;
    const day = at(late.staff, dayOf(late.dueAt));
    if (day) day.followupsDue += 1;
  }));

  gaps.filter(wasted.counts).forEach((gap) => { at(gap.staffId, gap.dateKey).wastedSeconds += gap.seconds; });
  return result;
}

function summarize(days, history) {
  const rows = [...days.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([date, actual]) => {
    const { points: items, total } = points.scoreDay(actual, points.ruleFor(history, date));
    return { id: date, date, actual, items, points: total };
  }).filter((row) => row.points > 0 || row.actual.calls > 0);
  const actual = emptyDay();
  const items = Object.fromEntries(points.ITEMS.map(({ key }) => [key, null]));
  rows.forEach((row) => {
    Object.keys(actual).forEach((key) => { actual[key] += row.actual[key]; });
    Object.keys(items).forEach((key) => {
      if (row.items[key] !== null) items[key] = points.round((items[key] || 0) + row.items[key]);
    });
  });
  const total = points.round(rows.reduce((sum, row) => sum + row.points, 0));
  return { rows, actual, items, points: total, days: rows.length, average: rows.length ? points.round(total / rows.length) : 0 };
}

async function rangeOf(query) {
  const { timezone } = await getGeneral();
  const range = viewRange(query, timezone);
  if ((range.end - range.start) / DAY_MS > MAX_DAYS + 0.5) throw new AppError(`Choose ${MAX_DAYS} days or fewer`, 422);
  return { range, timezone };
}

async function ranking(user, query) {
  const { range, timezone } = await rangeOf(query);
  const filter = { deletedAt: null, isActive: true, role: 'STAFF' };
  if (!isElevated(user)) filter.branch = user.branch;
  if (user.role === 'TEAM_LEADER') filter.team = user.team;
  if (query.team && isElevated(user)) filter.team = query.team;
  const [people, history] = await Promise.all([
    User.find(filter).select('name role team workStart workEnd').populate('team', 'name').lean(),
    points.getHistory(),
  ]);
  const activity = await collect(people, range, timezone);
  const rows = people.map((person) => {
    const { rows: ignored, ...totals } = summarize(activity.get(String(person._id)), history);
    return { id: String(person._id), staffId: String(person._id), name: person.name, team: person.team?.name || '', ...totals };
  }).sort((a, b) => b.points - a.points || b.average - a.average || a.name.localeCompare(b.name));
  let rank = 0;
  rows.forEach((row, index) => {
    if (!index || row.points !== rows[index - 1].points) rank = index + 1;
    row.rank = rank;
  });
  return { rows, meta: { period: { label: range.label, from: range.from, to: range.to } } };
}

// Android apps that are not updated yet still show the old page, which reads these two fields.
const forOldApps = (row) => ({ ...row, score: row.points, metrics: {} });

async function leaderboard(user, query) {
  const { rows, meta } = await ranking(user, query);
  const limit = Number(query.limit) || rows.length;
  // Staff see everyone's total, but the details only of their own work.
  const visible = (row) => user.role !== 'STAFF' || row.staffId === String(user._id);
  return {
    data: rows.slice(0, limit).map(({ actual, items, ...row }) => forOldApps(visible(row) ? { ...row, actual, items } : row)),
    meta,
  };
}

async function teamBoard(user, query) {
  const { rows, meta } = await ranking(user, query);
  const groups = new Map();
  rows.forEach((row) => {
    const team = row.team || 'Unassigned';
    const current = groups.get(team) || { id: team, team, members: 0, points: 0 };
    current.members += 1;
    current.points = points.round(current.points + row.points);
    groups.set(team, current);
  });
  const data = [...groups.values()].sort((a, b) => b.points - a.points)
    .map((row, index) => ({ rank: index + 1, ...row, average: points.round(row.points / row.members), score: row.points }));
  return { data, meta };
}

async function details(user, staffId, query) {
  const person = await User.findOne({ $and: [{ _id: staffId, deletedAt: null, role: 'STAFF' }, staffScope(user)] })
    .select('name role workStart workEnd').lean();
  if (!person) throw new AppError('Staff member not found', 404);
  const { range, timezone } = await rangeOf(query);
  const activity = await collect([person], range, timezone);
  const { rows, ...totals } = summarize(activity.get(String(person._id)), await points.getHistory());
  return { data: { staffId: String(person._id), name: person.name, ...totals, rows, period: { label: range.label, from: range.from, to: range.to } } };
}

module.exports = { leaderboard, teamBoard, details, mergePayments };
