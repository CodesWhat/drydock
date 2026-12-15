/**
 * The name an API key's agent allowlist uses for containers the controller
 * watches itself, which carry no `agent`.
 *
 * It starts with `@` because no agent name can: edge agents get a slug of
 * lowercase letters, digits and hyphens (`computeAgentName` in
 * `api/portwing-ws.ts`), and an `agent/index.ts` init refuses a configured
 * agent with this exact name. A name an agent could take (`local` was the
 * first pick) would let a key restricted to that agent see the controller's
 * containers, or the other way round.
 */
export const LOCAL_AGENT_RESTRICTION_VALUE = '@controller';

/**
 * The qualifier `dd.depends_on=controller:<name>` uses for the controller's
 * own containers. An agent can't take it either, or the reference would
 * silently bind to the wrong host.
 */
export const CONTROLLER_DEPENDENCY_QUALIFIER = 'controller';

/** True when a configured agent name is a reserved controller name. */
export function isReservedAgentName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    normalized === LOCAL_AGENT_RESTRICTION_VALUE || normalized === CONTROLLER_DEPENDENCY_QUALIFIER
  );
}
