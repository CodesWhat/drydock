import { ROUTES } from '@/router/routes';

describe('ROUTES', () => {
  it('does not contain duplicate path values', () => {
    const pathToRouteNames = new Map<string, string[]>();

    for (const [routeName, path] of Object.entries(ROUTES)) {
      const existingRouteNames = pathToRouteNames.get(path) ?? [];
      existingRouteNames.push(routeName);
      pathToRouteNames.set(path, existingRouteNames);
    }

    const duplicatePaths = Array.from(pathToRouteNames.entries()).filter(
      ([, routeNames]) => routeNames.length > 1,
    );

    expect(duplicatePaths).toEqual([]);
  });

  it('defines a dedicated container logs route with an id param', () => {
    expect(ROUTES.CONTAINER_LOGS).toBe('/containers/:id/logs');
  });

  it('defines a dedicated fleet health route', () => {
    expect(ROUTES.FLEET).toBe('/fleet');
  });

  it('defines a dedicated API explorer route', () => {
    expect(ROUTES.API_EXPLORER).toBe('/api-explorer');
  });
});
