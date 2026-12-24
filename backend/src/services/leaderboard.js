const { User, CallLog, FollowUp, Lead, Payment, LeadActivity, Target } = require('../models');
const { periodRange } = require('../utils/time');
const { getGeneral, getWeights } = require('./settings');
const { leaderboardScore } = require('../utils/score');
const { POSITIVE_STATUSES, WON_STATUSES } = require('../config/constants');
const { isElevated } = require('./access');
const { withProgress } = require('./targets');

async function leaderboard(user, query) {
  const general = await getGeneral();
  const period = query.period || 'monthly';
  const range = query.rangeStart && query.rangeEnd
    ? { start: new Date(query.rangeStart), end: new Date(query.rangeEnd) }
    : periodRange(period === 'daily' ? 'day' : period === 'weekly' ? 'week' : 'month', general.timezone);
  const staffFilter = { deletedAt: null, isActive: true, role: query.includeLeaders === '1' ? { $in: ['STAFF', 'TEAM_LEADER'] } : 'STAFF' };
  if (!isElevated(user)) staffFilter.branch = user.branch;
  if (user.role === 'TEAM_LEADER') staffFilter.team = user.team;
  if (query.team && isElevated(user)) staffFilter.team = query.team;
  const people = await User.find(staffFilter).select('name team branch').populate('team', 'name').lean();
  const weights = await getWeights();
  // One grouped query per collection for everyone, instead of eight queries per person.
  const ids = people.map((person) => person._id);
  const inRange = { $gte: range.start, $lt: range.end };
  const countIf = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });
  const byId = (list) => new Map(list.map((row) => [String(row._id), row]));
  const [callRows, followRows, leadRows, demoRows, paymentRows, targetRows] = await Promise.all([
    CallLog.aggregate([
      { $match: { staff: { $in: ids }, startedAt: inRange } },
      { $group: {
        _id: '$staff',
        total: { $sum: 1 },
        connected: countIf({ $eq: ['$status', 'connected'] }),
        duration: { $sum: '$durationSeconds' },
      } },
    ]),
    FollowUp.aggregate([
      { $match: { assignedTo: { $in: ids }, status: 'completed', completedAt: inRange } },
      { $group: { _id: '$assignedTo', total: { $sum: 1 }, onTime: countIf('$completedOnTime') } },
    ]),
    Lead.aggregate([
      { $match: { deletedAt: null, assignedTo: { $in: ids } } },
      { $group: {
        _id: '$assignedTo',
        total: { $sum: 1 },
        won: countIf({ $and: [
          { $in: ['$status', WON_STATUSES] },
          { $gte: ['$statusChangedAt', range.start] },
          { $lt: ['$statusChangedAt', range.end] },
        ] }),
        positive: countIf({ $in: ['$status', POSITIVE_STATUSES] }),
      } },
    ]),
    LeadActivity.aggregate([
      { $match: { actor: { $in: ids }, type: 'demo_completed', at: inRange } },
      { $group: { _id: '$actor', total: { $sum: 1 } } },
    ]),
    Payment.aggregate([
      { $match: { staff: { $in: ids }, paidAt: inRange } },
      { $group: { _id: '$staff', total: { $sum: '$amount' } } },
    ]),
    Target.find({ isActive: true, staff: { $in: ids } }),
  ]);
  const callsBy = byId(callRows);
  const followsBy = byId(followRows);
  const leadsBy = byId(leadRows);
  const demosBy = byId(demoRows);
  const paymentsBy = byId(paymentRows);
  const rows = [];
  for (const person of people) {
    const key = String(person._id);
    const targets = targetRows.filter((target) => String(target.staff?._id || target.staff) === key);
    const leadRow = leadsBy.get(key) || { total: 0, won: 0, positive: 0 };
    let targetAchievement = 0;
    if (targets.length) {
      const progresses = [];
      for (const target of targets) {
        const progress = await withProgress(target);
        progresses.push(progress.progress.percentage);
      }
      targetAchievement = progresses.reduce((sum, value) => sum + value, 0) / progresses.length;
    }
    const follow = followsBy.get(key) || { total: 0, onTime: 0 };
    const call = callsBy.get(key) || { total: 0, connected: 0, duration: 0 };
    const metrics = {
      revenueCollected: paymentsBy.get(key)?.total || 0,
      successfulSales: leadRow.won,
      conversionRate: leadRow.total ? (leadRow.won / leadRow.total) * 100 : 0,
      positiveLeads: leadRow.positive,
      demosCompleted: demosBy.get(key)?.total || 0,
      connectedCalls: call.connected,
      talkTimeSeconds: call.duration,
      totalCalls: call.total,
      followUpRate: follow.total ? (follow.onTime / follow.total) * 100 : 0,
      targetAchievement,
    };
    rows.push({
      staffId: person._id,
      name: person.name,
      team: person.team?.name || '',
      metrics,
      score: leaderboardScore(metrics, weights),
    });
  }
  rows.sort((a, b) => b.score - a.score);
  const limit = Math.min(50, Number(query.limit) || 20);
  return {
    data: rows.slice(0, limit).map((row, index) => ({ rank: index + 1, ...row })),
    meta: {
      period,
      weights,
      note: 'Calling performance uses connected calls and talk time. Raw call volume is not the ranking driver.',
    },
  };
}

async function teamBoard(user, query) {
  const individual = await leaderboard(user, { ...query, limit: 100, includeLeaders: '1' });
  const groups = new Map();
  individual.data.forEach((row) => {
    const key = row.team || 'Unassigned';
    const current = groups.get(key) || { team: key, score: 0, revenueCollected: 0, successfulSales: 0, members: 0 };
    current.score += row.score;
    current.revenueCollected += row.metrics.revenueCollected;
    current.successfulSales += row.metrics.successfulSales;
    current.members += 1;
    groups.set(key, current);
  });
  const data = [...groups.values()].sort((a, b) => b.score - a.score).map((row, index) => ({ rank: index + 1, ...row }));
  return { data, meta: individual.meta };
}

module.exports = { leaderboard, teamBoard };
