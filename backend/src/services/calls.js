const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const {
  AndroidDevice, CallLog, CallRecording, CustomLeadStatus, DialRequest, SyncedContact, SyncBatch, Lead, LeadActivity, User, FollowUp,
} = require('../models');
const { AppError, paging, metaFor, escapeRegex, sortFrom } = require('../utils/http');
const { normalizePhone, isValidPhone, formatPhone } = require('../utils/phone');
const { classifyLeadMatch, callUniqueKey } = require('../utils/matching');
const { hashToken, randomToken } = require('../utils/tokens');
const { recordAudit } = require('./audit');
const { addActivity } = require('./activity');
const { notifyMany } = require('./notify');
const { getGeneral } = require('./settings');
const { viewRange } = require('../utils/time');
const { recordScope, leadScope, combine, isElevated, hasPermission } = require('./access');
const { nextLeadCode, create: createLead } = require('./leads');
const recordingStore = require('./recordingStore');
const wasted = require('./wasted');
const { callEvent } = require('../validators/schemas');
const { COMPANY } = require('../config/constants');

function presentCall(call) {
  return {
    ...call,
    id: call.id || call._id,
    endedAt: call.startedAt ? new Date(new Date(call.startedAt).getTime() + (call.durationSeconds || 0) * 1000) : null,
    phoneDisplay: formatPhone(call.phoneNormalized),
    verified: call.dataSource === 'android_sync',
  };
}

async function attachAssignedLeads(rows) {
  const phones = [...new Set(rows.map((row) => row.phoneNormalized).filter(Boolean))];
  const staffIds = [...new Set(rows.map((row) => String(row.staff?._id || row.staff || '')).filter(Boolean))];
  const leads = phones.length && staffIds.length
    ? await Lead.find({
      deletedAt: null,
      $or: [{ phoneNormalized: { $in: phones } }, { alternatePhoneNormalized: { $in: phones } }],
    }).select('leadCode name phoneNormalized alternatePhoneNormalized assignedTo').populate('assignedTo', 'name').lean()
    : [];
  return rows.map((row) => {
    const staffId = String(row.staff?._id || row.staff || '');
    const phone = row.phoneNormalized;
    const same = leads.filter((lead) => lead.phoneNormalized === phone || lead.alternatePhoneNormalized === phone);
    const assigned = same.find((lead) => String(lead.assignedTo?._id || '') === staffId);
    return presentCall({
      ...row,
      // A lead with this number that is not this employee's: another employee has it, or the bucket.
      otherLead: !assigned && same.length ? { owner: same[0].assignedTo?.name || '' } : null,
      canAddLead: !same.length && isValidPhone(phone),
      assignedLead: assigned ? { id: assigned._id, leadCode: assigned.leadCode, name: assigned.name } : null,
    });
  });
}

async function registerDevice(user, body, meta) {
  if (!body.consentAccepted) throw new AppError('Device registration requires explicit consent', 422);
  const existing = await AndroidDevice.findOne({ deviceIdentifier: body.deviceIdentifier });
  // Phones are shared and replaced, so a phone always follows whoever signed in last.
  // The new token replaces the old one, which stops syncing for the previous employee.
  const previousStaff = existing && String(existing.staff) !== String(user._id) ? existing.staff : null;
  const token = `dev_${randomToken(32)}`;
  const payload = {
    staff: user._id,
    deviceIdentifier: body.deviceIdentifier,
    deviceName: body.deviceName || 'Android device',
    manufacturer: body.manufacturer || '',
    model: body.model || '',
    osVersion: body.osVersion || '',
    appVersion: body.appVersion || '',
    tokenHash: hashToken(token),
    fcmToken: body.fcmToken || '',
    status: 'active',
    permissionSnapshot: {
      callLog: body.callLogPermission || 'unknown',
      contacts: body.contactsPermission || 'unknown',
      notifications: body.notificationPermission || 'unknown',
    },
    contactsSyncEnabled: Boolean(body.contactsConsent),
    callLogSyncEnabled: body.callLogPermission === 'granted',
    consentAcceptedAt: new Date(),
    revokedAt: null,
  };
  if (previousStaff) payload.syncFrom = new Date();
  const device = existing
    ? await AndroidDevice.findByIdAndUpdate(existing.id, payload, { new: true })
    : await AndroidDevice.create(payload);
  if (previousStaff) {
    await DialRequest.updateMany(
      { staff: previousStaff, device: device._id, status: 'dialing' },
      { status: 'cancelled', completedAt: new Date(), failureReason: 'The phone was connected to another employee' }
    );
  }
  await recordAudit({
    user: user._id, username: user.username, action: previousStaff ? 'device.transfer' : 'device.register', module: 'android', recordId: device.id,
    ...(previousStaff ? { oldValues: { staff: String(previousStaff) } } : {}),
    newValues: { deviceIdentifier: device.deviceIdentifier, deviceName: device.deviceName }, ...meta,
  });
  return {
    data: {
      deviceId: device.id,
      deviceToken: token,
      contactsSyncEnabled: device.contactsSyncEnabled,
      callLogSyncEnabled: device.callLogSyncEnabled,
    },
    message: 'Device registered. Store the device token securely. It is shown once.',
    status: 201,
  };
}

async function listDevices(user) {
  const filter = { ...recordScope(user, { staff: 'staff' }) };
  const rows = await AndroidDevice.find(filter).sort({ updatedAt: -1 }).populate('staff', 'name role').lean();
  return {
    data: rows.map((row) => ({
      ...row,
      tokenHash: undefined,
    })),
  };
}

async function revokeDevice(user, id, meta) {
  const device = await AndroidDevice.findOne({ _id: id, ...recordScope(user, { staff: 'staff' }) });
  if (!device) throw new AppError('Device not found', 404);
  device.status = 'revoked';
  device.revokedAt = new Date();
  device.revokedBy = user._id;
  device.tokenHash = hashToken(`revoked_${device.id}_${Date.now()}`);
  await device.save();
  await recordAudit({
    user: user._id, username: user.username, action: 'device.revoke', module: 'android', recordId: device.id, ...meta,
  });
  return { data: { id: device.id, status: device.status }, message: 'Device revoked' };
}

async function setContactSync(user, id, enabled, meta) {
  const device = await AndroidDevice.findOne({ _id: id, ...recordScope(user, { staff: 'staff' }) });
  if (!device) throw new AppError('Device not found', 404);
  device.contactsSyncEnabled = Boolean(enabled);
  await device.save();
  await recordAudit({
    user: user._id, username: user.username, action: 'device.contacts_sync', module: 'android', recordId: device.id,
    newValues: { contactsSyncEnabled: device.contactsSyncEnabled }, ...meta,
  });
  return { data: { contactsSyncEnabled: device.contactsSyncEnabled }, message: 'Contact sync setting saved' };
}

async function findLeadMatches(phoneNormalized) {
  if (!phoneNormalized) return [];
  return Lead.find({
    deletedAt: null,
    $or: [{ phoneNormalized }, { alternatePhoneNormalized: phoneNormalized }],
  }).select('_id leadCode name phoneNormalized').lean();
}

/** Lead matches for many numbers in one query. Returns a function that gives the match for one number. */
async function leadMatcher(phones) {
  const wanted = [...new Set(phones)];
  const leads = wanted.length
    ? await Lead.find({
      deletedAt: null,
      $or: [{ phoneNormalized: { $in: wanted } }, { alternatePhoneNormalized: { $in: wanted } }],
    }).select('_id phoneNormalized alternatePhoneNormalized firstContactAt').lean()
    : [];
  const byPhone = new Map();
  leads.forEach((lead) => {
    new Set([lead.phoneNormalized, lead.alternatePhoneNormalized].filter(Boolean)).forEach((phone) => {
      if (!byPhone.has(phone)) byPhone.set(phone, []);
      byPhone.get(phone).push(lead);
    });
  });
  return (phone) => {
    const rows = byPhone.get(phone) || [];
    return { ...classifyLeadMatch(rows), lead: rows.length === 1 ? rows[0] : null };
  };
}

function callActivities(call, first, sourceLabel) {
  const minutes = Math.round((call.durationSeconds || 0) / 60);
  const rows = [{
    type: first ? 'first_call' : (call.callType === 'incoming' ? 'incoming_call' : 'outgoing_call'),
    description: `${sourceLabel}: ${call.callType} call, ${minutes} min, ${call.status}`,
    metadata: { callId: call.id, dataSource: call.dataSource, durationSeconds: call.durationSeconds },
  }];
  if (call.status === 'connected') {
    rows.push({
      type: 'call_connected',
      description: `${sourceLabel}. Connected for ${minutes} min`,
      metadata: { callId: call.id, dataSource: call.dataSource },
    });
  }
  return rows;
}

/** Saves one call entered by hand or by the demo seed. Phone calls are saved in groups by syncCalls. */
async function recordCall({ staff, device, payload, dataSource, actor }) {
  const general = await getGeneral();
  const phoneNormalized = normalizePhone(payload.phone, general.countryCode);
  if (!isValidPhone(phoneNormalized)) {
    return { ok: false, message: 'Invalid phone number' };
  }
  const startedAt = new Date(payload.startedAt);
  if (Number.isNaN(startedAt.getTime())) return { ok: false, message: 'Invalid call time' };
  let leadId = null;
  let matchStatus = 'unmatched';
  let candidateLeadIds = [];
  if (dataSource === 'manual' && payload.leadId) {
    const lead = await Lead.findOne({ _id: payload.leadId, deletedAt: null });
    if (!lead) return { ok: false, message: 'Lead not found' };
    leadId = lead._id;
    matchStatus = 'manual';
    candidateLeadIds = [lead._id];
  } else if (dataSource !== 'manual' || !payload.leadId) {
    const matches = await findLeadMatches(phoneNormalized);
    const classified = classifyLeadMatch(matches);
    leadId = classified.leadId;
    matchStatus = classified.matchStatus;
    candidateLeadIds = classified.candidateLeadIds;
  }
  const uniqueKey = callUniqueKey({
    deviceId: device?._id ? String(device._id) : `user:${staff._id}`,
    androidEventId: payload.androidEventId,
    phoneNormalized,
    startedAt,
    callType: payload.callType,
    durationSeconds: payload.durationSeconds || 0,
  });
  try {
    const call = await CallLog.create({
      uniqueKey,
      androidEventId: payload.androidEventId || undefined,
      staff: staff._id,
      device: device?._id,
      team: staff.team,
      branch: staff.branch,
      phone: payload.phone,
      phoneNormalized,
      lead: leadId,
      matchStatus,
      candidateLeadIds,
      callType: payload.callType,
      startedAt,
      durationSeconds: Math.max(0, Number(payload.durationSeconds) || 0),
      status: payload.status || (payload.callType === 'missed' ? 'missed' : 'unknown'),
      dataSource,
      contactName: payload.contactName || '',
      notes: payload.notes || '',
      provider: payload.provider || payload.recordingProvider || '',
      providerCallId: payload.providerCallId || payload.androidEventId || '',
      recordingId: payload.recordingId || '',
      enteredBy: actor?._id,
      isDemo: dataSource === 'demo_seed',
    });
    if (leadId) {
      const lead = await Lead.findById(leadId);
      const first = !lead.firstContactAt;
      lead.lastContactedAt = startedAt;
      if (!lead.firstContactAt || startedAt < lead.firstContactAt) lead.firstContactAt = startedAt;
      await lead.save();
      const sourceLabel = dataSource === 'demo_seed'
        ? 'Demo seed call record, not a device-verified Android log'
        : 'Manually entered call';
      for (const row of callActivities(call, first, sourceLabel)) {
        await addActivity({ lead, actor: staff, ...row });
      }
    }
    let recording = null;
    if (payload.recordingId) {
      recording = await saveRecording({
        recordingId: payload.recordingId,
        provider: payload.recordingProvider || (dataSource === 'manual' ? 'manual' : 'device'),
        call,
        staff,
        device,
        accessReference: payload.recordingReference || '',
        status: payload.recordingStatus || 'pending',
        dataSource,
      });
    }
    return { ok: true, call, matchStatus, duplicate: false, recording };
  } catch (error) {
    if (error && error.code === 11000) return { ok: true, duplicate: true, matchStatus };
    return { ok: false, message: error.message };
  }
}

async function saveRecording({ recordingId, provider, call, lead, staff, device, accessReference, storageKey, mimeType, byteSize, status, dataSource }) {
  const recordingKey = `${provider}:${recordingId}`;
  const existing = await CallRecording.findOne({ recordingKey });
  if (existing) return existing;
  const doc = await CallRecording.create({
    recordingKey,
    recordingId,
    provider,
    callLog: call?._id,
    lead: lead || call?.lead,
    staff: staff._id,
    device: device?._id,
    status: status || 'pending',
    accessReference,
    storageKey: storageKey || '',
    mimeType: mimeType || '',
    byteSize: byteSize || 0,
    durationSeconds: call?.durationSeconds,
    dataSource,
    isDemo: dataSource === 'demo_seed',
  });
  if (call?.lead) {
    await addActivity({
      lead: call.lead,
      type: 'call_recording',
      actor: staff,
      description: storageKey
        ? 'Call recording uploaded from the phone. Playback stays inside the CRM.'
        : `Recording reference ${recordingId} stored. The audio file was not uploaded.`,
      metadata: { recordingId, provider, dataSource },
    });
  }
  return doc;
}

/** Saves the calls together and returns the rows this request really added. */
async function insertCalls(rows, onError) {
  if (!rows.length) return [];
  try {
    await CallLog.insertMany(rows.map((row) => row.call), { ordered: false });
    return rows;
  } catch (error) {
    if (!error.writeErrors) throw error;
    const errors = [].concat(error.writeErrors);
    const present = await CallLog.find({ _id: { $in: rows.map((row) => row.call._id) } }).select('_id').lean();
    const ids = new Set(present.map((row) => String(row._id)));
    return rows.filter((row) => {
      if (ids.has(String(row.call._id))) return true;
      const reason = errors.find((item) => String((item.err?.op || item.op)?._id) === String(row.call._id));
      onError(row, reason ? { code: reason.code ?? reason.err?.code, errmsg: reason.errmsg ?? reason.err?.errmsg } : { code: error.code });
      return false;
    });
  }
}

/** Adds the synced calls to the history of their leads. */
async function updateCalledLeads(added, staff) {
  const byLead = new Map();
  added.filter((row) => row.lead).forEach((row) => {
    const key = String(row.lead._id);
    if (!byLead.has(key)) byLead.set(key, { lead: row.lead, calls: [] });
    byLead.get(key).calls.push(row.call);
  });
  if (!byLead.size) return;
  const now = new Date();
  const activities = [];
  const updates = [];
  byLead.forEach(({ lead, calls }) => {
    const times = calls.map((call) => call.startedAt.getTime());
    calls.forEach((call, index) => {
      callActivities(call, !lead.firstContactAt && index === 0, 'Verified Android call log').forEach((row) => {
        activities.push({ lead: lead._id, actor: staff._id, actorName: staff.name || 'System', at: now, ...row });
      });
    });
    const earliest = Math.min(...times, lead.firstContactAt ? new Date(lead.firstContactAt).getTime() : Infinity);
    updates.push({
      updateOne: {
        filter: { _id: lead._id },
        update: {
          $set: { firstContactAt: new Date(earliest), lastActivityAt: now },
          // A late sync of old calls must not replace a newer contact time.
          $max: { lastContactedAt: new Date(Math.max(...times)) },
        },
      },
    });
  });
  await LeadActivity.insertMany(activities);
  await Lead.bulkWrite(updates, { ordered: false });
}

/** Closes the calls that were requested from the CRM and have now been made. */
async function finishDialRequests(added, staff) {
  if (!added.length) return;
  const waiting = await DialRequest.find({
    staff: staff._id,
    phoneNormalized: { $in: [...new Set(added.map((row) => row.call.phoneNormalized))] },
    status: { $in: ['pending', 'dialing'] },
    createdAt: { $gte: new Date(Date.now() - 3 * 60 * 60 * 1000) },
  }).sort({ createdAt: 1 }).select('phoneNormalized').lean();
  for (const { call } of added) {
    const index = waiting.findIndex((row) => row.phoneNormalized === call.phoneNormalized);
    if (index >= 0) {
      const [request] = waiting.splice(index, 1);
      await DialRequest.updateOne(
        { _id: request._id, status: { $in: ['pending', 'dialing'] } },
        { status: 'completed', completedAt: new Date(), androidEventId: call.androidEventId || '' }
      );
    }
  }
}

async function syncCalls(device, staff, body) {
  if (!device.callLogSyncEnabled && device.permissionSnapshot?.callLog !== 'granted') {
    throw new AppError('Call log permission is not granted on this device', 403);
  }
  const events = body.events || [];
  const general = await getGeneral();
  let duplicates = 0;
  let failed = 0;
  let skipped = 0;
  const failures = [];
  const fail = (androidEventId, message) => {
    failed += 1;
    if (failures.length < 50) failures.push({ androidEventId, message });
  };

  // The phone waits only a minute for an answer, so a group is checked and saved together.
  // Each call is checked on its own, so one bad entry cannot hold back the others.
  const rows = [];
  const keys = new Set();
  events.forEach((event) => {
    const { error, value } = callEvent.validate(event, { stripUnknown: true, convert: true });
    if (error) return fail(event.androidEventId, error.details[0].message.replace(/"/g, ''));
    const startedAt = new Date(value.startedAt);
    if (device.syncFrom && startedAt < device.syncFrom) {
      skipped += 1;
      return undefined;
    }
    const phoneNormalized = normalizePhone(value.phone, general.countryCode);
    if (!isValidPhone(phoneNormalized)) return fail(value.androidEventId, 'Invalid phone number');
    const uniqueKey = callUniqueKey({ deviceId: String(device._id), androidEventId: value.androidEventId });
    if (keys.has(uniqueKey)) {
      duplicates += 1;
      return undefined;
    }
    keys.add(uniqueKey);
    rows.push({ event: value, startedAt, phoneNormalized, uniqueKey });
    return undefined;
  });

  const phones = rows.map((row) => row.phoneNormalized);
  const sameCall = (row) => `${row.phoneNormalized}|${new Date(row.startedAt).getTime()}|${row.callType}`;
  const [saved, elsewhere, matchFor] = await Promise.all([
    CallLog.find({ uniqueKey: { $in: [...keys] } }).select('uniqueKey').lean(),
    // Reinstalling the app can give the same phone a new device id, and it then sends its recent calls again.
    CallLog.find({
      phoneNormalized: { $in: [...new Set(phones)] },
      startedAt: { $in: rows.map((row) => row.startedAt) },
      dataSource: 'android_sync',
      device: { $ne: device._id },
    }).select('phoneNormalized startedAt callType').lean(),
    leadMatcher(phones),
  ]);
  const savedKeys = new Set(saved.map((row) => row.uniqueKey));
  const otherCalls = new Set(elsewhere.map(sameCall));

  let matched = 0;
  let unmatched = 0;
  let ambiguous = 0;
  const fresh = [];
  rows.forEach(({ event, startedAt, phoneNormalized, uniqueKey }) => {
    const match = matchFor(phoneNormalized);
    if (match.matchStatus === 'matched') matched += 1;
    else if (match.matchStatus === 'ambiguous') ambiguous += 1;
    else unmatched += 1;
    if (savedKeys.has(uniqueKey) || otherCalls.has(sameCall({ phoneNormalized, startedAt, callType: event.callType }))) {
      duplicates += 1;
      return;
    }
    fresh.push({
      event,
      lead: match.lead,
      call: new CallLog({
        uniqueKey,
        androidEventId: event.androidEventId,
        staff: staff._id,
        device: device._id,
        team: staff.team,
        branch: staff.branch,
        phone: event.phone,
        phoneNormalized,
        lead: match.leadId,
        matchStatus: match.matchStatus,
        candidateLeadIds: match.candidateLeadIds,
        callType: event.callType,
        startedAt,
        durationSeconds: event.durationSeconds || 0,
        status: event.status || (event.callType === 'missed' ? 'missed' : 'unknown'),
        dataSource: 'android_sync',
        contactName: event.contactName || '',
        provider: event.provider || 'sim',
        providerCallId: event.providerCallId || event.androidEventId,
        recordingId: event.recordingId || '',
        syncedAt: new Date(),
        enteredBy: staff._id,
      }),
    });
  });

  const added = await insertCalls(fresh, (row, error) => {
    // Another sync from the same phone may have saved this call a moment earlier.
    if (error?.code === 11000) duplicates += 1;
    else fail(row.event.androidEventId, error?.errmsg || 'The call could not be saved');
  });
  const inserted = added.length;
  await Promise.all([updateCalledLeads(added, staff), finishDialRequests(added, staff)]);
  for (const { event, call } of added) {
    if (event.recordingId) {
      await saveRecording({
        recordingId: event.recordingId,
        provider: event.recordingProvider || 'device',
        call,
        staff,
        device,
        accessReference: event.recordingReference || '',
        status: event.recordingStatus || 'pending',
        dataSource: 'android_sync',
      });
    }
  }
  device.lastSyncAt = new Date();
  device.callLogSyncEnabled = true;
  if (body.appVersion) device.appVersion = body.appVersion;
  if (body.recordings) device.recordings = body.recordings;
  await device.save();
  await SyncBatch.create({
    device: device._id, staff: staff._id, kind: 'calls', received: events.length, inserted, duplicates, failed,
    details: { matched, unmatched, ambiguous, skipped },
  });
  if (ambiguous) {
    const reviewers = await User.find({
      isActive: true, deletedAt: null,
      $or: [
        { role: { $in: ['OWNER', 'SUPER_ADMIN'] } },
        { role: 'ADMIN', branch: staff.branch },
      ],
    }).select('_id');
    await notifyMany(reviewers.map((row) => row._id), {
      type: 'call_review',
      title: 'Calls need a lead match',
      body: `${ambiguous} synced calls match more than one lead and were not attached automatically.`,
      module: 'calls',
      dedupeKey: `ambiguous:${device.id}:${new Date().toISOString().slice(0, 13)}`,
    });
  }
  return {
    data: { received: events.length, inserted, duplicates, failed, matched, unmatched, ambiguous, skipped, failures },
    message: 'Call sync processed',
  };
}

async function syncContacts(device, staff, body) {
  if (!device.contactsSyncEnabled) {
    throw new AppError('Contact sync is disabled. Enable it with explicit consent before sending contacts.', 403);
  }
  const general = await getGeneral();
  let failed = 0;
  // A contact with several numbers comes as several rows. The last one is kept.
  const rows = new Map();
  let inserted = 0;
  (body.contacts || []).forEach((contact) => {
    const phoneNormalized = normalizePhone(contact.phone, general.countryCode);
    if (!contact.deviceContactId || !isValidPhone(phoneNormalized)) {
      failed += 1;
      return;
    }
    inserted += 1;
    rows.set(String(contact.deviceContactId), { contact, phoneNormalized });
  });
  const matchFor = await leadMatcher([...rows.values()].map((row) => row.phoneNormalized));
  const now = new Date();
  const updates = [...rows].map(([deviceContactId, { contact, phoneNormalized }]) => {
    const match = matchFor(phoneNormalized);
    return {
      updateOne: {
        filter: { device: device._id, deviceContactId },
        update: {
          $set: {
            staff: staff._id,
            name: contact.name || '',
            phone: contact.phone,
            phoneNormalized,
            lead: match.leadId,
            matchStatus: match.matchStatus,
            candidateLeadIds: match.candidateLeadIds,
            syncedAt: now,
            consentAt: device.consentAcceptedAt,
          },
        },
        upsert: true,
      },
    };
  });
  let duplicates = 0;
  if (updates.length) {
    try {
      await SyncedContact.bulkWrite(updates, { ordered: false });
    } catch (error) {
      if (!error.writeErrors) throw error;
      [].concat(error.writeErrors).forEach((item) => {
        inserted -= 1;
        if ((item.code ?? item.err?.code) === 11000) duplicates += 1;
        else failed += 1;
      });
    }
  }
  device.lastSyncAt = new Date();
  await device.save();
  await SyncBatch.create({
    device: device._id, staff: staff._id, kind: 'contacts',
    received: (body.contacts || []).length, inserted, duplicates, failed,
  });
  return { data: { received: (body.contacts || []).length, inserted, duplicates, failed }, message: 'Contacts synced' };
}

async function syncRecording(device, staff, body) {
  const call = body.androidEventId
    ? await CallLog.findOne({ device: device._id, androidEventId: body.androidEventId })
    : null;
  const recording = await saveRecording({
    recordingId: body.recordingId,
    provider: body.provider || 'device',
    call,
    staff,
    device,
    accessReference: body.accessReference || '',
    status: body.status || 'available',
    dataSource: 'android_sync',
  });
  await SyncBatch.create({
    device: device._id, staff: staff._id, kind: 'recordings', received: 1, inserted: 1, duplicates: 0, failed: 0,
  });
  return { data: { id: recording.id, recordingId: recording.recordingId, status: recording.status }, message: 'Recording reference stored' };
}

async function uploadRecording(device, staff, file, body) {
  if (String(body.consentAccepted) !== 'true') {
    throw new AppError('Recording upload requires the employee to confirm consent on the phone', 422);
  }
  if (!file?.buffer?.length) throw new AppError('Choose an audio file the phone already saved', 422);
  if (!audioFile(file)) throw new AppError('Only an audio recording can be uploaded', 422);
  const eventId = String(body.androidEventId || '');
  let call = null;
  if (eventId) {
    // The app matched this file to one call, so nothing else may be guessed here.
    call = await CallLog.findOne({ device: device._id, androidEventId: eventId });
    if (!call) throw new AppError('The call of this recording was not found', 404);
  } else if (body.phone) {
    const phoneNormalized = normalizePhone(body.phone);
    if (isValidPhone(phoneNormalized)) {
      call = await CallLog.findOne({
        device: device._id,
        phoneNormalized,
        startedAt: { $gte: new Date(Date.now() - 6 * 60 * 60 * 1000) },
      }).sort({ startedAt: -1 });
    }
  }
  // File names repeat between phones, so a recording is known by its phone and call.
  const recordingId = `${device._id}:${eventId || body.recordingId || Date.now()}`;
  const previous = await CallRecording.findOne({ recordingKey: `sim:${recordingId}` }).select('+storageKey');
  if (previous?.storageKey && (!previous.storageKey.startsWith('local:') || recordingStore.openLocal(previous.storageKey))) {
    return { data: { id: previous.id, linked: Boolean(call) }, message: 'This recording is already stored' };
  }
  const storageKey = recordingStore.saveLocal(file.buffer, file.mimetype);
  let recording = previous;
  if (previous) {
    Object.assign(previous, { storageKey, mimeType: file.mimetype, byteSize: file.size, status: 'available' });
    await previous.save();
  } else {
    recording = await saveRecording({
      recordingId,
      provider: 'sim',
      call,
      // The phone may have changed hands since the call.
      staff: call && String(call.staff) !== String(staff._id) ? { _id: call.staff } : staff,
      device,
      accessReference: '',
      storageKey,
      mimeType: file.mimetype,
      byteSize: file.size,
      status: 'available',
      dataSource: 'android_sync',
    });
  }
  if (call && !call.recordingId) {
    call.recordingId = recording.recordingId;
    await call.save();
  }
  await recordAudit({
    user: staff._id, username: staff.username, action: 'recording.upload', module: 'recordings', recordId: recording.id,
    newValues: { recordingId: recording.recordingId, linked: Boolean(call), bytes: file.size },
  });
  return {
    data: { id: recording.id, linked: Boolean(call) },
    message: call ? 'Recording stored and linked to the matching call' : 'Recording stored. No single recent call matched, so it was not attached to a lead.',
  };
}

function audioFile(file) {
  const name = String(file?.originalname || '').toLowerCase();
  const type = String(file?.mimetype || '');
  return type.startsWith('audio/') || type === 'video/mp4' || /\.(mp3|m4a|aac|wav|ogg|amr|3gp|mp4)$/.test(name);
}

async function uploadStaffRecording(user, file, body, meta) {
  if (String(body.consentAccepted) !== 'true') {
    throw new AppError('Confirm that this recording may be stored before uploading it', 422);
  }
  if (!file?.buffer?.length) throw new AppError('Choose the recording file saved on this phone', 422);
  if (!audioFile(file)) throw new AppError('Choose an audio recording file', 422);
  let call = null;
  if (body.callId && mongoose.isValidObjectId(body.callId)) {
    call = await CallLog.findOne({ _id: body.callId, ...recordScope(user, { staff: 'staff' }) });
  }
  let leadId = call?.lead || null;
  if (!leadId && body.leadId && mongoose.isValidObjectId(body.leadId)) {
    const lead = await Lead.findOne({ _id: body.leadId, deletedAt: null, ...recordScope(user) });
    if (lead) leadId = lead._id;
  }
  const storageKey = recordingStore.saveLocal(file.buffer, file.mimetype || 'audio/mp4');
  const recording = await saveRecording({
    recordingId: storageKey.slice(6),
    provider: 'web',
    call,
    lead: leadId,
    staff: user,
    accessReference: '',
    storageKey,
    mimeType: file.mimetype || 'audio/mp4',
    byteSize: file.size,
    status: 'available',
    dataSource: 'manual',
  });
  if (call && !call.recordingId) {
    call.recordingId = recording.recordingId;
    await call.save();
  }
  await recordAudit({
    user: user._id, username: user.username, action: 'recording.upload', module: 'recordings', recordId: recording.id,
    newValues: { recordingId: recording.recordingId, linked: Boolean(call || leadId), bytes: file.size, source: 'web' },
    ...meta,
  });
  return {
    data: { id: recording.id, linked: Boolean(call || leadId) },
    message: 'Recording stored. It plays inside the CRM through a short private link.',
  };
}

async function queueDial(user, body) {
  const general = await getGeneral();
  const phoneNormalized = normalizePhone(body.phone, general.countryCode);
  if (!isValidPhone(phoneNormalized)) throw new AppError('Enter a valid phone number', 422);
  let staff = user;
  if (body.staffId && String(body.staffId) !== String(user._id)) {
    if (user.role === 'STAFF') throw new AppError('You can only queue a call on your own phone', 403);
    staff = await User.findOne({ _id: body.staffId, deletedAt: null, isActive: true, ...recordScope(user, { staff: '_id' }) });
    if (!staff) throw new AppError('Employee not found', 404);
  }
  const device = await AndroidDevice.findOne({ staff: staff._id, status: 'active' });
  if (!device) throw new AppError('This employee has not connected the Android app. The website cannot place the SIM call.', 422);
  const dial = await DialRequest.create({
    staff: staff._id,
    requestedBy: user._id,
    lead: body.leadId || undefined,
    phone: body.phone,
    phoneNormalized,
    contactName: body.contactName || '',
    provider: 'sim',
  });
  return { data: { id: dial.id, status: dial.status, provider: 'sim' }, message: 'Queued on the employee phone. They confirm the call, and it uses their SIM.', status: 201 };
}

async function claimDial(device, staff) {
  let dial = await DialRequest.findOne({ staff: staff._id, device: device._id, status: 'dialing' }).sort({ createdAt: 1 });
  if (!dial) {
    dial = await DialRequest.findOneAndUpdate(
      { staff: staff._id, status: 'pending' },
      { status: 'dialing', device: device._id, claimedAt: new Date() },
      { sort: { createdAt: 1 }, new: true }
    );
  }
  if (!dial) return { data: null, message: 'No call is waiting' };
  return {
    data: { id: dial.id, phone: dial.phoneNormalized, contactName: dial.contactName, leadId: dial.lead || null },
    message: 'Call is waiting for confirmation on the phone',
  };
}

async function finishDial(device, staff, id, body) {
  const dial = await DialRequest.findOne({ _id: id, staff: staff._id, device: device._id, status: 'dialing' });
  if (!dial) throw new AppError('This call request is no longer waiting', 404);
  dial.status = body.status;
  dial.failureReason = body.reason || '';
  dial.completedAt = new Date();
  await dial.save();
  return { data: { id: dial.id, status: dial.status }, message: 'Call request updated' };
}

async function createManual(user, body, meta) {
  const staff = body.staffId && hasPermission(user, 'calls.view') && user.role !== 'STAFF'
    ? await User.findById(body.staffId)
    : user;
  if (!staff) throw new AppError('Staff member not found', 404);
  if (!isElevated(user) && user.role !== 'STAFF' && String(staff.branch || '') !== String(user.branch || '')) {
    throw new AppError('Staff member not found', 404);
  }
  if (user.role === 'STAFF' && String(staff._id) !== String(user._id)) {
    throw new AppError('You can only record your own calls', 403);
  }
  const result = await recordCall({ staff, payload: body, dataSource: 'manual', actor: user });
  if (!result.ok) throw new AppError(result.message, 422);
  if (result.duplicate) throw new AppError('This call is already recorded', 409);
  await recordAudit({
    user: user._id, username: user.username, action: 'call.manual', module: 'calls', recordId: result.call.id,
    newValues: { phone: result.call.phoneNormalized, dataSource: 'manual' }, ...meta,
  });
  return { data: presentCall(result.call.toObject()), message: 'Manual call recorded', status: 201 };
}

function callFilter(user, query) {
  const filter = {};
  if (query.callType) filter.callType = query.callType;
  if (query.status) filter.status = query.status;
  if (query.dataSource) filter.dataSource = query.dataSource;
  if (query.matchStatus) filter.matchStatus = query.matchStatus;
  if (query.leadId && mongoose.isValidObjectId(query.leadId)) filter.lead = new mongoose.Types.ObjectId(query.leadId);
  if (query.phone) filter.phoneNormalized = normalizePhone(query.phone);
  if (query.staff && user.role !== 'STAFF' && mongoose.isValidObjectId(query.staff)) filter.staff = new mongoose.Types.ObjectId(query.staff);
  if (query.team && isElevated(user)) filter.team = query.team;
  if (query.branch && isElevated(user)) filter.branch = query.branch;
  if (query.from || query.to || query.dateFrom || query.dateTo) {
    filter.startedAt = {};
    const from = query.from || query.dateFrom;
    const to = query.to || query.dateTo;
    if (from) filter.startedAt.$gte = new Date(from);
    if (to) filter.startedAt.$lte = new Date(to);
  }
  if (query.q) {
    const digits = String(query.q).replace(/\D/g, '');
    const name = escapeRegex(String(query.q).trim());
    filter.$or = [
      { phoneNormalized: { $regex: escapeRegex(digits || query.q) } },
      { contactName: { $regex: name, $options: 'i' } },
    ];
  }
  return combine(filter, recordScope(user, { staff: 'staff' }));
}

function withoutDates(query) {
  const next = { ...query };
  delete next.from;
  delete next.to;
  delete next.dateFrom;
  delete next.dateTo;
  delete next.startDate;
  delete next.endDate;
  delete next.date;
  delete next.preset;
  return next;
}

async function callsInRange(user, query) {
  const timezone = (await getGeneral()).timezone;
  const range = viewRange(query, timezone);
  const filter = callFilter(user, withoutDates(query));
  const explicitRange = query.preset || query.startDate || query.endDate || query.dateFrom || query.dateTo || query.from || query.to || query.date;
  if (!query.leadId || explicitRange) filter.startedAt = { $gte: range.start, $lt: range.end };
  return { filter, range, timezone };
}

async function listCalls(user, query) {
  const { page, limit, skip } = paging(query);
  const { filter } = await callsInRange(user, query);
  const sort = sortFrom(query, ['startedAt', 'durationSeconds', 'status'], 'startedAt');
  const [rows, total] = await Promise.all([
    CallLog.find(filter).sort(sort).skip(skip).limit(limit)
      .populate('staff', 'name')
      .populate('lead', 'leadCode name')
      .lean(),
    CallLog.countDocuments(filter),
  ]);
  const presented = await attachRecordings(user, await attachAssignedLeads(rows));
  return { data: await wasted.attachToCalls(presented), meta: metaFor(page, limit, total) };
}

// A call was attended when somebody actually picked up.
const ATTENDED = { callType: { $ne: 'missed' }, $or: [{ status: 'connected' }, { durationSeconds: { $gt: 0 } }] };

/** Every call with the same number as `callId`, on all dates, within what the user may see. */
/** Dates chosen for one number. No dates means every call, and one empty side stays open. */
async function historyDates(query) {
  const from = query.startDate;
  const to = query.endDate;
  if (!from && !to && !query.preset) return {};
  const { timezone } = await getGeneral();
  const { start, end } = viewRange(query, timezone);
  if (from && !to) return { startedAt: { $gte: start } };
  if (to && !from) return { startedAt: { $lt: end } };
  return { startedAt: { $gte: start, $lt: end } };
}

async function numberHistory(user, callId, query) {
  const scope = recordScope(user, { staff: 'staff' });
  const call = await CallLog.findOne(combine({ _id: callId }, scope)).select('phoneNormalized').lean();
  if (!call?.phoneNormalized) throw new AppError('Call not found', 404);
  const phone = call.phoneNormalized;
  const everyCall = combine({ phoneNormalized: phone }, scope);
  const filter = combine(everyCall, await historyDates(query));
  const { page, limit, skip } = paging(query);
  const samePhone = { deletedAt: null, $or: [{ phoneNormalized: phone }, { alternatePhoneNormalized: phone }] };
  const [rows, total, outgoing, attended, answered, talk, named, leads, allLeads] = await Promise.all([
    CallLog.find(filter).sort({ startedAt: -1 }).skip(skip).limit(limit).populate('staff', 'name').lean(),
    CallLog.countDocuments(filter),
    CallLog.countDocuments(combine(filter, { callType: 'outgoing' })),
    CallLog.countDocuments(combine(filter, ATTENDED)),
    CallLog.countDocuments({ $and: [filter, ATTENDED, { callType: 'outgoing' }] }),
    CallLog.aggregate([{ $match: filter }, { $group: { _id: null, seconds: { $sum: '$durationSeconds' } } }]),
    CallLog.findOne(combine(everyCall, { contactName: { $nin: ['', null] } })).sort({ startedAt: -1 }).select('contactName').lean(),
    Lead.find(combine(samePhone, leadScope(user))).select('leadCode name status assignedTo').populate('assignedTo', 'name').limit(10).lean(),
    Lead.countDocuments(samePhone),
  ]);
  const statuses = await CustomLeadStatus.find({ key: { $in: leads.map((lead) => lead.status) } }).select('key label').lean();
  const isAttended = (row) => row.callType !== 'missed' && (row.status === 'connected' || row.durationSeconds > 0);
  return {
    data: {
      phoneDisplay: formatPhone(phone),
      contactName: named?.contactName || '',
      summary: {
        total,
        outgoing,
        incoming: total - outgoing,
        notAnswered: outgoing - answered,
        notAttended: (total - outgoing) - (attended - answered),
        talkSeconds: talk[0]?.seconds || 0,
      },
      leads: leads.map((lead) => ({
        id: String(lead._id), leadCode: lead.leadCode, name: lead.name, status: lead.status,
        statusLabel: statuses.find((row) => row.key === lead.status)?.label || '', assignedTo: lead.assignedTo?.name || '',
      })),
      hiddenLead: !leads.length && allLeads > 0,
      canAddLead: !allLeads && isValidPhone(phone),
      rows: (await attachRecordings(user, rows)).map((row) => ({
        audioId: row.audioId || '',
        id: String(row._id), startedAt: row.startedAt, callType: row.callType, attended: isAttended(row),
        durationSeconds: row.durationSeconds || 0, staffName: row.staff?.name || '—', notes: row.notes || '',
      })),
    },
    meta: metaFor(page, limit, total),
  };
}

async function summarizeCalls(match) {
  const [totals, uniqueRows, sources, longest] = await Promise.all([
    CallLog.aggregate([
      { $match: match },
      { $group: {
        _id: null,
        total: { $sum: 1 },
        outgoing: { $sum: { $cond: [{ $eq: ['$callType', 'outgoing'] }, 1, 0] } },
        incoming: { $sum: { $cond: [{ $eq: ['$callType', 'incoming'] }, 1, 0] } },
        missed: { $sum: { $cond: [{ $or: [{ $eq: ['$callType', 'missed'] }, { $eq: ['$status', 'missed'] }] }, 1, 0] } },
        connected: { $sum: { $cond: [{ $eq: ['$status', 'connected'] }, 1, 0] } },
        notConnected: { $sum: { $cond: [{ $in: ['$status', ['not_connected', 'no_answer']] }, 1, 0] } },
        rejected: { $sum: { $cond: [{ $eq: ['$status', 'rejected'] }, 1, 0] } },
        busy: { $sum: { $cond: [{ $eq: ['$status', 'busy'] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        duration: { $sum: '$durationSeconds' },
        longest: { $max: '$durationSeconds' },
        firstCall: { $min: '$startedAt' },
        lastCall: { $max: '$startedAt' },
      } },
    ]),
    CallLog.aggregate([
      { $match: match },
      { $group: { _id: '$phoneNormalized' } },
      { $count: 'count' },
    ]),
    CallLog.aggregate([
      { $match: match },
      { $group: { _id: '$dataSource', calls: { $sum: 1 }, duration: { $sum: '$durationSeconds' } } },
    ]),
    CallLog.findOne(match).sort({ durationSeconds: -1 }).select('durationSeconds phoneNormalized startedAt').lean(),
  ]);
  const row = totals[0] || {};
  const unique = uniqueRows[0]?.count || 0;
  const bySource = { android_sync: { calls: 0, duration: 0 }, manual: { calls: 0, duration: 0 }, demo_seed: { calls: 0, duration: 0 } };
  sources.forEach((source) => {
    bySource[source._id] = { calls: source.calls, duration: source.duration };
  });
  const connected = row.connected || 0;
  return {
    total: row.total || 0,
    outgoing: row.outgoing || 0,
    incoming: row.incoming || 0,
    missed: row.missed || 0,
    connected,
    notConnected: row.notConnected || 0,
    rejected: row.rejected || 0,
    busy: row.busy || 0,
    failed: row.failed || 0,
    connectionRate: row.total ? Math.round((connected / row.total) * 1000) / 10 : 0,
    uniqueNumbers: unique,
    repeatCalls: Math.max(0, (row.total || 0) - unique),
    totalDuration: row.duration || 0,
    averageDuration: connected ? Math.round((row.duration || 0) / connected) : 0,
    longest: row.longest || 0,
    firstCall: row.firstCall || null,
    lastCall: row.lastCall || null,
    bySource,
    longestCall: longest,
  };
}

async function analytics(user, query = {}) {
  const { filter: match, range, timezone } = await callsInRange(user, query);
  const [summary, hourly, daily, byStaff] = await Promise.all([
    summarizeCalls(match),
    CallLog.aggregate([
      { $match: match },
      { $group: {
        _id: { $dateToString: { format: '%H', date: '$startedAt', timezone } },
        count: { $sum: 1 },
        connected: { $sum: { $cond: [{ $eq: ['$status', 'connected'] }, 1, 0] } },
        duration: { $sum: '$durationSeconds' },
      } },
      { $sort: { _id: 1 } },
    ]),
    CallLog.aggregate([
      { $match: match },
      { $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$startedAt', timezone } },
        count: { $sum: 1 },
        duration: { $sum: '$durationSeconds' },
      } },
      { $sort: { _id: 1 } },
    ]),
    CallLog.aggregate([
      { $match: match },
      { $group: {
        _id: '$staff',
        total: { $sum: 1 },
        outgoing: { $sum: { $cond: [{ $eq: ['$callType', 'outgoing'] }, 1, 0] } },
        incoming: { $sum: { $cond: [{ $eq: ['$callType', 'incoming'] }, 1, 0] } },
        connected: { $sum: { $cond: [{ $eq: ['$status', 'connected'] }, 1, 0] } },
        missed: { $sum: { $cond: [{ $or: [{ $eq: ['$callType', 'missed'] }, { $eq: ['$status', 'missed'] }] }, 1, 0] } },
        duration: { $sum: '$durationSeconds' },
        lastCall: { $max: '$startedAt' },
        numbers: { $addToSet: '$phoneNormalized' },
      } },
      { $sort: { total: -1 } },
      { $limit: 200 },
    ]),
  ]);
  const staffIds = byStaff.map((row) => row._id);
  const people = await User.find({ _id: { $in: staffIds } }).select('name team').populate('team', 'name').lean();
  const peopleById = new Map(people.map((person) => [String(person._id), person]));
  return {
    data: {
      summary,
      timezone,
      period: { preset: range.preset, label: range.label, from: range.from, to: range.to, start: range.start, end: range.end },
      note: `${range.label} is read from the database. Android sync rows are device-verified call logs. Demo seed and manual rows are not device-verified.`,
      hourly: hourly.map((row) => ({ hour: row._id, count: row.count, connected: row.connected, duration: row.duration })),
      daily: daily.map((row) => ({ date: row._id, count: row.count, duration: row.duration })),
      staff: byStaff.map((row) => {
        const person = peopleById.get(String(row._id));
        const connectedCount = row.connected || 0;
        return {
          staffId: row._id,
          name: person?.name || 'Unknown',
          team: person?.team?.name || '',
          total: row.total,
          outgoing: row.outgoing || 0,
          incoming: row.incoming || 0,
          connected: connectedCount,
          missed: row.missed || 0,
          duration: row.duration || 0,
          averageDuration: connectedCount ? Math.round((row.duration || 0) / connectedCount) : 0,
          uniqueNumbers: (row.numbers || []).filter(Boolean).length,
          lastCall: row.lastCall || null,
        };
      }).filter((row) => !query.q || row.name.toLowerCase().includes(String(query.q).trim().toLowerCase())),
      activeEmployees: byStaff.length,
    },
  };
}

async function listContacts(user, query) {
  const { page, limit, skip } = paging(query);
  const filter = { ...recordScope(user, { staff: 'staff' }) };
  if (query.matchStatus) filter.matchStatus = query.matchStatus;
  if (query.q) {
    const q = escapeRegex(query.q);
    filter.$or = [{ name: { $regex: q, $options: 'i' } }, { phoneNormalized: { $regex: q.replace(/\D/g, '') || q } }];
  }
  const [rows, total] = await Promise.all([
    SyncedContact.find(filter).sort({ syncedAt: -1 }).skip(skip).limit(limit).populate('lead', 'leadCode name').populate('staff', 'name').lean(),
    SyncedContact.countDocuments(filter),
  ]);
  return { data: rows, meta: metaFor(page, limit, total) };
}

async function createLeadFromContact(user, id, meta) {
  const contact = await SyncedContact.findOne({ _id: id, ...recordScope(user, { staff: 'staff' }) });
  if (!contact) throw new AppError('Contact not found', 404);
  if (contact.lead && contact.matchStatus === 'matched') {
    throw new AppError('This contact already matches a lead. Open that lead instead of creating another.', 409);
  }
  const lead = await Lead.create({
    leadCode: await nextLeadCode(),
    name: contact.name || 'Unnamed contact',
    phone: contact.phone,
    phoneNormalized: contact.phoneNormalized,
    source: 'Device Contact',
    status: 'fresh',
    assignedTo: user._id,
    team: user.team,
    branch: user.branch,
    createdBy: user._id,
    bucketStatus: 'assigned',
    assignmentDate: new Date(),
    priority: 'medium',
  });
  contact.lead = lead._id;
  contact.matchStatus = 'matched';
  await contact.save();
  await addActivity({
    lead, type: 'lead_created', actor: user,
    description: 'Lead created from a synced device contact. Other contacts were not imported.',
  });
  await recordAudit({
    user: user._id, username: user.username, action: 'contact.create_lead', module: 'contacts', recordId: lead.id, ...meta,
  });
  return { data: lead, message: 'Lead created from the selected contact', status: 201 };
}

/** Adds the number of one call to Lead Management, for the employee who made the call. */
async function createLeadFromCall(user, id, body, meta) {
  const call = await CallLog.findOne(combine({ _id: id }, recordScope(user, { staff: 'staff' }))).select('phoneNormalized staff').lean();
  if (!call?.phoneNormalized) throw new AppError('Call not found', 404);
  const phone = call.phoneNormalized;
  const result = await createLead(user, { ...body, phone: `+${phone}`, assignedTo: call.staff }, meta);
  const leadId = result.data._id;
  // Earlier calls with this number now belong to the lead, so its history is complete.
  const unlinked = { phoneNormalized: phone, lead: null };
  const linked = { $set: { lead: leadId, matchStatus: 'matched', candidateLeadIds: [leadId] } };
  const calls = await CallLog.find(unlinked).select('startedAt').sort({ startedAt: 1 }).lean();
  await Promise.all([
    CallLog.updateMany(unlinked, linked),
    SyncedContact.updateMany(unlinked, linked),
    calls.length && Lead.updateOne({ _id: leadId }, {
      $set: { firstContactAt: calls[0].startedAt, lastContactedAt: calls[calls.length - 1].startedAt },
    }),
  ]);
  return { ...result, message: `${result.data.leadCode} added to Lead Management` };
}

/** Staff and team leaders hear only their own calls. Admin hears the branch, Owner and Super Admin everything. */
async function recordingScope(user) {
  if (isElevated(user)) return {};
  if (user.role !== 'ADMIN') return { staff: user._id };
  return { staff: { $in: await User.find({ branch: user.branch }).distinct('_id') } };
}

/** Adds the id of the stored audio to each call this user may listen to. */
async function attachRecordings(user, rows) {
  if (!rows.length || !hasPermission(user, 'recordings.view')) return rows;
  const found = await CallRecording.find({
    callLog: { $in: rows.map((row) => row._id) }, storageKey: { $nin: ['', null] }, ...await recordingScope(user),
  }).select('callLog').lean();
  const byCall = new Map(found.map((row) => [String(row.callLog), String(row._id)]));
  return rows.map((row) => ({ ...row, audioId: byCall.get(String(row._id)) || '' }));
}

const RECORDING_DAYS = Math.max(1, Number(process.env.RECORDING_DAYS) || 50);

async function removeExpiredRecordings(now = new Date()) {
  const old = await CallRecording.find({
    storageKey: /^local:/, createdAt: { $lt: new Date(now.getTime() - RECORDING_DAYS * 86400000) },
  }).select('+storageKey').limit(500);
  for (const row of old) {
    recordingStore.removeLocal(row.storageKey);
    if (row.callLog) await CallLog.updateOne({ _id: row.callLog, recordingId: row.recordingId }, { $unset: { recordingId: 1 } });
    await row.deleteOne();
  }
  return old.length;
}

async function listRecordings(user, query) {
  const { page, limit, skip } = paging(query);
  const filter = await recordingScope(user);
  if (query.recordingId) filter.recordingId = query.recordingId.trim();
  if (query.leadId) filter.lead = query.leadId;
  if (query.q) filter.recordingId = { $regex: escapeRegex(query.q.trim()), $options: 'i' };
  const [rows, total] = await Promise.all([
    CallRecording.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)
      .populate('staff', 'name')
      .populate('lead', 'leadCode name')
      .populate('callLog', 'phoneNormalized contactName startedAt durationSeconds')
      .lean(),
    CallRecording.countDocuments(filter),
  ]);
  return { data: rows.map((row) => ({ ...row, phoneDisplay: formatPhone(row.callLog?.phoneNormalized) })), meta: metaFor(page, limit, total) };
}

async function revealRecording(user, id, meta) {
  const recording = await CallRecording.findOne({ _id: id, ...await recordingScope(user) }).select('+accessReference');
  if (!recording) throw new AppError('Recording reference not found', 404);
  await recordAudit({
    user: user._id, username: user.username, action: 'recording.access', module: 'recordings', recordId: recording.id,
    newValues: { recordingId: recording.recordingId }, ...meta,
  });
  return {
    data: {
      id: recording.id,
      recordingId: recording.recordingId,
      provider: recording.provider,
      status: recording.status,
      accessReference: recording.accessReference || '',
      lead: recording.lead,
      staff: recording.staff,
    },
    message: 'Access recorded in the audit log',
  };
}

async function syncHistory(user, query) {
  const { page, limit, skip } = paging(query);
  const filter = { ...recordScope(user, { staff: 'staff' }) };
  const [rows, total] = await Promise.all([
    SyncBatch.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    SyncBatch.countDocuments(filter),
  ]);
  return { data: rows, meta: metaFor(page, limit, total) };
}

async function syncStatus(user) {
  const devices = await AndroidDevice.find({ staff: user._id }).lean();
  const last = await SyncBatch.findOne({ staff: user._id }).sort({ createdAt: -1 }).lean();
  return { data: { devices: devices.map((device) => ({ ...device, tokenHash: undefined })), lastBatch: last } };
}

async function employeeReport(user, staffId, query) {
  const person = await User.findOne({ _id: staffId, deletedAt: null, ...recordScope(user, { staff: '_id' }) }).select('name team branch');
  if (!person) throw new AppError('Employee not found', 404);
  const reportQuery = { ...query, staff: String(person._id) };
  const { filter: match, range, timezone } = await callsInRange(user, reportQuery);
  const [summary, daily, weekly, leads, followups] = await Promise.all([
    summarizeCalls(match),
    CallLog.aggregate([
      { $match: match },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$startedAt', timezone } }, count: { $sum: 1 }, connected: { $sum: { $cond: [{ $eq: ['$status', 'connected'] }, 1, 0] } }, duration: { $sum: '$durationSeconds' } } },
      { $sort: { _id: 1 } },
    ]),
    CallLog.aggregate([
      { $match: match },
      { $group: { _id: { $dateToString: { format: '%G-W%V', date: '$startedAt', timezone } }, count: { $sum: 1 }, duration: { $sum: '$durationSeconds' } } },
      { $sort: { _id: 1 } },
    ]),
    CallLog.aggregate([
      { $match: { ...match, lead: { $ne: null } } },
      { $group: { _id: '$lead', calls: { $sum: 1 }, duration: { $sum: '$durationSeconds' } } },
      { $sort: { calls: -1 } },
      { $limit: 8 },
    ]),
    FollowUp.countDocuments({ assignedTo: person._id, status: 'completed', completedAt: { $gte: range.start, $lt: range.end } }),
  ]);
  const leadDocs = await Lead.find({ _id: { $in: leads.map((row) => row._id) } }).select('name leadCode').lean();
  const leadById = new Map(leadDocs.map((lead) => [String(lead._id), lead]));
  return {
    data: {
      employee: { id: person._id, name: person.name },
      period: { label: range.label, from: range.from, to: range.to },
      summary: { ...summary, followupsCompleted: followups },
      daily: daily.map((row) => ({ date: row._id, count: row.count, connected: row.connected, duration: row.duration })),
      weekly: weekly.map((row) => ({ week: row._id, count: row.count, duration: row.duration })),
      leads: leads.map((row) => ({
        leadId: row._id,
        name: leadById.get(String(row._id))?.name || 'Lead',
        leadCode: leadById.get(String(row._id))?.leadCode || '',
        calls: row.calls,
        duration: row.duration,
      })),
    },
  };
}

async function addCallNote(user, id, body, meta) {
  const call = await CallLog.findOne({ _id: id, ...recordScope(user, { staff: 'staff' }) });
  if (!call) throw new AppError('Call not found', 404);
  call.notes = String(body.text || body.note || '').trim();
  await call.save();
  if (call.lead) {
    await addActivity({
      lead: call.lead, type: 'note_added', actor: user,
      description: `Call note: ${call.notes}`,
      metadata: { callId: call.id },
    });
  }
  await recordAudit({
    user: user._id, username: user.username, action: 'call.note', module: 'calls', recordId: call.id, ...meta,
  });
  return { data: presentCall(call.toObject()), message: 'Call note saved' };
}

async function playRecording(user, id, meta) {
  const recording = await CallRecording.findOne({ _id: id, ...await recordingScope(user) }).select('+accessReference +storageKey');
  if (!recording) throw new AppError('Recording not found', 404);
  const signed = await recordingStore.signPlayback(recording);
  await recordAudit({
    user: user._id, username: user.username, action: 'recording.play', module: 'recordings', recordId: recording.id,
    newValues: { recordingId: recording.recordingId, playable: signed.playable }, ...meta,
  });
  return {
    data: {
      id: recording.id,
      recordingId: recording.recordingId,
      status: recording.status,
      playable: signed.playable,
      url: signed.url,
      expiresIn: signed.expiresIn,
      reason: signed.reason,
    },
    message: signed.playable ? 'Playback link ready' : signed.reason,
  };
}

async function exportEmployees(user, query) {
  const result = await analytics(user, query);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = COMPANY.productName;
  const sheet = workbook.addWorksheet('Employees');
  const headers = ['Employee', 'Total calls', 'Outgoing', 'Incoming', 'Connected', 'Missed', 'Talk seconds', 'Average seconds', 'Unique numbers', 'Last call'];
  sheet.addRow(headers);
  result.data.staff.forEach((row) => sheet.addRow([
    row.name, row.total, row.outgoing, row.incoming, row.connected, row.missed, row.duration, row.averageDuration, row.uniqueNumbers, row.lastCall ? new Date(row.lastCall) : '',
  ]));
  return {
    download: {
      buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `calling-employees-${result.data.period.from}-to-${result.data.period.to}.xlsx`,
    },
  };
}

function integrations() {
  const storage = recordingStore.publicStatus();
  return {
    data: {
      manual: { ready: true, detail: 'Authorized staff can save a call from Call History. It is labeled manual and is not a device call log.' },
      android: { ready: true, detail: 'Install this website on the phone from the browser menu. That does not grant Android call-log permission. Tap Call to open the phone dialer, then save the result when you return. Reading the SIM call log still needs the separate Android app, which is not available to install right now.' },
      telephony: { ready: true, detail: 'On the phone, Call opens the normal dialer and uses the SIM. There is no paid calling service. The website cannot read the call log, so the result is saved only after you enter it.' },
      recordings: {
        ready: true,
        detail: storage.configured
          ? 'Private cloud storage is configured. The phone can also upload a recording its dialer already saved. Playback uses a short private link.'
          : 'The phone can upload a recording its dialer already saved. The file stays on this server and plays through a short private link. The app does not secretly record the call.',
      },
    },
  };
}

module.exports = {
  registerDevice,
  listDevices,
  revokeDevice,
  setContactSync,
  syncCalls,
  syncContacts,
  syncRecording,
  uploadRecording,
  uploadStaffRecording,
  queueDial,
  claimDial,
  finishDial,
  createManual,
  listCalls,
  numberHistory,
  analytics,
  summarizeCalls,
  listContacts,
  createLeadFromContact,
  createLeadFromCall,
  listRecordings,
  removeExpiredRecordings,
  revealRecording,
  playRecording,
  addCallNote,
  employeeReport,
  exportEmployees,
  integrations,
  syncHistory,
  syncStatus,
  recordCall,
  callFilter,
};
