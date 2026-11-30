/** Roles and permissions from the V1 spec. Custom roles are phase 2. */

export const ROLES = ['owner', 'manager', 'front_desk', 'marketing', 'practitioner'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  manager: 'Manager',
  front_desk: 'Front desk',
  marketing: 'Marketing',
  practitioner: 'Practitioner',
};

export type Permission =
  | 'clients.read'
  | 'clients.contact_details'
  | 'clients.write'
  | 'leads.read'
  | 'leads.write'
  | 'pipeline.edit_stages'
  | 'tasks.write'
  | 'import.run'
  | 'dashboard.view'
  | 'revenue.view'
  | 'automations.edit'
  | 'reviews.manage'
  | 'audit.view'
  | 'staff.manage'
  | 'settings.manage'
  | 'export.all';

const ALL: Permission[] = [
  'clients.read', 'clients.contact_details', 'clients.write', 'leads.read', 'leads.write',
  'pipeline.edit_stages', 'tasks.write', 'import.run', 'dashboard.view', 'revenue.view',
  'automations.edit', 'reviews.manage', 'audit.view', 'staff.manage', 'settings.manage', 'export.all',
];

const MATRIX: Record<Role, Permission[]> = {
  owner: ALL,
  manager: [
    'clients.read', 'clients.contact_details', 'clients.write', 'leads.read', 'leads.write',
    'pipeline.edit_stages', 'tasks.write', 'import.run', 'dashboard.view', 'revenue.view', 'automations.edit',
    'reviews.manage',
  ],
  front_desk: ['clients.read', 'clients.contact_details', 'clients.write', 'leads.read', 'leads.write', 'tasks.write'],
  // Marketing sees leads and the dashboard but not client contact details by default.
  marketing: ['clients.read', 'leads.read', 'leads.write', 'dashboard.view', 'reviews.manage'],
  practitioner: ['clients.read', 'clients.contact_details', 'tasks.write'],
};

/** Owners can toggle a small set of permissions per user. */
export const OVERRIDABLE: Permission[] = ['revenue.view', 'clients.contact_details', 'import.run', 'dashboard.view'];

export function permissionsFor(role: Role, overrides: Record<string, boolean> = {}): Set<Permission> {
  const set = new Set<Permission>(MATRIX[role]);
  for (const p of OVERRIDABLE) {
    if (overrides[p] === true) set.add(p);
    if (overrides[p] === false) set.delete(p);
  }
  return set;
}

export function can(role: Role, perm: Permission, overrides: Record<string, boolean> = {}) {
  return permissionsFor(role, overrides).has(perm);
}

/** Two-factor is mandatory for these roles (and for platform admins). */
export const MFA_REQUIRED_ROLES: Role[] = ['owner', 'manager'];

export const PERMISSION_LABELS: Partial<Record<Permission, string>> = {
  'revenue.view': 'See revenue',
  'clients.contact_details': 'See client phone and email',
  'import.run': 'Run Fresha imports',
  'dashboard.view': 'See the dashboard',
};

/**
 * Overrides to store for a member, given the permissions the owner ticked.
 * Only differences from the role's defaults are kept, so a later change to a
 * role's defaults still reaches people who were never customised.
 */
export function overridesFor(role: Role, ticked: Permission[]): Record<string, boolean> {
  const base = new Set(MATRIX[role]);
  const out: Record<string, boolean> = {};
  for (const p of OVERRIDABLE) {
    const want = ticked.includes(p);
    if (want !== base.has(p)) out[p] = want;
  }
  return out;
}

export type SupportScope = 'read' | 'read_write';

/**
 * What support staff can do inside a clinic during an owner's grant. Never
 * client phone/email, revenue, staff, settings or exports.
 */
export function supportPermissions(scope: SupportScope): Set<Permission> {
  const read: Permission[] = ['clients.read', 'leads.read', 'dashboard.view', 'audit.view'];
  const write: Permission[] = ['clients.write', 'leads.write', 'tasks.write', 'import.run'];
  return new Set(scope === 'read_write' ? [...read, ...write] : read);
}

/** At least one active owner must remain. */
export function wouldLeaveNoOwner(
  members: { user_id: string; role: Role; status: string }[],
  change: { userId: string; role?: Role; status?: string; removed?: boolean },
): boolean {
  const after = members
    .filter((m) => !(change.removed && m.user_id === change.userId))
    .map((m) => (m.user_id === change.userId ? { ...m, role: change.role ?? m.role, status: change.status ?? m.status } : m));
  return !after.some((m) => m.role === 'owner' && m.status === 'active');
}
