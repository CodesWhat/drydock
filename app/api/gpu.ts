import express, { type Request, type Response } from 'express';
import nocache from 'nocache';
import { GPU_HISTORY_RANGES, type GpuHistoryRange } from '../gpu/history.js';
import { getGpuView, subscribeGpuUpdates } from '../gpu/service.js';
import { createSummaryStatsHandlers } from './container/stats.js';
import { sendErrorResponse } from './error-response.js';
import { scoped } from './route-scopes.js';

function isRange(value: unknown): value is GpuHistoryRange {
  return typeof value === 'string' && Object.hasOwn(GPU_HISTORY_RANGES, value);
}

function getGpus(req: Request, res: Response): void {
  const range = req.query.range ?? '1h';
  if (!isRange(range)) {
    sendErrorResponse(res, 400, 'range must be 1h or 24h');
    return;
  }
  res.status(200).json(getGpuView(range));
}

export function init() {
  const router = express.Router();
  // The stream carries current values; readers fetch history when `historyVersion` moves.
  const { streamStatsSummary } = createSummaryStatsHandlers({
    eventName: 'dd:gpus',
    aggregator: {
      getCurrent: () => getGpuView(),
      subscribe: (listener) => subscribeGpuUpdates(() => listener(getGpuView())),
    },
  });

  router.use(nocache());
  router.get('/', scoped('read', getGpus));
  router.get('/stream', scoped('read', streamStatsSummary));
  return router;
}
