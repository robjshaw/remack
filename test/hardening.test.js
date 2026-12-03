// File download, client timeouts and non-JSON errors, the request size limit,
// hand-off of unmatched requests, and the message helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { createApp } from '../lib/app.js';
import { route } from '../lib/router.js';
import { createClient, isSlackError } from '../lib/client.js';
import { forwardTo } from '../lib/forward.js';
import { serve } from '../lib/node.js';
import { isHumanMessage, stripMentions } from '../lib/helpers.js';
import { fakeFetch, fakeLogger, signedRequest, interactivityBody, TEST_SIGNING_SECRET } from './fakes.js';
import * as payloads from './fixtures/payloads.js';

const bytesResponse = (bytes, contentType = 'image/png') =>
  new Response(bytes, { status: 200, headers: { 'content-type': contentType, 'content-length': String(bytes.byteLength) } });

test('files.download fetches a Slack file with the bot token', async () => {
  const fetch = fakeFetch([bytesResponse(new Uint8Array([1, 2, 3]))]);
  const client = createClient({ token: 'xoxb-1', fetch, logger: fakeLogger() });

  const file = { name: 'shot.png', mimetype: 'image/png', size: 3, url_private_download: 'https://files.slack.com/files-pri/T1-F1/download/shot.png' };
  const got = await client.files.download(file);

  assert.deepEqual([...got.bytes], [1, 2, 3]);
  assert.equal(got.name, 'shot.png');
  assert.equal(got.contentType, 'image/png');
  const [call] = fetch.calls;
  assert.equal(call.url, file.url_private_download);
  assert.equal(call.init.headers.authorization, 'Bearer xoxb-1');
  assert.equal(call.init.redirect, 'error');
  assert.ok(call.init.signal instanceof AbortSignal);
});

test('files.download never sends the token anywhere but Slack', async () => {
  const fetch = fakeFetch([]);
  const client = createClient({ token: 'xoxb-1', fetch, logger: fakeLogger() });
  for (const url of ['https://example.com/x.png', 'http://files.slack.com/x.png', 'https://files.slack.com.evil.test/x.png', 'https://notslack.com/x', '', undefined]) {
    await assert.rejects(() => client.files.download({ url }), (err) => isSlackError(err), String(url));
  }
  assert.equal(fetch.calls.length, 0);
});

test('files.download refuses oversize files and the HTML sign-in page', async () => {
  const client = (script) => createClient({ token: 'xoxb-1', fetch: fakeFetch(script), logger: fakeLogger() });
  const url = 'https://files.slack.com/files-pri/T1-F1/a.pdf';

  const declared = fakeFetch([]);
  await assert.rejects(() => createClient({ token: 'x', fetch: declared }).files.download({ url, size: 11 }, { maxBytes: 10 }), (e) => isSlackError(e, 'file_too_large'));
  assert.equal(declared.calls.length, 0);

  await assert.rejects(() => client([bytesResponse(new Uint8Array(11), 'application/pdf')]).files.download({ url }, { maxBytes: 10 }), (e) => isSlackError(e, 'file_too_large'));
  await assert.rejects(() => client([bytesResponse(new TextEncoder().encode('<html>sign in</html>'), 'text/html; charset=utf-8')]).files.download({ url, name: 'a.pdf' }), (e) => isSlackError(e, 'download_not_authorized'));
  await assert.rejects(() => client([new Response('no', { status: 403 })]).files.download({ url }), (e) => isSlackError(e, 'download_failed_403'));
  // An HTML file is allowed to be HTML.
  const html = await client([bytesResponse(new TextEncoder().encode('<p>hi</p>'), 'text/html')]).files.download({ url, name: 'note.html' });
  assert.equal(html.contentType, 'text/html');
});

test('client: every call has a timeout, and a non-JSON response is a SlackApiError', async () => {
  const fetch = fakeFetch([new Response('<html>502</html>', { status: 502 })]);
  const client = createClient({ token: 'xoxb-1', fetch, logger: fakeLogger() });
  await assert.rejects(() => client.chat.postMessage({ channel: 'C1' }), (e) => isSlackError(e, 'http_502_not_json'));
  assert.ok(fetch.calls[0].init.signal instanceof AbortSignal);

  const off = fakeFetch([{ ok: true }]);
  await createClient({ token: 'x', fetch: off, timeoutMs: 0 }).auth.test();
  assert.equal(off.calls[0].init.signal, undefined);
});

test('files.upload can share into a thread', async () => {
  const fetch = fakeFetch([{ ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F1' }, new Response('OK'), { ok: true }]);
  const client = createClient({ token: 'xoxb-1', fetch, logger: fakeLogger() });
  await client.files.upload({ channelId: 'C1', filename: 'a.txt', content: 'hi', threadTs: '111.222' });
  assert.equal(JSON.parse(fetch.calls[2].body).thread_ts, '111.222');
});

test('node adapter: a request over the size limit gets a 413 before the app sees it', async () => {
  let seen = 0;
  const { url, close } = await serve({ fetch: async () => { seen += 1; return new Response('ok'); }, port: 0, maxBodyBytes: 1000 });
  try {
    const small = await fetch(`${url}/events`, { method: 'POST', body: 'x'.repeat(1000) });
    assert.equal(small.status, 200);
    const big = await fetch(`${url}/events`, { method: 'POST', body: 'x'.repeat(1001) });
    assert.equal(big.status, 413);
    assert.equal(seen, 1);
  } finally {
    await close();
  }
});

function appWith(options) {
  return createApp({ signingSecret: TEST_SIGNING_SECRET, botToken: 'xoxb-test', logger: fakeLogger(), ...options });
}

test('unmatched: a request with no route is handed on with the raw body and Slack signature', async () => {
  const upstream = fakeFetch([new Response('', { status: 200 })]);
  const app = appWith({
    routes: [route('command', '/report', { default: async () => 'mine' })],
    unmatched: forwardTo('https://old.test/slack/events', { fetch: upstream }),
  });

  const request = signedRequest({ body: interactivityBody(payloads.blockActions) });
  const sent = { body: await request.clone().text(), sig: request.headers.get('x-slack-signature'), ts: request.headers.get('x-slack-request-timestamp') };
  const response = await app.fetch(request);

  assert.equal(response.status, 200);
  const [call] = upstream.calls;
  assert.equal(call.url, 'https://old.test/slack/events');
  assert.equal(call.body, sent.body);
  assert.equal(call.init.headers['x-slack-signature'], sent.sig);
  assert.equal(call.init.headers['x-slack-request-timestamp'], sent.ts);
  // The other service can verify it exactly as if Slack had called it.
  const expected = 'v0=' + createHmac('sha256', TEST_SIGNING_SECRET).update(`v0:${sent.ts}:${call.body}`).digest('hex');
  assert.equal(call.init.headers['x-slack-signature'], expected);
});

test('unmatched: routes this app has are never handed on, and the other service\'s answer goes back to Slack', async () => {
  const upstream = fakeFetch([new Response(JSON.stringify({ response_action: 'clear' }), { status: 200, headers: { 'content-type': 'application/json' } })]);
  const app = appWith({
    routes: [route('command', '/report', { default: async () => 'mine' })],
    unmatched: forwardTo('https://old.test/slack/events', { fetch: upstream }),
  });

  const mine = await app.fetch(signedRequest({ body: payloads.slashCommandForm }));
  assert.equal((await mine.json()).text, 'mine');
  assert.equal(upstream.calls.length, 0);

  const theirs = await app.fetch(signedRequest({ body: interactivityBody(payloads.viewSubmission) }));
  assert.deepEqual(await theirs.json(), { response_action: 'clear' });
});

test('unmatched: event retries are handed on too; a dead upstream is a 502; an unsigned request is never forwarded', async () => {
  const upstream = fakeFetch([new Response('', { status: 200 }), new Error('connect ECONNREFUSED')]);
  const app = appWith({ unmatched: forwardTo('https://old.test/slack/events', { fetch: upstream }) });

  const retry = await app.fetch(signedRequest({ body: payloads.eventCallback, headers: { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' } }));
  assert.equal(retry.status, 200);
  assert.equal(upstream.calls[0].init.headers['x-slack-retry-num'], '1');

  const down = await app.fetch(signedRequest({ body: payloads.eventCallback }));
  assert.equal(down.status, 502);

  const forged = await app.fetch(signedRequest({ body: payloads.eventCallback, signingSecret: 'wrong' }));
  assert.equal(forged.status, 401);
  assert.equal(upstream.calls.length, 2);
});

test('unmatched: returning nothing falls back to the default ack; `only` narrows what is forwarded', async () => {
  const upstream = fakeFetch([new Response('', { status: 200 })]);
  const app = appWith({ unmatched: forwardTo('https://old.test/slack/events', { fetch: upstream, only: (r) => r.kind === 'event' }) });

  const action = await app.fetch(signedRequest({ body: interactivityBody(payloads.blockActions) }));
  assert.equal(action.status, 200);
  assert.equal(upstream.calls.length, 0);
  await app.fetch(signedRequest({ body: payloads.eventCallback }));
  assert.equal(upstream.calls.length, 1);
});

test('isHumanMessage and stripMentions', () => {
  assert.equal(isHumanMessage({ user: 'U1', text: 'hi' }), true);
  assert.equal(isHumanMessage({ user: 'U1', subtype: 'file_share', files: [{}] }), true);
  assert.equal(isHumanMessage({ user: 'U1', subtype: 'thread_broadcast' }), true);
  assert.equal(isHumanMessage({ user: 'U1', bot_id: 'B1' }), false);
  assert.equal(isHumanMessage({ subtype: 'bot_message', bot_id: 'B1' }), false);
  assert.equal(isHumanMessage({ user: 'U1', subtype: 'message_changed' }), false);
  assert.equal(isHumanMessage({ user: 'U1', subtype: 'channel_join' }), false);
  assert.equal(isHumanMessage({}), false);
  assert.equal(isHumanMessage(undefined), false);

  assert.equal(stripMentions('<@U0PANTHER> can we get  a new  printer\n <@U2|sam> agrees'), 'can we get a new printer\nagrees');
  assert.equal(stripMentions('<@U0PANTHER>'), '');
});
