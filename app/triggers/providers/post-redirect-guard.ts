/**
 * axios `beforeRedirect` hook for requests that carry a message. A 301, 302 or
 * 303 turns a POST into a bodyless GET, and whatever answers that GET with a 2xx
 * would be recorded as a delivery. 307 and 308 keep the method and body.
 *
 * The URL is left out of the message: webhook URLs often carry credentials.
 */
export function rejectBodyDroppingRedirect(
  options: Record<string, unknown>,
  responseDetails: { statusCode: number },
  requestDetails: { method?: string },
): void {
  const { method } = requestDetails;
  if (options.method === 'GET' && method !== 'GET') {
    throw new Error(
      `HTTP ${responseDetails.statusCode} redirect would turn the ${method} into a GET and drop the message; set the URL to the final address`,
    );
  }
}
