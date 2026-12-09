const router = require('express').Router();
const { protect, can } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const c = require('../controllers/lead.controller');

router.use(protect);

router.get('/stages', c.stages);
router.put('/stages', can('Settings', 'edit'), c.saveStages);
router.get('/funnel', can('CRM', 'view'), c.funnel);
router.get('/lost-analysis', can('CRM', 'view'), c.lostAnalysis);
router.get('/by-source', can('CRM', 'view'), c.bySource);
router.get('/today', can('CRM', 'view'), c.today);
router.get('/given-today', can('CRM', 'view'), c.givenToday);
router.post('/assign', can('CRM', 'assign'), c.assign);
router.post('/import', can('CRM', 'create'), c.importLeads);
router.post('/bulk', can('CRM', 'edit'), c.bulkUpdate);
router.post('/bulk-delete', can('CRM', 'delete'), c.bulkDelete);

router
  .route('/')
  .get(can('CRM', 'view'), c.list)
  .post(can('CRM', 'create'), validate({ name: 'required', phone: 'required' }), c.create);

router.patch('/:id/stage', can('CRM', 'edit'), validate({ status: 'required' }), c.moveStage);
router.post('/:id/activity', can('CRM', 'edit'), validate({ text: 'required' }), c.addActivity);
router.patch('/:id/assign', can('CRM', 'assign'), c.assign);
router.post('/:id/convert', can('CRM', 'edit'), c.convert);
// Coupons Sales gives this lead (shown to them only on the website).
router.get('/:id/coupons', can('CRM', 'view'), c.coupons);
router.post('/:id/coupons', can('CRM', 'edit'), c.giveCoupon);
router.delete('/:id/coupons/:offer', can('CRM', 'edit'), c.takeBackCoupon);

router
  .route('/:id')
  .get(can('CRM', 'view'), c.getOne)
  .patch(can('CRM', 'edit'), c.update)
  .delete(can('CRM', 'delete'), c.remove);

module.exports = router;
