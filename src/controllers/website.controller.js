const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const Booking = require('../models/Booking');
const Ticket = require('../models/Ticket');
const { TICKET_CATEGORIES } = require('../config/constants');
const Customer = require('../models/Customer');
const User = require('../models/User');
const Membership = require('../models/Membership');
const MembershipPlan = require('../models/MembershipPlan');
const InventoryItem = require('../models/InventoryItem');
const Offer = require('../models/Offer');
const Blog = require('../models/Blog');
const HomeOffer = require('../models/HomeOffer');
const HomeBanner = require('../models/HomeBanner');
const Reward = require('../models/Reward');
const Referral = require('../models/Referral');
const ApiError = require('../helpers/ApiError');
const catchAsync = require('../helpers/catchAsync');
const { sellingRate, memberRate } = require('../helpers/money');
const { couponFor, redeemCoupon, tenDigits: couponDigits } = require('../helpers/coupons');

/**
 * The signed-in member's number, if the request carries a member sign-in.
 *
 * A coupon Sales gave to one customer is checked against the number they
 * proved with a one-time code — not a number typed into a form, which
 * anybody could type. No sign-in, or a bad one, is simply no number.
 */
async function signedInPhone(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return '';
  try {
    const payload = require('jsonwebtoken').verify(header.slice(7), process.env.JWT_SECRET);
    if (payload.kind !== 'member') return '';
    const member = await Customer.findById(payload.sub).select('phone').lean();
    return member ? couponDigits(member.phone) : '';
  } catch {
    return '';
  }
}

/**
 * Who picks up what the website sends.
 *
 * Work with no owner is only visible to the few roles that see everything,
 * so a branch or team manager never found the website's enquiries at all.
 * Each one now goes to whoever on the sales desk has the fewest new leads,
 * which puts it in front of them and their managers straight away.
 * WEBSITE_DESK names a different department if the sales desk is not the one.
 */
async function pickDeskOwner() {
  const department = process.env.WEBSITE_DESK || 'Sales desk';
  const desk = await User.find({ department, status: 'Active' }).select('_id').lean();
  if (!desk.length) return undefined;

  const load = await Lead.aggregate([
    { $match: { owner: { $in: desk.map((u) => u._id) }, status: 'New' } },
    { $group: { _id: '$owner', n: { $sum: 1 } } },
  ]);
  const open = Object.fromEntries(load.map((l) => [String(l._id), l.n]));
  const newLeads = (u) => open[String(u._id)] || 0;
  return desk.reduce((best, u) => (newLeads(u) < newLeads(best) ? u : best))._id;
}

exports.pickDeskOwner = pickDeskOwner;

/**
 * What the public website sends in.
 *
 * Nobody is signed in behind these routes, so every value is read by name,
 * trimmed and capped, and anything the desk decides — the stage, the owner,
 * the score — is set here rather than taken from the form.
 */

const text = (v, max = 120) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const list = (v, max = 12) => (Array.isArray(v) ? v.map((x) => text(x, 60)).filter(Boolean).slice(0, max) : []);
const count = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));

/** A date the website sends as yyyy-mm-dd, or nothing. */
const day = (v) => {
  const s = text(v, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
  const d = new Date(`${s}T09:00:00+05:30`);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

/**
 * Where a visitor came from, read off the campaign link they arrived on
 * (utm_source / utm_campaign). An ad or WhatsApp broadcast link carries these,
 * so its enquiries land in Sales & Leads under that source and campaign
 * rather than as plain website traffic.
 */
function attribution(a) {
  const src = text(a?.source, 40).toLowerCase();
  const campaign = text(a?.campaign, 80) || undefined;
  let source = 'Website';
  if (/whatsapp|^wa$/.test(src)) source = 'WhatsApp';
  else if (/facebook|^fb$|meta/.test(src)) source = 'Facebook Ads';
  else if (/instagram|^ig$/.test(src)) source = 'Instagram';
  else if (/google|adwords/.test(src)) source = 'Google Ads';
  else if (campaign || src) source = 'Campaign';
  return { source, campaign };
}

/**
 * A customised international tour, asked for on the website.
 *
 * It lands in Sales & Leads as a new lead, because that is what it is: a
 * person, a destination and a callback owed. Everything else the form asked —
 * hotel, transport, meals, the rest — is written onto the lead in plain lines,
 * so whoever picks it up reads the whole brief without opening another screen.
 */
exports.tripEnquiry = catchAsync(async (req, res) => {
  const b = req.body || {};

  const name = text(b.name, 80);
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const email = text(b.email, 120).toLowerCase();
  const destination = text(b.destination, 120);

  if (name.length < 2) throw ApiError.badRequest('Tell us your name');
  if (!/^[6-9]\d{9}$/.test(phone)) throw ApiError.badRequest('Enter a 10-digit mobile number');
  if (email && !/^\S+@\S+\.\S+$/.test(email)) throw ApiError.badRequest('That email does not look right');
  if (!destination) throw ApiError.badRequest('Tell us where you would like to go');

  const checkIn = day(b.checkIn);
  const checkOut = day(b.checkOut);
  if (checkIn && checkOut && checkOut < checkIn) throw ApiError.badRequest('Check-out has to be after check-in');

  const adults = count(b.adults, 1, 30);
  const childAges = list(b.childAges, 10);
  const rooms = count(b.rooms, 1, 20);

  // The brief, one line per answer, in the order the form asks.
  const yes = (v) => (v ? 'Yes' : 'No');
  const lines = [
    `Customised international tour — ${destination}`,
    `Hotel: ${text(b.hotel, 40) || 'Any'}`,
    `Dates: ${text(b.dateMode, 30) || 'Exact Date'}` +
      (checkIn ? `, ${checkIn.toDateString()}` : '') +
      (checkOut ? ` to ${checkOut.toDateString()}` : '') +
      (b.duration ? ` · ${text(b.duration, 40)}` : ''),
    `Guests: ${rooms} room${rooms === 1 ? '' : 's'}, ${adults} adult${adults === 1 ? '' : 's'}` +
      (childAges.length ? `, ${childAges.length} child${childAges.length === 1 ? '' : 'ren'} (${childAges.join(', ')})` : '') +
      `, pets: ${yes(b.pets)}`,
    b.occasion ? `Occasion: ${text(b.occasion, 40)}` : '',
    b.note ? `Special note: ${text(b.note, 120)}` : '',
    `Transport: ${list(b.transport, 6).join(', ') || '—'}`,
    `Pick-up: ${text(b.pickupFrom, 40)} → ${text(b.pickupTo, 40)} · Drop: ${text(b.dropFrom, 40)} → ${text(b.dropTo, 40)}` +
      ` · Return transfer: ${yes(b.returnTransfer)}`,
    `Sightseeing: ${text(b.sightseeing, 200) || '—'}`,
    `Meals: ${text(b.mealPlan, 60) || '—'} (${text(b.mealType, 20) || '—'})`,
    list(b.extras).length ? `Preferences: ${list(b.extras).join(', ')}` : '',
    list(b.support).length ? `Support: ${list(b.support).join(', ')}` : '',
    b.needs ? `Travel needs: ${text(b.needs, 120)}` : '',
  ].filter(Boolean);
  const brief = lines.join('\n');

  const lead = await Lead.create({
    name,
    phone: `+91 ${phone.slice(0, 5)} ${phone.slice(5)}`,
    email: email || undefined,
    destination,
    pax: adults + childAges.length,
    travelDate: checkIn,
    ...attribution(b.attribution),
    label: 'International',
    tags: ['International', 'Customised tour'],
    notes: brief,
    /**
     * The same answers as fields, not only as the brief above.
     *
     * The brief reads well and the desk still gets it; it is no use for
     * seeing at a glance how many rooms somebody wants, or for sorting
     * the morning's leads by who is travelling soonest.
     */
    trip: {
      hotelPreference: text(b.hotel, 80),
      travelPersons: adults + childAges.length,
      roomsRequired: rooms,
      planToTravel: text(b.duration, 80) || text(b.dateMode, 80),

      checkIn,
      checkOut,
      duration: text(b.duration, 60),
      dateMode: text(b.dateMode, 30),
      adults,
      children: childAges.length,
      childAges,
      pets: Boolean(b.pets),
      occasion: text(b.occasion, 60),
      mealPlan: text(b.mealPlan, 60),
      mealType: text(b.mealType, 40),
      transport: list(b.transport, 6),
      pickupFrom: text(b.pickupFrom, 120),
      pickupTo: text(b.pickupTo, 120),
      dropFrom: text(b.dropFrom, 120),
      dropTo: text(b.dropTo, 120),
      returnTransfer: Boolean(b.returnTransfer),
      sightseeing: text(b.sightseeing, 400),
      extras: list(b.extras),
      support: list(b.support),
      needs: text(b.needs, 600),
      note: text(b.note, 1000),
    },
    // Not the visitor's to decide.
    status: 'New',
    score: 'Warm',
    priority: 'Medium',
    owner: await pickDeskOwner(),
    activities: [{ kind: 'note', text: brief, byName: 'Website' }],
  });
  require('../helpers/notify').welcome(lead).catch(() => {});

  // The reference is all a visitor gets back.
  res.status(201).json({
    success: true,
    message: 'Enquiry received',
    data: { reference: lead.code },
  });
});

/**
 * A booking or a signup that is not yet business, put in front of the sales
 * desk as well.
 *
 * Somebody who is not a member, or who has not paid for the membership they
 * asked for, is a person to call — not a job to file. The booking request or
 * the signup still exists and still has to be answered; this is the other
 * half of it, so Sales & Leads shows the work rather than the desk finding
 * it by reading the Booking page for people with no plan.
 *
 * It is never created for a paid-up member: their booking is a booking.
 */
/**
 * The membership quiz, as lines a person can read.
 *
 * The website sends the questions already worded — "How often do you
 * travel?" and what they picked — rather than keys this file would have
 * to keep a second copy of the wording for. Everything is trimmed and
 * capped, because it arrives from an open form.
 */
function quizLines(quiz) {
  if (!Array.isArray(quiz)) return [];
  return quiz
    .slice(0, 20)
    .map((row) => {
      const q = text(row?.q, 80);
      const a = Array.isArray(row?.a)
        ? row.a.slice(0, 8).map((x) => text(x, 40)).filter(Boolean).join(', ')
        : text(row?.a, 120);
      return q && a ? `${q} ${a}` : '';
    })
    .filter(Boolean);
}

async function leadAlongside({ customer, label, tags, destination, pax, travelDate, lines, source, campaign, owner }) {
  return Lead.create({
    name: customer.name,
    phone: customer.phone,
    email: customer.email || undefined,
    destination: destination || undefined,
    pax: pax || undefined,
    travelDate: travelDate || undefined,
    source: source || 'Website',
    campaign: campaign || undefined,
    label,
    tags,
    notes: lines.join('\n'),
    // Not the visitor's to decide.
    status: 'New',
    score: 'Hot',
    priority: 'High',
    owner,
    activities: [{ kind: 'note', text: lines.join('\n'), byName: 'Website' }],
  });
}

/**
 * What the member filled in on Complete Your Profile, read field by field.
 * Only the gaps on a customer are filled from it — the desk's own record wins.
 */
function profileFields(p) {
  if (!p || typeof p !== 'object') return {};
  const past = (d) => (d && d < new Date() ? d : undefined);
  const where = [text(p.address, 200), text(p.state, 40), text(p.pincode, 10)].filter(Boolean).join(', ');
  const out = {
    dob: past(day(p.dob)),
    anniversary: past(day(p.anniversary)),
    address: where || undefined,
    city: text(p.city, 60) || undefined,
  };
  if (out.anniversary) out.specialLabel = 'Anniversary';
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/**
 * The plan a customer holds, or nothing.
 *
 * It decides what a website booking is: a member is confirmed the moment
 * they book, and anybody else is making a request the desk answers. It is
 * read from the desk's own records, never from what the browser claims.
 */
async function memberPlanOf(customer) {
  if (!customer?._id) return null;
  const held = await heldMembership(customer, { populate: false });
  if (!held || held.status === 'Expired') return null;
  if (held.expiresOn && new Date(held.expiresOn) < new Date()) return null;

  /**
   * And it has to have been paid for.
   *
   * Every website signup opens on Payment pending, so counting one as a
   * membership meant anybody who pressed Pay now and then closed the tab
   * was a member from that moment: confirmed bookings, member prices, the
   * lot. A membership the desk has marked Active counts, and so does one
   * with nothing left owing — which covers a plan the desk comped.
   */
  const owed = Number(held.amount || 0) - Number(held.paid || 0);
  if (held.status !== 'Active' && owed > 0) return null;

  return String(held.planName || 'Smira Club').split(' ')[0];
}

/** The customer a website booking belongs to — found by number, or made. */
async function customerFor({ name, phone, email, profile }, expert) {
  const extra = profileFields(profile);

  // Stored numbers carry spaces and a +91, so match on the digits in order.
  const digitsInOrder = new RegExp(`${phone.split('').join('\\D*')}$`);
  const known = await Customer.findOne({ phone: digitsInOrder });
  if (known) {
    let changed = false;
    for (const [k, v] of Object.entries({ email: email || undefined, ...extra })) {
      if (v !== undefined && !known[k]) {
        known[k] = v;
        changed = true;
      }
    }
    if (changed) await known.save();
    return known;
  }

  return Customer.create({
    name,
    phone: `+91 ${phone.slice(0, 5)} ${phone.slice(5)}`,
    email: email || undefined,
    source: 'Website',
    expert,
    ...extra,
  });
}

/**
 * A fixed-departure package booked from its page on the website.
 *
 * It is a booking, so it lands on the Booking page — pending, because nothing
 * has been paid and the seats are not yet held. The price is the one the
 * website quoted: the packages are listed on the website rather than on the
 * server, so the desk checks it when they call to confirm and take payment,
 * and the booking says so on its trail.
 *
 * A number that already belongs to a customer books under that customer; the
 * name and email typed here do not overwrite theirs.
 */
exports.packageBooking = catchAsync(async (req, res) => {
  const b = req.body || {};

  const name = text(b.name, 80);
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const email = text(b.email, 120).toLowerCase();
  const packageName = text(b.packageName, 120);
  const destination = text(b.destination, 120);
  const departure = day(b.departure);

  if (name.length < 2) throw ApiError.badRequest('Tell us who is travelling');
  if (!/^[6-9]\d{9}$/.test(phone)) throw ApiError.badRequest('Enter a 10-digit mobile number');
  if (email && !/^\S+@\S+\.\S+$/.test(email)) throw ApiError.badRequest('That email does not look right');
  if (!packageName) throw ApiError.badRequest('Which package is this for?');
  if (!departure) throw ApiError.badRequest('Pick a departure date');
  if (departure < new Date(Date.now() - 86400000)) throw ApiError.badRequest('That departure has already gone');

  const adults = count(b.adults, 1, 20);
  const children = count(b.children, 0, 20);
  const nights = count(b.nights, 0, 60);
  const amount = count(b.total, 0, 50000000);
  const gstin = text(b.gstin, 20).toUpperCase();
  const upiId = text(b.upiId, 80);
  const guests = (Array.isArray(b.guests) ? b.guests : [])
    .slice(0, 20)
    .map((g) => [text(g?.name, 80), text(g?.email, 120), String(g?.phone || '').replace(/\D/g, '').slice(-10)].filter(Boolean).join(' · '))
    .filter(Boolean);

  const owner = await pickDeskOwner();
  const customer = await customerFor({ name, phone, email, profile: b.profile }, owner);
  const plan = await memberPlanOf(customer);

  const from = attribution(b.attribution);
  const note = [
    from.source !== 'Website' ? `Came from ${from.source}${from.campaign ? ` — campaign "${from.campaign}"` : ''}` : '',
    `Booked on the website — ${packageName}`,
    `Departure ${departure.toDateString()}, ${nights} night${nights === 1 ? '' : 's'}`,
    `${adults} adult${adults === 1 ? '' : 's'}${children ? `, ${children} child${children === 1 ? '' : 'ren'}` : ''}`,
    `Quoted on the website: ₹${amount.toLocaleString('en-IN')} incl. taxes — confirm the price when you call`,
    guests.length > 1 ? `Guests: ${guests.join('; ')}` : '',
    gstin ? `GST invoice to ${gstin}` : '',
    upiId ? `Will pay from UPI ${upiId} — raise the request, nothing was charged here` : 'No UPI given — ask how they want to pay',
    b.coupon ? `Coupon typed: ${text(b.coupon, 30)}` : '',
  ].filter(Boolean);

  /**
   * Whether this is a booking at all.
   *
   * A booking on the Booking page is business the desk has. Anything else
   * is somebody asking, and that belongs in Sales & Leads where there is
   * somebody to chase it.
   *
   * The line between them is a paid membership, not a signed-in browser.
   * Signing in used to be enough, which put every half-finished signup on
   * the Booking page: a visitor pressed Pay now, never paid, and their
   * booking was sitting there marked Confirmed. A member who has paid
   * books; everybody else asks, and the desk raises the booking when the
   * money is in.
   */
  const signedIn = Boolean(plan);

  const booking = !signedIn ? null : await Booking.create({
    upiId: upiId || undefined,
    customer: customer._id,
    customerName: customer.name,
    bookingType: 'International trip',
    packageName,
    destination,
    departureOn: departure,
    nights,
    pax: adults + children,
    adults,
    children,
    amount,
    paid: 0,
    // Not the visitor's to decide: a member has a seat, anyone else has asked.
    status: plan ? 'Confirmed' : 'Pending',
    confirmation: { status: plan ? 'Member booking' : 'Request — not a member yet' },
    source: from.source,
    channel: 'Website',
    owner,
    specialNote: gstin ? `GST: ${gstin}` : undefined,
    handledBy: { handled: owner },
    activities: [
      ...note.map((line) => ({ kind: 'note', text: line, byName: 'Website' })),
      {
        kind: 'status',
        text: plan
          ? `Confirmed on the spot — ${plan} member`
          : 'Requested by someone who is not a member — check the seats and call back within 24 hours',
        byName: 'Website',
      },
    ],
  });

  // No booking means a guest asked, so the desk gets the ask itself.
  const lead = booking
    ? null
    : await leadAlongside({
      customer,
      label: 'Website package request',
      tags: ['Website booking', 'Guest — no account'],
      destination,
      pax: adults + children,
      travelDate: departure,
      source: from.source,
      campaign: from.campaign,
      owner,
      lines: [
        `Asked for "${packageName}" on the website without signing in`,
        'Nothing is held — call them, then raise the booking',
        ...note,
      ],
    });

  res.status(201).json({
    success: true,
    message: plan ? 'Booking confirmed' : 'Request received',
    data: {
      reference: booking ? booking.code : lead.code,
      status: plan ? 'confirmed' : 'requested',
      plan: plan || null,
      booked: Boolean(booking),
    },
  });
});

/** What each website booking screen is on the Booking page. */
const KIND_TYPE = {
  stay: 'Hotel', hotel: 'Hotel', hourly: 'Hotel', 'free-stay': 'Hotel',
  villa: 'Villa',
  table: 'Restaurant',
  park: 'Activity', games: 'Activity', spa: 'Activity', luxury: 'Activity', adventure: 'Activity', camping: 'Activity', activity: 'Activity',
  package: 'Package', group: 'Package',
  flight: 'Transport', train: 'Transport', bus: 'Transport',
};
const KIND_LABEL = {
  stay: 'Hotel', hotel: 'Hotel', hourly: 'Hourly stay', 'free-stay': 'Free stay', villa: 'Villa',
  table: 'Restaurant', park: 'Theme park', games: 'Games zone', spa: 'Spa & salon', luxury: 'Luxury experience',
  adventure: 'Adventure', camping: 'Camping', activity: 'Activity', package: 'Package', group: 'Group departure',
  flight: 'Flight', train: 'Train', bus: 'Bus',
};

/**
 * Any other booking made on the website — a hotel, villa, free stay, table,
 * park ticket, spa slot and the rest.
 *
 * It lands on the Booking page, pending, with the website's quote on its
 * trail for the desk to confirm when they call. Sales & Leads is kept for
 * leads from campaigns, WhatsApp and the like, so a website booking does not
 * open one. Check-in and check-out arrive as yyyy-mm-dd; the screen's own
 * wording of the slot is kept on the trail as well.
 */
exports.booking = catchAsync(async (req, res) => {
  const b = req.body || {};

  const name = text(b.name, 80);
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const email = text(b.email, 120).toLowerCase();
  const kind = Object.prototype.hasOwnProperty.call(KIND_TYPE, b.kind) ? b.kind : 'stay';
  const what = text(b.itemName, 120);
  const location = text(b.location, 120);
  const slot = text(b.slot, 80);
  const nightsText = text(b.nights, 60);
  const checkIn = day(b.checkIn);
  const checkOut = day(b.checkOut);

  if (name.length < 2) throw ApiError.badRequest('Tell us who is booking');
  if (!/^[6-9]\d{9}$/.test(phone)) throw ApiError.badRequest('Enter a 10-digit mobile number');
  if (email && !/^\S+@\S+\.\S+$/.test(email)) throw ApiError.badRequest('That email does not look right');
  if (!what) throw ApiError.badRequest('What is this booking for?');
  if (checkIn && checkIn < new Date(Date.now() - 86400000)) throw ApiError.badRequest('That date has already gone');
  if (checkIn && checkOut && checkOut <= checkIn) throw ApiError.badRequest('Check-out has to be after check-in');

  const nights = checkIn && checkOut ? Math.round((checkOut - checkIn) / 86400000) : undefined;
  const guestCount = count(b.pax, 1, 50);
  const amount = count(b.total, 0, 50000000);
  const gstin = text(b.gstin, 20).toUpperCase();
  const upiId = text(b.upiId, 80);
  const guests = (Array.isArray(b.guests) ? b.guests : [])
    .slice(0, 20)
    .map((g) => [text(g?.name, 80), text(g?.email, 120), String(g?.phone || '').replace(/\D/g, '').slice(-10)].filter(Boolean).join(' · '))
    .filter(Boolean);
  const label = KIND_LABEL[kind];
  const show = (d) => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

  const from = attribution(b.attribution);
  const note = [
    from.source !== 'Website' ? `Came from ${from.source}${from.campaign ? ` — campaign "${from.campaign}"` : ''}` : '',
    `Booked on the website — ${label}: ${what}`,
    location ? `Location: ${location}` : '',
    checkIn ? `Check-in ${show(checkIn)}${checkOut ? ` · Check-out ${show(checkOut)}` : ''}` : '',
    slot ? `When: ${slot}${nightsText ? ` · ${nightsText}` : ''}` : '',
    // A flight or a train has no price on the website — there is nothing to
    // quote, only a route to price up, so do not tell the desk it was quoted.
    amount > 0
      ? `Quoted on the website: ₹${amount.toLocaleString('en-IN')} incl. taxes — confirm the price when you call`
      : 'No price shown on the website — quote this when you call',
    guests.length > 1 ? `Guests: ${guests.join('; ')}` : '',
    gstin ? `GST invoice to ${gstin}` : '',
    upiId ? `Will pay from UPI ${upiId} — raise the request, nothing was charged here` : 'No UPI given — ask how they want to pay',
    b.coupon ? `Coupon typed: ${text(b.coupon, 30)}` : '',
  ].filter(Boolean);

  const owner = await pickDeskOwner();
  const customer = await customerFor({ name, phone, email, profile: b.profile }, owner);
  const plan = await memberPlanOf(customer);

  /**
   * Whether this is a booking at all.
   *
   * A booking on the Booking page is business the desk has. Anything else
   * is somebody asking, and that belongs in Sales & Leads where there is
   * somebody to chase it.
   *
   * The line between them is a paid membership, not a signed-in browser.
   * Signing in used to be enough, which put every half-finished signup on
   * the Booking page: a visitor pressed Pay now, never paid, and their
   * booking was sitting there marked Confirmed. A member who has paid
   * books; everybody else asks, and the desk raises the booking when the
   * money is in.
   */
  const signedIn = Boolean(plan);

  const type = KIND_TYPE[kind];
  const booking = !signedIn ? null : await Booking.create({
    customer: customer._id,
    customerName: customer.name,
    bookingType: type,
    ...(type === 'Hotel' || type === 'Villa' ? { hotel: what } : { packageName: what }),
    destination: location || undefined,
    checkIn,
    checkOut,
    departureOn: checkIn,
    nights,
    pax: guestCount,
    adults: guestCount,
    amount,
    paid: 0,
    // A member is confirmed on the spot; anybody else has made a request.
    status: plan ? 'Confirmed' : 'Pending',
    confirmation: { status: plan ? 'Member booking' : 'Request — not a member yet' },
    source: from.source,
    channel: 'Website',
    owner,
    upiId: upiId || undefined,
    specialNote: gstin ? `GST: ${gstin}` : undefined,
    handledBy: { handled: owner },
    activities: [
      ...note.map((line) => ({ kind: 'note', text: line, byName: 'Website' })),
      {
        kind: 'status',
        text: plan
          ? `Confirmed on the spot — ${plan} member`
          : 'Requested by someone who is not a member — check availability and call back within 24 hours',
        byName: 'Website',
      },
    ],
  });


  // No booking means a guest asked, so the desk gets the ask itself.
  const lead = booking
    ? null
    : await leadAlongside({
      customer,
      label: 'Website booking request',
      tags: ['Website booking', 'Guest — no account'],
      destination: location || what,
      pax: guestCount,
      travelDate: checkIn,
      source: from.source,
      campaign: from.campaign,
      owner,
      lines: [
        `Asked for "${what}" on the website without signing in`,
        'Nothing is held — call them, then raise the booking',
        upiId ? `Collect from UPI ${upiId}` : 'No UPI given — ask how they want to pay',
        ...note,
      ],
    });

  res.status(201).json({
    success: true,
    message: plan ? 'Booking confirmed' : 'Request received',
    data: {
      reference: booking ? booking.code : lead.code,
      status: plan ? 'confirmed' : 'requested',
      plan: plan || null,
      booked: Boolean(booking),
    },
  });
});

/**
 * A membership bought on the website.
 *
 * It lands as a new membership with the payment pending; the website then
 * opens Razorpay for it (razorpay.controller.js), and the membership
 * activates itself once Razorpay confirms the money. The website plans
 * are matched to the desk's plans by name; one the desk does not sell yet goes
 * on the nearest plan, with what was asked for written on it.
 */
exports.membership = catchAsync(async (req, res) => {
  const b = req.body || {};

  const name = text(b.name, 80);
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const email = text(b.email, 120).toLowerCase();
  const wanted = text(b.plan, 40);

  if (name.length < 2) throw ApiError.badRequest('Complete your profile first — we need your name');
  if (!/^[6-9]\d{9}$/.test(phone)) throw ApiError.badRequest('Enter a 10-digit mobile number');
  if (email && !/^\S+@\S+\.\S+$/.test(email)) throw ApiError.badRequest('That email does not look right');
  if (!wanted) throw ApiError.badRequest('Pick a plan');

  const plans = await MembershipPlan.find().sort({ price: 1 }).lean();
  if (!plans.length) throw ApiError.badRequest('Memberships are not on sale just now — please call us');
  const first = wanted.split(/\s+/)[0].toLowerCase();
  const plan = plans.find((p) => p.name.toLowerCase().startsWith(first)) || plans[plans.length - 1];

  const quoted = count(b.total, 0, 5000000);
  const from = attribution(b.attribution);
  const owner = await pickDeskOwner();
  const customer = await customerFor({ name, phone, email, profile: b.profile }, owner);
  const months = plan.durationMonths || 12;
  const expires = new Date();
  expires.setMonth(expires.getMonth() + months);


  /**
   * The coupon, checked here rather than taken on trust.
   *
   * The page works the discount out to show someone what they will pay,
   * and the page is not evidence. The desk needs to know whether the code
   * on the membership was a real one, so it is looked up again against the
   * Offers page and the answer goes in the timeline either way.
   */
  /*
   * What is charged is worked out here from the desk's own plan, not taken
   * from the page — the amount now goes to Razorpay, and a price edited in
   * the browser must not buy a membership. Only a plan the desk does not
   * have (matched to the nearest one) keeps the quoted figure, and that one
   * is checked by a person anyway.
   */
  const matched = plan.name.toLowerCase().startsWith(first);
  const sharingPrice = b.sharing && Number(plan.sharing?.price) > 0 ? Number(plan.sharing.price) : 0;
  const gross = Number(plan.price || 0) + sharingPrice;

  const couponCode = text(b.coupon, 30).toUpperCase();
  const couponCheck = couponCode
    ? await couponFor(couponCode, {
        spend: matched ? gross : quoted,
        use: 'Membership',
        plan: plan?.code || '',
        phone: await signedInPhone(req),
      })
    : null;
  const off = couponCheck?.valid ? Math.min(Number(couponCheck.off || 0), gross) : 0;
  const amount = matched && gross > 0 ? Math.max(0, Math.round(gross - off)) : quoted;
  // Paying online carries a 2.36% processing fee, on top of the price.
  const processingFee = require('../helpers/paymentFee').feeFor(amount);

  const lines = [
    `Bought on the website — ${wanted} membership`,
    plan.name.toLowerCase().startsWith(first) ? '' : `The desk has no ${wanted} plan yet — put on ${plan.name}, check with the member`,
    `Quoted on the website: ₹${amount.toLocaleString('en-IN')} incl. taxes + ₹${processingFee.toLocaleString('en-IN')} payment processing fee — paid online through Razorpay`,
    quoted !== amount ? `The page showed ₹${quoted.toLocaleString('en-IN')}; charged at the plan's price instead` : '',
    list(b.gifts).length ? `Welcome gift: ${list(b.gifts).join(', ')}` : '',
    list(b.privileges).length ? `Privileges: ${list(b.privileges).join(', ')}` : '',
    b.sharing ? 'Wants membership sharing' : '',
    ...(quizLines(b.quiz).length
      ? ['Told the membership quiz:', ...quizLines(b.quiz).map((l) => `  · ${l}`)]
      : []),
    couponCheck
      ? couponCheck.valid
        ? `Coupon ${couponCode} applied — ${couponCheck.off ? `₹${couponCheck.off.toLocaleString('en-IN')} off` : couponCheck.gives || couponCheck.name}`
        : `Coupon ${couponCode} typed but it does not hold — ${couponCheck.reason} Quoted price may be short.`
      : '',
    from.source !== 'Website' ? `Came from ${from.source}${from.campaign ? ` — campaign "${from.campaign}"` : ''}` : '',
  ].filter(Boolean);

  /*
   * The same person tapping Pay again for the same plan — the UPI app did
   * not open, they came back, they tried twice — is one membership, not a
   * new one each time. One still waiting on the money from the last two
   * days is brought up to date instead.
   */
  const again = await Membership.findOne({
    customer: customer._id,
    plan: plan._id,
    paid: { $in: [0, null] },
    status: 'New',
    receivedOn: { $gte: new Date(Date.now() - 2 * 86400000) },
  }).sort({ receivedOn: -1 });
  if (again) {
    again.amount = amount;
    again.processingFee = processingFee;
    again.privileges = list(b.privileges);
    again.gifts = list(b.gifts);
    again.sharing = Boolean(b.sharing);
    again.timeline.push({ step: 'Website', at: new Date(), note: `Tapped Pay again — ₹${amount.toLocaleString('en-IN')}` });
    await again.save();
    return res.status(200).json({
      success: true,
      message: 'Membership requested',
      data: { reference: again.code, payRef: again.payRef, amount, plan: wanted, expiresOn: again.expiresOn || expires },
    });
  }

  const membership = await Membership.create({
    paidVia: 'Razorpay',
    customer: customer._id,
    name: customer.name,
    phone: customer.phone,
    email: customer.email,
    city: customer.city,
    plan: plan._id,
    planName: plan.name,
    // What they chose, kept as data rather than only as a note, so the
    // website can tell what this member actually holds.
    privileges: list(b.privileges),
    gifts: list(b.gifts),
    sharing: Boolean(b.sharing),
    movement: 'New',
    source: from.source,
    receivedOn: new Date(),
    expiresOn: expires,
    amount,
    processingFee,
    paid: 0,
    status: 'New',
    expert: owner,
    activation: { stage: 'Payment pending' },
    timeline: lines.map((note) => ({ step: 'Website', at: new Date(), note })),
  });

  // Counted only now, so a code is not spent by a membership that failed
  // to save, and only when it actually held up.
  if (couponCheck?.valid) await redeemCoupon(couponCode);

  /**
   * A membership nobody has paid for is not a member yet — it is somebody
   * who said yes and needs collecting from. It goes to Sales & Leads until
   * the money is in, and the Members list only counts the ones that are.
   */
  await leadAlongside({
    customer,
    label: 'Membership',
    tags: ['Membership', 'Payment pending', plan.name],
    source: from.source,
    campaign: from.campaign,
    owner,
    lines: [
      `Asked for ${plan.name} on the website — ₹${amount.toLocaleString('en-IN')} to collect`,
      `Membership ${membership.code} stays off the Members list until it is paid`,
      'Paying online through Razorpay — it activates by itself once paid; call if it is still pending',
      ...lines,
    ],
  });

  res.status(201).json({
    success: true,
    message: 'Membership requested',
    data: { reference: membership.code, payRef: membership.payRef, amount, plan: wanted, expiresOn: expires },
  });
});

/**
 * Somebody finished the membership quiz.
 *
 * The quiz asks how often they travel, who with, and what they spend —
 * which is most of a sales call — and until now it threw all of it away
 * when the page closed. Someone who takes it and does not buy is the
 * warmest lead the site produces, so it is raised as one.
 *
 * Only when a name and number are given. A visitor who has not told us
 * who they are leaves nothing behind, because a lead with nobody to ring
 * is noise on somebody's queue.
 */
exports.membershipQuiz = catchAsync(async (req, res) => {
  const b = req.body || {};
  const name = text(b.name, 80);
  const phone = tenDigits(b.phone);
  const lines = quizLines(b.quiz);

  if (!name || phone.length < 10 || !lines.length) {
    // Nothing to act on, and nothing worth an error either.
    return res.status(202).json({ success: true, message: 'Noted' });
  }

  const owner = await pickDeskOwner();
  const customer = await customerFor({ name, phone, email: text(b.email, 120), profile: b.profile }, owner);
  const from = attribution(b.attribution);
  const suggested = text(b.recommended, 40);

  /**
   * One lead per person, not one per time they press the button.
   *
   * Somebody comparing plans may run the quiz three times; the desk
   * wants the latest answers on the enquiry it already has, not three
   * identical cards to work through.
   */
  const already = await Lead.findOne({
    customer: customer._id,
    label: 'Membership quiz',
    status: { $nin: ['Won', 'Lost'] },
  });

  const notes = [
    suggested ? `The quiz suggested ${suggested}` : 'Finished the membership quiz',
    ...lines,
    from.source !== 'Website' ? `Came from ${from.source}` : '',
  ].filter(Boolean);

  if (already) {
    already.notes = notes.join('\n');
    already.timeline = [
      ...(already.timeline || []),
      { step: 'Website', at: new Date(), note: 'Took the membership quiz again — answers updated' },
    ];
    await already.save();
    return res.status(200).json({ success: true, message: 'Noted', data: { reference: already.code } });
  }

  const lead = await leadAlongside({
    customer,
    label: 'Membership quiz',
    tags: ['Membership', 'Quiz', suggested].filter(Boolean),
    source: from.source,
    campaign: from.campaign,
    owner,
    lines: notes,
  });

  res.status(201).json({ success: true, message: 'Noted', data: { reference: lead?.code } });
});

/**
 * Is this coupon any good, and what is it worth?
 *
 * Open, because somebody typing a code into the membership page has not
 * signed in yet. It says what the code is worth and why it will not go on,
 * and nothing else about the offer behind it — how many times a code has
 * been used is the desk's business.
 */
exports.checkCoupon = catchAsync(async (req, res) => {
  const spend = Math.min(Math.max(Number(req.query.spend) || 0, 0), 5000000);
  const use = ['Membership', 'Booking'].includes(req.query.for) ? req.query.for : '';
  const plan = String(req.query.plan || '').slice(0, 40);
  const c = await couponFor(req.params.code, { spend, use, plan, phone: await signedInPhone(req) });

  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    data: {
      code: c.code,
      valid: c.valid,
      off: c.off,
      name: c.valid ? c.name : '',
      gives: c.valid ? c.gives : '',
      reason: c.reason,
    },
  });
});

/**
 * The plans the website sells, as the desk has them set up.
 *
 * The membership page reads its prices and numbers from here, so a change on
 * the admin panel's Plans page is what the website shows. Only published
 * plans, and only what a visitor needs to choose one.
 */
exports.plans = catchAsync(async (req, res) => {
  /**
   * Everything the pricing page draws, so the panel's promise that what is
   * added there shows up here is actually kept. Features, gifts and the
   * discount were held back, which is why a plan edited on the panel changed
   * its price on the website and nothing else.
   */
  const plans = await MembershipPlan.find({ published: true })
    .sort({ sortOrder: 1, price: 1 })
    .select(
      'code name shortLabel tagline blurb price billing discount durationMonths persons rooms ' +
        'freeStay privileges services gifts giftChoices features popular sortOrder accent sharing',
    )
    .lean();
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ success: true, data: plans });
});

// -- Members signing in on the website ---------------------------------------

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const OtpChallenge = require('../models/OtpChallenge');
const sms = require('../helpers/sms');

const OTP_MINUTES = 5;
const OTP_ATTEMPTS = 5;
const RESEND_SECONDS = 45;

/** Seconds still to wait before another code may be asked for. */
const tooSoon = (last) => {
  if (!last) return 0;
  const gone = (Date.now() - new Date(last).getTime()) / 1000;
  return gone < RESEND_SECONDS ? Math.ceil(RESEND_SECONDS - gone) : 0;
};

const tenDigits = (v) => String(v || '').replace(/\D/g, '').slice(-10);

/** The customer behind a number, however their number was typed in. */
const customerByPhone = (digits) =>
  Customer.findOne({ phone: new RegExp(`${digits.split('').join('\\D*')}$`) });

/**
 * The membership that counts for this person.
 *
 * Looked up across every customer record with the same number (the desk
 * sometimes adds a person twice), and a paid, live membership wins over a
 * newer request still waiting for payment, which used to hide the
 * membership they actually hold.
 */
const sameNumber = (digits) =>
  Customer.find({ phone: new RegExp(`${digits.split('').join('\\D*')}$`) }).select('_id').lean();

async function heldMembership(customer, { populate = true } = {}) {
  if (!customer?._id) return null;
  const digits = tenDigits(customer.phone);
  const same = digits.length === 10 ? await sameNumber(digits) : [];
  const ids = [customer._id, ...same.map((c) => c._id)];
  let q = Membership.find({ customer: { $in: ids }, status: { $ne: 'Cancelled' } }).sort({ receivedOn: -1 });
  if (populate) q = q.populate('plan', MEMBER_PLAN_FIELDS);
  const all = await q.lean();
  const now = new Date();
  const live = (m) =>
    (m.status === 'Active' || m.activation?.stage === 'Activated' || Number(m.amount || 0) - Number(m.paid || 0) <= 0) &&
    !['Expired', 'Suspended'].includes(m.status) &&
    !(m.expiresOn && new Date(m.expiresOn) < now);
  return all.find(live) || all[0] || null;
}

/**
 * "Send me a code" on the website's sign-in screen.
 *
 * The code is kept hashed against the number, not against a customer, so a
 * number nobody has booked with cannot be told whether it is known. Until an
 * SMS provider is wired the helper hands the code back for the screen to show
 * — an authentication bypass, and only for the demo.
 */
exports.memberOtpRequest = catchAsync(async (req, res) => {
  const digits = tenDigits(req.body.phone);
  if (!/^[6-9]\d{9}$/.test(digits)) throw ApiError.badRequest('Enter a ten digit mobile number');

  const existing = await OtpChallenge.findOne({ phoneDigits: digits, purpose: 'member-login' });
  const wait = tooSoon(existing?.lastSentAt);
  if (wait) throw new ApiError(429, `Ask again in ${wait} seconds`);

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await OtpChallenge.findOneAndUpdate(
    { phoneDigits: digits, purpose: 'member-login' },
    { codeHash: await bcrypt.hash(code, 10), expiresAt: new Date(Date.now() + OTP_MINUTES * 60000), attempts: 0, lastSentAt: new Date(), createdAt: new Date() },
    { upsert: true, setDefaultsOnInsert: true },
  );

  const sent = await sms.send(`+91 ${digits}`, code);
  res.json({
    success: true,
    message: sent.delivered ? 'Code sent' : 'Code generated',
    data: { expiresInMinutes: OTP_MINUTES, ...(sent.devCode ? { devCode: sent.devCode, demo: true } : {}) },
  });
});

/**
 * The code, and what signing in gives back: the member's own details and the
 * membership the desk holds for them, so a member who joined on one phone has
 * their profile and plan on the next. A number the desk has never seen signs
 * in as somebody new, with the profile still to fill in.
 */
/** What of the plan a member's own summary needs. */
const MEMBER_PLAN_FIELDS = 'privileges name features freeStay durationMonths persons rooms';

/**
 * A member's membership, as the website reads it — on sign-in and on every
 * visit after. One shape in one place, so the two cannot drift apart.
 */
function membershipForMember(membership) {
  if (!membership) return null;
  const plan = membership.plan || null;
  return {
    plan: String(membership.planName || '').split(' ')[0],
    planName: membership.planName,
    reference: membership.code,
    memberId: membership.memberId || '',
    /*
     * Active when the desk has it Active, or the activation finished, or it
     * is fully paid — whichever way it was marked, a paid member is a member.
     */
    status: ['Active', 'Expiring soon'].includes(membership.status)
      ? membership.status
      : ['Expired', 'Suspended', 'Cancelled'].includes(membership.status)
        ? membership.status
        : membership.activation?.stage === 'Activated' ||
            (Number(membership.amount || 0) > 0 && Number(membership.paid || 0) >= Number(membership.amount || 0))
          ? 'Active'
          : membership.activation?.stage || membership.status,
    expiresOn: membership.expiresOn || null,
    startedOn: membership.startedOn || membership.receivedOn || null,
    /*
     * Which services this member actually holds, and how many the
     * plan allows. A booking screen checks itself against this
     * before offering a rate the membership does not cover.
     */
    privileges: membership.privileges || [],
    privilegesAllowed: plan?.privileges ?? 0,
    gifts: membership.gifts || [],
    /*
     * What the plan they bought gives them, as the desk has typed it on
     * the plan, so the profile can show a member their own benefits
     * rather than send them back to the sales page.
     */
    benefits: (plan?.features || []).filter(Boolean),
    planFacts: plan
      ? {
          freeStayNights: Number(plan.freeStay?.nights) || 0,
          months: Number(plan.durationMonths) || 0,
          persons: Number(plan.persons) || 0,
          rooms: Number(plan.rooms) || 0,
        }
      : null,
  };
}

exports.memberOtpVerify = catchAsync(async (req, res) => {
  const digits = tenDigits(req.body.phone);
  const code = String(req.body.code || '').replace(/\D/g, '');
  if (!/^[6-9]\d{9}$/.test(digits)) throw ApiError.badRequest('Enter a ten digit mobile number');
  if (code.length !== 6) throw ApiError.badRequest('Enter the six digit code');

  const challenge = await OtpChallenge.findOne({ phoneDigits: digits, purpose: 'member-login' }).select('+codeHash');
  if (!challenge) throw ApiError.badRequest('Ask for a code first');
  if (challenge.expiresAt < new Date()) throw ApiError.badRequest('That code has expired — ask for another');
  if (challenge.attempts >= OTP_ATTEMPTS) throw ApiError.badRequest('Too many tries — ask for another code');

  /*
   * The platform holds the code where it sends one, so it is the only
   * thing that can say whether this is it.
   */
  const checked = sms.platform()
    ? await sms.checkOtp(digits, code)
    : { matched: await bcrypt.compare(code, challenge.codeHash) };

  if (!checked.matched) {
    challenge.attempts += 1;
    await challenge.save();
    throw ApiError.badRequest(checked.reason || 'That code is not right');
  }
  await challenge.deleteOne();

  const found = await customerByPhone(digits);
  /*
   * A new number that has just proved its code gets its own customer record
   * and a session straight away. Without one the website could never ask
   * the desk what this person holds, so a membership bought later never
   * showed on their profile.
   */
  const newName = text(req.body.name, 80);
  const customer =
    found ||
    (newName.length >= 2
      ? await Customer.create({ name: newName, phone: `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`, source: 'Website' })
      : null);
  const membership = customer ? await heldMembership(customer) : null;

  res.json({
    success: true,
    message: found ? 'Signed in' : 'Welcome to Smira Club',
    data: {
      isNew: !found,
      // A session only for a number the desk already knows.
      token: customer ? memberToken(customer) : null,
      member: customer
        ? {
            name: customer.name,
            email: customer.email || '',
            phone: `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`,
            city: customer.city || '',
            address: customer.address || '',
            dob: customer.dob || null,
            anniversary: customer.anniversary || null,
          }
        : { name: '', email: '', phone: `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`, city: '', address: '', dob: null, anniversary: null },
      membership: membershipForMember(membership),
    },
  });
});

/** A member's own session, once their number has been proved. */
const jwt = require('jsonwebtoken');

const memberToken = (customer) =>
  // A website member stays signed in for a year — the staff panel's short
  // JWT_EXPIRES_IN was logging members out every week, and with no session
  // the website could no longer load their membership.
  jwt.sign({ sub: customer._id, kind: 'member' }, process.env.JWT_SECRET, {
    expiresIn: process.env.MEMBER_SESSION_EXPIRES_IN || '365d',
  });

exports.memberToken = memberToken;

/** How a booking reads to the member it belongs to. */
const bookingForMember = (b) => ({
  reference: b.code,
  kind: b.bookingType,
  name: b.hotel || b.packageName || b.bookingType,
  destination: b.destination || '',
  checkIn: b.checkIn || b.departureOn || null,
  checkOut: b.checkOut || null,
  nights: b.nights || 0,
  guests: b.pax || 0,
  amount: b.amount || 0,
  paid: b.paid || 0,
  status: b.status,
  /**
   * Where it has got to between the desk and the property, in the member's
   * words — the desk's own wording ("Sent to partner") is not theirs to read.
   */
  progress:
    b.status === 'Cancelled'
      ? 'Cancelled'
      : /Declined by partner/i.test(b.confirmation?.status || '')
        ? 'Finding another property'
        : /Confirmed by partner|Hotel confirmed/i.test(b.confirmation?.status || '')
          ? 'Confirmed by the property'
          : b.status === 'Pending'
            ? 'Waiting for our desk to confirm'
            : 'Confirmed by our desk',
  bookedOn: b.createdAt,
});

/**
 * Everything the signed-in member's own screens need: who they are, the
 * membership the desk holds, and their bookings with where each one has got
 * to. Read from their token, never from an id in the address.
 */
exports.memberMe = catchAsync(async (req, res) => {
  const me = req.member;
  const [membership, bookings] = await Promise.all([
    heldMembership(me),
    Booking.find({ customer: me._id }).sort({ createdAt: -1 }).lean(),
  ]);

  res.json({
    success: true,
    data: {
      member: { name: me.name, email: me.email || '', phone: me.phone, city: me.city || '' },
      membership: membershipForMember(membership),
      bookings: bookings.map(bookingForMember),
    },
  });
});

/**
 * The gifts a member has, and what has happened to each.
 *
 * Claim Your Gifts on the website had no API at all: the card marked
 * itself claimed in the browser and told the member the desk would be in
 * touch, which the desk had no way of knowing.
 */
exports.memberRewards = catchAsync(async (req, res) => {
  const rows = await Reward.find({ customer: req.member._id })
    .sort({ createdAt: -1 })
    .lean();

  res.json({
    success: true,
    count: rows.length,
    data: rows.map((r) => ({
      id: String(r._id),
      reference: r.code,
      gift: r.gift,
      kind: r.kind,
      value: r.value || 0,
      eligibility: r.eligibility || '',
      stage: r.stage,
      claimed: Boolean(r.claimedOn),
      claimedOn: r.claimedOn || null,
      deliveredOn: r.deliveredOn || null,
    })),
  });
});

/**
 * "I would like this one."
 *
 * Recorded against the reward and left for the desk. The stage is the
 * desk's to move — a gift somebody has to pack and post is not approved
 * by the person receiving it — so this writes the claim and nothing else.
 */
exports.claimReward = catchAsync(async (req, res) => {
  const reward = await Reward.findOne({ _id: req.params.id, customer: req.member._id });
  if (!reward) throw ApiError.notFound('No such gift on your account');

  if (['Delivered', 'Cancelled'].includes(reward.stage)) {
    throw ApiError.badRequest(
      reward.stage === 'Delivered' ? 'That gift has already been sent' : 'That gift is no longer available',
    );
  }

  if (!reward.claimedOn) {
    reward.claimedOn = new Date();
    await reward.save();
  }

  res.json({
    success: true,
    message: 'Claimed — our desk will be in touch',
    data: { id: String(reward._id), claimed: true, claimedOn: reward.claimedOn, stage: reward.stage },
  });
});

/** The code a member shares, made once and kept. */
async function referralCodeFor(customer) {
  if (customer.referral?.code) return customer.referral.code;

  const base = String(customer.name || 'SMIRA')
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 5) || 'SMIRA';
  const tail = String(customer.phone || '').replace(/\D/g, '').slice(-4) || '0000';
  const code = `${base}${tail}`;

  await Customer.updateOne({ _id: customer._id }, { $set: { 'referral.code': code } });
  return code;
}

/** What a member has referred, and what it has earned them. */
exports.memberReferrals = catchAsync(async (req, res) => {
  const me = req.member;
  const [code, rows] = await Promise.all([
    referralCodeFor(me),
    Referral.find({ referrer: me._id }).sort({ createdAt: -1 }).lean(),
  ]);

  const earned = rows.filter((r) => r.paid).reduce((s, r) => s + Number(r.reward || 0), 0);
  const pending = rows.filter((r) => !r.paid).reduce((s, r) => s + Number(r.reward || 0), 0);

  res.json({
    success: true,
    data: {
      code,
      earned,
      pending,
      referrals: rows.map((r) => ({
        id: String(r._id),
        reference: r.code,
        name: r.referredName,
        status: r.status,
        reward: r.reward || 0,
        rewardKind: r.rewardKind,
        paid: Boolean(r.paid),
        on: r.createdAt,
      })),
    },
  });
});

/**
 * Referring somebody.
 *
 * Raises the referral and a lead beside it, because a name and a number
 * with nobody chasing them is not a referral, it is a note. The same
 * person is not referred twice by the same member.
 */
exports.referSomeone = catchAsync(async (req, res) => {
  const me = req.member;
  const name = text(req.body?.name, 80);
  const phone = tenDigits(req.body?.phone);

  if (!name) throw ApiError.badRequest('Who are you referring?');
  if (phone.length < 10) throw ApiError.badRequest('We need their ten-digit mobile number');
  if (phone === tenDigits(me.phone)) throw ApiError.badRequest('That is your own number');

  const already = await Referral.findOne({ referrer: me._id, referredPhone: phone });
  if (already) throw ApiError.badRequest(`You have already referred ${already.referredName}`);

  const code = await referralCodeFor(me);
  const owner = await pickDeskOwner();
  const lead = await Lead.create({
    name,
    phone,
    source: 'Referral',
    label: 'Referral',
    tags: ['Referral', me.name].filter(Boolean),
    notes: [
      `Referred by ${me.name} (${me.phone}) — code ${code}`,
      'Raised from Refer & Earn on the website',
    ].join('\n'),
    owner,
    status: 'New',
  });

  const referral = await Referral.create({
    referrer: me._id,
    referrerName: me.name,
    referralCode: code,
    referredName: name,
    referredPhone: phone,
    lead: lead._id,
    status: 'Enquiry',
  });

  await Customer.updateOne({ _id: me._id }, { $inc: { 'referral.total': 1 } });

  res.status(201).json({
    success: true,
    message: `${name} has been referred — our desk will call them`,
    data: { id: String(referral._id), reference: referral.code, name, status: referral.status },
  });
});

/**
 * What a member would want telling.
 *
 * There is no notifications table and nothing writes to one. These are
 * worked out each time from what is true on the account right now — a
 * booking that is confirmed, a trip coming up, a membership waiting on
 * payment, a gift nobody has claimed, an offer that is running. The
 * website drew three of these from a file, so every member saw the same
 * trip to Goa.
 */
exports.memberNotifications = catchAsync(async (req, res) => {
  const me = req.member;
  const now = Date.now();
  const seenAt = me.notificationsReadAt ? new Date(me.notificationsReadAt).getTime() : 0;

  // Coupons and offers are not notifications: they show on the plans and the offers page.
  const [bookings, membership, rewards] = await Promise.all([
    Booking.find({ customer: me._id }).sort({ updatedAt: -1 }).limit(20).lean(),
    heldMembership(me, { populate: false }),
    Reward.find({ customer: me._id, stage: { $nin: ['Delivered', 'Cancelled'] } }).limit(10).lean(),
  ]);

  const out = [];
  const add = (n) => out.push({ ...n, unread: new Date(n.at).getTime() > seenAt });

  for (const b of bookings) {
    const at = b.updatedAt || b.createdAt;
    const name = b.hotel || b.packageName || b.bookingType || 'Your booking';

    if (b.status === 'Cancelled') {
      add({
        id: `booking-${b._id}-cancelled`,
        kind: 'Booking update', tone: 'reminder', icon: 'CircleCheck',
        title: name, body: `Booking ${b.code} has been cancelled.`,
        at, href: '/profile/bookings',
      });
    } else if (/Confirmed by partner|Hotel confirmed/i.test(b.confirmation?.status || '') || b.status === 'Confirmed') {
      add({
        id: `booking-${b._id}-confirmed`,
        kind: 'Booking update', tone: 'reminder', icon: 'CircleCheck',
        title: name, body: `Your booking ${b.code} is confirmed.`,
        at, href: '/profile/bookings',
      });
    }

    // A trip worth reminding them about, counted in whole days.
    const start = b.checkIn || b.departureOn;
    if (start && b.status !== 'Cancelled') {
      const days = Math.ceil((new Date(start).getTime() - now) / 86400000);
      if (days >= 0 && days <= 30) {
        add({
          id: `trip-${b._id}`,
          kind: 'Trip reminder', tone: 'reminder', icon: 'PlaneTakeoff',
          title: b.destination || name,
          body: days === 0
            ? 'Your trip starts today.'
            : `Your trip to ${b.destination || name} is in ${days} ${days === 1 ? 'day' : 'days'}.`,
          at, href: '/profile/bookings',
        });
      }
    }
  }

  if (membership) {
    const owed = Math.max(0, (membership.amount || 0) - (membership.paid || 0));
    if (owed > 0) {
      add({
        id: `membership-${membership._id}-owed`,
        kind: 'Membership', tone: 'offer', icon: 'Percent',
        title: membership.planName || 'Your membership',
        body: `₹${owed.toLocaleString('en-IN')} is left to pay before it starts.`,
        at: membership.receivedOn || membership.createdAt,
        cta: { label: 'Pay now', href: '/membership' },
      });
    }
    if (membership.expiresOn) {
      const days = Math.ceil((new Date(membership.expiresOn).getTime() - now) / 86400000);
      if (days >= 0 && days <= 60) {
        add({
          id: `membership-${membership._id}-renewal`,
          kind: 'Membership', tone: 'offer', icon: 'Percent',
          title: `${membership.planName || 'Your membership'} is ending`,
          body: `It runs out in ${days} ${days === 1 ? 'day' : 'days'}.`,
          // When we noticed, not when it runs out: a date in the
          // future is never older than the last time they looked, so
          // this one could never be marked read.
          at: membership.updatedAt || membership.receivedOn || membership.createdAt,
          cta: { label: 'Renew', href: '/membership' },
        });
      }
    }
  }

  for (const r of rewards) {
    if (r.claimedOn) continue;
    add({
      id: `gift-${r._id}`,
      kind: 'Gift', tone: 'offer', icon: 'Percent',
      title: r.gift,
      body: 'A gift on your account is waiting to be claimed.',
      at: r.createdAt,
      cta: { label: 'Claim it', href: '/profile/rewards' },
    });
  }

  out.sort((a, b) => new Date(b.at) - new Date(a.at));

  res.json({
    success: true,
    count: out.length,
    unread: out.filter((n) => n.unread).length,
    data: out.slice(0, 30),
  });
});

/**
 * What being a member has saved them, booking by booking.
 *
 * Every booking records what came off it: the member discount and any
 * offer discount, both already subtracted from what they paid. Adding
 * those up is the whole argument for the membership, and the website
 * was making the figure up — twelve thousand nine hundred and
 * ninety-nine, across six bookings, for every member who looked.
 */
exports.memberSavings = catchAsync(async (req, res) => {
  const rows = await Booking.find({ customer: req.member._id, status: { $ne: 'Cancelled' } })
    .sort({ createdAt: -1 })
    .lean();

  const bookings = rows
    .map((b) => {
      const c = b.charges || {};
      const membership = Number(c.membershipDiscount || 0);
      const offer = Number(c.offerDiscount || 0);
      return {
        reference: b.code,
        name: b.hotel || b.packageName || b.bookingType || 'Booking',
        destination: b.destination || '',
        kind: b.bookingType || '',
        on: b.checkIn || b.departureOn || b.createdAt,
        // What it would have come to without them, and what it did.
        listed: Number(c.base || 0) + Number(c.meals || 0) + Number(c.extra || 0) + Number(c.taxes || 0),
        paid: Number(b.amount || 0),
        membership,
        offer,
        saved: membership + offer,
      };
    })
    .filter((b) => b.saved > 0);

  const total = bookings.reduce((s, b) => s + b.saved, 0);

  res.json({
    success: true,
    data: {
      total,
      across: bookings.length,
      onMembership: bookings.reduce((s, b) => s + b.membership, 0),
      onOffers: bookings.reduce((s, b) => s + b.offer, 0),
      bookings,
    },
  });
});

/** They have looked. Everything older than now has been seen. */
exports.readNotifications = catchAsync(async (req, res) => {
  await Customer.updateOne({ _id: req.member._id }, { $set: { notificationsReadAt: new Date() } });
  res.json({ success: true, message: 'Marked as read' });
});

/* -- What the desk is selling -------------------------------------------- */

/**
 * The catalogue the website reads.
 *
 * Everything a member browses — hotels, villas, restaurants, spas, parks,
 * activities, packages — is Travel Inventory on the panel. The website had
 * no way to ask for any of it: /inventory is staff-only, so the site ran on
 * the copy bundled into its own build and nothing the desk added ever showed
 * up. This is that same stock with only the public parts on it, and no way
 * in: what a room costs the desk, which partner supplies it, how it is
 * allocated and who booked it stay behind the counter.
 *
 * A category with nothing Active in it comes back empty rather than as an
 * error, so the site can fall back to what it ships with and never show a
 * member a blank screen.
 */

/**
 * A date as the calendar in the room writes it.
 *
 * toISOString converts to UTC first, so midnight on the 1st in India
 * is 18:30 on the 31st in UTC and every date comes out a day early.
 * Rates and closures are about the day on the wall, not the meridian.
 */
const ymd = (d) => {
  const at = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(at.getTime())) return "";
  const pad = (x) => String(x).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
};

/** Sold out and Blocked are not on offer; the rest are. */
const ON_OFFER = ['Active', 'Limited', 'Low'];

/** A date the desk has closed, or a day it has emptied, is not bookable. */
function closedOn(item, on) {
  const key = ymd;
  if ((item.blackouts || []).some((b) => on >= key(b.from) && on <= key(b.to || b.from))) return true;
  const override = (item.availability || []).find((a) => key(a.date) === on);
  return Boolean(override && Number(override.left || 0) <= 0);
}

/** The nights of a stay: check-in up to but not including check-out. */
function nightsBetween(from, to) {
  const start = new Date(`${from}T00:00:00`);
  const end = to ? new Date(`${to}T00:00:00`) : start;
  if (Number.isNaN(start.getTime())) return [];

  const out = [];
  for (let d = new Date(start); out.length < 60; d.setDate(d.getDate() + 1)) {
    out.push(ymd(d));
    if (d >= end || out.length >= 60) break;
  }
  // A stay of one night is one night, not two.
  return out.length > 1 ? out.slice(0, -1) : out;
}

/**
 * What the property charges for a given night.
 *
 * The calendar the partner filled in, where they set that date; the
 * standard tariff where they did not. Nothing here is the desk’s or
 * the member’s to change — it is the price the property published.
 */
function rateOn(item, on) {
  const key = ymd;
  const day = (item.availability || []).find((a) => key(a.date) === on);
  const set = Number(day?.rate || 0);
  return set > 0 ? set : Number(item.baseRate || 0);
}

/**
 * A stay priced night by night, or null when no dates were asked for.
 *
 * `nights` is what each one costs, so a detail page can show the
 * member where the total came from rather than one number they have
 * to take on trust.
 */
function quoteFor(item, from, to) {
  if (!from) return null;
  const nights = nightsBetween(from, to);
  if (!nights.length) return null;

  const rows = nights.map((on) => {
    const base = rateOn(item, on);
    return {
      date: on,
      base,
      member: memberRate(base, item.markup, item.memberDiscount),
      was: sellingRate(base, item.markup),
      closed: closedOn(item, on),
    };
  });

  return {
    from,
    to: to || from,
    nights: rows,
    count: rows.length,
    total: rows.reduce((n, r) => n + r.member, 0),
    wasTotal: rows.reduce((n, r) => n + r.was, 0),
    anyClosed: rows.some((r) => r.closed),
  };
}

/** One row of stock, as a card on the website reads it. */
/** This deployment's own address. */
const ourBase = (req) => `${req.protocol}://${req.get('host')}`;

/**
 * A file we hold, addressed by whoever is serving it.
 *
 * An upload stores the address of the machine that took it, so a cover
 * added through a developer's backend is saved as localhost:9100/... and
 * shows nothing anywhere else. The id is the part that means something
 * and the database is shared, so the host is replaced with this one.
 * Anything that is not one of ours is left exactly as it was.
 */
const ourFile = (url, base) => {
  const ours = new RegExp('^https?://[^/]+(/api/uploads/[a-f0-9]{24})$', 'i');
  const at = String(url || '').match(ours);
  return at && base ? base + at[1] : url;
};

/**
 * A listing with no photos of its own borrows the ones its partner uploaded
 * when they signed up (property first, then rooms), so the website does not
 * show an empty box for a hotel that did send pictures.
 */
async function withPartnerPhotos(items) {
  const bare = items.filter((i) => !(i.images || []).length && i.partner);
  if (!bare.length) return items;
  const Partner = require('../models/Partner');
  const partners = await Partner.find({ _id: { $in: [...new Set(bare.map((i) => String(i.partner)))] } })
    .select('photos')
    .lean();
  const photos = new Map(
    partners.map((p) => [String(p._id), [...(p.photos?.property || []), ...(p.photos?.rooms || [])].filter(Boolean)])
  );
  return items.map((i) =>
    (i.images || []).length || !i.partner ? i : { ...i, images: photos.get(String(i.partner)) || [] }
  );
}

function forWebsite(item, base, stay) {
  const selling = sellingRate(item.baseRate, item.markup);
  const member = memberRate(item.baseRate, item.markup, item.memberDiscount);
  const left = Math.max(0, (item.units || 0) - (item.booked || 0) - (item.blocked || 0));

  return {
    id: item.code || String(item._id),
    ref: String(item._id),
    category: item.category,
    name: item.name,
    place: item.destination || '',
    grade: item.grade || '',
    description: item.description || '',
    address: item.address || '',
    gps: item.gps || '',
    checkIn: item.checkIn || '',
    checkOut: item.checkOut || '',

    /*
     * What the property charges, night by night, and what this stay
     * comes to. Both are the partner’s own numbers; the member picks
     * dates, never a price.
     */
    calendar: (item.availability || [])
      .filter((a) => a && a.date)
      .map((a) => ({
        date: ymd(a.date),
        rate: Number(a.rate || 0) || null,
        closed: Number(a.left ?? 1) <= 0,
      })),
    quote: quoteFor(item, stay?.from, stay?.to),
    amenities: item.amenities || [],
    images: (item.images || []).map((u) => ourFile(u, base)),
    /**
     * The rest of what a detail page draws. Nothing here is Smira's own
     * business — it is the property describing itself — so it goes out
     * whole, unlike the rates above it.
     */
    details: item.details || {},
    /** What a member pays, and what it would cost without the membership. */
    price: member,
    was: member < selling ? selling : 0,
    off: selling > 0 && member < selling ? Math.round(((selling - member) / selling) * 100) : 0,
    left,
    status: item.status,
    rooms: (item.rooms || []).map((r) => ({
      type: r.type,
      occupancy: r.occupancy,
      mealPlan: r.mealPlan,
      extraBed: r.extraBed,
      childPolicy: r.childPolicy,
      /** The member price and the rack rate it is struck from. */
      price: Number(r.member || r.smira || r.rack || 0),
      was: Number(r.rack || 0),
    })),
  };
}

/**
 * A category of stock, or all of it. `from` and `to` drop anything the desk
 * has closed over those nights, so a member is not shown a stay they cannot
 * have.
 */
exports.catalog = catchAsync(async (req, res) => {
  const { category, destination, q, from, to } = req.query;
  const where = { status: { $in: ON_OFFER } };
  if (category) where.category = category;
  if (destination) where.destination = new RegExp(String(destination).trim(), 'i');
  if (q) {
    const like = new RegExp(String(q).trim(), 'i');
    where.$or = [{ name: like }, { destination: like }, { description: like }];
  }

  const items = await withPartnerPhotos(
    await InventoryItem.find(where)
      .sort({ category: 1, name: 1 })
      .lean({ virtuals: false })
  );

  let open = items;
  if (from) {
    const start = new Date(from);
    const end = to ? new Date(to) : start;
    const nights = [];
    for (let d = new Date(start); d < end || nights.length === 0; d.setDate(d.getDate() + 1)) {
      nights.push(d.toISOString().slice(0, 10));
      if (nights.length > 60) break;
    }
    open = items.filter((item) => !nights.some((on) => closedOn(item, on)));
  }

  const base = ourBase(req);
  const stay = { from, to };
  res.json({ success: true, count: open.length, data: open.map((i) => forWebsite(i, base, stay)) });
});

/** One thing the desk sells, by its code or its id. */
exports.catalogItem = catchAsync(async (req, res) => {
  const { id } = req.params;
  const where = mongoose.isValidObjectId(id) ? { _id: id } : { code: String(id).toUpperCase() };
  const found = await InventoryItem.findOne({ ...where, status: { $in: ON_OFFER } }).lean({ virtuals: false });
  const item = found ? (await withPartnerPhotos([found]))[0] : found;
  if (!item) throw ApiError.notFound('We do not have that one');
  res.json({
    success: true,
    data: forWebsite(item, ourBase(req), { from: req.query.from, to: req.query.to }),
  });
});

/**
 * Somebody opened a listing on the website.
 *
 * It is counted against the day, so the partner's Performance page can show
 * the shape of a week rather than one number that only ever goes up.
 * Nothing about the visitor is recorded — this is a tally, not a trail.
 *
 * It answers 204 either way: a counter is not worth failing a page over,
 * and a listing that has since been taken down is not an error.
 */
exports.listingView = catchAsync(async (req, res) => {
  const { id } = req.params;
  const where = mongoose.isValidObjectId(id) ? { _id: id } : { code: String(id).toUpperCase() };

  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const item = await InventoryItem.findOne(where).select('views viewDays');

  if (item) {
    item.views = (item.views || 0) + 1;
    const same = (item.viewDays || []).find((d) => new Date(d.date).getTime() === today.getTime());
    if (same) same.count = (same.count || 0) + 1;
    else item.viewDays.push({ date: today, count: 1 });

    // Ninety days is as far back as the Performance page ever looks.
    const cutoff = today.getTime() - 90 * 86400000;
    item.viewDays = item.viewDays.filter((d) => new Date(d.date).getTime() >= cutoff);
    await item.save({ validateBeforeSave: false });
  }

  res.status(204).end();
});

/**
 * The offers the desk has put live, for the Offers screen and the promo
 * strips. A coupon's own code is included because a member has to be able
 * to quote it; how many times it has been used is not.
 */
exports.liveOffers = catchAsync(async (req, res) => {
  const now = new Date();
  // Whole days in India — see helpers/offerDays.js.
  const offers = await Offer.find({
    status: 'Live',
    // Coupons Sales gives to particular customers are never listed for everyone.
    audience: { $ne: 'Given' },
    ...require('../helpers/offerDays').inDatesQuery(now),
  })
    .sort({ endsOn: 1, createdAt: -1 })
    .lean();

  res.json({
    success: true,
    count: offers.length,
    data: offers.map(offerForWebsite),
  });
});

/**
 * The coupons Sales gave this member, from the lead's page.
 *
 * Only running ones, inside their dates — the same rules as the public
 * list — and only those given to the number they signed in with.
 */
exports.memberOffers = catchAsync(async (req, res) => {
  const ten = couponDigits(req.member.phone);
  const offers = ten
    ? await Offer.find({
        status: 'Live',
        audience: 'Given',
        'givenTo.phone': ten,
        ...require('../helpers/offerDays').inDatesQuery(new Date()),
      })
        .sort({ endsOn: 1, createdAt: -1 })
        .lean()
    : [];

  res.set('Cache-Control', 'no-store');
  res.json({ success: true, count: offers.length, data: offers.map(offerForWebsite) });
});

/** One offer as the website shows it — never who else it was given to. */
function offerForWebsite(o) {
  return {
    id: o.code || String(o._id),
    name: o.name,
    coupon: o.couponCode || '',
    description: o.description || '',
    kind: o.kind,
    value: o.value,
    maxDiscount: o.maxDiscount,
    minSpend: o.minSpend,
    appliesTo: o.appliesTo || [],
    // The membership plans it is for (plan codes); empty = every plan.
    plans: o.plans || [],
    endsOn: o.endsOn || null,
    // Given to this member by Sales, rather than open to everyone.
    personal: o.audience === 'Given',
  };
}

/**
 * Flash offers: the short ones a partner has put on their own listing.
 *
 * Its own screen rather than a filter on the offers above, because these
 * answer a different question. An offer is something to remember when you
 * come to book; a flash offer is a reason to book now, and the thing that
 * makes it worth showing is the clock on it. So each one comes back with
 * the listing attached — its name, where it is, a photograph and what it
 * costs before and after — and the moment it stops.
 *
 * One that has run out is left out here rather than shown greyed: an offer
 * the member cannot have is not an offer.
 */
exports.flashOffers = catchAsync(async (req, res) => {
  const now = new Date();
  const rows = await Offer.find({
    flash: true,
    status: 'Live',
    startsOn: { $lte: now },
    endsOn: { $gte: now },
  })
    .sort({ endsOn: 1 })
    .populate('listing')
    .lean();

  const live = rows.filter((o) => o.listing && ON_OFFER.includes(o.listing.status));

  res.json({
    success: true,
    count: live.length,
    data: live.map((o) => {
      const item = forWebsite(o.listing, ourBase(req));
      const percent = Number(o.value) || 0;
      // Struck from what a member would otherwise pay, so the saving shown
      // is the saving they actually make.
      const now_ = Math.round(item.price * (1 - percent / 100));
      return {
        id: o.code || String(o._id),
        name: o.name,
        description: o.description || '',
        percent,
        minSpend: o.minSpend || 0,
        endsOn: o.endsOn,
        listing: {
          id: item.id,
          category: item.category,
          name: item.name,
          place: item.place,
          image: (item.images || [])[0] || '',
          rating: item.details?.rating || null,
          reviews: item.details?.reviews || 0,
          price: now_,
          was: item.price,
          left: item.left,
        },
      };
    }),
  });
});

/**
 * Somebody asking the desk for help, from Get Help on the website.
 *
 * It opens a ticket on Support / Complaints, which is where the desk
 * already works — rather than an email nobody owns or a form that only
 * says "thanks". The SLA clock starts the moment it is saved, so a
 * complaint raised at midnight is already counting when the desk opens.
 *
 * What the visitor may set is what they know: the kind of problem, what
 * happened, and which booking it is about. The priority, the stage and
 * who it belongs to are the desk's, not theirs — a visitor marking their
 * own complaint Critical would put it in front of a hotel that has
 * actually burnt down.
 */
exports.support = catchAsync(async (req, res) => {
  const b = req.body || {};

  const name = text(b.name, 80);
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const email = text(b.email, 120).toLowerCase();
  const description = text(b.description, 2000);
  const reference = text(b.reference, 40).toUpperCase();

  if (name.length < 2) throw ApiError.badRequest('Tell us who you are');
  if (!/^[6-9]\d{9}$/.test(phone)) throw ApiError.badRequest('Enter a 10-digit mobile number');
  if (email && !/^\S+@\S+\.\S+$/.test(email)) throw ApiError.badRequest('That email does not look right');
  if (description.length < 10) throw ApiError.badRequest('Tell us a little more about what happened');

  const wanted = text(b.category, 40);
  const category = TICKET_CATEGORIES.includes(wanted) ? wanted : 'Customer service';

  const owner = await pickDeskOwner();
  const customer = await customerFor({ name, phone, email, profile: b.profile }, owner);
  const plan = await memberPlanOf(customer);
  const from = attribution(b.attribution);

  // A booking id they quoted, if we hold one. Nothing is refused over it —
  // a wrong id is still a complaint.
  const booking = reference ? await Booking.findOne({ code: reference }) : null;

  const lines = [
    `Raised on the website — ${category}`,
    reference ? `About ${reference}${booking ? '' : ' — no booking here matches that id, check with them'}` : '',
    plan ? `${plan} member` : 'Not a member',
    from.source !== 'Website' ? `Came from ${from.source}` : '',
  ].filter(Boolean);

  const ticket = await Ticket.create({
    customer: customer._id,
    customerName: customer.name,
    phone: customer.phone,
    category,
    subCategory: text(b.subCategory, 60) || undefined,
    description,
    booking: booking?._id,
    hotel: booking?.hotel || undefined,
    executive: owner,
    // Not the visitor's to set — see above.
    priority: 'Medium',
    stage: 'New',
    timeline: [
      { channel: 'Website', who: customer.name, text: description },
      ...lines.map((line) => ({ channel: 'Website', who: 'Website', text: line })),
    ],
  });

  res.status(201).json({
    success: true,
    message: 'Our desk has your complaint',
    data: { reference: ticket.code, category, raisedOn: ticket.createdAt },
  });
});

/* -- Any other thing the website asks for -------------------------------- */

/**
 * A service enquiry, whatever the service is.
 *
 * Plan a trip, a visa, travel insurance, forex — screens that each asked a
 * different set of questions and then only told the visitor it had been
 * sent. Nothing left the browser, so the desk never heard about any of it.
 *
 * Rather than an endpoint per screen, the form names its service and hands
 * over whatever it asked, as label and answer. It lands in Sales & Leads as
 * a new lead with the whole form written onto it, tagged by service so the
 * desk can filter to just the visa enquiries or just the trip plans.
 */
exports.enquiry = catchAsync(async (req, res) => {
  const b = req.body || {};

  const service = text(b.service, 40) || 'Enquiry';
  const name = text(b.name, 80);
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const email = text(b.email, 120).toLowerCase();

  if (name.length < 2) throw ApiError.badRequest('Tell us your name');
  if (!/^[6-9]\d{9}$/.test(phone)) throw ApiError.badRequest('Enter a 10-digit mobile number');
  if (email && !/^\S+@\S+\.\S+$/.test(email)) throw ApiError.badRequest('That email does not look right');

  /** Whatever the form asked, in the order it asked it. */
  const answers = Array.isArray(b.answers) ? b.answers.slice(0, 40) : [];
  const lines = [
    `${service} — asked for on the website`,
    ...answers
      .map((a) => [text(a?.label, 60), text(a?.value, 200)])
      .filter(([label, value]) => label && value)
      .map(([label, value]) => `${label}: ${value}`),
  ];
  const brief = lines.join('\n');

  const lead = await Lead.create({
    name,
    phone: `+91 ${phone.slice(0, 5)} ${phone.slice(5)}`,
    email: email || undefined,
    destination: text(b.destination, 120) || undefined,
    pax: b.pax ? count(b.pax, 1, 60) : undefined,
    travelDate: day(b.travelDate),
    ...attribution(b.attribution),
    label: service,
    tags: [service].concat(list(b.tags, 4)),
    notes: brief,
    // Not the visitor's to decide.
    status: 'New',
    score: 'Warm',
    priority: 'Medium',
    owner: await pickDeskOwner(),
    activities: [{ kind: 'note', text: brief, byName: 'Website' }],
  });
  require('../helpers/notify').welcome(lead).catch(() => {});

  res.status(201).json({
    success: true,
    message: 'Enquiry received',
    data: { reference: lead.code },
  });
});

/* -- The member's wishlist ------------------------------------------------ */

/** Newest first, and only the fields the cards need. */
const wishlistOut = (member) =>
  [...(member.wishlist || [])]
    .sort((a, b) => new Date(b.savedAt || 0) - new Date(a.savedAt || 0))
    .map((w) => ({
      href: w.href,
      name: w.name || '',
      place: w.place || '',
      image: w.image || '',
      savedAt: w.savedAt,
    }));

exports.wishlistRead = catchAsync(async (req, res) => {
  res.json({ success: true, data: wishlistOut(req.member) });
});

/**
 * Save something, or take it off again.
 *
 * The browser sends what it has as well, because somebody browses signed
 * out, saves a few things, and only then signs in. Those are merged rather
 * than thrown away — the alternative is a member watching their list empty
 * itself the moment they log in.
 *
 * `href` is the identity, so saving the same page twice is not two entries.
 */
exports.wishlistWrite = catchAsync(async (req, res) => {
  const member = req.member;
  const current = member.wishlist || [];

  const clean = (w) => ({
    href: text(w?.href, 400),
    name: text(w?.name, 200),
    place: text(w?.place, 200),
    image: text(w?.image, 600),
    savedAt: w?.savedAt ? new Date(w.savedAt) : new Date(),
  });

  const byHref = new Map(current.map((w) => [w.href, w]));

  // Anything the browser was holding before they signed in.
  (Array.isArray(req.body?.merge) ? req.body.merge : []).slice(0, 200).forEach((w) => {
    const item = clean(w);
    if (item.href && !byHref.has(item.href)) byHref.set(item.href, item);
  });

  const save = req.body?.save ? clean(req.body.save) : null;
  const drop = text(req.body?.remove, 400);

  if (save?.href) byHref.set(save.href, { ...byHref.get(save.href), ...save });
  if (drop) byHref.delete(drop);

  // A wishlist is a shortlist. Past a couple of hundred it is a scrape.
  member.wishlist = [...byHref.values()]
    .sort((a, b) => new Date(b.savedAt || 0) - new Date(a.savedAt || 0))
    .slice(0, 200);
  await member.save({ validateBeforeSave: false });

  res.json({ success: true, data: wishlistOut(member) });
});

/* -- The blog ------------------------------------------------------------- */

/**
 * A post, shaped the way the website's blog screens already read one.
 *
 * Those screens were written against the site's own bundled articles, so
 * a post from the desk arrives in the same shape and nothing downstream
 * has to know which of the two it is holding. `id` is the slug because
 * that is what the address bar shows.
 */
const blogForWebsite = (b, base) => ({
  id: b.slug,
  code: b.code,
  desk: true,
  category: b.category || 'guide',
  tag: b.tag || '',
  title: b.title,
  excerpt: b.excerpt || '',
  date: b.publishedOn
    ? new Date(b.publishedOn).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
    : '',
  readMins: b.readMins || 5,
  image: ourFile(b.coverUrl, base) || '',
  author: b.author || '',
  latest: Boolean(b.latest),
  popular: Boolean(b.popular),
  body: (b.body || []).map((s) => ({
    h: s.h || '',
    p: (s.p || []).filter(Boolean),
    list: (s.list || []).filter(Boolean),
  })),
});

/** Everything the desk has published, newest first. */
exports.blogs = catchAsync(async (req, res) => {
  const where = { status: 'Published' };
  if (req.query.category) where.category = String(req.query.category);

  const rows = await Blog.find(where)
    .sort({ publishedOn: -1, createdAt: -1 })
    .lean();

  const base = ourBase(req);
  res.json({ success: true, count: rows.length, data: rows.map((b) => blogForWebsite(b, base)) });
});

/**
 * One article, by its slug or by the code the desk quotes.
 *
 * Reading it counts as a read. The count is advanced without waiting and
 * without validating the document, because a failed counter must never be
 * the reason a reader cannot see an article.
 */
exports.blogPost = catchAsync(async (req, res) => {
  const key = String(req.params.slug || '').trim();
  const post = await Blog.findOne({
    status: 'Published',
    $or: [{ slug: key.toLowerCase() }, { code: key.toUpperCase() }],
  }).lean();

  if (!post) throw ApiError.notFound('Post not found');

  Blog.updateOne({ _id: post._id }, { $inc: { views: 1 } }).catch(() => {});

  res.json({ success: true, data: blogForWebsite(post, ourBase(req)) });
});

/* -- The home page Grab Offers strip -------------------------------------- */

/**
 * A card, shaped the way the strip already reads one.
 *
 * Same contract as everything else here: the website's own bundled cards
 * and the desk's arrive identically, so the component cannot tell them
 * apart. `tone` is a name the website maps to a gradient, never a colour,
 * because the gradient has to exist in the stylesheet it was built with.
 */
const homeOfferForWebsite = (o, base) => ({
  id: o.code,
  desk: true,
  tab: o.tab,
  badge: o.badge || '',
  title: o.title,
  points: (o.points || []).filter(Boolean),
  href: o.href || '/offers',
  image: ourFile(o.imageUrl, base) || '',
  tone: o.tone || 'indigo',
});

/** The strip, in the order the desk arranged it. Live cards only. */
exports.homeOffers = catchAsync(async (req, res) => {
  const rows = await HomeOffer.find({ status: 'Live' })
    .sort('order createdAt')
    .lean();

  const base = ourBase(req);
  res.json({ success: true, count: rows.length, data: rows.map((o) => homeOfferForWebsite(o, base)) });
});

/**
 * One slide of the banner carousel, in the shape the website's own
 * bundled slides already have — so the component cannot tell a desk
 * slide from a shipped one, and needs no branch for either.
 *
 * The figure is sent apart from the words around it because the design
 * draws it enormous and the words small. Joining them here would make
 * the website take them apart again, with a rule about where to cut.
 */
const homeBannerForWebsite = (b, base) => ({
  id: b.code,
  desk: true,
  eyebrow: b.eyebrow || '',
  headline: b.headline || '',
  figure: b.figure,
  unit: b.unit || '',
  suffix: b.suffix || '',
  copy: b.copy || '',
  cta: { label: b.ctaLabel || 'Book now', href: b.ctaHref || '/membership' },
  image: ourFile(b.imageUrl, base) || '',
  alt: b.alt || '',
});

/** The carousel, in the order the desk arranged it. Live slides only. */
exports.homeBanners = catchAsync(async (req, res) => {
  const rows = await HomeBanner.find({ status: 'Live' })
    .sort('order createdAt')
    .lean();

  const base = ourBase(req);
  res.json({ success: true, count: rows.length, data: rows.map((b) => homeBannerForWebsite(b, base)) });
});
