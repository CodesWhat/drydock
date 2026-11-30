/**
 * Whether this process is a remote agent (`--agent`), set once by the registry at startup.
 * An agent reports what it scanned and executes what the controller asks; decisions that
 * need the controller's stored state (channel history, lag targets) are never made here.
 */
let agentProcess = false;

export function setAgentProcess(value: boolean): void {
  agentProcess = value;
}

export function isAgentProcess(): boolean {
  return agentProcess;
}
