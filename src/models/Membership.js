const mongoose = require('mongoose');
const { MEMBERSHIP_STATUSES, ACTIVATION_STAGES, MOVEMENTS } = require('../config/constants');
const { withCode, withPayRef } = require('../helpers/ids');
const { balanceOf, paymentStatus } = require('../helpers/money');

/**
 * Somebody's membership: what they bought, what they have paid, where the
 * activation got to, what they have used, and when it renews.
 */
const membershipSchema = new mongoose.Schema(
  {
    code: { type: String, unique: true, index: true },
    /**
     * What a payment gateway is told this is for. Unique and not
     * guessable, unlike the code above — see withPayRef.
     */
    payRef: { type: String, unique: true, sparse: true, index: true },


    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
    name: { type: String, required: true },
    phone: String,
    email: String,
    city: String,
    branch: String,

    plan: { type: mongoose.Schema.Types.ObjectId, ref: 'MembershipPlan', required: true },
    planName: String,
    members: { type: Number, default: 1 },

    /**
     * The privileges this member chose, by key.
     *
     * A plan says how many a member may hold; this is which ones they
     * took. They were written into the timeline as a sentence and then
     * forgotten, so the website could never tell whether the service
     * somebody was booking was one they had paid for.
     */
    privileges: [String],

    /** The welcome gifts they picked, by name, for the same reason. */
    gifts: [String],

    /** Whether they asked for the membership to be shareable. */
    sharing: { type: Boolean, default: false },
    movement: { type: String, enum: MOVEMENTS, default: 'New' },

    source: String,
    receivedOn: { type: Date, default: Date.now },
    startedOn: Date,
    expiresOn: { type: Date, index: true },

    amount: { type: Number, default: 0 },
    /** The online payment processing fee charged on top (2.36%), not part of the membership price. */
    processingFee: { type: Number, default: 0 },
    discount: { type: Number, default: 0 },
    tax: { type: Number, default: 0 },
    paid: { type: Number, default: 0 },
    refund: { type: Number, default: 0 },

    /**
     * The handle they said they would pay from.
     *
     * Nothing is charged on the website — there is no gateway yet — so
     * this is not a payment, it is a lead on how to collect one. A
     * membership stays off the Members list until the money is in, and
     * this is what the desk raises the request against.
     */
    upiId: { type: String, trim: true, maxlength: 80 },

    /**
     * What the member says they paid, and where to.
     *
     * There is no gateway, so nothing here is proof of anything — it is
     * the reference their UPI app showed them, kept so the desk can find
     * the payment in the account rather than ringing to ask. The
     * membership stays pending until somebody has actually seen it land.
     */
    paymentRef: { type: String, trim: true, maxlength: 40 },
    paidTo: { type: String, trim: true, maxlength: 80 },
    /** How they chose to pay, so the desk sends the right link. */
    paidVia: { type: String, enum: ['UPI', 'Card', 'Netbanking', 'Razorpay', ''], default: '' },

    /** SCS-1, SCG-4… by tier, given once it is paid (helpers/memberId.js). */
    memberId: { type: String, index: true, sparse: true },

    /** The Razorpay order the website opened for it, and the payment that settled it. */
    razorpayOrderId: { type: String, index: true, sparse: true },
    razorpayPaymentId: { type: String, index: true, sparse: true },

    status: { type: String, enum: MEMBERSHIP_STATUSES, default: 'New', index: true },

    expert: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    fieldOfficer: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    /** Sold → payment → documents → activated, with who did what. */
    activation: {
      stage: { type: String, enum: ACTIVATION_STAGES, default: 'Sold' },
      activatedOn: Date,
      deadline: Date,
      contacted: { type: Boolean, default: false },
      explained: { type: Boolean, default: false },
      documents: { type: Boolean, default: false },
      giftGiven: { type: Boolean, default: false },
    },

    /** 90 → 60 → 30 → 15 → 7 days, then expired. */
    renewal: {
      stage: {
        type: String,
        enum: ['—', 'Not started', 'Reminded', 'In discussion', 'Offer sent', 'Renewed', 'Renewal lost'],
        default: '—',
      },
      offer: String,
      probability: { type: Number, default: 0 },
      assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      lastContactAt: Date,
      nextFollowUpAt: Date,
    },

    /** What the plan gave them, and how much is left. */
    benefits: [
      {
        name: String,
        total: { type: Number, default: 0 },
        used: { type: Number, default: 0 },
        expiresOn: Date,
        _id: false,
      },
    ],
    saving: { type: Number, default: 0 },

    timeline: [{ step: String, at: Date, note: String, _id: false }],

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

withCode(membershipSchema, 'MSU', { pad: 3, start: 0 });
withPayRef(membershipSchema);

// A paid membership gets its Member ID on the save that makes it paid.
membershipSchema.pre('save', async function giveMemberId(next) {
  try {
    const { isPaidMembership, nextMemberId } = require('../helpers/memberId');
    if (!this.memberId && this.status !== 'Cancelled' && isPaidMembership(this)) {
      this.memberId = await nextMemberId(this.planName);
    }
    next();
  } catch (err) {
    next(err);
  }
});

membershipSchema.index({ name: 'text', phone: 'text', planName: 'text' });
membershipSchema.index({ status: 1, expiresOn: 1, expert: 1 });

membershipSchema.virtual('pending').get(function pending() {
  return balanceOf({ amount: this.amount, paid: this.paid });
});

membershipSchema.virtual('paymentStatus').get(function status() {
  return paymentStatus({ amount: this.amount, paid: this.paid });
});

/** Days to expiry — negative once it has lapsed. */
membershipSchema.virtual('daysLeft').get(function daysLeft() {
  if (!this.expiresOn) return null;
  return Math.round((this.expiresOn.getTime() - Date.now()) / 86400000);
});

membershipSchema.virtual('benefitsUsed').get(function used() {
  const list = this.benefits || [];
  const total = list.reduce((s, b) => s + Number(b.total || 0), 0);
  const spent = list.reduce((s, b) => s + Number(b.used || 0), 0);
  return total ? Math.round((spent / total) * 100) : 0;
});

/** Expiring soon and expired look after themselves. */
membershipSchema.pre('save', function trackExpiry(next) {
  if (this.expiresOn && ['Active', 'Expiring soon', 'Expired'].includes(this.status)) {
    const days = Math.round((this.expiresOn.getTime() - Date.now()) / 86400000);
    if (days < 0) this.status = 'Expired';
    else if (days <= 45) this.status = 'Expiring soon';
    else this.status = 'Active';
  }
  next();
});

// WhatsApp to the member the moment their membership becomes Active.
const { watchChanges } = require('../helpers/watchChanges');
watchChanges(membershipSchema, ['status'], (doc, info) => {
  if (doc.status === 'Active' && (info.isNew || info.changed.includes('status'))) return require('../helpers/notify').membershipActivated(doc);
  return undefined;
});

/** Which dated WhatsApp messages have gone (helpers/lifecycle.js), so each goes once. */
membershipSchema.add({ notices: mongoose.Schema.Types.Mixed });

module.exports = mongoose.model('Membership', membershipSchema);
