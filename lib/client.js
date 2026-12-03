/**
 * Minimal Slack Web API client on global fetch. Zero dependencies.
 *
 * `client.call('chat.postMessage', params)` POSTs to slack.com/api/… with a
 * bearer token. Proxy dot-access mirrors the method names, so
 * `client.chat.postMessage(params)` is the same call — the full API surface
 * without generated code.
 *
 * `ok: false` responses throw SlackApiError carrying Slack's error code
 * (e.g. 'missing_scope', 'not_found'); 429s honor Retry-After with bounded
 * retries. Every request has a timeout, and a response that is not JSON
 * (an HTML error page from a 5xx) becomes a SlackApiError, never a raw
 * SyntaxError.
 */

import { normalizeLogger } from './logger.js';

const BASE_URL = 'https://slack.com/api/';

// Slack methods that reject JSON bodies even when a parameter is structured.
const FORM_ONLY_METHODS = new Set([
  'oauth.v2.access',
  'oauth.access',
  'files.getUploadURLExternal',
]);

/** True when no parameter is an object or array, so a form body loses nothing. */
function isFlat(params) {
  return Object.values(params).every((value) => value === null || typeof value !== 'object');
}

export class SlackApiError extends Error {
  constructor(method, data) {
    super(`Slack API ${method} failed: ${data?.error || 'unknown_error'}`);
    this.name = 'SlackApiError';
    this.method = method;
    this.error = data?.error || 'unknown_error';
    this.data = data;
  }
}

/**
 * True if err is a SlackApiError (optionally with a specific error code).
 * @param {unknown} err
 * @param {string} [code] - e.g. 'not_found', 'missing_scope'
 */
export function isSlackError(err, code) {
  if (!(err instanceof SlackApiError)) return false;
  return code === undefined || err.error === code;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create a Slack Web API client.
 *
 * @param {Object} options
 * @param {string} [options.token] - Bot token; omit only for auth-less
 *   methods like oauth.v2.access
 * @param {Function} [options.fetch] - fetch implementation (tests)
 * @param {number} [options.maxRetries] - 429 retries (default 2)
 * @param {number} [options.timeoutMs] - Per-request timeout (default 15000; 0 disables)
 * @param {Object} [options.logger] - pino-like logger
 */
export function createClient({
  token,
  fetch = globalThis.fetch,
  maxRetries = 2,
  timeoutMs = 15_000,
  logger: rawLogger,
} = {}) {
  // Runtimes without AbortSignal.timeout (Google Apps Script) keep their own limits.
  const canTimeOut = typeof globalThis.AbortSignal?.timeout === 'function';
  const withTimeout = (init, ms = timeoutMs) => (canTimeOut && ms > 0 ? { ...init, signal: AbortSignal.timeout(ms) } : init);

  const logger = normalizeLogger(rawLogger);

  async function call(method, params = {}, { encoding } = {}) {
    // Every Web API method accepts a form body, but only some accept JSON: the
    // read methods (chat.getPermalink, users.info, conversations.replies, ...)
    // answer invalid_arguments to it. So flat params go as a form, and JSON is
    // kept for calls that carry structure (blocks, views, file lists).
    const useForm = encoding === 'form' || (encoding === undefined && (FORM_ONLY_METHODS.has(method) || isFlat(params)));

    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;

    let body;
    if (useForm) {
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) form.set(key, String(value));
      }
      body = form.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    } else {
      body = JSON.stringify(params);
      headers['content-type'] = 'application/json; charset=utf-8';
    }

    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(BASE_URL + method, withTimeout({ method: 'POST', headers, body }));

      if (response.status === 429 && attempt < maxRetries) {
        const retryAfter = Number(response.headers.get('retry-after')) || 1;
        logger.warn({ method, retryAfter, attempt }, 'Slack rate limit hit; retrying');
        await sleep(retryAfter * 1000);
        continue;
      }

      let data;
      try {
        data = await response.json();
      } catch {
        throw new SlackApiError(method, { error: `http_${response.status}_not_json` });
      }
      if (!data.ok) {
        throw new SlackApiError(method, data);
      }
      return data;
    }
  }

  /**
   * Upload a file to a channel via Slack's external-upload flow:
   * files.getUploadURLExternal → POST bytes → files.completeUploadExternal.
   *
   * @param {Object} options
   * @param {string} options.channelId
   * @param {string} options.filename
   * @param {string} [options.content] - Text content (UTF-8 encoded)
   * @param {Uint8Array} [options.bytes] - Raw bytes (alternative to content)
   * @param {string} [options.title]
   * @param {string} [options.initialComment]
   * @param {string} [options.threadTs] - Share into this thread instead of the channel
   * @returns {Promise<{fileId: string}>}
   */
  async function upload({ channelId, filename, content, bytes, title, initialComment, threadTs }) {
    const fileBytes = bytes ?? new TextEncoder().encode(content ?? '');

    const { upload_url: uploadUrl, file_id: fileId } = await call('files.getUploadURLExternal', {
      filename,
      length: fileBytes.byteLength, // byte count, NOT string length
    });

    const postResponse = await fetch(uploadUrl, withTimeout({ method: 'POST', body: fileBytes }, 60_000));
    if (!postResponse.ok) {
      throw new SlackApiError('files.uploadBytes', { error: `upload_post_failed_${postResponse.status}` });
    }

    await call('files.completeUploadExternal', {
      files: [{ id: fileId, title: title || filename }],
      channel_id: channelId,
      initial_comment: initialComment,
      thread_ts: threadTs,
    }, { encoding: 'json' });

    return { fileId };
  }

  /**
   * Download a file someone shared in Slack. Pass the file object from an
   * event (`payload.event.files[i]`) or from files.info, or `{ url }`.
   *
   * Only Slack's own file hosts are fetched, because the bot token goes with
   * the request. A file over maxBytes is refused, not cut short. Slack answers
   * a bad token or a missing files:read scope with an HTML sign-in page and a
   * 200, so an HTML body for a non-HTML file is treated as a failure.
   *
   * @param {Object} file - { url_private_download?, url_private?, url?, name?, mimetype?, size? }
   * @param {Object} [options]
   * @param {number} [options.maxBytes] - Default 20 MB
   * @param {number} [options.timeoutMs] - Default 30000
   * @returns {Promise<{bytes: Uint8Array, name: string, contentType: string}>}
   */
  async function download(file = {}, { maxBytes = 20 * 1024 * 1024, timeoutMs: ms = 30_000 } = {}) {
    const fail = (error) => new SlackApiError('files.download', { error });
    const raw = file.url_private_download || file.url_private || file.url;
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw fail('no_file_url');
    }
    if (url.protocol !== 'https:' || !/(^|\.)slack(-files)?\.com$/.test(url.hostname)) throw fail('not_a_slack_file_url');
    if (!token) throw fail('not_authed');
    if (Number(file.size) > maxBytes) throw fail('file_too_large');

    const response = await fetch(url.toString(), withTimeout({
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error', // never follow a redirect with the bot token attached
    }, ms));
    if (!response.ok) throw fail(`download_failed_${response.status}`);
    if (Number(response.headers.get('content-length')) > maxBytes) throw fail('file_too_large');

    const contentType = (response.headers.get('content-type') || file.mimetype || 'application/octet-stream').split(';')[0].trim();
    const expectsHtml = /html/i.test(file.mimetype || '') || /\.html?$/i.test(file.name || '');
    if (contentType === 'text/html' && !expectsHtml) throw fail('download_not_authorized');

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw fail('file_too_large');
    return { bytes, name: file.name || url.pathname.split('/').pop() || 'file', contentType };
  }

  const base = { call, token, files: undefined };

  // Proxy dot-access: client.chat.postMessage(p) → call('chat.postMessage', p).
  // One level of nesting covers the whole Web API namespace.
  const client = new Proxy(base, {
    get(target, prop) {
      if (prop in target && target[prop] !== undefined) return target[prop];
      if (typeof prop !== 'string') return undefined;

      return new Proxy({}, {
        get(_, methodName) {
          if (typeof methodName !== 'string') return undefined;
          const method = `${prop}.${methodName}`;
          if (prop === 'files' && methodName === 'upload') return upload;
          if (prop === 'files' && methodName === 'download') return download;
          return (params, opts) => call(method, params, opts);
        },
      });
    },
  });

  return client;
}
