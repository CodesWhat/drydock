// Compiled by `npm run api:client:check` against the types openapi-typescript
// generates from the Drydock OpenAPI document. It is never executed: if the
// document stops describing a container list or a coded error in a way a
// client can use, this file stops compiling.

import type { components, paths } from '../../.api-client/schema';

type ContainerList =
  paths['/api/v1/containers']['get']['responses'][200]['content']['application/json'];
type ErrorResponse = components['schemas']['ErrorResponse'];
type ErrorCode = NonNullable<ErrorResponse['code']>;

// Reads fields straight off the list items, with no cast.
export function summarizeContainers(page: ContainerList): string[] {
  return page.data.map(
    (container) =>
      `${container.id} ${container.name} ${container.updateAvailable ? 'update available' : 'current'}`,
  );
}

// The error code is a union of literals, so a switch over it narrows.
export function describeError(error: ErrorResponse): string {
  switch (error.code) {
    case 'stale-revision':
      return `Reload and retry: ${error.error}`;
    case 'dependency-chain-changed':
      return `The dependency chain changed: ${error.error}`;
    case 'not-found':
      return `Not found: ${error.error}`;
    default:
      return error.error;
  }
}

// A code outside the enum must not compile. If the schema loosens `code` to a
// plain string, the directive below becomes unused and the compiler fails.
export const knownCode: ErrorCode = 'stale-revision';
// @ts-expect-error not a code Drydock returns
export const unknownCode: ErrorCode = 'not-a-drydock-code';

export async function listContainers(baseUrl: string): Promise<ContainerList> {
  const response = await fetch(`${baseUrl}/api/v1/containers`);
  if (!response.ok) {
    throw new Error(describeError((await response.json()) as ErrorResponse));
  }
  return (await response.json()) as ContainerList;
}
