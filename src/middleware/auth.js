const jwt = require('jsonwebtoken');
const ApiError = require('../helpers/ApiError');
const catchAsync = require('../helpers/catchAsync');
const User = require('../models/User');
const { peersOf } = require('./scope');

/** Reads the bearer token and hangs the live user off the request. */
const protect = catchAsync(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) throw ApiError.unauthorized();

  const payload = jwt.verify(token, process.env.JWT_SECRET);

  // A partner's token opens the partner portal and nothing else. Failing to
  // find a user would refuse it anyway; saying so means that stays true even
  // if an id ever collides.
  if (payload.kind === 'partner') throw ApiError.forbidden('Partner accounts cannot open the staff panel');

  const user = await User.findById(payload.sub).populate('role');
  if (!user) throw ApiError.unauthorized('That account no longer exists');
  if (user.status !== 'Active') throw ApiError.forbidden('That account has been disabled');
  // Their own permissions, where the desk has customised them.
  require('../helpers/customAccess').apply(user);
  if (user.passwordChangedAfter(payload.iat)) {
    throw ApiError.unauthorized('The password changed — sign in again');
  }

  /*
   * Seen just now. Using the panel is what "online" means: the dot on Users
   * and Team Status goes green, and Last active is the last time they did
   * something — not the last time they typed a password. Written at most
   * once a minute, and never holding the request up.
   */
  const now = Date.now();
  if (!user.lastActiveAt || now - new Date(user.lastActiveAt).getTime() > 60 * 1000) {
    const seen = { lastActiveAt: new Date(now) };
    if (!user.live || user.live === 'Offline') seen.live = 'Online';
    User.updateOne({ _id: user._id }, { $set: seen }).catch(() => {});
    user.set(seen);
  }

  req.user = user;

  // Worked out once here so every list on this request shares the answer.
  req.visibleUserIds = await peersOf(user);

  next();
});

/**
 * `can('Booking', 'edit')` — the permission matrix from the Users & Roles
 * sheet, enforced. The role carries which modules it may open and what it may
 * do inside them.
 */
/** What this role may do on one module: its own page list, else the old way. */
function allowed(role, module, action) {
  if (!role) return false;
  if (role.superAdmin) return true;
  const access = role.access;
  const page = access && (typeof access.get === 'function' ? access.get(module) : access[module]);
  if (page) return page.includes(action);
  return Boolean(role.modules?.includes(module) && role.permissions?.includes(action));
}

const WORDS = { view: 'open', create: 'add', edit: 'edit', delete: 'delete' };

const can = (module, action) =>
  catchAsync(async (req, res, next) => {
    const role = req.user?.role;
    if (!role) throw ApiError.forbidden('No role is set on your account');
    if (allowed(role, module, action)) return next();
    if (!allowed(role, module, 'view')) throw ApiError.forbidden(`Your role cannot open ${module}`);
    throw ApiError.forbidden(`Your role cannot ${WORDS[action] || action} in ${module}`);
  });

/** For the handful of places a named role is simpler than a permission. */
const restrictTo = (...roleNames) =>
  catchAsync(async (req, res, next) => {
    if (!roleNames.includes(req.user?.role?.name)) {
      throw ApiError.forbidden('Your role cannot do that');
    }
    next();
  });

module.exports = { protect, can, restrictTo, allowed };
