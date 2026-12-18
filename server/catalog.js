/**
 * The catalog of sections (sub-apps) and the permissions each one defines.
 * Sub-apps register themselves in server/apps/index.js; the Administration
 * section is part of the core container.
 */
import { apps } from './apps/index.js';

export const ADMIN_ROLE = 'institution_admin';
export const ADMIN_ROLE_NAME = 'Institution Administrator';

export const ADMIN_SECTION = {
  key: 'admin',
  name: 'Administration',
  description: 'Manage users, roles, access and review the audit log.',
  order: 100,
  permissions: [
    { key: 'users.view', label: 'View users' },
    { key: 'users.create', label: 'Create users' },
    { key: 'users.edit', label: 'Edit user details' },
    { key: 'users.activate', label: 'Activate / deactivate users' },
    { key: 'users.delete', label: 'Delete users' },
    { key: 'users.reset_password', label: 'Reset user passwords' },
    { key: 'roles.assign', label: 'Assign / remove user roles' },
    { key: 'access.manage', label: 'Grant / revoke section access' },
    { key: 'roles.manage', label: 'Create and edit roles' },
    { key: 'audit.view', label: 'View the audit log' },
  ],
};

export const DASHBOARD = { key: 'dashboard', name: 'Dashboard', description: 'Your overview.', core: true, order: 0, permissions: [] };

/** All sections, including the always-available dashboard. */
export const SECTIONS = [DASHBOARD, ...apps, ADMIN_SECTION]
  .map(({ key, name, description, order = 50, core = false, permissions = [] }) => ({ key, name, description, order, core, permissions }))
  .sort((a, b) => a.order - b.order);

export const SECTION_KEYS = SECTIONS.map((s) => s.key);
export const GRANTABLE_SECTIONS = SECTIONS.filter((s) => !s.core).map((s) => s.key);

/** permission key -> section key */
export const PERMISSION_SECTION = Object.fromEntries(
  SECTIONS.flatMap((s) => s.permissions.map((p) => [p.key, s.key]))
);
export const ALL_PERMISSIONS = Object.keys(PERMISSION_SECTION);

/**
 * Roles created on first run: the Institution Administrator, plus the starter roles each
 * sub-app declares (`roles: [{ key, name, description, sections, permissions }]`).
 * A sub-app added later gets its starter roles on the next start (see seed.js).
 */
export const ROLE_SEEDS = [
  {
    key: ADMIN_ROLE,
    name: ADMIN_ROLE_NAME,
    description: 'Full access to every section and all administration functions.',
    system: true,
    sections: GRANTABLE_SECTIONS,
    permissions: ALL_PERMISSIONS,
  },
  ...apps.flatMap((a) => a.roles || []),
];
