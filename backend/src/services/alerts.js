const { AlertRule, Lead, FollowUp, User, Payment, RevenueOpportunity, Notification } = require('../models');
const { notify, notifyMany } = require('./notify');
const { measureTarget } = require('./metrics');
const { periodRange } = require('../utils/time');
const { getGeneral } = require('./settings');
const { POSITIVE_STATUSES, WON_STATUSES, LOST_STATUSES } = require('../config/constants');
const { Target } = require('../models');

const LEAD_FIELDS = 'leadCode name assignedTo branch team statusChangedAt';

function sameId(a, b) {
  return String(a || '') === String(b || '');
}

function recipientsForLead(lead, managers) {
  const ids = managers
    .filter((user) => user.role === 'OWNER' || user.role === 'SUPER_ADMIN'
      || (user.role === 'ADMIN' && sameId(user.branch, lead.branch))
      || (user.role === 'TEAM_LEADER' && sameId(user.team, lead.team)))
    .map((user) => user._id);
  if (lead.assignedTo) ids.unshift(lead.assignedTo);
  return [...new Set(ids.map(String))];
}

// Looks up which alerts already exist in one query and creates only the new ones.
async function alertLeads(leads, managers, build) {
  const wanted = leads.flatMap((lead) => {
    const input = build(lead);
    return recipientsForLead(lead, managers)
      .map((user) => ({ ...input, user, dedupeKey: `${user}:${input.dedupeKey}` }));
  });
  if (!wanted.length) return 0;
  const existing = new Set(await Notification.distinct('dedupeKey', { dedupeKey: { $in: wanted.map((row) => row.dedupeKey) } }));
  const fresh = wanted.filter((row) => !existing.has(row.dedupeKey));
  for (const row of fresh) await notify(row);
  return fresh.length;
}

async function scan() {
  const rules = await AlertRule.find({ enabled: true }).lean();
  const byKey = new Map(rules.map((rule) => [rule.key, rule]));
  const now = new Date();
  let created = 0;
  const managers = await User.find({
    isActive: true, deletedAt: null, role: { $in: ['OWNER', 'SUPER_ADMIN', 'ADMIN', 'TEAM_LEADER'] },
  }).select('role branch team').lean();

  const freshRule = byKey.get('fresh_uncontacted');
  if (freshRule) {
    const cutoff = new Date(now.getTime() - freshRule.threshold * 60000);
    const leads = await Lead.find({
      deletedAt: null, status: { $in: ['fresh', 'not_contacted'] }, firstContactAt: null, createdAt: { $lte: cutoff },
    }).sort({ createdAt: -1 }).limit(200).select(LEAD_FIELDS).lean();
    created += await alertLeads(leads, managers, (lead) => ({
      type: 'lead_inactivity', title: 'Fresh lead not contacted',
      body: `${lead.leadCode} ${lead.name} has had no contact.`, module: 'leads', recordId: String(lead._id), dedupeKey: `fresh:${lead._id}`,
    }));
  }

  const interested = byKey.get('interested_no_followup');
  if (interested) {
    const leads = await Lead.find({ deletedAt: null, status: 'interested', nextActionDueAt: null })
      .sort({ statusChangedAt: -1 }).limit(200).select(LEAD_FIELDS).lean();
    const pending = new Set((await FollowUp.distinct('lead', { lead: { $in: leads.map((lead) => lead._id) }, status: 'pending' })).map(String));
    created += await alertLeads(leads.filter((lead) => !pending.has(String(lead._id))), managers, (lead) => ({
      type: 'lead_inactivity', title: 'Interested lead needs a follow-up',
      body: `${lead.leadCode} ${lead.name}`, module: 'leads', recordId: String(lead._id), dedupeKey: `interested:${lead._id}`,
    }));
  }

  const demoRule = byKey.get('demo_no_next_action');
  if (demoRule) {
    const cutoff = new Date(now.getTime() - demoRule.threshold * 3600000);
    const leads = await Lead.find({
      deletedAt: null, status: 'demo_completed', statusChangedAt: { $lte: cutoff },
      $or: [{ nextActionTitle: '' }, { nextActionTitle: null }, { nextActionTitle: { $exists: false } }],
    }).sort({ statusChangedAt: -1 }).limit(200).select(LEAD_FIELDS).lean();
    created += await alertLeads(leads, managers, (lead) => ({
      type: 'lead_inactivity', title: 'Demo completed without a next action',
      body: `${lead.leadCode} ${lead.name}`, module: 'leads', recordId: String(lead._id), dedupeKey: `demo-next:${lead._id}`,
    }));
  }

  const paymentRule = byKey.get('payment_pending');
  if (paymentRule) {
    const cutoff = new Date(now.getTime() - paymentRule.threshold * 3600000);
    const leads = await Lead.find({ deletedAt: null, status: 'payment_pending', statusChangedAt: { $lte: cutoff } })
      .sort({ statusChangedAt: -1 }).limit(200).select(LEAD_FIELDS).lean();
    created += await alertLeads(leads, managers, (lead) => ({
      type: 'payment_pending', title: 'Payment still pending',
      body: `${lead.leadCode} has been pending since ${new Date(lead.statusChangedAt).toLocaleString()}`,
      module: 'leads', recordId: String(lead._id), dedupeKey: `payment:${lead._id}`,
    }));
  }

  const idle = byKey.get('lead_inactivity');
  if (idle) {
    const cutoff = new Date(now.getTime() - idle.threshold * 86400000);
    const leads = await Lead.find({
      deletedAt: null,
      status: { $nin: [...WON_STATUSES, ...LOST_STATUSES] },
      lastActivityAt: { $lte: cutoff },
    }).sort({ lastActivityAt: -1 }).limit(200).select(LEAD_FIELDS).lean();
    const day = now.toISOString().slice(0, 10);
    created += await alertLeads(leads, managers, (lead) => ({
      type: 'lead_inactivity', title: 'Lead has gone quiet',
      body: `${lead.leadCode} ${lead.name} has no recent activity.`, module: 'leads', recordId: String(lead._id), dedupeKey: `idle:${lead._id}:${day}`,
    }));
  }

  const unworked = byKey.get('staff_unworked_leads');
  if (unworked) {
    const grouped = await Lead.aggregate([
      { $match: { deletedAt: null, assignedTo: { $ne: null }, status: { $in: ['fresh', 'not_contacted'] }, lastContactedAt: null } },
      { $group: { _id: '$assignedTo', count: { $sum: 1 } } },
      { $match: { count: { $gte: unworked.threshold } } },
    ]);
    for (const row of grouped) {
      const staff = await User.findById(row._id);
      if (!staff) continue;
      const day = now.toISOString().slice(0, 10);
      await notifyMany([staff._id, staff.manager], {
        type: 'staff_alert', title: 'Too many unworked leads',
        body: `${staff.name} has ${row.count} leads that have not been contacted.`, module: 'staff', recordId: staff.id,
        dedupeKey: `unworked:${staff.id}:${day}`,
      });
      created += 1;
    }
  }

  const below = byKey.get('staff_below_target');
  if (below) {
    const general = await getGeneral();
    const range = periodRange('day', general.timezone, now);
    const hour = now.getUTCHours();
    if (hour >= 8) {
      const targets = await Target.find({ isActive: true, type: 'daily_calls', assigneeType: 'staff' });
      const day = now.toISOString().slice(0, 10);
      for (const target of targets) {
        const actual = await measureTarget(target, range);
        const pct = target.value ? (actual / target.value) * 100 : 0;
        if (pct < below.threshold) {
          await notify({
            user: target.staff, type: 'target_warning', title: 'Daily call target is behind',
            body: `${actual} of ${target.value} calls so far today.`, module: 'targets', recordId: target.id,
            dedupeKey: `target:${target.staff}:${day}`,
          });
          created += 1;
        }
      }
    }
  }

  return { created };
}

async function listRules() {
  const rules = await AlertRule.find().sort({ key: 1 }).lean();
  return { data: rules };
}

module.exports = { scan, listRules };
