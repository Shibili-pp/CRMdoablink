const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const createApp = require('../src/app');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const { AuditLog, Branch, Lead, LeadActivity, User } = require('../src/models');

let mongod;
let app;
const session = {};
const as = (who, method, path, body) => {
  const call = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${session[who]}`);
  return body ? call.send(body) : call;
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongod.getUri());
  await ensureReferenceData();
  await ensureLoginAccounts();
  app = createApp();
  const [mine, other] = await Branch.create([{ name: 'A', code: 'TA' }, { name: 'B', code: 'TB' }]);
  await User.updateOne({ username: 'admin' }, { branch: mine._id });
  for (const username of ['owner', 'admin', 'staff']) {
    session[username] = (await request(app).post('/api/v1/auth/login').send({ username, password: '1234567' })).body.data.accessToken;
  }
  const staff = await User.findOne({ username: 'staff' });
  const lead = (index, extra) => ({
    leadCode: `S-${index}`, name: `Lead ${index}`, phone: `9${index}`, phoneNormalized: `91${9000000000 + index}`,
    assignedTo: staff._id, assignmentDate: new Date(Date.now() - 86400000), branch: mine._id, status: 'fresh', firm: index % 2 ? 'x' : 'y', ...extra,
  });
  await Lead.insertMany([
    ...Array.from({ length: 500 }, (_, index) => lead(index)),
    ...Array.from({ length: 30 }, (_, index) => lead(600 + index, { status: 'interested' })),
    lead(700, { branch: other._id }),
    lead(701, { assignedTo: null }),
  ]);
  const worked = await Lead.find({ status: 'interested' });
  await LeadActivity.insertMany(worked.map((row) => ({ lead: row._id, actor: staff._id, type: 'status_changed', oldValue: 'fresh', newValue: 'interested', description: 'x', at: new Date() })));
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('selects a whole list and deletes only what the user may see', async () => {
  const ids = async (who, query) => (await as(who, 'get', `/leads/ids?${query}`)).body.data;
  expect((await as('staff', 'get', '/leads/ids?touch=untouched')).status).toBe(403);
  expect((await ids('owner', 'touch=untouched')).total).toBe(501);
  expect((await ids('admin', 'touch=worked')).total).toBe(30);
  expect((await ids('admin', 'touch=untouched&firm=x')).total).toBe(250);
  const list = await ids('admin', 'touch=untouched');
  expect(list.total).toBe(500);
  expect((await as('admin', 'get', '/leads?touch=untouched')).body.meta.total).toBe(500);

  const outside = await Lead.findOne({ leadCode: 'S-700' });
  expect((await as('staff', 'post', '/leads/bulk/delete', { leadIds: list.ids })).status).toBe(403);
  const reply = await as('admin', 'post', '/leads/bulk/delete', { leadIds: [...list.ids, String(outside._id)] });
  expect(reply.body.data.deleted).toBe(500);
  expect(reply.body.data.results.filter((row) => !row.ok).map((row) => row.id)).toEqual([String(outside._id)]);
  expect(await Lead.countDocuments({ deletedAt: null })).toBe(32);
  expect(await AuditLog.countDocuments({ action: 'lead.delete' })).toBe(500);
  expect(await AuditLog.findOne({ action: 'lead.delete' })).toMatchObject({ module: 'leads', username: 'admin' });
  expect((await as('admin', 'post', '/leads/bulk/delete', { leadIds: list.ids })).body.data.deleted).toBe(0);
});

test('selects the whole dial list of Calls Today', async () => {
  const staff = await User.findOne({ username: 'staff' });
  const branch = (await User.findOne({ username: 'admin' })).branch;
  await Lead.insertMany(Array.from({ length: 130 }, (_, index) => ({
    leadCode: `T-${index}`, name: `Today ${index}`, phone: '9', phoneNormalized: `91${8000000000 + index}`,
    assignedTo: staff._id, assignmentDate: new Date(), branch, status: 'fresh',
  })));
  const path = `/calls/today-queue/ids?staff=${staff._id}`;
  expect((await as('staff', 'get', path)).status).toBe(403);
  const list = await as('admin', 'get', `/calls/today-queue?staff=${staff._id}&limit=50`);
  const { ids, total } = (await as('admin', 'get', path)).body.data;
  expect(total).toBe(120);
  expect(list.body.meta.total).toBe(120);
  expect(list.body.data.map((row) => String(row._id))).toEqual(ids.slice(0, 50));
  // One lead belongs to the other branch, so this admin cannot delete it.
  const allowed = await Lead.countDocuments({ _id: { $in: ids }, branch });
  expect((await as('admin', 'post', '/leads/bulk/delete', { leadIds: ids })).body.data.deleted).toBe(allowed);
  expect((await as('admin', 'get', path)).body.data.total).toBe(120 - allowed);
});
