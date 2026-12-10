describe('useIcons mutants', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('@/preferences/store');
  });

  it('falls back to the default library for a string that is not a known library', async () => {
    vi.doMock('@/preferences/store', () => ({
      preferences: { icons: { library: 'not-a-library', scale: 1 } },
    }));
    const { useIcons } = await import('@/composables/useIcons');
    const { iconLibrary, icon } = useIcons();

    expect(iconLibrary.value).toBe('ph-duotone');
    expect(icon('eye')).toBe('ph:eye-duotone');
  });
});
