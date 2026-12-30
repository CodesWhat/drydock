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

/**
 * axios `beforeRedirect` hook for requests that carry a credential in a custom
 * header or in the body. follow-redirects strips only Authorization and Cookie
 * when a redirect leaves the host, so anything else would reach the new one.
 * Redirects on the same host still work, unless they go from https to http.
 */
export function rejectCredentialRedirect(
  options: Record<string, unknown>,
  responseDetails: { statusCode: number },
  requestDetails: { method?: string; url: string },
): void {
  rejectBodyDroppingRedirect(options, responseDetails, requestDetails);
  const from = new URL(requestDetails.url);
  const to = new URL(String(options.href));
  if (to.host !== from.host || (from.protocol === 'https:' && to.protocol !== 'https:')) {
    throw new Error(
      `HTTP ${responseDetails.statusCode} redirect would send the credentials to another host or over plain HTTP; set the URL to the final address`,
    );
  }
}
