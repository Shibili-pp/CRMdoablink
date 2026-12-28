const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.RECORDING_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-rec-'));
const createApp = require('../src/app');
const { ensureReferenceData } = require('../src/services/settings');
const { ensureLoginAccounts } = require('../src/seed/loginAccounts');
const { removeExpiredRecordings } = require('../src/services/calls');
const { CallRecording, User } = require('../src/models');

describe('call recordings from staff phones', () => {
  let mongod; let app; const sessions = {}; const phones = {};
  const audio = Buffer.from('0123456789');
  const get = (who, url) => request(app).get(`/api/v1${url}`).set('Authorization', `Bearer ${sessions[who]}`);
  const upload = (who, event, name = 'Call recording Asha.m4a', body = audio, type = 'audio/mp4') => request(app).post('/api/v1/android/recordings/upload')
    .set('Authorization', `Bearer ${phones[who]}`).field('consentAccepted', 'true').field('androidEventId', event).field('recordingId', name)
    .attach('file', body, { filename: name, contentType: type });
  const callOf = async (who) => (await get(who, '/calls?preset=last7')).body.data[0];

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
    await mongoose.connect(mongod.getUri());
    await ensureReferenceData();
    await ensureLoginAccounts();
    app = createApp();
    const { _id, ...copy } = await User.findOne({ username: 'staff' }).lean();
    const { passwordHash } = await User.findOne({ username: 'staff' }).select('+passwordHash').lean();
    const [north, south] = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    await User.updateOne({ _id }, { $set: { branch: north } });
    await User.updateOne({ username: 'admin' }, { $set: { branch: north } });
    await User.create({ ...copy, passwordHash, username: 'other', name: 'Other', email: 'other@example.com', phone: '9900000009', employeeCode: 'X9', branch: south });
    for (const username of ['staff', 'other', 'admin', 'teamleader', 'owner']) {
      sessions[username] = (await request(app).post('/api/v1/auth/login').send({ username, password: '1234567' })).body.data.accessToken;
    }
    for (const who of ['staff', 'other']) {
      phones[who] = (await request(app).post('/api/v1/android/devices/register').set('Authorization', `Bearer ${sessions[who]}`)
        .send({ deviceIdentifier: `phone-${who}`, deviceName: who, consentAccepted: true, callLogPermission: 'granted' })).body.data.deviceToken;
      await request(app).post('/api/v1/android/calls/sync').set('Authorization', `Bearer ${phones[who]}`).send({ events: [{
        androidEventId: '7', phone: who === 'staff' ? '9811111111' : '9822222222', callType: 'outgoing', status: 'connected', durationSeconds: 60, startedAt: new Date(Date.now() - 3600000).toISOString(),
      }] });
    }
  });
  afterAll(async () => {
    await mongoose.disconnect();
    if (mongod) await mongod.stop();
    fs.rmSync(process.env.RECORDING_DIR, { recursive: true, force: true });
  });

  test('phones with the same file name and event number keep separate recordings, sent once', async () => {
    expect((await upload('staff', '7')).body.data.linked).toBe(true);
    expect((await upload('other', '7')).body.data.linked).toBe(true);
    expect((await upload('staff', '7')).body.message).toMatch(/already stored/);
    expect(await CallRecording.countDocuments()).toBe(2);
    expect(fs.readdirSync(process.env.RECORDING_DIR)).toHaveLength(2);
    expect((await upload('staff', '999')).status).toBe(404);
    expect((await upload('staff', '7', 'notes.txt', audio, 'text/plain')).status).toBe(422);
  });

  test('staff hear their own, admin the branch, owner all', async () => {
    const mine = await callOf('staff');
    const theirs = await callOf('other');
    expect(mine.audioId && theirs.audioId).toBeTruthy();
    const plays = async (who, id) => (await get(who, `/call-recordings/${id}/play`)).status;
    expect([await plays('staff', mine.audioId), await plays('staff', theirs.audioId)]).toEqual([200, 404]);
    expect([await plays('admin', mine.audioId), await plays('admin', theirs.audioId)]).toEqual([200, 404]);
    expect([await plays('owner', mine.audioId), await plays('owner', theirs.audioId)]).toEqual([200, 200]);
    expect(await plays('teamleader', mine.audioId)).toBe(404);
    expect((await get('admin', '/call-recordings')).body.data).toHaveLength(1);
    const history = (await get('owner', `/calls/${mine._id}/number-history`)).body.data;
    expect(history.rows[0].audioId).toBe(mine.audioId);
  });

  test('the player can jump to any part', async () => {
    const { url } = (await get('staff', `/call-recordings/${(await callOf('staff')).audioId}/play`)).body.data;
    const part = await request(app).get(url).set('Range', 'bytes=2-4').buffer(true).parse((res, done) => { const bits = []; res.on('data', (bit) => bits.push(bit)); res.on('end', () => done(null, Buffer.concat(bits))); });
    expect(part.status).toBe(206);
    expect(part.body.toString()).toBe('234');
    expect(part.headers['content-type']).toMatch(/audio\/mp4/);
  });

  test('a file lost from the server can be sent again', async () => {
    fs.readdirSync(process.env.RECORDING_DIR).forEach((name) => fs.unlinkSync(path.join(process.env.RECORDING_DIR, name)));
    expect((await upload('staff', '7')).body.message).toMatch(/linked/);
    expect((await get('staff', `/call-recordings/${(await callOf('staff')).audioId}/play`)).body.data.playable).toBe(true);
    expect(await CallRecording.countDocuments()).toBe(2);
  });

  test('recordings are deleted after 50 days', async () => {
    const day = 86400000;
    expect(await removeExpiredRecordings(new Date(Date.now() + 49 * day))).toBe(0);
    expect(await removeExpiredRecordings(new Date(Date.now() + 51 * day))).toBe(2);
    expect(fs.readdirSync(process.env.RECORDING_DIR)).toHaveLength(0);
    expect((await callOf('staff')).audioId).toBe('');
  });
});
