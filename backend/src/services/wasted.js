const { AndroidDevice, CallLog, SystemSetting, User, WastedReason } = require('../models');
const { AppError, paging, metaFor } = require('../utils/http');
const { addCalendarDays, dateKeyFromDate, dayBounds, viewRange } = require('../utils/time');
const { getGeneral } = require('./settings');
const { recordAudit } = require('./audit');
const { notify, notifyMany } = require('./notify');
const { recordScope, staffScope } = require('./access');

const DEFAULT_MINUTES = 3;
const ASK_DAYS = 7;
const DAY_MS = 86400000;

// The first use fixes the date staff are asked from, so nobody is asked about older days.
async function getRules() {
  const now = new Date();
  const doc = await SystemSetting.findOneAndUpdate(
    { key: 'wastedTime' },
    { $setOnInsert: { key: 'wastedTime', value: { minutes: DEFAULT_MINUTES, askFrom: now, history: [{ from: now, minutes: DEFAULT_MINUTES }] } } },
    { upsert: true, new: true }
  ).lean();
  return doc.value;
}

// A changed limit applies from that moment. Earlier days keep the limit they were worked under.
function limitAt(rules, time) {
  const history = rules.history || [];
  let minutes = history[0]?.minutes ?? rules.minutes ?? DEFAULT_MINUTES;
  history.forEach((row) => { if (new Date(row.from).getTime() <= time) minutes = row.minutes; });
  return minutes * 60000;
}

async function getSetting() {
  const rules = await getRules();
  return { data: { minutes: rules.minutes } };
}

async function saveSetting(user, minutes, meta) {
  const rules = await getRules();
  if (rules.minutes !== minutes) {
    const value = { ...rules, minutes, history: [...(rules.history || []), { from: new Date(), minutes }] };
    await SystemSetting.updateOne({ key: 'wastedTime' }, { $set: { value, updatedBy: user._id } });
    await recordAudit({
      user: user._id, username: user.username, action: 'settings.update', module: 'settings', recordId: 'wastedTime',
      oldValues: { minutes: rules.minutes }, newValues: { minutes }, ...meta,
    });
  }
  return { data: { minutes }, message: 'Allowed gap saved' };
}

function minutesOf(value, fallback) {
  const match = String(value || '').match(/^(\d{2}):(\d{2})$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : fallback;
}

/**
 * Finds the idle time after each call in one working day. All times are epoch milliseconds.
 * `calls` must be sorted by start. `seenUntil` is when the phone last reported, because
 * silence after that moment may only mean that the calls have not been synced yet.
 */
function findGaps({ calls, shiftStart, shiftEnd, seenUntil, limitFor }) {
  const gaps = [];
  let last = null;
  const add = (until, open) => {
    const from = last.end + limitFor(last.end);
    const to = Math.min(until, shiftEnd);
    const seconds = Math.floor((to - from) / 1000);
    if (seconds > 0) gaps.push({ callId: last.id, from, to, seconds, open });
  };
  for (const call of calls) {
    // A missed call was not answered, so it does not count as work.
    if (call.callType === 'missed') continue;
    const start = new Date(call.startedAt).getTime();
    const end = start + (call.durationSeconds || 0) * 1000;
    if (end < shiftStart) continue;
    if (last) add(start, false);
    if (start >= shiftEnd) return gaps;
    if (!last || end >= last.end) last = { id: String(call._id), end };
  }
  if (last) add(seenUntil, seenUntil < shiftEnd);
  return gaps;
}

function daysBetween(start, end, timezone) {
  const days = [];
  let key = dateKeyFromDate(start, timezone);
  const lastKey = dateKeyFromDate(new Date(end.getTime() - 1), timezone);
  while (key <= lastKey) {
    const bounds = dayBounds(key, timezone);
    days.push({ key, start: bounds.start.getTime(), end: bounds.end.getTime() });
    const [year, month, day] = key.split('-').map(Number);
    const next = addCalendarDays(year, month, day, 1);
    key = `${next.year}-${String(next.month).padStart(2, '0')}-${String(next.day).padStart(2, '0')}`;
  }
  return days;
}

// Only calls read from the phone count. A manually entered call cannot fill a gap.
async function gapsFor(people, start, end, timezone) {
  const staff = people.filter((person) => person.role === 'STAFF');
  if (!staff.length) return [];
  const ids = staff.map((person) => person._id);
  const calls = await CallLog.find({ staff: { $in: ids }, dataSource: 'android_sync', startedAt: { $gte: start, $lt: end } })
    .select('staff startedAt durationSeconds callType').sort({ startedAt: 1 }).lean();
  if (!calls.length) return [];
  const days = daysBetween(calls[0].startedAt, new Date(calls[calls.length - 1].startedAt.getTime() + 1), timezone);
  const [rules, devices, synced, reasons] = await Promise.all([
    getRules(),
    AndroidDevice.find({ staff: { $in: ids }, status: 'active' }).select('staff lastSeenAt').lean(),
    CallLog.aggregate([
      { $match: { staff: { $in: ids }, dataSource: 'android_sync', startedAt: { $gte: start } } },
      { $group: { _id: '$staff', at: { $max: '$syncedAt' } } },
    ]),
    WastedReason.find({ staff: { $in: ids }, dateKey: { $gte: days[0].key, $lte: days[days.length - 1].key } }).lean(),
  ]);
  const seen = new Map();
  const markSeen = (id, at) => {
    const time = at ? new Date(at).getTime() : 0;
    seen.set(String(id), Math.max(seen.get(String(id)) || 0, time));
  };
  devices.forEach((row) => markSeen(row.staff, row.lastSeenAt));
  synced.forEach((row) => markSeen(row._id, row.at));
  const reasonByCall = new Map(reasons.map((row) => [String(row.call), row]));
  const callsByStaff = new Map(ids.map((id) => [String(id), []]));
  calls.forEach((call) => callsByStaff.get(String(call.staff)).push(call));

  const rows = [];
  for (const person of staff) {
    const own = callsByStaff.get(String(person._id));
    const startMinute = minutesOf(person.workStart, 11 * 60);
    const endMinute = minutesOf(person.workEnd, 20 * 60);
    let index = 0;
    for (const day of days) {
      const today = [];
      while (index < own.length && own[index].startedAt.getTime() < day.end) today.push(own[index++]);
      if (!today.length) continue;
      const gaps = findGaps({
        calls: today,
        shiftStart: day.start + startMinute * 60000,
        shiftEnd: day.start + endMinute * 60000,
        seenUntil: seen.get(String(person._id)) || 0,
        limitFor: (time) => limitAt(rules, time),
      });
      gaps.forEach((gap) => {
        const reason = reasonByCall.get(gap.callId);
        rows.push({
          id: gap.callId,
          staffId: String(person._id),
          staffName: person.name,
          dateKey: day.key,
          from: new Date(gap.from),
          to: new Date(gap.to),
          seconds: gap.seconds,
          open: gap.open,
          status: reason?.status || 'none',
          reason: reason?.reason || '',
          adminNote: reason?.adminNote || '',
        });
      });
    }
  }
  return rows;
}

const counts = (row) => row.status !== 'reasonable';

function totalsOf(rows) {
  const wasted = rows.filter(counts);
  return {
    count: wasted.length,
    seconds: wasted.reduce((sum, row) => sum + row.seconds, 0),
    reasonableSeconds: rows.reduce((sum, row) => sum + (counts(row) ? 0 : row.seconds), 0),
  };
}

async function list(user, query) {
  const { timezone } = await getGeneral();
  const range = viewRange(query, timezone);
  const filter = { deletedAt: null, isActive: true, role: 'STAFF', ...staffScope(user) };
  if (query.staff && user.role !== 'STAFF') filter._id = query.staff;
  const people = await User.find(filter).select('name role workStart workEnd').sort({ name: 1 }).lean();
  const all = await gapsFor(people, range.start, range.end, timezone);
  const rows = (query.status ? all.filter((row) => row.status === query.status) : all).sort((a, b) => b.from - a.from);
  const { page, limit, skip } = paging(query);
  return {
    data: {
      period: { label: range.label, from: range.from, to: range.to },
      minutes: (await getRules()).minutes,
      totals: totalsOf(all),
      staff: people
        .map((person) => ({ staffId: String(person._id), name: person.name, ...totalsOf(all.filter((row) => row.staffId === String(person._id))) }))
        .filter((row) => row.count || row.reasonableSeconds)
        .sort((a, b) => b.seconds - a.seconds),
      rows: rows.slice(skip, skip + limit),
    },
    meta: metaFor(page, limit, rows.length),
  };
}

// Adds the idle time that followed each call, for the call lists.
async function attachToCalls(calls) {
  if (!calls.length) return calls;
  const { timezone } = await getGeneral();
  const times = calls.map((call) => new Date(call.startedAt).getTime());
  const start = dayBounds(dateKeyFromDate(new Date(Math.min(...times)), timezone), timezone).start;
  const end = dayBounds(dateKeyFromDate(new Date(Math.max(...times)), timezone), timezone).end;
  const ids = [...new Set(calls.map((call) => String(call.staff?._id || call.staff || '')).filter(Boolean))];
  const people = await User.find({ _id: { $in: ids } }).select('name role workStart workEnd').lean();
  const byCall = new Map((await gapsFor(people, start, end, timezone)).map((row) => [row.id, row]));
  return calls.map((call) => ({ ...call, wasted: byCall.get(String(call._id)) || null }));
}

async function pendingGaps(user) {
  if (user.role !== 'STAFF') return [];
  const [{ timezone }, rules] = await Promise.all([getGeneral(), getRules()]);
  const now = new Date();
  const askFrom = new Date(rules.askFrom);
  const start = dayBounds(dateKeyFromDate(new Date(Math.max(askFrom.getTime(), now.getTime() - ASK_DAYS * DAY_MS)), timezone), timezone).start;
  const rows = await gapsFor([user], start, now, timezone);
  return rows.filter((row) => !row.open && row.status === 'none' && row.from >= askFrom);
}

async function pending(user) {
  const rows = await pendingGaps(user);
  return { data: { rows, seconds: rows.reduce((sum, row) => sum + row.seconds, 0) } };
}

async function submitReasons(user, items) {
  if (user.role !== 'STAFF') throw new AppError('Only staff explain wasted time', 403);
  const waiting = new Map((await pendingGaps(user)).map((row) => [row.id, row]));
  let saved = 0;
  for (const item of items) {
    const gap = waiting.get(item.id);
    if (!gap) continue;
    try {
      await WastedReason.create({
        staff: user._id, team: user.team || null, branch: user.branch || null,
        call: gap.id, dateKey: gap.dateKey, from: gap.from, to: gap.to, seconds: gap.seconds, reason: item.reason,
      });
      saved += 1;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  if (!saved) throw new AppError('This wasted time was already answered or has changed. Open the list again.', 409);
  const reviewers = await User.find({
    isActive: true, deletedAt: null,
    $or: [{ role: { $in: ['OWNER', 'SUPER_ADMIN'] } }, { role: 'ADMIN', branch: user.branch }],
  }).select('_id');
  await notifyMany(reviewers.map((row) => row._id), {
    type: 'wasted_time_request',
    title: 'Wasted time reason to review',
    body: `${user.name} gave a reason for ${saved} ${saved === 1 ? 'gap' : 'gaps'}.`,
    module: 'requests',
  });
  return { data: { saved }, message: 'Reason sent to admin' };
}

async function requests(user, query) {
  const { page, limit, skip } = paging(query);
  const filter = { ...recordScope(user, { staff: 'staff' }) };
  if (query.status) filter.status = query.status;
  if (query.staff) filter.staff = query.staff;
  const [rows, total] = await Promise.all([
    WastedReason.find(filter).sort({ from: -1 }).skip(skip).limit(limit).populate('staff', 'name').populate('reviewedBy', 'name').lean(),
    WastedReason.countDocuments(filter),
  ]);
  return {
    data: rows.map((row) => ({
      id: String(row.call), staffName: row.staff?.name || 'Staff', from: row.from, to: row.to, seconds: row.seconds,
      reason: row.reason || '', adminNote: row.adminNote || '', status: row.status, submittedAt: row.createdAt, reviewedBy: row.reviewedBy?.name || '', reviewedAt: row.reviewedAt,
    })),
    meta: metaFor(page, limit, total),
  };
}

// Admins can decide with or without a reason from staff. `callId` is the call the idle time followed.
async function review(user, callId, body, meta) {
  const call = await CallLog.findById(callId).select('staff startedAt').lean();
  const person = call && await User.findOne({ _id: call.staff, ...staffScope(user) }).select('name role team branch workStart workEnd').lean();
  if (!person) throw new AppError('Wasted time not found', 404);
  const { timezone } = await getGeneral();
  const existing = await WastedReason.findOne({ call: callId }).lean();
  let gap = existing;
  if (!gap) {
    const day = dayBounds(dateKeyFromDate(call.startedAt, timezone), timezone);
    gap = (await gapsFor([person], day.start, day.end, timezone)).find((row) => row.id === String(callId));
    if (!gap) throw new AppError('This wasted time has changed. Refresh the list.', 409);
    if (gap.open) throw new AppError('This time is still counting. Review it after the next call.', 409);
  }
  const { status } = body;
  const adminNote = body.note || '';
  const row = await WastedReason.findOneAndUpdate(
    { call: callId },
    {
      $set: { status, adminNote, reviewedBy: user._id, reviewedAt: new Date() },
      $setOnInsert: {
        staff: person._id, team: person.team || null, branch: person.branch || null,
        dateKey: gap.dateKey, from: gap.from, to: gap.to, seconds: gap.seconds,
      },
    },
    { upsert: true, new: true }
  );
  await recordAudit({
    user: user._id, username: user.username, action: 'wasted_time.review', module: 'requests', recordId: row.id,
    oldValues: { status: existing?.status || 'none' }, newValues: { status, adminNote }, ...meta,
  });
  const time = (value, date) => new Date(value).toLocaleString('en-IN', {
    timeZone: timezone, hour: '2-digit', minute: '2-digit', ...(date ? { day: '2-digit', month: 'short' } : {}),
  });
  await notify({
    user: person._id,
    type: 'wasted_time_review',
    title: status === 'reasonable' ? 'Wasted time marked reasonable' : 'Wasted time marked not reasonable',
    body: `${time(row.from, true)} to ${time(row.to)}.${adminNote ? ` Admin: ${adminNote}` : ''}`,
    module: 'wasted_time',
  });
  return {
    data: { id: String(callId), status, adminNote },
    message: status === 'reasonable' ? 'Marked reasonable. It will not show in the EOD report.' : 'Marked not reasonable. It now shows in the EOD report.',
  };
}

module.exports = {
  findGaps, limitAt, gapsFor, totalsOf, counts, list, attachToCalls, pending, submitReasons, requests, review, getSetting, saveSetting,
};
