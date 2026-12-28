const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const createApp = require('../src/app');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const { CallLog, Lead, User } = require('../src/models');

describe('call history of one number', () => {
  let mongod; let app; let staff; let owner; let own; let others;
  const get = (session, path) => request(app).get(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`);
  const login = async (username) => (await request(app).post('/api/v1/auth/login').send({ username, password: '1234567' })).body.data;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
    await mongoose.connect(mongod.getUri());
    await ensureReferenceData();
    await ensureLoginAccounts();
    app = createApp();
    [staff, owner] = [await login('staff'), await login('owner')];
    const { _id, ...copy } = await User.findOne({ username: 'staff' }).lean();
    const other = await User.create({ ...copy, username: 'other', passwordHash: 'x', name: 'Other', email: 'other@example.com', phone: '9900000009', employeeCode: 'X9' });
    let count = 0;
    const call = (person, callType, durationSeconds, status, phoneNormalized = '919900000001') => {
      count += 1;
      return CallLog.create({
        uniqueKey: `k${count}`, androidEventId: `k${count}`, device: new mongoose.Types.ObjectId(), staff: person, phone: phoneNormalized, phoneNormalized,
        callType, durationSeconds, status, dataSource: 'android_sync', startedAt: new Date(Date.now() - count * 40 * 86400000), contactName: count === 2 ? 'Ravi' : '',
      });
    };
    own = await call(_id, 'outgoing', 120, 'connected');
    await call(_id, 'outgoing', 0, 'no_answer');
    await call(_id, 'missed', 0, 'missed');
    others = await call(other._id, 'incoming', 60, 'connected');
    await call(other._id, 'incoming', 0, 'rejected');
    await call(_id, 'outgoing', 500, 'connected', '919900000002');
    await Lead.create({ leadCode: 'L1', name: 'Ravi Kumar', phone: '9900000005', phoneNormalized: '919900000005', alternatePhoneNormalized: '919900000001', assignedTo: other._id, branch: copy.branch, status: 'interested' });
  });
  afterAll(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

  test('admin sees every call with the number, from all staff and dates, and its lead', async () => {
    const { data, meta } = (await get(owner, `/calls/${own.id}/number-history?limit=2`)).body;
    expect(data.summary).toEqual({ total: 5, outgoing: 2, incoming: 3, notAnswered: 1, notAttended: 2, talkSeconds: 180 });
    expect(data).toMatchObject({ phoneDisplay: '+91 99000 00001', contactName: 'Ravi', hiddenLead: false });
    expect(data.leads).toMatchObject([{ leadCode: 'L1', name: 'Ravi Kumar', assignedTo: 'Other' }]);
    expect(data.rows.map((row) => row.attended)).toEqual([true, false]);
    expect(meta.pages).toBe(3);
    expect((await get(owner, `/leads/${data.leads[0].id}`)).status).toBe(200);
  });
  test('the date filter changes the calls and totals, not the lead or name', async () => {
    const day = (ago) => new Date(Date.now() - ago * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10);
    const totals = async (query) => (await get(owner, `/calls/${own.id}/number-history?${query}`)).body;
    const middle = await totals(`startDate=${day(120)}&endDate=${day(80)}`);
    expect(middle.data.summary).toEqual({ total: 2, outgoing: 1, incoming: 1, notAnswered: 1, notAttended: 1, talkSeconds: 0 });
    expect(middle.meta.total).toBe(2);
    expect((await totals(`startDate=${day(80)}`)).data.summary.total).toBe(2);
    expect((await totals(`endDate=${day(160)}`)).data.summary.total).toBe(2);
    const none = await totals('preset=last30');
    expect(none.data).toMatchObject({ rows: [], contactName: 'Ravi', leads: [{ leadCode: 'L1' }], summary: { total: 0, talkSeconds: 0 } });
    expect((await get(staff, `/calls/${own.id}/number-history?startDate=${day(200)}&endDate=${day(100)}`)).body.data.summary.total).toBe(1);
  });
  test('staff see only their own calls and leads', async () => {
    const { data } = (await get(staff, `/calls/${own.id}/number-history`)).body;
    expect(data.summary.total).toBe(3);
    expect(data).toMatchObject({ leads: [], hiddenLead: true });
    expect((await get(staff, `/calls/${others.id}/number-history`)).status).toBe(404);
  });
});
