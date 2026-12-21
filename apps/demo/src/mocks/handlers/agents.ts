import { HttpResponse, http } from 'msw';
import { agents } from '../data/agents';
import { errorResponse } from './errors';

type AgentLogEntryLevel = 'debug' | 'info';

type AgentLogEntrySpec = {
  level: AgentLogEntryLevel;
  message: string;
  offsetMs: number;
};

const agentLogSummarySpecs: AgentLogEntrySpec[] = [
  { offsetMs: 300000, level: 'info', message: 'Agent connected to controller' },
  { offsetMs: 240000, level: 'info', message: 'Starting container watch cycle' },
  { offsetMs: 180000, level: 'info', message: 'Found 3 watched containers' },
  { offsetMs: 120000, level: 'info', message: 'Registry check completed for all images' },
  { offsetMs: 60000, level: 'info', message: 'Watch cycle completed — next run in 30m' },
];

const agentLogDetailSpecs: AgentLogEntrySpec[] = [
  { offsetMs: 300000, level: 'info', message: 'Agent connected to controller' },
  { offsetMs: 240000, level: 'info', message: 'Starting container watch cycle' },
  { offsetMs: 180000, level: 'debug', message: 'Pulling manifest for prom/prometheus:v2.54.0' },
  { offsetMs: 120000, level: 'info', message: 'Registry check completed' },
  { offsetMs: 60000, level: 'info', message: 'Watch cycle completed' },
];

function buildAgentLogEntries(specs: AgentLogEntrySpec[], request: Request) {
  const query = new URL(request.url).searchParams;
  const level = query.get('level');
  const component = query.get('component');
  const tail = Number(query.get('tail')) || specs.length;
  const now = Date.now();
  return specs
    .map((spec) => ({
      timestamp: new Date(now - spec.offsetMs).toISOString(),
      displayTimestamp: new Date(now - spec.offsetMs).toISOString().slice(11, 19),
      component: spec.message.startsWith('Registry') ? 'registry' : 'watcher',
      level: spec.level,
      message: spec.message,
    }))
    .filter(
      (entry) =>
        (!level || entry.level === level) && (!component || entry.component.includes(component)),
    )
    .slice(-tail);
}

export const agentHandlers = [
  http.get('/api/v1/portwing/keys', () =>
    errorResponse(403, 'Edge agent keys are unavailable in the demo'),
  ),
  http.get('/api/v1/portwing/enrollment-codes', () =>
    errorResponse(403, 'Edge enrollment codes are unavailable in the demo'),
  ),
  http.get('/api/v1/agents', () => HttpResponse.json({ data: agents })),
  http.get('/api/v1/agents/roster', () => {
    const data = agents.map((agent) => ({ name: agent.name }));
    return HttpResponse.json({ data, total: data.length });
  }),
  http.get('/api/v1/agents/:name/log', ({ request }) =>
    HttpResponse.json(buildAgentLogEntries(agentLogSummarySpecs, request)),
  ),
  http.get('/api/v1/agents/:name/log/entries', ({ request }) =>
    HttpResponse.json(buildAgentLogEntries(agentLogDetailSpecs, request)),
  ),
];
