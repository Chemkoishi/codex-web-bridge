import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { scanHistory, snapshot } from '../agent/native.mjs';
import { agentClient, handshake, tick } from '../agent/runner.mjs';
import { withState } from '../agent/state.mjs';

const origin = 'https://bridge.example.test';
const clientId = 'https://chatgpt.com/oauth/client.json';
const jwksUri = 'https://chatgpt.com/oauth/jwks.json';
const keyId = 'bridge-fixture-key';
const redirectUri = 'https://chatgpt.com/bridge-test/callback';
const binding = { thread_id: '00000000-0000-4000-8000-000000000001', device_id: 'test-workstation' };
const model = 'test-model';
const jsonHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const root = fileURLToPath(new URL('../', import.meta.url));
const migration = readFileSync(new URL('../migrations/0001_queue.sql', import.meta.url), 'utf8');

async function harness(context) {
  const secrets = { OWNER_KEY: randomBytes(32).toString('base64url'), AGENT_KEY: randomBytes(32).toString('base64url') };
  // Isolate the test from ChatGPT's live service while exercising the same signing method.
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fixture = {
    client_id: clientId, client_name: 'Fixture ChatGPT',
    redirect_uris: [redirectUri], token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_signing_alg: 'RS256', jwks_uri: jwksUri,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
  };
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: keyId, alg: 'RS256', use: 'sig' }] };
  const banner = [
    'globalThis.fetch = (input, init) => {',
    ' const url = new URL(input instanceof Request ? input.url : input);',
    ' if (url.href === ' + JSON.stringify(clientId) + ') return Promise.resolve(Response.json(' + JSON.stringify(fixture) + '));',
    ' if (url.href === ' + JSON.stringify(jwksUri) + ') return Promise.resolve(Response.json(' + JSON.stringify(jwks) + '));',
    ' throw new Error("Unexpected test fetch: " + url.origin);',
    '};',
  ].join('\n');
  const compiled = await build({
    absWorkingDir: root, entryPoints: ['worker/index.mjs'], platform: 'browser', format: 'esm', bundle: true,
    external: ['node:*', 'cloudflare:*'], write: false, banner: { js: banner },
  });
  const variables = { PUBLIC_ORIGIN: origin, THREAD_ID: binding.thread_id, DEVICE_ID: binding.device_id,
    ALLOWED_MODELS: JSON.stringify([model]), ...secrets };
  const env = Object.fromEntries(Object.entries(variables).map(([key, value]) => [key, { type: 'json', value }]));
  const worker = new Miniflare({ cf: false, workers: [{ config: {
    name: 'bridge', compatibilityDate: '2026-11-29',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { type: 'esm', contents: compiled.outputFiles[0].text } } },
    env: { ...env, DB: { type: 'd1' }, OAUTH_KV: { type: 'kv' } },
  } }] });
  context.after(() => worker.dispose());
  const db = await worker.getD1Database('DB');
  await db.batch(migration.split(';').map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
  const request = (path, init) => worker.dispatchFetch(origin + path, init);
  const rpc = async (method, params, token, protocol) => {
    const headers = { ...jsonHeaders };
    if (token) headers.authorization = 'Bearer ' + token;
    if (protocol) headers['mcp-protocol-version'] = protocol;
    return request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  };
  return { request, rpc, secrets, db, privateKey };
}

async function ownerToken({ request, secrets, privateKey }) {
  const metadata = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, origin);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  const verifier = randomBytes(32).toString('base64url');
  const authRequest = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, scope: 'bridge', response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', state: 'fixture-state', resource: origin + '/mcp',
  });
  const authUrl = '/authorize?' + authRequest;
  const page = await request(authUrl);
  assert.equal(page.status, 200, await page.text());
  const headers = { origin, 'content-type': 'application/x-www-form-urlencoded' };
  const submit = (owner) => request(authUrl, { method: 'POST', headers, redirect: 'manual',
    body: new URLSearchParams({ owner_key: owner }) });
  assert.equal((await submit(secrets.AGENT_KEY)).status, 403);
  const authorize = await submit(secrets.OWNER_KEY);
  assert.equal(authorize.status, 302, await authorize.text());
  const callback = new URL(authorize.headers.get('location'));
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get('state'), 'fixture-state');
  const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url');
  const assertionContent = [
    encode({ alg: 'RS256', typ: 'client-authentication+jwt', kid: keyId }),
    encode({ iss: clientId, sub: clientId, aud: origin, jti: randomUUID(), exp: Math.floor(Date.now() / 1000) + 120 }),
  ].join('.');
  const signature = sign('sha256', Buffer.from(assertionContent), privateKey).toString('base64url');
  const response = await request('/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: callback.searchParams.get('code'),
      client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, resource: origin + '/mcp',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertionContent + '.' + signature,
    }),
  });
  const tokens = await response.json();
  assert.equal(response.status, 200, tokens.error ?? 'Token exchange failed.');
  assert.ok(tokens.access_token);
  return tokens.access_token;
}

function nativeFixture(folder) {
  const path = join(folder, 'fixture.jsonl');
  writeFileSync(path, '');
  const messages = [];
  let interrupt = false;
  return {
    adapter: {
      probe: () => ({ file: path, cursor: snapshot(path), model }),
      scan: scanHistory,
      enqueue(_config, message) {
        messages.push(message);
        if (interrupt) throw new Error('Simulated restart after invoking queue');
        return { queued: true, nativeId: 'native-' + messages.length };
      },
    },
    messages,
    interrupt: () => { interrupt = true; },
    complete(turnId, body = '') {
      const marker = messages.at(-1).match(/CODEX-BRIDGE-(?:ACK|RESULT) [0-9a-f]{32}/)?.[0];
      assert.ok(marker);
      const text = [body, marker].filter(Boolean).join('\n');
      const events = [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer',
          content: [{ type: 'output_text', text }] } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId, last_agent_message: text } },
      ];
      appendFileSync(path, events.map((event) => JSON.stringify(event) + '\n').join(''));
    },
  };
}

test('authenticated MCP round trip, two revisions and restart without duplicate native enqueue', { timeout: 45_000 }, async (context) => {
  const env = await harness(context);
  const unauthenticated = await env.rpc('tools/list', {});
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  assert.equal((await env.rpc('tools/list', {}, env.secrets.AGENT_KEY)).status, 401);
  const resource = await (await env.request('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(resource.resource, origin + '/mcp');
  const token = await ownerToken(env);
  const agentWith = (tokenValue, fields = binding) => env.request('/agent/claim', {
    method: 'POST', headers: { ...jsonHeaders, authorization: 'Bearer ' + tokenValue }, body: JSON.stringify(fields),
  });
  assert.equal((await agentWith(env.secrets.OWNER_KEY)).status, 401);
  assert.equal((await agentWith(env.secrets.AGENT_KEY, { ...binding, device_id: 'another-device' })).status, 403);

  const initialized = await (await env.rpc('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'tests', version: '1' },
  }, token)).json();
  assert.equal(initialized.result.serverInfo.name, 'codex-web-bridge');
  const protocol = initialized.result.protocolVersion;
  const list = await (await env.rpc('tools/list', {}, token, protocol)).json();
  assert.equal(list.result.tools.length, 5);
  assert.equal(list.result.tools[0]._meta.securitySchemes[0].type, 'oauth2');
  const call = async (name, args) => {
    const response = await env.rpc('tools/call', { name, arguments: args }, token, protocol);
    const payload = await response.json();
    assert.ok(payload.result, JSON.stringify(payload));
    return payload.result.structuredContent ?? JSON.parse(payload.result.content[0].text);
  };
  const config = { origin, threadId: binding.thread_id, deviceId: binding.device_id, allowedModels: [model],
    windowsUserSid: 'S-1-1-0', projectRoot: 'fixture', codexHome: 'fixture', codexExecutable: 'fixture.exe',
    enableDispatch: true, stateDirectory: mkdtempSync(join(tmpdir(), 'bridge-agent-state-')) };
  context.after(() => rmSync(config.stateDirectory, { recursive: true }));
  const fake = nativeFixture(config.stateDirectory);
  const client = agentClient(config, env.secrets.AGENT_KEY, (url, init) => env.request(new URL(url).pathname, init));
  const input = { thread_id: binding.thread_id, task_id: 'smoke', request_id: 'smoke-1',
    instructions: 'Read-only check of the project path.', acceptance: 'Return fixture path and marker.' };

  assert.equal((await call('bridge_dispatch', input)).error, 'DEVICE_NOT_READY');
  await withState(config, async (state) => {
    assert.equal(handshake(config, state, { send: true }, fake.adapter).status, 'CODEX_QUEUED');
    assert.equal(handshake(config, state, { send: true }, fake.adapter).status, 'CODEX_QUEUED');
    assert.equal(fake.messages.length, 1);
    fake.complete('ack-turn');
    assert.equal(handshake(config, state, {}, fake.adapter).status, 'PASS_QUEUE_ROUND_TRIP');
    assert.equal((await tick(config, state, client, fake.adapter)).ready, true);
    assert.equal((await call('bridge_dispatch', { ...input, thread_id: '00000000-0000-4000-8000-000000000005' })).error, 'UNBOUND_THREAD');

    const [original, duplicate] = await Promise.all([call('bridge_dispatch', input), call('bridge_dispatch', input)]);
    assert.equal(original.status, 'QUEUED');
    assert.equal(original.job_id, duplicate.job_id);
    assert.notEqual(original.replayed, duplicate.replayed);
    assert.equal((await call('bridge_dispatch', { ...input, instructions: 'changed' })).error, 'REQUEST_ID_CONFLICT');
    assert.equal((await call('bridge_dispatch', { ...input, task_id: 'busy', request_id: 'busy-1' })).error, 'QUEUE_BUSY');
    await tick(config, state, client, fake.adapter);
    assert.equal((await call('bridge_status', {})).latest.status, 'CODEX_QUEUED');
    fake.complete('result-1', 'Project path fixture');
    await tick(config, state, client, fake.adapter);

    const revised = await call('bridge_request_revision', { thread_id: input.thread_id, task_id: input.task_id,
      request_id: 'smoke-2', feedback: 'Read the same path again.', acceptance: input.acceptance });
    assert.equal(revised.revision, 2);
    fake.interrupt();
    await assert.rejects(tick(config, state, client, fake.adapter), /Simulated restart/);
  });

  await withState(config, async (state) => {
    await tick(config, state, client, fake.adapter);
    assert.equal((await call('bridge_status', {})).latest.status, 'UNCERTAIN');
    assert.equal(fake.messages.length, 3);
    fake.complete('result-2', 'Path reconfirmed');
    await tick(config, state, client, fake.adapter);
    const receipt = await call('bridge_receipt', { task_id: 'smoke' });
    assert.deepEqual(receipt.revisions.map((item) => [item.status, item.turn_id, item.thread_id]), [
      ['MODEL_REPORTED_RESULT', 'result-1', binding.thread_id],
      ['MODEL_REPORTED_RESULT', 'result-2', binding.thread_id],
    ]);
    assert.notEqual(receipt.revisions[0].job_id, receipt.revisions[1].job_id);
    assert.match(receipt.revisions[1].result, /Path reconfirmed/);
    assert.equal(fake.messages.length, 3);
  });

  const orphan = await call('bridge_dispatch', { ...input, task_id: 'orphan', request_id: 'orphan-1' });
  const claims = await Promise.all([client.claim(), client.claim()]);
  assert.equal(claims.filter(({ job }) => job).length, 1);
  await env.db.prepare('UPDATE jobs SET updated_at=0 WHERE job_id=?').bind(orphan.job_id).run();
  assert.equal((await call('bridge_status', {})).latest.status, 'UNCERTAIN');
  assert.equal((await call('bridge_reconcile', { job_id: orphan.job_id, evidence: 'Fixture confirmed no native delivery' })).status, 'FAILED');
});
