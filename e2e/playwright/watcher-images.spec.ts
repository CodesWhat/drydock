import { setTimeout as delay } from 'node:timers/promises';
import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  dismissAnnouncementBanners,
  registerServerAvailabilityCheck,
} from './helpers/test-helpers';

registerServerAvailabilityCheck(test);

// The `imagelist` file watcher comes from test/qa-compose.file-watcher.yml, which the
// Playwright workflow layers over qa-compose.yml. Its list is a fresh copy of
// test/fixtures/file-watcher-images.yml (an empty list) on every run.
const WATCHER_NAME = 'imagelist';
const LIST_PATH = '/qa-file-watcher/images.yml';
const IMAGES_URL = `/api/v1/config/editor/watchers/${WATCHER_NAME}/images`;
const APP_ORIGIN = new URL(process.env.DD_PLAYWRIGHT_BASE_URL || 'http://localhost:3333').origin;

const ENTRY_NAME = 'e2e-alpine';
const ENTRY_IMAGE = 'mirror.gcr.io/library/alpine:3.19.0';
const RIVAL_NAME = 'e2e-busybox';
const RIVAL_IMAGE = 'mirror.gcr.io/library/busybox:1.36.0';

interface ImagesSnapshot {
  revision?: string;
  entries: Array<{ name: string }>;
}

async function readSnapshot(page: Page, setup = false): Promise<ImagesSnapshot> {
  let response = await page.request.get(IMAGES_URL);
  // The shared config limiter permits five reads per minute. Reserve the
  // remaining four for the editor, reloads, verification and cleanup.
  if (
    setup &&
    (response.status() === 429 ||
      (response.ok() && Number(response.headers()['ratelimit-remaining']) < 4))
  ) {
    const headers = response.headers();
    const seconds = Number(headers['retry-after'] ?? headers['ratelimit-reset']);
    expect(seconds).toBeGreaterThanOrEqual(0);
    expect(seconds).toBeLessThanOrEqual(60);
    const wait = (seconds + 1) * 1000;
    test.setTimeout(test.info().timeout + wait);
    await delay(wait);
    response = await page.request.get(IMAGES_URL);
  }
  expect(
    response.ok(),
    `GET ${IMAGES_URL} answered ${response.status()}. The "${WATCHER_NAME}" file watcher comes from test/qa-compose.file-watcher.yml; start the stack with that override.`,
  ).toBeTruthy();
  return (await response.json()) as ImagesSnapshot;
}

async function patchImages(page: Page, revision: string, changes: unknown[]): Promise<void> {
  const response = await page.request.patch(IMAGES_URL, {
    headers: { Origin: APP_ORIGIN },
    data: { revision, changes },
  });
  expect(response.ok(), `PATCH ${IMAGES_URL} answered ${response.status()}`).toBeTruthy();
}

/** Empty the list over the API so a failed test cannot leave entries for the next one. */
async function emptyList(page: Page, setup = false): Promise<void> {
  const { revision, entries } = await readSnapshot(page, setup);
  if (entries.length === 0 || !revision) return;
  await patchImages(
    page,
    revision,
    entries.map(({ name }) => ({ operation: 'remove', name })),
  );
}

async function openImagesEditor(page: Page): Promise<Locator> {
  await page.goto(`/watchers?q=${WATCHER_NAME}`);
  await dismissAnnouncementBanners(page);
  const row = page.locator('tbody tr').filter({ hasText: WATCHER_NAME }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();

  const editor = page.getByTestId('watcher-images');
  await expect(editor).toBeVisible();
  await editor.getByTestId('open-images').click();
  await expect(editor.getByTestId('images-path')).toContainText(LIST_PATH);
  await expect(editor.getByTestId('images-read-only')).toHaveCount(0);
  return editor;
}

async function addEntry(editor: Locator, image: string, name: string): Promise<void> {
  await editor.getByTestId('add-image').click();
  const form = editor.getByTestId('images-form');
  await form.locator('[data-field="image"]').fill(image);
  await form.locator('[data-field="name"]').fill(name);
  await form.getByTestId('save-image').click();
}

test.describe('File watcher image list editor', () => {
  test.beforeEach(async ({ page }) => {
    await emptyList(page, true);
  });

  test.afterEach(async ({ page }) => {
    await emptyList(page);
  });

  test('adds an image, keeps it across a reload, then removes it', async ({ page }) => {
    const editor = await openImagesEditor(page);
    await expect(editor.getByTestId('images-empty')).toBeVisible();

    await addEntry(editor, ENTRY_IMAGE, ENTRY_NAME);
    await expect(editor.getByTestId('images-result')).toContainText(
      'Saved. The watcher reloaded the list.',
    );
    await expect(editor.getByTestId('images-entry-name')).toHaveText(ENTRY_NAME);
    await expect(editor.getByTestId('images-entry-image')).toHaveText(ENTRY_IMAGE);

    await page.reload();
    const reloaded = await openImagesEditor(page);
    await expect(reloaded.getByTestId('images-entry-name')).toHaveText(ENTRY_NAME);
    await expect(reloaded.getByTestId('images-entry-image')).toHaveText(ENTRY_IMAGE);

    await reloaded.getByTestId(`remove-image-${ENTRY_NAME}`).click();
    await reloaded.getByTestId('confirm-remove-image').click();
    await expect(reloaded.getByTestId('images-result')).toContainText(
      'Saved. The watcher reloaded the list.',
    );
    await expect(reloaded.getByTestId('images-empty')).toBeVisible();

    await page.reload();
    const emptied = await openImagesEditor(page);
    await expect(emptied.getByTestId('images-empty')).toBeVisible();
    await expect(emptied.getByTestId('images-entry')).toHaveCount(0);
  });

  test('refuses a save made against a stale revision', async ({ page }) => {
    const editor = await openImagesEditor(page);

    // Another writer changes the list after the editor loaded it.
    const { revision } = await readSnapshot(page);
    expect(revision).toBeTruthy();
    await patchImages(page, revision as string, [
      { operation: 'add', entry: { image: RIVAL_IMAGE, name: RIVAL_NAME } },
    ]);

    await addEntry(editor, ENTRY_IMAGE, ENTRY_NAME);
    await expect(editor.getByTestId('images-conflict')).toBeVisible();
    await expect(editor.getByTestId('reload-images')).toBeVisible();

    // Nothing from the stale save reached the file; only the other writer's entry did.
    const { entries } = await readSnapshot(page);
    expect(entries.map(({ name }) => name)).toStrictEqual([RIVAL_NAME]);
  });
});
