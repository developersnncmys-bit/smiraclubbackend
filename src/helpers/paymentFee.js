/**
 * The processing fee on an online membership payment: 2.36% on top of the
 * price (PAYMENT_FEE_PERCENT in .env changes it; 0 turns it off). Whole rupees.
 */
const rate = () => {
  const v = Number(process.env.PAYMENT_FEE_PERCENT);
  return (Number.isFinite(v) && v >= 0 ? v : 2.36) / 100;
};

const feeFor = (amount) => Math.round(Math.max(0, Number(amount) || 0) * rate());

module.exports = { feeFor, rate };
