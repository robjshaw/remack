/**
 * Hand a Slack request this app does not handle to another service, untouched.
 *
 * Use it as createApp's `unmatched` option when one Slack app is served by
 * two services: this app takes the routes it has, and everything else goes
 * to the service that used to receive it. The raw body and Slack's own
 * signature headers are passed on, so the other service verifies the request
 * exactly as if Slack had called it directly (same signing secret).
 *
 *   createApp({ routes, unmatched: forwardTo('https://old-bot.example/slack/events') })
 *
 * The other service's status and body go back to Slack, so its ack is the
 * ack. If it cannot be reached in time the answer is a 502: Slack retries
 * events, and shows the person an error for anything interactive.
 */

const PASS_HEADERS = [
  'content-type',
  'x-slack-signature',
  'x-slack-request-timestamp',
  'x-slack-retry-num',
  'x-slack-retry-reason',
];

/**
 * @param {string|URL} url - Where the other service takes Slack requests
 * @param {Object} [options]
 * @param {number} [options.timeoutMs] - Default 2500, inside Slack's 3s ack window
 * @param {Function} [options.fetch] - fetch implementation (tests)
 * @param {Function} [options.only] - (request) => boolean; forward only when true
 * @returns {Function} an `unmatched` handler
 */
export function forwardTo(url, { timeoutMs = 2500, fetch = globalThis.fetch, only } = {}) {
  const target = String(url);
  return async function forward({ rawBody, headers, request, log }) {
    if (typeof only === 'function' && !only(request)) return undefined;

    const passed = {};
    for (const name of PASS_HEADERS) {
      const value = headers.get(name);
      if (value) passed[name] = value;
    }

    try {
      const upstream = await fetch(target, {
        method: 'POST',
        headers: passed,
        body: rawBody,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await upstream.arrayBuffer();
      const responseHeaders = {};
      const contentType = upstream.headers.get('content-type');
      if (contentType) responseHeaders['content-type'] = contentType;
      return new Response(body.byteLength ? body : null, { status: upstream.status, headers: responseHeaders });
    } catch (error) {
      log?.error?.({ err: error, kind: request?.kind, id: request?.id }, 'Could not hand the Slack request on');
      return new Response('upstream unavailable', { status: 502 });
    }
  };
}
