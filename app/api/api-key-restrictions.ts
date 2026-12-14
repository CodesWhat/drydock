/**
 * What an API key's agent, watcher and group allowlists mean for a container.
 *
 * One place decides it, so the list, the by-id lookups and the bulk endpoint
 * cannot drift apart. The rule is an AND across the dimensions a key carries
 * and an OR within each list: a container is in scope when, for every
 * dimension the key restricts, the container matches at least one listed value.
 * A dimension the key does not carry is not checked.
 *
 * Group is derived with `getContainerGroup`, the same function the groups API
 * uses, so a key restricted to `media` sees exactly the containers GET
 * /containers/groups files under `media`.
 *
 * Containers watched by the controller itself carry no `agent`. They are named
 * {@link LOCAL_AGENT_RESTRICTION_VALUE} in an agent allowlist, which is how a
 * key is limited to (or excluded from) the controller's own Docker host.
 */

import { LOCAL_AGENT_RESTRICTION_VALUE } from '../agent/reserved-name.js';
import type { Container } from '../model/container.js';
import { getContainerGroup } from '../model/container-group.js';
import type { ApiKeyRestrictions } from '../store/api-key.js';
import type { PrincipalCarrier } from './principal.js';

export { LOCAL_AGENT_RESTRICTION_VALUE };

type ContainerScopeSubject = Pick<Container, 'agent' | 'watcher' | 'labels'>;

/** A request-scoped answer to "may this key see this container". */
export type ContainerScopeFilter = (container: Container) => boolean;

const DIMENSIONS = ['agents', 'watchers', 'groups'] as const;

function matchesDimension(
  field: (typeof DIMENSIONS)[number],
  container: ContainerScopeSubject,
  allowed: readonly string[],
): boolean {
  if (field === 'agents') {
    const agent =
      typeof container.agent === 'string' && container.agent.length > 0
        ? container.agent
        : LOCAL_AGENT_RESTRICTION_VALUE;
    return allowed.includes(agent);
  }
  if (field === 'watchers') {
    return allowed.includes(container.watcher);
  }
  const group = getContainerGroup(container);
  return group !== null && allowed.includes(group);
}

/**
 * Whether a container is inside a key's restrictions.
 * @param container
 * @param restrictions - undefined or `{}` means unrestricted. A dimension that
 *   is present but empty matches nothing, so a malformed record fails closed.
 */
export function containerInRestriction(
  container: ContainerScopeSubject,
  restrictions: ApiKeyRestrictions | undefined,
): boolean {
  if (restrictions === undefined) {
    return true;
  }
  return DIMENSIONS.every((field) => {
    const allowed = restrictions[field];
    return allowed === undefined || matchesDimension(field, container, allowed);
  });
}

/** The restrictions of the key a request authenticated with, or undefined. */
export function getKeyRestrictions(req: PrincipalCarrier): ApiKeyRestrictions | undefined {
  const principal = req.principal;
  return principal?.kind === 'api-key' ? principal.restrictions : undefined;
}

/**
 * The container filter a request must apply, or undefined when it has none
 * (a session, Basic, OIDC, anonymous, or a key with no restrictions).
 */
export function getContainerScopeFilter(req: PrincipalCarrier): ContainerScopeFilter | undefined {
  const restrictions = getKeyRestrictions(req);
  if (restrictions === undefined) {
    return undefined;
  }
  return (container) => containerInRestriction(container, restrictions);
}

/**
 * The dimensions on which a key minted under `parent` would be wider than its
 * parent: every dimension the parent restricts has to be present on the child
 * and list only values the parent lists. Empty means the child is allowed.
 * @param parent - the minting key's restrictions
 * @param child - the requested restrictions, already normalised
 */
export function exceedsRestrictionCeiling(
  parent: ApiKeyRestrictions | undefined,
  child: ApiKeyRestrictions | undefined,
): string[] {
  if (parent === undefined) {
    return [];
  }
  return DIMENSIONS.filter((field) => {
    const parentValues = parent[field];
    if (parentValues === undefined) {
      return false;
    }
    const childValues = child?.[field];
    return childValues === undefined || !childValues.every((value) => parentValues.includes(value));
  });
}
