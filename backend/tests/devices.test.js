const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const createApp = require('../src/app');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const { CallLog } = require('../src/models');

let mongod;
let app;

async function login(username) {
  const response = await request(app).post('/api/v1/auth/login').send({ username, password: '1234567' });
  expect(response.status).toBe(200);
  return response.body.data;
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongod.getUri());
  await ensureReferenceData();
  await ensureLoginAccounts();
  app = createApp();
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

describe('Android phone handover', () => {
  test('a phone follows the employee who signed in last', async () => {
    const staff = await login('staff');
    const leader = await login('teamleader');
    const register = (session, deviceIdentifier) => request(app).post('/api/v1/android/devices/register')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ deviceIdentifier, consentAccepted: true, callLogPermission: 'granted' });
    const sync = (token, androidEventId, startedAt) => request(app).post('/api/v1/android/calls/sync')
      .set('Authorization', `Bearer ${token}`)
      .send({ events: [{ androidEventId, phone: '9900000992', callType: 'outgoing', startedAt: startedAt.toISOString(), durationSeconds: 5 }] });

    const first = await register(staff, 'shared-handset');
    expect(first.status).toBe(201);
    expect((await sync(first.body.data.deviceToken, 'shared-0', new Date(Date.now() - 7200000))).body.data.inserted).toBe(1);

    const second = await register(leader, 'shared-handset');
    expect(second.status).toBe(201);
    expect((await sync(first.body.data.deviceToken, 'shared-1', new Date())).status).toBe(401);

    const older = await sync(second.body.data.deviceToken, 'shared-2', new Date(Date.now() - 3600000));
    expect(older.body.data.skipped).toBe(1);
    expect(older.body.data.inserted).toBe(0);
    expect((await sync(second.body.data.deviceToken, 'shared-3', new Date(Date.now() + 1000))).body.data.inserted).toBe(1);
    const original = await CallLog.findOne({ androidEventId: 'shared-0' });
    const latest = await CallLog.findOne({ androidEventId: 'shared-3' });
    expect(String(original.staff)).toBe(String(staff.user.id));
    expect(String(latest.staff)).toBe(String(leader.user.id));

    // Signing in again must not bring back the earlier calls.
    const again = await register(leader, 'shared-handset');
    expect((await sync(again.body.data.deviceToken, 'shared-2', new Date(Date.now() - 3600000))).body.data.skipped).toBe(1);

    // The previous employee can move straight to another phone.
    const replacement = await register(staff, 'replacement-handset');
    expect(replacement.status).toBe(201);
    expect((await sync(replacement.body.data.deviceToken, 'shared-4', new Date())).body.data.inserted).toBe(1);

    // A reinstalled app can look like a new phone. Its earlier calls are not saved twice.
    const reinstalled = await register(leader, 'shared-handset-reinstalled');
    const resent = await sync(reinstalled.body.data.deviceToken, 'shared-0', original.startedAt);
    expect(resent.body.data).toMatchObject({ inserted: 0, duplicates: 1 });
    expect(await CallLog.countDocuments({ startedAt: original.startedAt })).toBe(1);
  });
});
