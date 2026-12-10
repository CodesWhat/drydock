import { getNotificationEditor, saveNotificationEdits } from '@/services/notification-editor';
import { notificationOutcome } from '../helpers/notification-editor';

const request = { revision: 'initial', changes: [] };

describe('notification editor mutants', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('names the notification editor when the snapshot is not valid JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })));

    await expect(getNotificationEditor()).rejects.toThrow(/Notification editor/);
  });

  it('names the notification editor when a save response is not valid JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })));

    await expect(saveNotificationEdits(request as never)).rejects.toThrow(/Notification editor/);
  });

  it('rejects a save outcome whose applied flag is missing', async () => {
    const { applied: _applied, ...withoutApplied } = notificationOutcome({
      status: 200,
      saved: true,
      applied: true,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(withoutApplied)));

    await expect(saveNotificationEdits(request as never)).rejects.toMatchObject({ status: 200 });
  });

  it('rejects a save outcome whose applied flag is not a boolean', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          ...notificationOutcome({ status: 200, saved: true, applied: true }),
          applied: 'yes',
        }),
      ),
    );

    await expect(saveNotificationEdits(request as never)).rejects.toMatchObject({ status: 200 });
  });
});
