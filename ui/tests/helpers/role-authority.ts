import { setCurrentAuthority } from '@/composables/useCan';

/** The scopes each built-in role holds, as the server's `/auth/user` sends them. */
export const ROLE_SCOPES = {
  viewer: ['read'],
  operator: [
    'read',
    'containers:watch',
    'containers:update',
    'containers:control',
    'triggers:test',
  ],
  admin: [
    'read',
    'containers:watch',
    'containers:update',
    'containers:control',
    'triggers:test',
    'admin',
    'api-keys:manage',
  ],
} as const;

export function actAs(role: keyof typeof ROLE_SCOPES): void {
  setCurrentAuthority({ role, scopes: [...ROLE_SCOPES[role]] });
}

/** An API-key style scope set that holds `triggers:test` but not `containers:update`. */
export function actWithScopes(scopes: string[]): void {
  setCurrentAuthority({ role: 'operator', scopes });
}

export function resetAuthority(): void {
  setCurrentAuthority(undefined);
}
