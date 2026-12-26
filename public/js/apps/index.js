/**
 * Sub-app registry (client side).
 *
 * Each module exports { icon, render(el, ctx) } and is keyed by the same
 * section key used on the server (server/apps/index.js). The server decides
 * which sections a user can see; the shell only shows modules listed in /api/me.
 *
 * ctx = { me, can(perm), hasSection(key), section, path[], query, navigate, setTitle, refreshMe }
 */
import enrollment from './enrollment.js';
import notices from './notices.js';
import directory from './directory.js';
import admin from './admin.js';

export const clientApps = {
  dashboard: { icon: 'home' },
  enrollment,
  notices,
  directory,
  admin,
};
