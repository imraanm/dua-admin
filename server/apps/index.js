/**
 * Sub-app registry (server side).
 *
 * To add a sub-app: create server/apps/<key>.js exporting
 *   { key, name, description, order, permissions, roles?, notificationTypes?, schema?, migrate?, seed?, router(), summary? }
 * and add it to this list. Add the matching client module in public/js/apps/.
 */
import enrollment from './enrollment.js';
import notices from './notices.js';
import directory from './directory.js';

export const apps = [enrollment, notices, directory];
