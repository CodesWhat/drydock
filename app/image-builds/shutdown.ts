/** Lets the process shutdown stop running builds without importing their code. */
const tasks = new Set<() => Promise<void>>();

export function onImageBuildShutdown(task: () => Promise<void>): () => void {
  tasks.add(task);
  return () => tasks.delete(task);
}

export async function shutdownImageBuilds(): Promise<void> {
  await Promise.all([...tasks].map((task) => task()));
}
