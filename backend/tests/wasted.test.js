const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const createApp = require('../src/app');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const { findGaps, limitAt } = require('../src/services/wasted');
const { AndroidDevice, CallLog, SystemSetting, User, WastedReason } = require('../src/models');
const { dateKeyFromDate, combineLocal } = require('../src/utils/time');

const TZ = 'Asia/Kolkata';
const minute = 60000;

describe('idle time after a call', () => {
  const call = (id, at, seconds = 0, callType = 'outgoing') => ({ _id: id, startedAt: new Date(at * minute), durationSeconds: seconds, callType });
  const run = (calls, seenUntil = 600) => findGaps({
    calls, shiftStart: 0, shiftEnd: 540 * minute, seenUntil: seenUntil * minute, limitFor: () => 3 * minute,
  }).map((gap) => [gap.callId, gap.from / minute, gap.to / minute, gap.open]);

  test('counts only the time beyond the limit, measured from the end of the call', () => {
    expect(run([call('a', 10, 120), call('b', 15), call('c', 30), call('d', 539)])).toEqual([['b', 18, 30, false], ['c', 33, 539, false]]);
  });
  test('a missed call does not stop the clock, an incoming call does', () => {
    expect(run([call('a', 10), call('m', 14, 0, 'missed'), call('i', 20, 0, 'incoming'), call('z', 538)])[0]).toEqual(['a', 13, 20, false]);
  });
  test('stays inside working hours and never passes the last phone report', () => {
    expect(run([call('early', -60), call('a', 500), call('late', 700)])).toEqual([['a', 503, 540, false]]);
    expect(run([call('a', 100)], 120)).toEqual([['a', 103, 120, true]]);
    expect(run([call('a', 100)], 50)).toEqual([]);
  });
  test('overlapping calls use the later ending', () => {
    expect(run([call('long', 10, 1200), call('short', 12), call('z', 40), call('y', 537.5)])[0]).toEqual(['long', 33, 40, false]);
  });
  test('a new limit does not rewrite earlier days', () => {
    const rules = { minutes: 5, history: [{ from: new Date(1000), minutes: 3 }, { from: new Date(2000), minutes: 5 }] };
    expect([limitAt(rules, 10), limitAt(rules, 1500), limitAt(rules, 2500)]).toEqual([3 * minute, 3 * minute, 5 * minute]);
  });
});

describe('wasted time requests', () => {
  let mongod;
  let app;
  let staff;
  let owner;
  const yesterday = dateKeyFromDate(new Date(Date.now() - 86400000), TZ);
  const as = (session, method, path, body) => {
    const call = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`);
    return body ? call.send(body) : call;
  };
  const login = async (username) => (await request(app).post('/api/v1/auth/login').send({ username, password: '1234567' })).body.data;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
    await mongoose.connect(mongod.getUri());
    await ensureReferenceData();
    await ensureLoginAccounts();
    app = createApp();
    [staff, owner] = [await login('staff'), await login('owner')];
    await User.updateOne({ username: 'staff' }, { workStart: '11:00', workEnd: '20:00' });
    const old = new Date(Date.now() - 5 * 86400000);
    await SystemSetting.create({ key: 'wastedTime', value: { minutes: 3, askFrom: old, history: [{ from: old, minutes: 3 }] } });
    await AndroidDevice.create({ staff: staff.user.id, deviceIdentifier: 'phone', tokenHash: 'x', lastSeenAt: new Date() });
    const add = (time, durationSeconds, dataSource = 'android_sync') => CallLog.create({
      uniqueKey: time + dataSource, staff: staff.user.id, phone: '9900000001', phoneNormalized: '919900000001', callType: 'outgoing',
      startedAt: combineLocal(yesterday, time, TZ), durationSeconds, dataSource, device: new mongoose.Types.ObjectId(), androidEventId: time,
    });
    await add('18:10', 120);
    await add('18:15', 0, 'manual');
    await add('18:30', 0);
    await add('18:32', 0);
    await add('19:45', 900);
  });
  afterAll(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

  test('gaps are listed, explained, reviewed and reported', async () => {
    const waiting = (await as(staff, 'get', '/wasted-time/pending')).body.data;
    expect(waiting.rows.map((row) => row.seconds)).toEqual([15 * 60, 70 * 60]);

    const calls = (await as(owner, 'get', `/calls?startDate=${yesterday}&endDate=${yesterday}&limit=25`)).body.data;
    const first = calls.find((row) => row.durationSeconds === 120);
    expect(first.wasted.seconds).toBe(900);
    expect(new Date(first.endedAt) - new Date(first.startedAt)).toBe(120000);

    const items = waiting.rows.map((row, index) => ({ id: row.id, reason: `Reason ${index}` }));
    expect((await as(staff, 'post', '/wasted-time/reasons', { items })).body.data.saved).toBe(2);
    expect((await as(staff, 'post', '/wasted-time/reasons', { items })).status).toBe(409);
    expect((await as(staff, 'get', '/wasted-time/pending')).body.data.rows).toEqual([]);
    expect((await as(staff, 'get', '/wasted-time/requests')).status).toBe(403);

    const day = async () => (await as(owner, 'get', `/hourly-reports/day?startDate=${yesterday}&endDate=${yesterday}`)).body.data;
    expect((await day()).rows[0].wastedCount).toBe(0);

    const open = (await as(owner, 'get', '/wasted-time/requests?status=pending')).body.data;
    expect(open.length).toBe(2);
    const short = open.find((row) => row.seconds === 900);
    const long = open.find((row) => row.seconds === 4200);
    expect((await as(staff, 'post', `/wasted-time/${short.id}/review`, { status: 'reasonable' })).status).toBe(403);
    expect((await as(owner, 'post', `/wasted-time/${short.id}/review`, { status: 'reasonable' })).status).toBe(200);
    expect((await as(owner, 'post', `/wasted-time/${long.id}/review`, { status: 'not_reasonable' })).status).toBe(200);

    const report = await day();
    expect(report.rows[0].wastedSeconds).toBe(4200);
    expect(report.rows[0].wasted.map((row) => row.reason)).toEqual(['Reason 1']);
    expect(report.text).toContain('Not reasonable: Reason 1');
    const list = (await as(owner, 'get', `/wasted-time?startDate=${yesterday}&endDate=${yesterday}&status=not_reasonable`)).body.data;
    expect(list.rows.length).toBe(1);
    expect(list.staff[0]).toMatchObject({ count: 1, seconds: 4200, reasonableSeconds: 900 });
    const file = await as(owner, 'get', `/hourly-reports/export?view=day&startDate=${yesterday}&endDate=${yesterday}`);
    expect(file.status).toBe(200);
  });

  test('an admin can decide first, and staff see it instead of being asked', async () => {
    await WastedReason.deleteMany({});
    const [first, second] = (await as(staff, 'get', '/wasted-time/pending')).body.data.rows;
    const decide = (id, body) => as(owner, 'post', `/wasted-time/${id}/review`, body);
    expect((await decide(first.id, { status: 'reasonable', note: 'Team meeting' })).status).toBe(200);
    expect((await decide(second.id, { status: 'not_reasonable' })).status).toBe(200);
    expect((await decide(String(new mongoose.Types.ObjectId()), { status: 'reasonable' })).status).toBe(404);
    expect((await as(staff, 'get', '/wasted-time/pending')).body.data.rows).toEqual([]);
    expect((await as(staff, 'post', '/wasted-time/reasons', { items: [{ id: first.id, reason: 'Too late' }] })).status).toBe(409);
    const seen = (await as(staff, 'get', `/wasted-time?startDate=${yesterday}&endDate=${yesterday}`)).body.data.rows;
    expect(seen.map((row) => [row.status, row.adminNote])).toEqual([['not_reasonable', ''], ['reasonable', 'Team meeting']]);
    const alerts = (await as(staff, 'get', '/notifications?limit=20')).body.data.filter((row) => row.type === 'wasted_time_review');
    expect(alerts.some((row) => row.body.includes('Team meeting'))).toBe(true);
  });

  test('only admins change the limit, and it applies from now on', async () => {
    expect((await as(staff, 'put', '/wasted-time/setting', { minutes: 10 })).status).toBe(403);
    expect((await as(owner, 'put', '/wasted-time/setting', { minutes: 10 })).status).toBe(200);
    expect((await as(owner, 'get', '/wasted-time/setting')).body.data.minutes).toBe(10);
    expect((await as(owner, 'get', `/wasted-time?startDate=${yesterday}&endDate=${yesterday}`)).body.data.totals.seconds).toBe(4200);
  });
});
