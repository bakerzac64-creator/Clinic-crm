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
  | 'audit.view'
  | 'staff.manage'
  | 'settings.manage'
  | 'export.all';

const ALL: Permission[] = [
  'clients.read', 'clients.contact_details', 'clients.write', 'leads.read', 'leads.write',
  'pipeline.edit_stages', 'tasks.write', 'import.run', 'dashboard.view', 'revenue.view',
  'automations.edit', 'audit.view', 'staff.manage', 'settings.manage', 'export.all',
];

const MATRIX: Record<Role, Permission[]> = {
  owner: ALL,
  manager: [
    'clients.read', 'clients.contact_details', 'clients.write', 'leads.read', 'leads.write',
    'pipeline.edit_stages', 'tasks.write', 'import.run', 'dashboard.view', 'revenue.view', 'automations.edit',
  ],
  front_desk: ['clients.read', 'clients.contact_details', 'clients.write', 'leads.read', 'leads.write', 'tasks.write'],
  // Marketing sees leads and the dashboard but not client contact details by default.
  marketing: ['clients.read', 'leads.read', 'leads.write', 'dashboard.view'],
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
