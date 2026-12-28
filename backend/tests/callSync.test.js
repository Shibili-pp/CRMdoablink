const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const createApp = require('../src/app');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const { AndroidDevice, CallLog, DialRequest, Lead, LeadActivity, SyncedContact, User } = require('../src/models');

let mongod;
let app;
let staff;
let token;
const start = Date.now() - 5 * 86400000;

const event = (index, extra = {}) => ({
  androidEventId: `e${index}`,
  phone: `98${String(10000000 + index)}`,
  callType: 'outgoing',
  startedAt: new Date(start + index * 60000).toISOString(),
  durationSeconds: 30,
  status: 'connected',
  ...extra,
});
const post = (path, body) => request(app).post(`/api/v1/android/${path}`).set('Authorization', `Bearer ${token}`).send(body);
const sync = (events) => post('calls/sync', { events });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongod.getUri());
  await ensureReferenceData();
  await ensureLoginAccounts();
  await Promise.all([CallLog.init(), SyncedContact.init()]);
  app = createApp();
  const session = await request(app).post('/api/v1/auth/login').send({ username: 'staff', password: '1234567' });
  staff = await User.findOne({ username: 'staff' });
  const device = await request(app).post('/api/v1/android/devices/register')
    .set('Authorization', `Bearer ${session.body.data.accessToken}`)
    .send({ deviceIdentifier: 'busy-phone', consentAccepted: true, contactsConsent: true, callLogPermission: 'granted' });
  token = device.body.data.deviceToken;
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const makeLead = (leadCode, phone, extra = {}) => Lead.create({ leadCode, name: leadCode, phone, phoneNormalized: `91${phone}`, ...extra });

describe('Call sync from a phone', () => {
  test('the phone reports its app version and recording folder', async () => {
    const reply = await post('calls/sync', {
      events: [event(9000)], appVersion: '0.3.7', recordings: { linked: true, chosen: true, folder: 'Recordings/Call', found: 4, sent: 2 },
    });
    expect(reply.status).toBe(200);
    const device = await AndroidDevice.findOne({ deviceIdentifier: 'busy-phone' }).lean();
    expect(device.appVersion).toBe('0.3.7');
    expect(device.recordings).toEqual({ chosen: true, folder: 'Recordings/Call', found: 4, sent: 2 });
    await sync([event(9000)]);
    const later = await AndroidDevice.findOne({ deviceIdentifier: 'busy-phone' }).lean();
    expect(later.recordings.chosen).toBe(true);
    await CallLog.deleteMany({ androidEventId: 'e9000' });
  });

  test('a full group uses few database requests, also when two syncs overlap', async () => {
    const events = Array.from({ length: 400 }, (_, index) => event(index));
    let queries = 0;
    mongoose.set('debug', () => { queries += 1; });
    const replies = await Promise.all([sync(events), sync(events)]);
    mongoose.set('debug', false);
    replies.forEach((reply) => expect(reply.status).toBe(200));
    expect(replies[0].body.data.inserted + replies[1].body.data.inserted).toBe(400);
    replies.forEach((reply) => {
      expect(reply.body.data.failed).toBe(0);
      expect(reply.body.data.inserted + reply.body.data.duplicates).toBe(400);
    });
    expect(await CallLog.countDocuments()).toBe(400);
    expect(queries).toBeLessThan(60);
    expect((await sync(events)).body.data).toMatchObject({ inserted: 0, duplicates: 400 });
  });

  test('one bad entry does not hold back the others', async () => {
    const reply = await sync([
      event(1000, { contactName: 'x'.repeat(300) }),
      event(1001, { startedAt: 'not a date' }),
      event(1002, { phone: '121' }),
      event(1003),
      event(1003),
    ]);
    expect(reply.status).toBe(200);
    expect(reply.body.data).toMatchObject({ received: 5, inserted: 2, failed: 2, duplicates: 1 });
    expect((await CallLog.findOne({ androidEventId: 'e1000' })).contactName).toHaveLength(120);
  });

  test('leads, their history and requested calls are updated', async () => {
    const recent = new Date();
    const one = await makeLead('SYNC-1', '9700000001');
    const old = await makeLead('SYNC-2', '9700000002', { firstContactAt: new Date(start - 86400000), lastContactedAt: recent });
    await makeLead('SYNC-3', '9700000003');
    await makeLead('SYNC-4', '9700000004', { alternatePhone: '9700000003', alternatePhoneNormalized: '919700000003' });
    const dial = await DialRequest.create({ staff: staff._id, phone: '9700000001', phoneNormalized: '919700000001' });
    const events = [
      event(2000, { phone: '9700000001' }),
      event(2001, { phone: '9700000001', status: 'no_answer', durationSeconds: 0 }),
      event(2002, { phone: '9700000002', callType: 'incoming' }),
      event(2003, { phone: '9700000003' }),
    ];
    const reply = await sync(events);
    expect(reply.body.data).toMatchObject({ inserted: 4, matched: 3, ambiguous: 1, unmatched: 0 });

    const first = await Lead.findById(one._id);
    expect(first.firstContactAt.toISOString()).toBe(events[0].startedAt);
    expect(first.lastContactedAt.toISOString()).toBe(events[1].startedAt);
    const types = async (lead) => (await LeadActivity.find({ lead: lead._id }).sort({ _id: 1 })).map((row) => row.type);
    expect(await types(one)).toEqual(['first_call', 'call_connected', 'outgoing_call']);
    expect(await types(old)).toEqual(['incoming_call', 'call_connected']);
    expect((await Lead.findById(old._id)).lastContactedAt.getTime()).toBe(recent.getTime());
    expect((await DialRequest.findById(dial._id)).status).toBe('completed');

    await sync(events);
    expect(await types(one)).toHaveLength(3);
  });

  test('contacts are saved together', async () => {
    const contacts = Array.from({ length: 300 }, (_, index) => ({ deviceContactId: `c${index}`, name: `C ${index}`, phone: `96${10000000 + index}` }));
    contacts.push({ deviceContactId: 'c0', name: 'Second number', phone: '9700000001' }, { deviceContactId: 'bad', name: 'Short', phone: '121' });
    const reply = await post('contacts/sync', { contacts });
    expect(reply.body.data).toMatchObject({ received: 302, inserted: 301, failed: 1, duplicates: 0 });
    expect(await SyncedContact.countDocuments()).toBe(300);
    expect(await SyncedContact.findOne({ deviceContactId: 'c0' })).toMatchObject({ name: 'Second number', matchStatus: 'matched' });
    expect((await post('contacts/sync', { contacts })).body.data.inserted).toBe(301);
    expect(await SyncedContact.countDocuments()).toBe(300);
  });
});
