import { isFromControl } from '@/utils/interactive-target';

function tree(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

const target = (root: HTMLElement) => root.querySelector('[data-t]');

describe('isFromControl', () => {
  it.each([
    '<a href="#" data-t></a>',
    '<button><span data-t></span></button>',
    '<input data-t>',
    '<select data-t></select>',
    '<textarea data-t></textarea>',
    '<summary data-t></summary>',
    '<div contenteditable="true" data-t></div>',
    '<div contenteditable="" data-t></div>',
    '<div role="button" data-t></div>',
    '<div role="link" data-t></div>',
    '<div role="checkbox" data-t></div>',
    '<div role="switch" data-t></div>',
    '<div role="menuitem" data-t></div>',
    '<div role="tab" data-t></div>',
    '<div role="separator" tabindex="0" data-t></div>',
  ])('treats %s as a control', (html) => {
    expect(isFromControl(target(tree(html)))).toBe(true);
  });

  it.each([
    '<div data-t></div>',
    '<a data-t></a>',
    '<div contenteditable="false" data-t></div>',
    '<div role="separator" data-t></div>',
  ])('does not treat %s as a control', (html) => {
    expect(isFromControl(target(tree(html)))).toBe(false);
  });

  it('ignores targets that are not elements', () => {
    expect(isFromControl(null)).toBe(false);
    expect(isFromControl(window)).toBe(false);
  });

  it('stops at the boundary, even when the boundary or an ancestor is a control', () => {
    const outer = tree(
      '<div role="button"><div role="button" id="row"><span data-t></span></div></div>',
    );
    const row = outer.querySelector('#row');
    expect(isFromControl(target(outer), row)).toBe(false);
    expect(isFromControl(row, row)).toBe(false);
    expect(isFromControl(target(outer), window)).toBe(true);
  });
});
