import { HttpResponse, http } from 'msw';
import type { UserView } from '@/services/users';
import { hasDemoFactor } from './totp';

const demoUser = { username: 'demo', displayName: 'Demo User', role: 'admin' };

/**
 * Simulate a brief "server offline" period after logout so the login page
 * shows the "Connection Lost" overlay for a few seconds before recovering.
 * Each browser tab tracks its own logout timestamp (module-level state is
 * per service-worker client in MSW), giving every user an independent
 * experience.
 */
const OFFLINE_DURATION_MS = 5_000;
let offlineUntil = 0;

function isOffline(): boolean {
  return Date.now() < offlineUntil;
}

export const authHandlers = [
  http.get('/api/v1/auth/status', () => {
    if (isOffline()) {
      return HttpResponse.error();
    }
    return HttpResponse.json({
      providers: [{ type: 'basic', name: 'basic' }],
      errors: [],
    });
  }),

  http.get('/api/v1/users', () => {
    const row: UserView = {
      id: 'basic',
      username: demoUser.username,
      role: 'admin',
      disabled: false,
      source: 'environment',
      createdAt: null,
      updatedAt: null,
      twoFactor: hasDemoFactor(),
    };
    return HttpResponse.json({ data: [row] });
  }),

  http.get('/auth/user', () => {
    if (isOffline()) {
      return new HttpResponse(null, { status: 401 });
    }
    return HttpResponse.json(demoUser);
  }),

  http.post('/auth/login', () => HttpResponse.json(demoUser)),

  http.post('/auth/logout', () => {
    offlineUntil = Date.now() + OFFLINE_DURATION_MS;
    return HttpResponse.json({ success: true });
  }),

  http.post('/auth/remember', () => HttpResponse.json({ success: true })),

  http.get('/auth/oidc/:name/redirect', () => HttpResponse.json({ redirectUrl: '/' })),
];
