import { z } from 'zod';
import { bindingFields, httpsOrigin, id, keyFormat, modelId, modelList, threadId } from '../shared/binding.mjs';
import { json, matchesKey, readJson } from './http.mjs';
import { oauthProvider } from './oauth.mjs';
import { BridgeError, Queue } from './queue.mjs';

const bindingSchema = z.strictObject({
  origin: httpsOrigin, threadId, deviceId: id, allowedModels: modelList,
});
const evidence = { job_id: threadId, claim_token: threadId, native_queue_id: id.optional() };
const boundedText = (max) => z.string().min(1).max(max).refine((value) => !value.includes('\0'));
const reportSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...bindingFields, ...evidence, status: z.literal('CODEX_QUEUED'), model: modelId }),
  z.strictObject({
    ...bindingFields, ...evidence, status: z.literal('MODEL_REPORTED_RESULT'),
    model: modelId, turn_id: id, result: boundedText(12_000),
  }),
  z.strictObject({ ...bindingFields, ...evidence, status: z.literal('UNCERTAIN'), reason: boundedText(200) }),
  z.strictObject({ ...bindingFields, ...evidence, status: z.literal('FAILED'), reason: boundedText(200) }),
]);
const routes = {
  '/agent/heartbeat': {
    schema: z.strictObject({
      ...bindingFields, native_handshake_verified: z.boolean(), ready: z.boolean(), model: modelId.nullable(),
    }),
    run: (queue, input) => queue.heartbeat(input),
  },
  '/agent/claim': { schema: z.strictObject(bindingFields), run: (queue) => queue.claim() },
  '/agent/report': { schema: reportSchema, run: (queue, input) => queue.report(input) },
};

function configuration(env) {
  try {
    if (!keyFormat.test(env.OWNER_KEY ?? '') || !keyFormat.test(env.AGENT_KEY ?? '') || env.OWNER_KEY === env.AGENT_KEY) {
      throw new Error();
    }
    return bindingSchema.parse({
      origin: env.PUBLIC_ORIGIN,
      threadId: env.THREAD_ID,
      deviceId: env.DEVICE_ID,
      allowedModels: JSON.parse(env.ALLOWED_MODELS),
    });
  } catch {
    throw new BridgeError('BAD_CONFIGURATION', 'Configure the binding and two distinct 32-byte keys.', 503);
  }
}

async function agentRequest(request, route, env, config) {
  const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  if (!matchesKey(token, env.AGENT_KEY)) return json({ error: 'UNAUTHORIZED_DEVICE' }, 401);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const parsed = route.schema.safeParse(await readJson(request));
  if (!parsed.success) return json({ error: 'INVALID_DEVICE_REQUEST' }, 400);
  const input = parsed.data;
  if (input.thread_id !== config.threadId || input.device_id !== config.deviceId) {
    return json({ error: 'WRONG_BINDING' }, 403);
  }
  return json(await route.run(new Queue(env.DB, config), input));
}

export default {
  async fetch(request, env, ctx) {
    try {
      const config = configuration(env);
      const url = new URL(request.url);
      if (url.origin !== config.origin) return json({ error: 'WRONG_ORIGIN' }, 421);
      if (url.pathname.startsWith('/agent/')) {
        const route = routes[url.pathname];
        if (!route) return json({ error: 'NOT_FOUND' }, 404);
        return await agentRequest(request, route, env, config);
      }
      return await oauthProvider(config).fetch(request, env, ctx);
    } catch (error) {
      if (error instanceof BridgeError) return json({ error: error.code, message: error.message }, error.status);
      console.error('bridge request failed', error.name);
      return json({ error: 'BRIDGE_ERROR' }, 500);
    }
  },
};
