export class TagListBodyError extends Error {
  constructor() {
    super('The registry did not return a tag list');
  }
}

/**
 * A `tags/list` answer of 200 is not proof of a tag list: a login page, a maintenance page or
 * an error envelope would otherwise read as "no tags", which reports as "no update".
 *
 * A missing tags field, `tags: null` and an empty body stay valid, empty repositories use them.
 */
export function assertTagListBody(data: unknown): void {
  if (data === undefined || data === null || data === '') {
    return;
  }
  if (typeof data === 'object' && !Array.isArray(data)) {
    const { tags, errors } = data as { tags?: unknown; errors?: unknown };
    if (Array.isArray(tags)) {
      return;
    }
    const hasErrors = Array.isArray(errors) && errors.length > 0;
    if ((tags === undefined || tags === null) && !hasErrors) {
      return;
    }
  }
  throw new TagListBodyError();
}
