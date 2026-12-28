const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const hourly = require('../src/services/hourly');
const { CallLog, User } = require('../src/models');
const { combineLocal, dateKeyFromDate } = require('../src/utils/time');

let mongod;
const TZ = 'Asia/Kolkata';
const date = dateKeyFromDate(new Date(Date.now() - 86400000), TZ);

const addCall = (user, id) => CallLog.create({
  uniqueKey: id, staff: user._id, phone: '9800000001', phoneNormalized: '919800000001', callType: 'outgoing',
  startedAt: combineLocal(date, '11:15', TZ), durationSeconds: 60, status: 'connected', dataSource: 'android_sync',
});
const reports = async (user) => [
  (await hourly.windowReport(user, { date, fromTime: '11:00', toTime: '12:00' })).data.text,
  (await hourly.day(user, { startDate: date, endDate: date })).data.text,
];
const times = (text, part) => text.split(part).length - 1;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongod.getUri());
  await ensureReferenceData();
  await ensureLoginAccounts();
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('a report for one person shows the numbers once, and a team report keeps its total', async () => {
  const staff = await User.findOne({ username: 'staff' });
  const leader = await User.findOne({ username: 'teamleader' });
  const owner = await User.findOne({ username: 'owner' });
  await addCall(staff, 'one');
  for (const text of await reports(staff)) {
    expect(times(text, 'Wasted Time') <= 1).toBe(true);
    expect(text).toContain(staff.name);
    expect(text).not.toMatch(/^Total( for selected time)?$/m);
    expect(text.split('\n\n')).toHaveLength(1);
  }
  await addCall(leader, 'two');
  for (const text of await reports(owner)) {
    expect(text).toMatch(/^Total( for selected time)?$/m);
    expect(text.split('\n\n')).toHaveLength(3);
  }
});
