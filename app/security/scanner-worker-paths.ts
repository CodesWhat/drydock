/**
 * Where a scanner worker's per-run scratch volume is mounted; also its `TMPDIR`. For a locally
 * built image this is also the directory the staged image appears in, read-only, so the scratch
 * volume moves to SCANNER_WORKER_WORK_TARGET for that run.
 */
export const SCANNER_WORKER_SCRATCH_TARGET = '/scratch';
/** Where the per-run scratch volume (and `TMPDIR`) goes when the staged image is mounted at SCANNER_WORKER_SCRATCH_TARGET. */
export const SCANNER_WORKER_WORK_TARGET = '/work';
