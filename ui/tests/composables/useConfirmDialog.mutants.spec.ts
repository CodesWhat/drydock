import { useConfirmDialog } from '@/composables/useConfirmDialog';

describe('useConfirmDialog mutants', () => {
  afterEach(() => {
    useConfirmDialog().dismiss();
  });

  it('accept with no pending dialog resolves quietly', async () => {
    const { accept, visible, current } = useConfirmDialog();

    await expect(accept()).resolves.toBeUndefined();

    expect(visible.value).toBe(false);
    expect(current.value).toBeNull();
  });

  it('reject with no pending dialog does not throw', () => {
    const { reject, visible, current } = useConfirmDialog();

    expect(() => reject()).not.toThrow();

    expect(visible.value).toBe(false);
    expect(current.value).toBeNull();
  });

  it('reject without a reject callback still closes the dialog', () => {
    const { require, reject, visible } = useConfirmDialog();
    require({ header: 'h', message: 'm' });

    expect(() => reject()).not.toThrow();

    expect(visible.value).toBe(false);
  });
});
