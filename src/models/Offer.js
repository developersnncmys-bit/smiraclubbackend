const mongoose = require('mongoose');
const { withCode } = require('../helpers/ids');

/** A promotion the desk can put in front of a customer. */
const offerSchema = new mongoose.Schema(
  {
    code: { type: String, unique: true, index: true },
    name: { type: String, required: true },
    couponCode: { type: String, uppercase: true, trim: true },
    description: String,

    kind: { type: String, enum: ['Percent off', 'Flat off', 'Free night', 'Upgrade', 'Gift'], default: 'Percent off' },
    value: { type: Number, default: 0 },
    maxDiscount: { type: Number, default: 0 },
    minSpend: { type: Number, default: 0 },

    appliesTo: [String],
    /** Membership plans (their codes) the coupon is for. Empty = every plan. */
    plans: [String],
    segments: [String],
    channels: [String],

    startsOn: Date,
    endsOn: Date,
    usageLimit: { type: Number, default: 0 },
    used: { type: Number, default: 0 },

    status: { type: String, enum: ['Draft', 'Live', 'Paused', 'Expired'], default: 'Draft', index: true },

    /**
     * Who the coupon is for.
     *
     * Everyone: listed on the website for any visitor, and any code typed
     * works. Given: listed only for the customers Sales handed it to from
     * the lead's page, and refused for any other number — so a code passed
     * round does not work for somebody it was not given to.
     */
    audience: { type: String, enum: ['Everyone', 'Given'], default: 'Everyone' },
    /** The numbers a Given coupon was handed to (ten digits), and by whom. */
    givenTo: [
      {
        _id: false,
        phone: { type: String, index: true },
        lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead' },
        by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        byName: String,
        at: { type: Date, default: Date.now },
      },
    ],

    /**
     * A flash offer: a partner's own short discount on their own listing.
     *
     * It is an ordinary offer in every other respect, so it shows on the
     * desk's Offers page beside the ones the desk wrote. What makes it its
     * own thing is who raised it and what it is against: a partner cutting
     * their own rate for a few hours needs nobody's approval, because the
     * only price it can move is theirs.
     */
    flash: { type: Boolean, default: false, index: true },
    partner: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', index: true },
    listing: { type: mongoose.Schema.Types.ObjectId, ref: 'InventoryItem' },
    raisedBy: { type: String, enum: ['Partner', 'Desk', ''], default: '' },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

withCode(offerSchema, 'OFR', { pad: 3, start: 0 });

module.exports = mongoose.model('Offer', offerSchema);
