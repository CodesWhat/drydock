/** Wait for queued stdout log writes, even if the pipe never drains. */
export async function exitAfterLog(code: number): Promise<never> {
  await new Promise<void>((resolve) => {
    const deadline = setTimeout(resolve, 250);
    process.stdout.write('', () => {
      clearTimeout(deadline);
      resolve();
    });
  });
  return process.exit(code);
}
