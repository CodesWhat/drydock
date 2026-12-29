import { readBuiltImageTag } from './recreate-reference.js';

const ID = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const TAG = 'my-app:edge';
const LABEL = `${ID} ${TAG}`;

test('recovers the tag associated with the exact runtime image ID', () => {
  expect(readBuiltImageTag(ID, ID, LABEL, undefined)).toBe(TAG);
});

test.each([
  [ID, ID, undefined, undefined],
  [ID, ID, LABEL, LABEL],
  [TAG, ID, LABEL, undefined],
  ['unknown', 'unknown', LABEL, undefined],
  [ID, ID, `${OTHER} ${TAG}`, undefined],
  [ID, ID, `${ID} not an image`, undefined],
  [ID, ID, `${ID} my-app@${OTHER}`, undefined],
  [ID, ID, `${ID} ${TAG}@${OTHER}`, undefined],
] as const)('ignores unsupported provenance (%s, %s, %s, %s)', (...args) => {
  expect(readBuiltImageTag(...args)).toBeUndefined();
});
