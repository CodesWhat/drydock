import { downloadTextFile } from '@/utils/download-text';

describe('downloadTextFile mutants', () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;

  afterEach(() => {
    vi.unstubAllGlobals();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    vi.restoreAllMocks();
  });

  it('returns false instead of throwing when the URL global is missing', () => {
    vi.stubGlobal('URL', undefined);

    expect(downloadTextFile('a.txt', 'hello')).toBe(false);
  });

  it('hides the throwaway link while it is clicked', () => {
    URL.createObjectURL = vi.fn(() => 'blob:test');
    URL.revokeObjectURL = vi.fn();
    const seen: Array<{ display: string; href: string; download: string; attached: boolean }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      seen.push({
        display: this.style.display,
        href: this.getAttribute('href') ?? '',
        download: this.download,
        attached: document.body.contains(this),
      });
    });

    expect(downloadTextFile('notes.txt', 'hello')).toBe(true);

    expect(seen).toEqual([
      { display: 'none', href: 'blob:test', download: 'notes.txt', attached: true },
    ]);
    expect(document.body.querySelector('a[download]')).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test');
  });
});
