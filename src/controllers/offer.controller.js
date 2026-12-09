const Offer = require('../models/Offer');
const ApiError = require('../helpers/ApiError');
const catchAsync = require('../helpers/catchAsync');
const { crud } = require('../helpers/crud');

/**
 * Who a coupon was given to is changed only from the lead's page (Give /
 * Take back), never by saving the coupon itself — an edit made from a copy
 * opened before somebody gave it out must not wipe that out.
 */
const withoutGiven = (body = {}) => {
  const { givenTo, ...rest } = body;
  return rest;
};

const base = crud(Offer, {
  name: 'Offer',
  searchable: ['name', 'couponCode', 'code'],
  beforeCreate: (body) => withoutGiven(body),
  beforeUpdate: (body) => withoutGiven(body),
});

exports.list = base.list;
exports.getOne = base.getOne;
exports.create = base.create;
exports.update = base.update;
exports.remove = base.remove;

/** Checking a coupon before it is honoured. */
exports.validateCoupon = catchAsync(async (req, res) => {
  const code = String(req.params.couponCode || '').toUpperCase();
  const offer = await Offer.findOne({ couponCode: code });
  if (!offer) throw ApiError.notFound('No offer with that code');

  const now = new Date();
  const problems = [];
  if (offer.status !== 'Live') problems.push('That offer is not live');
  const dates = require('../helpers/offerDays').inDates(offer, now);
  if (dates === 'not-started') problems.push('That offer has not started yet');
  if (dates === 'ended') problems.push('That offer has run out');
  if (offer.usageLimit && offer.used >= offer.usageLimit) problems.push('That offer has been used up');

  const spend = Number(req.query.spend || 0);
  if (offer.minSpend && spend < offer.minSpend) problems.push(`It needs a minimum spend of ${offer.minSpend}`);

  let discount = 0;
  if (!problems.length) {
    discount = offer.kind === 'Percent off' ? Math.round((spend * offer.value) / 100) : offer.value;
    if (offer.maxDiscount) discount = Math.min(discount, offer.maxDiscount);
  }

  res.json({ success: true, data: { valid: !problems.length, problems, offer, discount } });
});

exports.redeem = catchAsync(async (req, res) => {
  const offer = await Offer.findByIdAndUpdate(req.params.id, { $inc: { used: 1 } }, { new: true });
  if (!offer) throw ApiError.notFound('Offer not found');
  res.json({ success: true, data: offer });
});
