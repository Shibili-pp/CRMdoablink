const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const createApp = require('../src/app');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const { scoreDay, ruleFor } = require('../src/services/points');
const { mergePayments } = require('../src/services/leaderboard');
const { CallLog, FollowUp, Lead, LeadActivity, Payment, SystemSetting, User } = require('../src/models');
const { dateKeyFromDate, combineLocal } = require('../src/utils/time');

const TZ = 'Asia/Kolkata';
const rule = {
  weights: { calls: 15, talk: 20, pipeline: 20, amount: 25, followup: 10, wasted: 10 },
  targets: { calls: 120, talk: 180, pipeline: 5, amount: 15000, wastedMinutes: 60 },
};
const work = (change) => ({
  calls: 0, talkSeconds: 0, pipeline: 0, amount: 0, followupsDue: 0, followupsOnTime: 0, wastedSeconds: 0, ...change,
});

describe('daily points', () => {
  const full = { calls: 120, talkSeconds: 10800, pipeline: 5, amount: 15000, followupsDue: 4, followupsOnTime: 4 };

  test('part of a target gives the same part of the points', () => {
    const day = scoreDay(work({ calls: 90, talkSeconds: 7200, pipeline: 3, amount: 7500, followupsDue: 10, followupsOnTime: 8, wastedSeconds: 900 }), rule);
    expect(day.points).toEqual({ calls: 11.3, talk: 13.3, pipeline: 12, amount: 12.5, followup: 8, wasted: 7.5 });
    expect(day.total).toBe(64.6);
  });
  test('a full day is 100, and only money goes above it, by at most 25', () => {
    expect(scoreDay(work(full), rule).total).toBe(100);
    expect(scoreDay(work({ ...full, calls: 900, pipeline: 50 }), rule).total).toBe(100);
    expect(scoreDay(work({ ...full, amount: 22500 }), rule).total).toBe(112.5);
    expect(scoreDay(work({ ...full, amount: 900000 }), rule).total).toBe(125);
  });
  test('a day without due follow-ups can still reach 100', () => {
    const day = scoreDay(work({ ...full, followupsDue: 0, followupsOnTime: 0 }), rule);
    expect(day.points.followup).toBeNull();
    expect(Math.round(day.total)).toBe(100);
  });
  test('no wasted time earns nothing without enough calls', () => {
    expect(scoreDay(work({}), rule).total).toBe(0);
    expect(scoreDay(work({ calls: 29 }), rule).points.wasted).toBe(0);
    expect(scoreDay(work({ calls: 30, followupsDue: 1 }), rule).points.wasted).toBe(10);
    expect(scoreDay(work({ calls: 30, wastedSeconds: 99999 }), rule).points.wasted).toBe(0);
  });
  test('each day uses the rules that were set by then', () => {
    const history = [{ from: '2026-12-10', id: 1 }, { from: '2026-12-20', id: 2 }];
    expect(['2026-12-01', '2026-12-19', '2026-12-20'].map((key) => ruleFor(history, key).id)).toEqual([1, 1, 2]);
  });
  test('a payment entered on both pages counts once', () => {
    const at = new Date('2026-12-20T10:00:00Z');
    const later = new Date(at.getTime() + 86400000);
    const confirmed = (amount, day = 'd1', when = at) => ({ lead: 'a', amount, at: when, day });
    const sum = (recorded, list) => mergePayments(recorded, list).reduce((total, row) => total + row.amount, 0);
    expect(sum([{ lead: 'a', amount: 500, at: later }], [confirmed(500)])).toBe(500);
    expect(sum([{ lead: 'a', amount: 500, at }], [confirmed(700)])).toBe(1200);
    expect(sum([], [confirmed(500), confirmed(5000)])).toBe(5000);
    expect(sum([], [confirmed(500), confirmed(500, 'd2', later)])).toBe(1000);
  });
});

describe('leaderboard', () => {
  let mongod; let app; let staff; let owner; let other; let lead;
  const yesterday = dateKeyFromDate(new Date(Date.now() - 86400000), TZ);
  const range = `startDate=${yesterday}&endDate=${yesterday}`;
  const as = (session, method, path, body) => {
    const call = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`);
    return body ? call.send(body) : call;
  };
  const login = async (username) => (await request(app).post('/api/v1/auth/login').send({ username, password: '1234567' })).body.data;
  const mine = async (query = range) => (await as(owner, 'get', `/leaderboard?${query}`)).body.data.find((row) => row.staffId === staff.user.id);

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
    await mongoose.connect(mongod.getUri());
    await ensureReferenceData();
    await ensureLoginAccounts();
    app = createApp();
    [staff, owner] = [await login('staff'), await login('owner')];
    const { _id, ...copy } = await User.findOne({ username: 'staff' }).lean();
    other = await User.create({ ...copy, username: 'other', passwordHash: 'x', name: 'Other', email: 'other@example.com', phone: '9900000009', employeeCode: 'X9' });
    const time = (value) => combineLocal(yesterday, value, TZ);
    const call = (key, callType, durationSeconds, dataSource = 'android_sync') => CallLog.create({
      uniqueKey: key, androidEventId: key, device: new mongoose.Types.ObjectId(), staff: _id, phone: '9900000001', phoneNormalized: '919900000001',
      callType, durationSeconds, dataSource, startedAt: time('12:00'),
    });
    await call('a', 'outgoing', 600);
    await call('b', 'outgoing', 0);
    await call('c', 'incoming', 300);
    await call('d', 'incoming', 0);
    await call('e', 'missed', 0);
    await call('f', 'outgoing', 900, 'manual');
    lead = await Lead.create({ leadCode: 'L1', name: 'Lead', phone: '9900000001', phoneNormalized: '919900000001', assignedTo: _id, branch: copy.branch, team: copy.team, status: 'payment_pending', paymentState: 'awaiting', paymentAmount: 3000 });
    const activity = (type, at, change) => LeadActivity.create({ lead: lead._id, type, at, description: type, ...change });
    await activity('pipeline_added', time('13:00'), { actor: _id });
    await activity('pipeline_added', time('14:00'), { actor: _id });
    await activity('payment_received', time('15:00'), { newValue: { amount: 4000, state: 'awaiting' } });
    await activity('payment_received', time('16:00'), { newValue: { amount: 4000, state: 'received' } });
    await Payment.create({ lead: lead._id, staff: _id, amount: 4000, paidAt: time('17:00') });
    const follow = (due, change) => FollowUp.create({ lead: lead._id, assignedTo: _id, title: 'Call', dueAt: time(due), ...change });
    await follow('12:00', { status: 'completed', completedAt: time('12:20') });
    await follow('12:30', { status: 'completed', completedAt: time('14:00') });
    await follow('13:00', { status: 'missed' });
    await follow('13:30', { status: 'cancelled' });
  });
  afterAll(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

  test('adds up the work of the day', async () => {
    expect((await mine()).actual).toEqual({ calls: 3, talkSeconds: 900, pipeline: 1, amount: 4000, followupsDue: 3, followupsOnTime: 1, wastedSeconds: expect.any(Number) });
    const rows = (await as(owner, 'get', `/leaderboard?${range}`)).body.data;
    expect(rows[0]).toMatchObject({ score: rows[0].points, metrics: {} });
    expect(rows.map((row) => [row.name, row.rank])).toEqual([[staff.user.name, 1], ['Other', 2]]);
    const teams = (await as(owner, 'get', `/leaderboard?${range}&view=team`)).body.data;
    expect(teams[0]).toMatchObject({ members: 2, points: rows[0].points });
    const dashboard = (await as(owner, 'get', `/dashboards/me?${range}`)).body;
    expect(dashboard.data?.tables.topPerformers[0].points ?? dashboard).toBe(rows[0].points);
  });

  test('moving an overdue follow-up still counts it as late', async () => {
    const missed = await FollowUp.findOne({ status: 'missed' });
    const next = dateKeyFromDate(new Date(Date.now() + 86400000), TZ);
    const moved = await as(staff, 'post', `/followups/${missed.id}/remind`, { date: next, time: '12:00', reason: 'Customer busy' });
    expect(moved.status).toBe(200);
    expect((await mine()).actual).toMatchObject({ followupsDue: 3, followupsOnTime: 1 });
  });

  test('a payment confirmed on the Pipeline page counts for the lead owner', async () => {
    await Lead.updateOne({ _id: lead._id }, { inPipeline: true });
    expect((await mine('preset=today')).points).toBe(0);
    expect((await as(owner, 'patch', `/leads/${lead.id}/pipeline`, { paymentAction: 'approve' })).status).toBe(200);
    await Lead.updateOne({ _id: lead._id }, { assignedTo: other._id });
    expect((await mine('preset=today')).actual.amount).toBe(3000);
  });

  test('staff see every total but only their own details', async () => {
    const rows = (await as(staff, 'get', `/leaderboard?${range}`)).body.data;
    expect(rows.length).toBe(2);
    expect(rows.find((row) => row.name === 'Other').actual).toBeUndefined();
    expect(rows.find((row) => row.staffId === staff.user.id).actual.calls).toBe(3);
    expect((await as(staff, 'get', `/leaderboard/${other.id}?${range}`)).status).toBe(404);
    const own = (await as(staff, 'get', `/leaderboard/${staff.user.id}?${range}`)).body.data;
    expect(own.rows.map((row) => row.date)).toEqual([yesterday]);
    expect(own.points).toBe(rows.find((row) => row.staffId === staff.user.id).points);
    expect((await as(owner, 'get', '/leaderboard?startDate=2026-01-01&endDate=2026-12-01')).status).toBe(422);
  });

  test('admins change the rules from today, and earlier days stay the same', async () => {
    const doc = await SystemSetting.findOne({ key: 'dailyPoints' });
    doc.value = { history: [{ ...doc.value.history[0], from: '2026-01-01' }] };
    await doc.save();
    const before = (await mine()).points;
    const setting = (await as(owner, 'get', '/leaderboard/setting')).body.data;
    expect(setting.targets).toEqual({ calls: 120, talk: 180, pipeline: 5, amount: 15000, wastedMinutes: 60 });
    const targets = { pipeline: 1, amount: 100, wastedMinutes: 30 };
    expect((await as(staff, 'put', '/leaderboard/setting', { weights: setting.weights, targets })).status).toBe(403);
    expect((await as(owner, 'put', '/leaderboard/setting', { weights: { ...setting.weights, calls: 50 }, targets })).status).toBe(422);
    expect((await as(owner, 'put', '/leaderboard/setting', { weights: setting.weights, targets })).status).toBe(200);
    const working = (await as(owner, 'get', '/working-targets')).body.data;
    const metrics = working.metrics.map(({ key, daily }) => ({ key, daily: key === 'dialAttempts' ? 80 : daily }));
    expect((await as(owner, 'put', '/working-targets', { workingDays: 25, metrics })).status).toBe(200);
    expect((await as(owner, 'get', '/leaderboard/setting')).body.data.targets).toMatchObject({ calls: 80, amount: 100 });
    expect((await mine()).points).toBe(before);
    expect((await mine('preset=today')).items.amount).toBeGreaterThan(25);
  });
});
