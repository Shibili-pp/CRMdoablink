const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const createApp = require('../src/app');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const assignAllow = require('../src/services/assignAllow');
const rnp = require('../src/services/rnp');
const utc = require('../src/services/utc');
const { CallLog, Lead, User } = require('../src/models');

describe('auto-assign switch and leads added from calls', () => {
  let mongod; let app; let staff; let owner; let me; let other; let count = 0;
  const as = (session, method, path, body) => request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
  const login = async (username) => (await request(app).post('/api/v1/auth/login').send({ username, password: '1234567' })).body.data;
  const lead = (extra = {}) => {
    count += 1;
    const phoneNormalized = `9198000000${String(count).padStart(2, '0')}`;
    return Lead.create({ leadCode: `A${count}`, name: `Lead ${count}`, phone: phoneNormalized, phoneNormalized, assignedTo: me._id, team: me.team, branch: me.branch, bucketStatus: 'assigned', status: 'fresh', ...extra });
  };
  const call = (person, phoneNormalized, daysAgo = 0) => {
    count += 1;
    return CallLog.create({
      uniqueKey: `c${count}`, androidEventId: `c${count}`, device: new mongoose.Types.ObjectId(), staff: person._id, team: person.team, branch: person.branch,
      phone: phoneNormalized, phoneNormalized, callType: 'outgoing', durationSeconds: 60, status: 'connected', dataSource: 'android_sync', startedAt: new Date(Date.now() - daysAgo * 86400000 - 1000),
    });
  };
  const patch = (session, row, body) => as(session, 'patch', `/leads/${row.id}`, body);

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
    await mongoose.connect(mongod.getUri());
    await ensureReferenceData();
    await ensureLoginAccounts();
    app = createApp();
    [staff, owner] = [await login('staff'), await login('owner')];
    me = await User.findOne({ username: 'staff' }).lean();
    const { _id, ...copy } = me;
    other = await User.create({ ...copy, username: 'other', passwordHash: 'x', name: 'Other', email: 'other@example.com', phone: '9900000009', employeeCode: 'X9' });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

  test('RNP and UTC leads with auto-assign OFF stay with staff, the others go to the bucket', async () => {
    const rows = {};
    for (const status of ['rnp', 'utc']) {
      for (const off of [true, false]) {
        const row = await lead();
        expect((await patch(staff, row, { status, autoAssignOff: off })).status).toBe(200);
        rows[`${status}-${off}`] = row.id;
      }
    }
    const before = new Date(Date.now() - 3 * 86400000);
    await Lead.updateMany({ status: { $in: ['rnp', 'utc'] } }, { $set: { rnpMarkedAt: before, statusChangedAt: before } });
    await User.updateOne({ _id: me._id }, { $set: { workEnd: '00:00' } });
    jest.spyOn(assignAllow, 'isHoldAssignedOn').mockResolvedValue(false);
    jest.spyOn(assignAllow, 'isAutoAssignOn').mockResolvedValue(true);
    await rnp.moveRnpToBucketAfterWork();
    await utc.moveUtcToBucketAfterWork();
    const owns = async (key) => Boolean((await Lead.findById(rows[key]).lean()).assignedTo);
    expect([await owns('rnp-true'), await owns('utc-true'), await owns('rnp-false'), await owns('utc-false')]).toEqual([true, true, false, false]);
  });

  test('Not Interested stays when OFF, and goes to the bucket when turned ON later', async () => {
    const kept = await lead();
    const kindOf = await patch(staff, kept, { status: 'not_interested', lostReason: 'Busy now', autoAssignOff: true });
    expect(kindOf.body.data).toMatchObject({ status: 'not_interested', autoAssignOff: true, bucketStatus: 'assigned' });
    const on = await patch(staff, kept, { autoAssignOff: false });
    expect(on.body.data).toMatchObject({ assignedTo: null, bucketStatus: 'unassigned', autoAssignOff: false });
    const gone = await lead();
    expect((await patch(staff, gone, { status: 'disqualified', lostReason: 'Wrong number' })).body.data.assignedTo).toBeNull();
  });

  test('an admin choice overrides staff and staff cannot change it', async () => {
    const row = await lead();
    await patch(staff, row, { status: 'rnp', autoAssignOff: true });
    expect((await patch(owner, row, { autoAssignOff: false })).body.data).toMatchObject({ autoAssignOff: false, autoAssignLocked: true });
    const refused = await patch(staff, row, { autoAssignOff: true });
    expect(refused.status).toBe(403);
    expect((await Lead.findById(row.id).lean()).autoAssignOff).toBe(false);
    expect((await patch(staff, row, { status: 'utc' })).status).toBe(200);
    const listed = (await as(owner, 'get', `/leads?view=all&q=${row.leadCode}`)).body.data[0];
    expect(listed).toMatchObject({ autoAssignOff: false, autoAssignLocked: true });
    expect(listed.autoAssignSetBy.name).toBeTruthy();
  });

  test('staff add a called number to their own leads, with its earlier calls', async () => {
    const phone = '919811111111';
    const latest = await call(me, phone);
    await call(me, phone, 2);
    const find = async (session) => (await as(session, 'get', '/calls?preset=last7&q=9811111111')).body.data;
    expect((await find(staff))[0]).toMatchObject({ canAddLead: true, assignedLead: null, otherLead: null });
    const meta = (await as(staff, 'get', '/meta')).body.data;
    const body = { name: 'New Person', source: meta.sources[0], leadRole: meta.leadRoles[0].key, firm: meta.leadFirms[0].key, notes: 'Asked for price', phone: '9000000000', assignedTo: String(other._id) };
    const made = await as(staff, 'post', `/calls/${latest.id}/create-lead`, body);
    expect(made.status).toBe(201);
    const saved = await Lead.findById(made.body.data._id).lean();
    expect(saved).toMatchObject({ name: 'New Person', phoneNormalized: phone, notes: 'Asked for price' });
    expect([String(saved.assignedTo), String(saved.createdBy)]).toEqual([String(me._id), String(me._id)]);
    expect(saved.firstContactAt < saved.lastContactedAt).toBe(true);
    expect(await CallLog.countDocuments({ lead: saved._id })).toBe(2);
    expect((await find(staff))[0]).toMatchObject({ canAddLead: false, assignedLead: { name: 'New Person' } });
    expect((await as(staff, 'post', `/calls/${latest.id}/create-lead`, body)).status).toBe(409);
    for (const view of ['', 'view=all&']) {
      const [row] = (await as(owner, 'get', `/leads?${view}q=New%20Person`)).body.data;
      expect(row.assignedTo.name).toBe(me.name);
    }
    expect((await as(staff, 'post', `/calls/${(await call(other, '919822222222')).id}/create-lead`, body)).status).toBe(404);
  });

  test('a number another employee already has is shown as theirs', async () => {
    const taken = await lead({ assignedTo: other._id });
    const mine = await call(me, taken.phoneNormalized);
    const [row] = (await as(staff, 'get', `/calls?preset=last7&q=${taken.phoneNormalized}`)).body.data;
    expect(row).toMatchObject({ _id: mine.id, canAddLead: false, assignedLead: null, otherLead: { owner: 'Other' } });
  });

  test('an admin adding from a call gives the lead to the employee who called', async () => {
    const made = await call(me, '919833333333');
    const meta = (await as(owner, 'get', '/meta')).body.data;
    const result = await as(owner, 'post', `/calls/${made.id}/create-lead`, { name: 'By Admin', source: meta.sources[0], leadRole: meta.leadRoles[0].key, firm: meta.leadFirms[0].key });
    expect(String(result.body.data.assignedTo)).toBe(String(me._id));
  });
});
