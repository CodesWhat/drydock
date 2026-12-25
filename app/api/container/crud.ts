import type { Request, Response } from 'express';
import { getNotificationSkipsForContainer } from '../../triggers/notification-skips.js';
import { buildContainerDashboardSummary } from '../../util/container-summary.js';
import { sendErrorResponse } from '../error-response.js';
import { sanitizePreviewErrorReason } from '../preview-errors.js';
import {
  buildCrudHandlerContext,
  type CrudHandlerContext,
  type CrudHandlerDependencies,
} from './crud-context.js';
import {
  createGetContainerUpdateOperationsHandler,
  createRevealContainerEnvHandler,
  createWatchContainerHandler,
  createWatchContainersHandler,
} from './handlers/actions.js';
import { getContainerOrNotFound } from './handlers/common.js';
import { createGetContainerIntermediateReleaseNotesHandler } from './handlers/intermediate-release-notes.js';
import {
  attachInProgressUpdateOperation,
  attachUpdateEligibility,
  createGetContainersHandler,
} from './handlers/list.js';
import { createGetContainerReleaseNotesHandler } from './handlers/release-notes.js';
import { getPathParamValue } from './request-helpers.js';
import {
  buildSecurityVulnerabilityOverviewResponse,
  type SecurityVulnerabilityOverviewResponse,
} from './security-overview.js';

function getContainerSummaryHandler(context: CrudHandlerContext, _req: Request, res: Response) {
  const containers = context.getContainersForStats({});
  const summary = buildContainerDashboardSummary(containers);
  res.status(200).json({
    containers: summary.status,
    security: { issues: summary.securityIssues },
    hotUpdates: summary.hotUpdates,
    matureUpdates: summary.matureUpdates,
  });
}

function getContainerSecurityVulnerabilitiesHandler(
  context: CrudHandlerContext,
  req: Request,
  res: Response<SecurityVulnerabilityOverviewResponse>,
) {
  const containers = context.getContainersRawFromStore({});
  const totalContainers = containers.length;
  if (totalContainers <= 0) {
    res.status(200).json(buildSecurityVulnerabilityOverviewResponse([], req.query, 0));
    return;
  }
  res
    .status(200)
    .json(buildSecurityVulnerabilityOverviewResponse(containers, req.query, totalContainers));
}

function getContainerHandler(context: CrudHandlerContext, req: Request, res: Response) {
  const id = getPathParamValue(req.params.id);
  const container = context.storeContainer.getContainer(id);
  if (container) {
    const redacted = context.redactContainerRuntimeEnv(container);
    const withOperation = attachInProgressUpdateOperation(context, redacted);
    const withEligibility = attachUpdateEligibility(context, withOperation);
    res.status(200).json({
      ...withEligibility,
      notificationSkips: getNotificationSkipsForContainer(container.id),
    });
  } else {
    sendErrorResponse(res, 404, 'Container not found');
  }
}

async function deleteContainerHandler(context: CrudHandlerContext, req: Request, res: Response) {
  const serverConfiguration = context.getServerConfiguration();
  if (!serverConfiguration.feature.delete) {
    sendErrorResponse(res, 403, 'Container deletion is disabled');
    return;
  }

  const id = getPathParamValue(req.params.id);
  const container = getContainerOrNotFound(context, id, res);
  if (!container) {
    return;
  }

  // Deleting only stops tracking the container until it is discovered again. A
  // Portwing agent keeps no container list of its own and would force-remove the
  // Docker container instead, so it is never asked. An agent that is not
  // connected can't be asked, or told apart from Portwing before its handshake.
  const agent = container.agent ? context.getAgent(container.agent) : undefined;
  if (!agent?.isConnected || agent.isPortwing) {
    context.storeContainer.deleteContainer(id);
    res.sendStatus(204);
    return;
  }

  try {
    await agent.deleteContainer(id);
    context.storeContainer.deleteContainer(id);
    res.sendStatus(204);
  } catch (error: unknown) {
    if (context.getErrorStatusCode(error) === 404) {
      context.storeContainer.deleteContainer(id);
      res.sendStatus(204);
    } else {
      sendErrorResponse(
        res,
        500,
        `Error deleting container on agent (${sanitizePreviewErrorReason(context.getErrorMessage(error))})`,
      );
    }
  }
}

export function createCrudHandlers(dependencies: CrudHandlerDependencies) {
  const context = buildCrudHandlerContext(dependencies);
  const getContainers = createGetContainersHandler(context);
  const getContainerReleaseNotes = createGetContainerReleaseNotesHandler(context);
  const getContainerIntermediateReleaseNotes =
    createGetContainerIntermediateReleaseNotesHandler(context);
  const getContainerUpdateOperations = createGetContainerUpdateOperationsHandler(context);
  const watchContainers = createWatchContainersHandler(context);
  const watchContainer = createWatchContainerHandler(context);
  const revealContainerEnv = createRevealContainerEnvHandler(context);

  return {
    getContainers,
    getContainerSummary(req: Request, res: Response) {
      getContainerSummaryHandler(context, req, res);
    },
    getContainerSecurityVulnerabilities(
      req: Request,
      res: Response<SecurityVulnerabilityOverviewResponse>,
    ) {
      getContainerSecurityVulnerabilitiesHandler(context, req, res);
    },
    getContainer(req: Request, res: Response) {
      getContainerHandler(context, req, res);
    },
    getContainerReleaseNotes,
    getContainerIntermediateReleaseNotes,
    getContainerUpdateOperations,
    deleteContainer(req: Request, res: Response) {
      return deleteContainerHandler(context, req, res);
    },
    watchContainers,
    watchContainer,
    revealContainerEnv,
  };
}
