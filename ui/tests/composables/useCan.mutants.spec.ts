import { can, setCurrentAuthority, useCan } from '@/composables/useCan';

describe('useCan mutants', () => {
  afterEach(() => {
    setCurrentAuthority(undefined);
  });

  it.each(['viewer', 'operator', 'admin'])('accepts the %s role', (role) => {
    setCurrentAuthority({ role });

    expect(useCan().role.value).toBe(role);
  });

  it('rejects a role that is not one of the known roles', () => {
    setCurrentAuthority({ role: '' });
    expect(useCan().role.value).toBeUndefined();

    setCurrentAuthority({ role: 'root' });
    expect(useCan().role.value).toBeUndefined();
  });

  it('keeps only string scopes', () => {
    setCurrentAuthority({ scopes: ['container:read', 5, null, { a: 1 }, 'container:update'] });

    expect(useCan().scopes.value).toEqual(['container:read', 'container:update']);
    expect(can('container:read')).toBe(true);
    expect(can('5')).toBe(false);
  });

  it('treats a non-array scopes value as unknown authority', () => {
    setCurrentAuthority({ scopes: 'admin' });

    expect(useCan().scopes.value).toBeUndefined();
    expect(can('anything')).toBe(true);
  });

  it('isAdmin follows the admin scope once scopes are known', () => {
    const { isAdmin } = useCan();
    expect(isAdmin.value).toBe(true);

    setCurrentAuthority({ scopes: ['container:read'] });
    expect(isAdmin.value).toBe(false);

    setCurrentAuthority({ scopes: ['admin'] });
    expect(isAdmin.value).toBe(true);

    setCurrentAuthority({ scopes: [] });
    expect(isAdmin.value).toBe(false);
  });

  it('denies a scope that is not granted and does not treat the empty scope as granted', () => {
    setCurrentAuthority({ scopes: ['container:read'] });

    expect(can('container:update')).toBe(false);
    expect(can('')).toBe(false);
  });
});
