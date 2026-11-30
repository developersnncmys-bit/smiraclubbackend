const AutomationRule = require('../models/AutomationRule');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../helpers/ApiError');
const catchAsync = require('../helpers/catchAsync');
const { crud } = require('../helpers/crud');
const { record } = require('../helpers/audit');
const { AUTOMATION_TRIGGERS, OPERATORS } = require('../config/constants');
const leadAutomation = require('../helpers/leadAutomation');

// A rule that assigns starts handing out waiting leads as soon as it is saved or on.
const fillSoon = (rule, req) => leadAutomation.fill(rule._id, req).catch((err) => console.warn('Lead fill failed:', err.message));

const base = crud(AutomationRule, {
  name: 'Automation rule',
  searchable: ['name', 'when', 'code'],
  afterUpdate: async (doc, req) => { await fillSoon(doc, req); },
});

exports.list = base.list;
exports.getOne = base.getOne;
exports.update = base.update;
exports.remove = base.remove;

/** WHEN → IF → THEN → WAIT → THEN → ELSE, validated before it is saved. */
exports.create = catchAsync(async (req, res) => {
  const { when, steps = [] } = req.body;
  if (!AUTOMATION_TRIGGERS.includes(when)) {
    throw ApiError.badRequest(`when has to be one of the ${AUTOMATION_TRIGGERS.length} triggers`);
  }
  if (!steps.length) throw ApiError.badRequest('A rule that does nothing is not a rule — add a step');

  const rule = await AutomationRule.create({ ...req.body, createdBy: req.user._id });
  await record(req, 'create', 'Automation rule', rule._id, `${rule.name} created`);
  await fillSoon(rule, req);
  res.status(201).json({ success: true, data: rule });
});

exports.toggle = catchAsync(async (req, res) => {
  const rule = await AutomationRule.findById(req.params.id);
  if (!rule) throw ApiError.notFound('Rule not found');

  rule.status = rule.status === 'On' ? 'Off' : 'On';
  await rule.save();

  await record(req, 'update', 'Automation rule', rule._id, `${rule.name} switched ${rule.status.toLowerCase()}`);
  if (rule.status === 'On') await fillSoon(rule, req);
  res.json({ success: true, data: rule });
});

/**
 * Running one by hand. The real engine would be a worker reading the same
 * rule — this is the manual trigger the sheet lists among its 26.
 */
exports.run = catchAsync(async (req, res) => {
  const rule = await AutomationRule.findById(req.params.id);
  if (!rule) throw ApiError.notFound('Rule not found');
  if (rule.status !== 'On') throw ApiError.badRequest('That rule is switched off');

  // A rule that assigns: hand out the leads nobody has, up to each person's number.
  if ((rule.steps || []).some((s) => s.type === 'Assign to')) {
    const { given, done } = await leadAutomation.fill(rule._id, req);
    if (!given) {
      // Still a run: show it ran and why nothing went.
      await AutomationRule.updateOne({ _id: rule._id }, { $inc: { runs: 1 }, $set: { lastRunAt: new Date() } });
      await record(req, 'run', 'Automation rule', rule._id, `${rule.name} run by hand — nothing handed out: ${done.join(', ')}`);
    }
    const fresh = await AutomationRule.findById(rule._id);
    return res.json({
      success: true,
      message: given ? `${given} lead(s) handed out — ${done.join(', ')}` : `Nothing handed out — ${done.join(', ') || 'no leads waiting'}`,
      data: fresh,
    });
  }

  rule.runs += 1;
  rule.completed += 1;
  rule.lastRunAt = new Date();
  await rule.save();

  await record(req, 'run', 'Automation rule', rule._id, `${rule.name} run by hand`);
  res.json({ success: true, message: 'Run', data: rule });
});

/** What the builder can be pointed at. */
exports.options = catchAsync(async (req, res) => {
  res.json({ success: true, data: { triggers: AUTOMATION_TRIGGERS, operators: OPERATORS } });
});

/** Every automated action, which the sheet asks to be logged. */
exports.history = catchAsync(async (req, res) => {
  const rows = await AuditLog.find({ entity: 'Automation rule' })
    .sort('-createdAt')
    .limit(Number(req.query.limit) || 0)
    .lean();
  res.json({ success: true, data: rows });
});

/* -- The 6-day WhatsApp follow-up -------------------------------------------- */
const drip = require('../helpers/followupDrip');

exports.followupRead = catchAsync(async (req, res) => {
  const [config, counts] = await Promise.all([drip.config(), drip.counts()]);
  res.json({ success: true, data: { config, counts } });
});

exports.followupSave = catchAsync(async (req, res) => {
  const config = await drip.save(req.body || {}, req.user?._id);
  await record(req, 'update', 'Setting', undefined, `6-day follow-up ${config.enabled ? 'on' : 'off'}`);
  res.json({ success: true, data: { config, counts: await drip.counts() } });
});

/**
 * The last WhatsApp deliveries from AdsEra, short — to see whether Meta's
 * ad details (the referral) come with them, so a Click-to-WhatsApp ad can
 * be traced to its campaign.
 */
exports.webhookSamples = catchAsync(async (req, res) => {
  const Setting = require('../models/Setting');
  const { referralOf } = require('../helpers/leadSource');
  const row = await Setting.findOne({ key: 'adseraWebhookSamples' }).lean();
  const list = (Array.isArray(row?.value) ? row.value : []).slice().reverse().map((s) => {
    const d = s.body?.data || {};
    const ten = String(d.contact || d.phone || '').replace(/\D/g, '').slice(-10);
    const ref = referralOf(d);
    return {
      at: s.at,
      event: s.body?.event || '',
      from: ten ? `xxxxxx${ten.slice(-4)}` : '',
      text: String(d.text?.body || d.preview || '').slice(0, 120),
      adDetails: Boolean(ref),
      ad: ref ? { source: ref.source, headline: ref.campaign, adId: ref.adId } : null,
      fields: Object.keys(d).slice(0, 30),
    };
  });
  res.json({ success: true, data: list });
});
