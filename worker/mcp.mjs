import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { id, threadId } from '../shared/binding.mjs';
import { json, readJson } from './http.mjs';
import { BridgeError } from './queue.mjs';

export const SCOPE = 'bridge';
export const CHATGPT_ORIGIN = 'https://chatgpt.com';
const taskFields = { thread_id: threadId, task_id: id, request_id: id };
const text = (max) => z.string().trim().min(1).max(max).refine((input) => !input.includes('\0'));
const acceptance = text(2000);
const securitySchemes = [{ type: 'oauth2', scopes: [SCOPE] }];

export async function handleMcp(request, queue, config) {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const origin = request.headers.get('origin');
  if (origin && origin !== config.origin && origin !== CHATGPT_ORIGIN) {
    return json({ error: 'UNTRUSTED_ORIGIN' }, 403);
  }
  let parsedBody;
  try {
    parsedBody = await readJson(request);
  } catch (error) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message } }, error.status ?? 400);
  }

  const server = new McpServer({ name: 'codex-web-bridge', version: '0.1.0' }, {
    instructions: 'Supervise a single bound Codex thread. Check status and current receipts before dispatching. ' +
      'A model-reported result requires independent acceptance. Reuse request_id with identical arguments on retry.',
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  const add = (name, description, shape, readOnly, handler) => {
    server.registerTool(name, {
      description,
      inputSchema: z.strictObject(shape),
      annotations: {
        readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: true, openWorldHint: !readOnly,
      },
      _meta: { securitySchemes },
    }, async (input) => {
      try {
        if (input.thread_id && input.thread_id !== config.threadId) {
          throw new BridgeError('UNBOUND_THREAD', 'Use the thread_id returned by bridge_status.');
        }
        const result = await handler(input);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        const issue = error instanceof BridgeError
          ? { error: error.code, message: error.message }
          : { error: 'QUEUE_ERROR', message: 'Retry with the same request_id and arguments if applicable.' };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(issue) }] };
      }
    });
  };
  add('bridge_status', 'Read the bound thread, heartbeat, readiness and latest job.', {}, true, () => queue.status());
  add('bridge_dispatch', 'Queue the first revision of a new task on the bound thread. Keep its request_id for retries.',
    { ...taskFields, instructions: text(6000), acceptance }, false, (input) => queue.submit('dispatch', input));
  add('bridge_receipt', 'Read revisions and native turn evidence for a task. Follow next_after_revision if present.',
    { task_id: id, after_revision: z.number().int().nonnegative().optional() }, true, (input) => queue.receipts(input));
  add('bridge_request_revision', 'Queue feedback on the same task after its previous revision reaches a terminal state.',
    { ...taskFields, feedback: text(6000), acceptance }, false,
    ({ feedback, ...input }) => queue.submit('revision', { ...input, instructions: feedback }));
  add('bridge_reconcile', 'Close an UNCERTAIN job as FAILED after confirming from native history and queue state ' +
    'that it cannot still execute. Include the evidence you inspected.',
  { job_id: threadId, evidence: text(1000) }, false, (input) => queue.reconcile(input));

  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request, { parsedBody });
    response.headers.set('cache-control', 'no-store');
    return response;
  } finally {
    await server.close();
  }
}
