/**
 * createApp — the composition root and request lifecycle.
 *
 * The app IS a fetch handler: `app.fetch(request) → Response`, portable to
 * any runtime with web fetch primitives. Adapters (lib/node.js) exist only
 * to move raw bytes in and out.
 *
 * Lifecycle:
 *   path route (install/redirect/events) → read rawBody ONCE → verify
 *   signature (fail: 401) → url_verification echo → parse → drop event
 *   retries → authorize (single token or installation store) → match route
 *   (miss: ack anyway — Slack must always get a timely 200) → events: ack
 *   now, run handler as continuation; else loader → handler → ack value →
 *   Response → run deferred work → errors: boundary chain, still 200.
 *
 * Post-ack work (events, defer()) is tracked per request and handed to the
 * platform's waitUntil when there is one, so serverless runtimes keep the
 * invocation alive until it finishes. Every request gets a requestId and a
 * bound logger (args.log), and ends with one summary line carrying ackMs.
 */

import { verifySlackSignature } from './verify.js';
import { parseSlackRequest, ParseError } from './parse.js';
import { createRouter, unmatchedAckValue, route as declareRoute } from './router.js';
import { createClient } from './client.js';
import { runBoundaryChain, UserError } from './errors.js';
import { normalizeLogger, childLogger } from './logger.js';
import { memoryStorage, namespacedStorage } from './storage.js';
import { installationsFrom } from './installations.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

// Slack gives up on an ack after 3s; warn while there is still headroom.
const SLOW_ACK_MS = 2000;

/** Find a platform waitUntil among fetch's extra args (Workers ctx, Netlify context). */
function platformWaitUntil(platformArgs) {
  for (const arg of platformArgs) {
    if (arg && typeof arg.waitUntil === 'function') return arg.waitUntil.bind(arg);
  }
  return null;
}

function toResponse(ackValue) {
  if (ackValue instanceof Response) return ackValue;
  if (ackValue === undefined || ackValue === null) return new Response('', { status: 200 });
  if (typeof ackValue === 'string') {
    return new Response(
      JSON.stringify({ response_type: 'ephemeral', text: ackValue }),
      { status: 200, headers: JSON_HEADERS }
    );
  }
  return new Response(JSON.stringify(ackValue), { status: 200, headers: JSON_HEADERS });
}

/**
 * Create a remack app.
 *
 * @param {Object} options
 * @param {Object} [options.env] - Where env defaults are read from (default:
 *   process.env when it exists, else {}). Pass Workers `env` bindings here.
 * @param {string} [options.signingSecret] - Required (default: env.SLACK_SIGNING_SECRET)
 * @param {string} [options.botToken] - Single-token mode (default:
 *   env.SLACK_BOT_TOKEN, but only when no `oauth` config is passed)
 * @param {Object} [options.oauth] - Multi-workspace mode:
 *   { clientId, clientSecret, stateSecret, scopes, userScopes?, store? }
 *   store is optional — installations persist in `storage` by default
 * @param {Object} [options.storage] - Namespaced KV store (see lib/storage.js);
 *   default memoryStorage(). Pass fileStorage(path) to survive restarts, or
 *   ext/postgres-storage for a shared datastore.
 * @param {string} [options.namespace] - Scope this app's storage namespaces
 *   (`{namespace}:installations`, …) and tag its logs; required in practice
 *   when several apps share one storage.
 * @param {Function} [options.waitUntil] - (promise) => void, for platforms
 *   that expose it globally (Vercel's @vercel/functions). A waitUntil on
 *   fetch's second/third argument (Workers ctx, Netlify context) wins.
 * @param {string|URL|Array} [options.routes] - routes/ dir (fs discovery) or
 *   RouteDef array from route(), or a mixed array of dirs and defs
 * @param {Object} [options.context] - App deps injected into every args object
 * @param {Function} [options.onError] - App-level error boundary (error, args) → ackValue|void
 * @param {Function} [options.opsAlert] - sendOpsAlert(title, {error, context})
 * @param {Object} [options.logger] - pino-like logger
 * @param {Object} [options.paths] - { events, install, redirect }
 * @param {boolean} [options.ignoreEventRetries] - Drop x-slack-retry events (default true)
 * @param {Function} [options.unmatched] - Called for a verified Slack request no route
 *   handles: ({ rawBody, headers, request, log }) => Response | undefined. Return a
 *   Response to answer Slack with it (see forwardTo in lib/forward.js, which hands
 *   the request to another service untouched); return undefined for the default ack.
 *   Retries of unmatched events are passed through too, so the other service decides.
 * @param {string} [options.genericMessage] - Default user-facing error text
 * @returns {{ fetch, client, storage, ready, idle }}
 */
export function createApp({
  env = globalThis.process?.env ?? {},
  oauth,
  signingSecret = env.SLACK_SIGNING_SECRET,
  // An explicit oauth config is never overridden by an ambient env token
  botToken = oauth ? undefined : env.SLACK_BOT_TOKEN,
  namespace,
  waitUntil: globalWaitUntil,
  storage,
  routes = [],
  context = {},
  onError,
  opsAlert,
  logger: rawLogger,
  paths = {},
  ignoreEventRetries = true,
  unmatched,
  genericMessage,
} = {}) {
  const baseLogger = normalizeLogger(rawLogger);
  const logger = namespace ? childLogger(baseLogger, { app: namespace }) : baseLogger;
  const resolvedPaths = {
    events: paths.events || '/events',
    install: paths.install || '/install',
    redirect: paths.redirect || '/oauth_redirect',
  };

  if (!signingSecret) {
    throw new Error('createApp requires signingSecret (or SLACK_SIGNING_SECRET)');
  }

  const useOAuth = !botToken && !!oauth;
  if (!botToken && !oauth) {
    throw new Error('createApp requires botToken (single-token mode) or oauth config');
  }
  if (useOAuth) {
    for (const key of ['clientId', 'clientSecret', 'stateSecret']) {
      if (!oauth[key]) throw new Error(`oauth mode requires oauth.${key}`);
    }
    if (!oauth.scopes || oauth.scopes.length === 0) {
      throw new Error('oauth mode requires oauth.scopes matching your app manifest');
    }
  }

  logger.info({ mode: useOAuth ? 'oauth' : 'single-token' }, 'Initializing Slack app');

  const appStorage = namespace
    ? namespacedStorage(storage || memoryStorage(), namespace)
    : (storage || memoryStorage());
  const installStore = useOAuth ? (oauth.store || installationsFrom(appStorage)) : null;
  if (useOAuth && !oauth.store && !storage) {
    logger.warn('OAuth mode with default in-memory storage: installations will not survive a restart. Pass storage: fileStorage(path) or a shared adapter for production.');
  }

  const appClient = botToken ? createClient({ token: botToken, logger }) : null;

  // ── Routes: defs now, fs dirs resolved lazily behind `ready` ─────────────
  const routeList = Array.isArray(routes) ? routes : [routes];
  const staticDefs = routeList.filter((entry) => typeof entry === 'object' && entry?.kind);
  const dirs = routeList.filter((entry) => typeof entry === 'string' || entry instanceof URL);

  let router = createRouter({ routes: staticDefs, logger });
  const ready = (async () => {
    if (dirs.length === 0) return;
    const { loadRoutes } = await import('./routes-fs.js');
    const discovered = [];
    for (const dir of dirs) {
      discovered.push(...await loadRoutes(dir, { logger }));
    }
    router = createRouter({ routes: [...staticDefs, ...discovered], logger });
  })();

  // ── Continuations (post-ack work) ────────────────────────────────────────
  const pending = new Set();

  /**
   * Track post-ack work: app-wide for idle(), and per request so the
   * platform's waitUntil keeps a serverless invocation alive and the
   * request can log when its last continuation settles.
   */
  function track(promiseLike, reqCtx) {
    const promise = Promise.resolve(promiseLike);
    pending.add(promise);
    reqCtx.inflight += 1;
    reqCtx.tracked += 1;
    reqCtx.waitUntil?.(promise);
    promise.finally(() => {
      pending.delete(promise);
      reqCtx.inflight -= 1;
      logContinuationsSettled(reqCtx);
    });
    return promise;
  }

  /** One line once a request's post-ack work has all settled (after its summary). */
  function logContinuationsSettled(reqCtx) {
    if (reqCtx.inflight > 0 || reqCtx.tracked === 0 || reqCtx.ackMs === null) return;
    reqCtx.log.info({
      durationMs: Math.round(performance.now() - reqCtx.start),
      continuations: reqCtx.tracked,
      failed: reqCtx.failed,
    }, 'Slack continuation finished');
  }

  async function idle() {
    while (pending.size > 0) {
      await Promise.allSettled([...pending]);
    }
  }

  // ── OAuth sub-app (lazy) ─────────────────────────────────────────────────
  let oauthRoutesPromise = null;
  function getOAuthRoutes() {
    oauthRoutesPromise ||= import('./oauth.js').then(({ createOAuthRoutes }) =>
      createOAuthRoutes({ ...oauth, store: installStore, logger })
    );
    return oauthRoutesPromise;
  }

  async function authorize(slackReq, reqCtx) {
    if (!useOAuth) return appClient;

    const installation = await installStore.get({
      teamId: slackReq.teamId,
      enterpriseId: slackReq.enterpriseId,
      isEnterpriseInstall: slackReq.isEnterpriseInstall,
    });

    const token = installation?.bot?.token;
    if (!token) {
      reqCtx.log.warn('No installation found for workspace');
      return null;
    }
    return createClient({ token, logger });
  }

  function buildArgs(slackReq, client, deferred, reqCtx, fnState = null) {
    const args = {
      requestId: reqCtx.requestId,
      log: reqCtx.log,
      kind: slackReq.kind,
      id: slackReq.id,
      payload: slackReq.payload,
      teamId: slackReq.teamId,
      userId: slackReq.userId,
      channelId: slackReq.channelId,
      triggerId: slackReq.triggerId,
      responseUrl: slackReq.responseUrl,
      client,
      context,
      data: undefined,

      /** POST a message to response_url (post-ack). */
      respond: async (msg) => {
        if (!slackReq.responseUrl) {
          reqCtx.log.warn('respond() called without a response_url');
          return;
        }
        const body = typeof msg === 'string' ? { response_type: 'ephemeral', text: msg } : msg;
        await fetch(slackReq.responseUrl, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(body),
        });
      },

      /** Queue work to run after the ack is sent. */
      defer: (fn) => {
        if (deferred.flushed) {
          runContinuation(fn, args, null, reqCtx);
        } else {
          deferred.queue.push(fn);
        }
      },
    };

    if (slackReq.kind === 'function') {
      args.inputs = slackReq.inputs || {};
      args.functionExecutionId = slackReq.functionExecutionId || null;
      args.workflowExecutionId = slackReq.workflowExecutionId || null;
      args.complete = async (outputs = {}) => {
        if (fnState) fnState.settled = true;
        return client.functions.completeSuccess({
          function_execution_id: slackReq.functionExecutionId,
          outputs,
        });
      };
      args.fail = async (error) => {
        if (fnState) fnState.settled = true;
        const message = typeof error === 'string'
          ? error
          : (error instanceof UserError ? error.userMessage : (error?.message || String(error)));
        return client.functions.completeError({
          function_execution_id: slackReq.functionExecutionId,
          error: message,
        });
      };
    }

    return args;
  }

  function runContinuation(fn, args, routeModule, reqCtx) {
    track(
      Promise.resolve()
        .then(() => fn(args))
        .catch((error) => {
          reqCtx.failed += 1;
          return runBoundaryChain({
            error, args, routeModule, onError, opsAlert,
            phase: 'deferred', genericMessage, logger: reqCtx.log,
          }).catch(() => {});
        }),
      reqCtx
    );
  }

  function flushDeferred(deferred, args, routeModule, reqCtx) {
    deferred.flushed = true;
    for (const fn of deferred.queue) {
      runContinuation(fn, args, routeModule, reqCtx);
    }
    deferred.queue.length = 0;
  }

  // ── Per-kind ack-value handling ──────────────────────────────────────────
  function ackResponseFor(slackReq, ackValue, args, reqCtx) {
    // block_actions/shortcut acks have no body semantics on Slack's side —
    // a returned message is delivered via response_url instead.
    if ((slackReq.kind === 'action' || slackReq.kind === 'shortcut')
        && ackValue !== undefined && !(ackValue instanceof Response)) {
      if (slackReq.responseUrl) {
        args.defer(() => args.respond(ackValue));
      } else {
        reqCtx.log.warn('Returned message but payload has no response_url');
      }
      return toResponse(undefined);
    }

    if (slackReq.kind === 'options' && ackValue === undefined) {
      return toResponse({ options: [] });
    }

    return toResponse(ackValue);
  }

  /**
   * Run a Slack Workflow Builder custom step (`function_executed`) route:
   * loader → handler. A returned plain object auto-calls
   * `functions.completeSuccess`; an uncaught error auto-calls
   * `functions.completeError` before hitting the boundary chain. Returning
   * undefined without calling complete/fail leaves the step open for async
   * completion (e.g. from a later block_actions or view_submission).
   */
  async function runFunctionRoute(def, args, fnState) {
    try {
      if (typeof def.module.loader === 'function') {
        args.data = await def.module.loader(args);
      }
      const handler = def.module.default ?? def.module.render;
      const result = await handler(args);
      if (!fnState.settled && result !== undefined && result !== null && typeof result === 'object') {
        await args.complete(result);
      }
    } catch (error) {
      if (!fnState.settled && args.functionExecutionId) {
        const msg = error instanceof UserError
          ? error.userMessage
          : (error?.message || genericMessage);
        await args.fail(msg).catch(() => {});
      }
      throw error;
    }
  }
  /**
   * Run an event route: loader → render (published to the home tab) or
   * default handler. Called as a continuation — the 200 already went out.
   */
  async function runEventRoute(def, args) {
    if (typeof def.module.loader === 'function') {
      args.data = await def.module.loader(args);
    }

    if (typeof def.module.render === 'function' && args.id === 'app_home_opened') {
      const rendered = await def.module.render(args);
      const viewObject = Array.isArray(rendered) ? { type: 'home', blocks: rendered } : rendered;
      await args.client.views.publish({ user_id: args.userId, view: viewObject });
      if (typeof def.module.default !== 'function') return;
    }

    if (typeof def.module.default === 'function') {
      await def.module.default(args);
    }
  }

  function matchRoute(slackReq) {
    const def = router.match(slackReq.kind, slackReq.id);
    if (def || slackReq.kind !== 'function') return def;
    // Fall back to a raw event.function_executed handler if registered
    return router.match('event', 'function_executed');
  }

  // ── The app ──────────────────────────────────────────────────────────────
  async function handleEvents(request, reqCtx) {
    const rawBody = await request.text();

    const verdict = await verifySlackSignature({
      signingSecret,
      timestamp: request.headers.get('x-slack-request-timestamp'),
      signature: request.headers.get('x-slack-signature'),
      rawBody,
    });
    if (!verdict.ok) {
      reqCtx.log.warn({ reason: verdict.reason }, 'Rejected Slack request with invalid signature');
      reqCtx.outcome = 'rejected';
      return new Response('invalid signature', { status: 401 });
    }

    let slackReq;
    try {
      slackReq = parseSlackRequest({
        contentType: request.headers.get('content-type') || '',
        rawBody,
        headers: {
          'x-slack-retry-num': request.headers.get('x-slack-retry-num') || undefined,
          'x-slack-retry-reason': request.headers.get('x-slack-retry-reason') || undefined,
        },
      });
    } catch (error) {
      if (error instanceof ParseError || error instanceof SyntaxError) {
        reqCtx.log.warn({ err: error }, 'Unparseable Slack payload');
        reqCtx.outcome = 'bad_request';
        return new Response('bad request', { status: 400 });
      }
      throw error;
    }

    reqCtx.log = childLogger(reqCtx.log, {
      kind: slackReq.kind, id: slackReq.id, teamId: slackReq.teamId, userId: slackReq.userId,
    });

    if (slackReq.kind === 'url_verification') {
      reqCtx.outcome = 'url_verification';
      return new Response(JSON.stringify({ challenge: slackReq.challenge }), {
        status: 200, headers: JSON_HEADERS,
      });
    }

    await ready;

    // A request this app has no route for can be handed to someone else, retries included.
    if (typeof unmatched === 'function' && !matchRoute(slackReq)) {
      const handed = await unmatched({ rawBody, headers: request.headers, request: slackReq, log: reqCtx.log });
      if (handed instanceof Response) {
        reqCtx.outcome = 'handed_off';
        return handed;
      }
    }

    if ((slackReq.kind === 'event' || slackReq.kind === 'function') && slackReq.retry && ignoreEventRetries) {
      reqCtx.log.debug({ retry: slackReq.retry }, 'Dropping Slack event retry');
      reqCtx.outcome = 'retry_dropped';
      return new Response('', { status: 200 });
    }

    // Housekeeping in oauth mode: forget uninstalled workspaces
    if (useOAuth && slackReq.kind === 'event'
        && (slackReq.id === 'app_uninstalled' || slackReq.id === 'tokens_revoked')) {
      track(
        Promise.resolve(installStore.delete({
          teamId: slackReq.teamId,
          enterpriseId: slackReq.enterpriseId,
          isEnterpriseInstall: slackReq.isEnterpriseInstall,
        })).catch((error) => reqCtx.log.error({ err: error }, 'Failed to delete installation on uninstall')),
        reqCtx
      );
    }

    const client = await authorize(slackReq, reqCtx);
    if (useOAuth && !client) {
      reqCtx.outcome = 'unknown_workspace';
      return new Response('', { status: 200 }); // unknown workspace: ack, never 500
    }

    const def = matchRoute(slackReq);
    if (!def) {
      // The catch-all lesson: always ack what you don't handle
      reqCtx.outcome = 'unhandled';
      return toResponse(unmatchedAckValue(slackReq.kind));
    }

    const deferred = { queue: [], flushed: false };
    const fnState = slackReq.kind === 'function' ? { settled: false } : null;
    const args = buildArgs(slackReq, client, deferred, reqCtx, fnState);

    // Events & custom workflow functions: ack first structurally; handler is a continuation
    if (slackReq.kind === 'event') {
      runContinuation(() => runEventRoute(def, args), args, def.module, reqCtx);
      flushDeferred(deferred, args, def.module, reqCtx);
      return new Response('', { status: 200 });
    }
    if (slackReq.kind === 'function') {
      const runner = def.kind === 'function'
        ? () => runFunctionRoute(def, args, fnState)
        : () => runEventRoute(def, args);
      runContinuation(runner, args, def.module, reqCtx);
      flushDeferred(deferred, args, def.module, reqCtx);
      return new Response('', { status: 200 });
    }

    // Interactive kinds: loader → handler → ack value, within Slack's 3s window
    try {
      if (typeof def.module.loader === 'function') {
        args.data = await def.module.loader(args);
      }
      const handler = def.module.default ?? def.module.render;
      const ackValue = await handler(args);
      const response = ackResponseFor(slackReq, ackValue, args, reqCtx);
      flushDeferred(deferred, args, def.module, reqCtx);
      return response;
    } catch (error) {
      reqCtx.outcome = 'error';
      const ackValue = await runBoundaryChain({
        error, args, routeModule: def.module, onError, opsAlert,
        phase: 'ack', genericMessage, logger: reqCtx.log,
      }).catch(() => undefined);
      flushDeferred(deferred, args, def.module, reqCtx);
      return toResponse(ackValue);
    }
  }

  /**
   * Handle a Slack /events request and write its summary line. Continuations
   * started here may finish after this resolves; their completion logs
   * separately, from track().
   */
  async function handleEventsLogged(request, platformArgs) {
    const reqCtx = {
      // Unverified header: bounded so it can't bloat every log line
      requestId: request.headers.get('x-request-id')?.slice(0, 128) || crypto.randomUUID(),
      start: performance.now(),
      waitUntil: platformWaitUntil(platformArgs) || globalWaitUntil || null,
      outcome: 'ok',
      ackMs: null,
      inflight: 0,
      tracked: 0,
      failed: 0,
      log: null,
    };
    reqCtx.log = childLogger(logger, { requestId: reqCtx.requestId });

    let response;
    try {
      response = await handleEvents(request, reqCtx);
    } catch (error) {
      reqCtx.ackMs = Math.round(performance.now() - reqCtx.start);
      reqCtx.log.error({ err: error, outcome: 'crashed', ackMs: reqCtx.ackMs },
        'Slack request failed outside the route boundary');
      throw error;
    }
    reqCtx.ackMs = Math.round(performance.now() - reqCtx.start);

    const summary = { status: response.status, outcome: reqCtx.outcome, ackMs: reqCtx.ackMs };
    if (reqCtx.ackMs > SLOW_ACK_MS) {
      reqCtx.log.warn({ ...summary, limitMs: 3000 },
        'Slow Slack ack: move work into defer() — Slack gives up at 3s');
    } else {
      reqCtx.log.info(summary, 'Slack request handled');
    }
    logContinuationsSettled(reqCtx);
    return response;
  }

  /**
   * The app. Extra args are the platform's (Workers: env, ctx; Netlify:
   * context) — any of them carrying waitUntil extends the invocation for
   * post-ack work, so `export default { fetch: app.fetch }` just works.
   */
  async function appFetch(request, ...platformArgs) {
    const url = new URL(request.url);

    if (url.pathname === resolvedPaths.events && request.method === 'POST') {
      return handleEventsLogged(request, platformArgs);
    }

    if (useOAuth && url.pathname === resolvedPaths.install) {
      const oauthRoutes = await getOAuthRoutes();
      return oauthRoutes.install(request);
    }

    if (useOAuth && url.pathname === resolvedPaths.redirect) {
      const oauthRoutes = await getOAuthRoutes();
      return oauthRoutes.callback(request);
    }

    return new Response('not found', { status: 404 });
  }

  return {
    fetch: appFetch,
    client: appClient,
    storage: appStorage,
    ready,
    idle,
  };
}

export { declareRoute as route };
