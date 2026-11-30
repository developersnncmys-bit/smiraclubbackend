/**
 * A user's own permissions, when the desk has customised them.
 *
 * Normally everything a person may do comes from their role. Customising a
 * user gives them their own copy — pages and actions, how far they see, what
 * they approve — and from then on that copy is what every check reads: it is
 * laid over the role loaded for the request (in memory only, the role itself
 * is never changed), so can(), the data scope and approvals all follow it.
 */
const toObj = (m) => (m && typeof m.get === 'function' ? Object.fromEntries(m) : m || {});

function apply(user) {
  const c = user?.custom;
  const role = user?.role;
  if (!c?.on || !role || typeof role !== 'object' || role.superAdmin) return user;
  const access = toObj(c.access);
  const pages = Object.entries(access).filter(([, a]) => (a || []).includes('view'));
  role.access = Object.fromEntries(pages);
  role.modules = pages.map(([m]) => m);
  const extra = (c.permissions || []).filter((p) => !['view', 'create', 'edit', 'delete'].includes(p));
  role.permissions = [...new Set([...pages.flatMap(([, a]) => a), ...extra])];
  if (c.scope) role.scope = c.scope;
  if (Array.isArray(c.approvals)) role.approvals = c.approvals;
  if (c.dashboard) role.dashboard = c.dashboard;
  return user;
}

module.exports = { apply, toObj };
