/**
 * Node adapter.
 *
 * The app itself is a web-standard fetch handler; this module only moves
 * bytes between node:http and Request/Response.
 *
 * Signature verification requires the EXACT raw request bytes, so the
 * adapter buffers the body itself. If other middleware consumed the stream
 * first (e.g. express.json() mounted before this handler), verification
 * would fail on every request — that case is detected and raised as a
 * descriptive error instead.
 *
 * Express mounting:
 *   expressApp.use('/slack', toNodeHandler(app.fetch));
 * Express strips the mount prefix from req.url, so the app's default paths
 * (/events, /install, /oauth_redirect) work at any mount point. Do NOT
 * apply body-parsing middleware to the mount path.
 */

import { createServer } from 'node:http';

/** Slack payloads are small (a large modal is tens of KB); anything bigger is not Slack. */
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

class BodyTooLargeError extends Error {}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers?.['content-length']) > maxBytes) {
      reject(new BodyTooLargeError());
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new BodyTooLargeError());
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Convert a fetch handler into a node:http request listener.
 *
 * @param {Function} fetchHandler - (Request) => Promise<Response>
 * @param {Object} [options]
 * @param {number} [options.maxBodyBytes] - Larger requests get a 413 (default 2 MB)
 * @returns {(req, res) => void}
 */
export function toNodeHandler(fetchHandler, { maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  return async (req, res) => {
    try {
      if (req.readableEnded || req.body !== undefined) {
        throw new Error(
          'Request stream was already consumed before remack saw it. '
          + 'Slack signature verification needs the raw body — remove any '
          + 'body-parsing middleware (express.json/urlencoded) from this route.'
        );
      }

      const rawBody = await readRawBody(req, maxBodyBytes);
      const url = `http://${req.headers.host || 'localhost'}${req.url}`;

      const request = new Request(url, {
        method: req.method,
        headers: req.headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : rawBody,
      });

      const response = await fetchHandler(request);

      res.writeHead(response.status, Object.fromEntries(response.headers));
      const body = Buffer.from(await response.arrayBuffer());
      res.end(body);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        if (!res.headersSent) res.writeHead(413, { 'content-type': 'text/plain', connection: 'close' });
        res.end('payload too large');
        return;
      }
      // Never leave Slack hanging — a hung request shows users a ⚠️ timeout
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain' });
      }
      res.end('internal error');
      // eslint-disable-next-line no-console
      console.error('remack adapter error:', error);
    }
  };
}

/**
 * Serve a fetch handler on node:http.
 *
 * @param {Object} options
 * @param {Function} options.fetch - (Request) => Promise<Response>
 * @param {number} [options.port] - Default 3000 (0 picks a free port)
 * @param {string} [options.hostname]
 * @param {AbortSignal} [options.signal] - Abort to close the server
 * @param {Function} [options.onIdle] - Awaited before close resolves
 *   (pass app.idle to drain in-flight continuations on shutdown)
 * @param {number} [options.maxBodyBytes] - Request size limit (default 2 MB)
 * @returns {Promise<{server, url, port, close: () => Promise<void>}>}
 */
export function serve({ fetch: fetchHandler, port = 3000, hostname, signal, onIdle, maxBodyBytes }) {
  const server = createServer(toNodeHandler(fetchHandler, { maxBodyBytes }));

  async function close() {
    if (typeof onIdle === 'function') {
      await onIdle();
    }
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  if (signal) {
    signal.addEventListener('abort', () => { close().catch(() => {}); }, { once: true });
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => {
      const address = server.address();
      const host = hostname || 'localhost';
      resolve({
        server,
        port: address.port,
        url: `http://${host}:${address.port}`,
        close,
      });
    });
  });
}
