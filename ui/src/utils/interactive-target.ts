const CONTROL_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="radio"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="combobox"]',
  '[role="slider"]',
  '[role="textbox"]',
  '[role="separator"][tabindex]',
].join(',');

/**
 * Whether a key event started on a control that handles the key itself.
 * `boundary` is the element whose handler is asking (a clickable row, say):
 * it and everything outside it don't count.
 */
export function isFromControl(
  target: EventTarget | null,
  boundary: EventTarget | null = null,
): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  const control = target.closest(CONTROL_SELECTOR);
  if (!control || control === boundary) {
    return false;
  }
  return !(boundary instanceof Element) || boundary.contains(control);
}
