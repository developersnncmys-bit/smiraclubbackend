const router = require('express').Router();

/**
 * Every module hangs off /api. The admin panel talks to exactly these, and
 * nothing here knows the panel exists.
 */
router.use('/auth', require('./auth.routes'));
router.use('/users', require('./user.routes'));
router.use('/attendance', require('./attendance.routes'));
router.use('/roles', require('./role.routes'));

router.use('/leads', require('./lead.routes'));

// What changed, cheaply — so the panel only re-downloads lists that did.
router.get('/sync/versions', require('../middleware/auth').protect, require('../controllers/sync.controller').versions);
router.use('/tasks', require('./task.routes'));
router.use('/customers', require('./customer.routes'));

router.use('/membership-plans', require('./membershipPlan.routes'));
router.use('/memberships', require('./membership.routes'));

router.use('/bookings', require('./booking.routes'));
router.use('/tickets', require('./ticket.routes'));
router.use('/partners', require('./partner.routes'));
router.use('/inventory', require('./inventory.routes'));

router.use('/payments', require('./payment.routes'));
router.use('/invoices', require('./invoice.routes'));
router.use('/refunds', require('./refund.routes'));
router.use('/expenses', require('./expense.routes'));
router.use('/approvals', require('./approval.routes'));

router.use('/whatsapp', require('./whatsapp.routes'));
router.use('/automations', require('./automation.routes'));

router.use('/rewards', require('./reward.routes'));
router.use('/referrals', require('./referral.routes'));
router.use('/offers', require('./offer.routes'));
router.use('/blogs', require('./blog.routes'));
router.use('/home-offers', require('./homeOffer.routes'));
router.use('/home-banners', require('./homeBanner.routes'));

router.use('/dashboard', require('./dashboard.routes'));
router.use('/reports', require('./report.routes'));
router.use('/revenue', require('./revenue.routes'));
router.use('/audit-logs', require('./auditLog.routes'));

// Partners sign in here, and only here. See middleware/partnerAuth.js.
router.use('/partner-portal', require('./partnerPortal.routes'));
router.use('/uploads', require('./upload.routes'));
router.use('/settings', require('./setting.routes'));
router.use('/scheduled-reports', require('./scheduledReport.routes'));

// AdsEra tells us about WhatsApp messages here (checked by its x-secret header).
router.post('/adsera/webhook', require('../controllers/adseraWebhook.controller').receive);

// A membership's invoice, opened from the link on WhatsApp (signed, no sign-in).
router.get('/invoice/m/:id/:token', async (req, res) => {
  const inv = require('../helpers/membershipInvoice');
  try {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id) || !inv.validToken(req.params.id, req.params.token)) return res.status(404).send('Invoice not found');
    const m = await require('../models/Membership').findById(req.params.id).lean();
    if (!m) return res.status(404).send('Invoice not found');
    const html = inv.page(m, await inv.detailsFor(m));
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src-attr 'unsafe-inline'; img-src data: https:");
    res.set('Cache-Control', 'private, no-store');
    res.type('html').send(html);
  } catch (err) {
    res.status(500).send('Could not open the invoice');
  }
});
// Send the membership's WhatsApp (with its invoice link) again, from the panel.
router.post('/memberships/:id/send-invoice', require('../middleware/auth').protect, async (req, res) => {
  try {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(404).json({ success: false, message: 'Not found' });
    const m = await require('../models/Membership').findById(req.params.id).lean();
    if (!m) return res.status(404).json({ success: false, message: 'Membership not found' });
    if (!m.phone) return res.status(400).json({ success: false, message: 'No phone number on this membership' });
    const ok = await require('../helpers/notify').membershipActivated(m);
    if (!ok) return res.status(502).json({ success: false, message: 'WhatsApp did not take it — check that automatic messages are on' });
    res.json({ success: true, message: `Invoice sent to ${m.name} on WhatsApp` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});
router.get('/memberships/:id/invoice-link', require('../middleware/auth').protect, async (req, res) => {
  if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(404).json({ success: false, message: 'Not found' });
  res.json({ success: true, data: { url: require('../helpers/membershipInvoice').linkFor({ _id: req.params.id }) } });
});

// Facebook and Instagram lead forms (Meta Lead Ads). See controllers/metaLeads.controller.js.
const metaLeads = require('../controllers/metaLeads.controller');
router.get('/meta/webhook', metaLeads.verify);
router.post('/meta/webhook', metaLeads.receive);
router.get('/meta/status', require('../middleware/auth').protect, metaLeads.status);

// What the public website sends in, with nobody signed in.
router.use('/website', require('./website.routes'));

/** A map of what is on offer, handy when wiring the panel up later. */
router.get('/', (req, res) => {
  res.json({
    success: true,
    service: 'Smira Club API',
    modules: [
      'auth', 'users', 'attendance', 'roles', 'leads', 'tasks', 'customers',
      'membership-plans', 'memberships', 'bookings', 'tickets', 'partners',
      'inventory', 'payments', 'invoices', 'refunds', 'expenses', 'approvals',
      'whatsapp', 'automations', 'rewards', 'referrals', 'offers', 'blogs', 'home-offers', 'home-banners',
      'dashboard', 'reports', 'revenue', 'audit-logs', 'partner-portal', 'website', 'uploads', 'settings', 'scheduled-reports',
    ],
  });
});

module.exports = router;
