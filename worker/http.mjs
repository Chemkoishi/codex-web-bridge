import { timingSafeEqual } from 'node:crypto';
import { keyFormat } from '../shared/binding.mjs';
import { BridgeError } from './queue.mjs';

export function matchesKey(candidate, expected) {
  return keyFormat.test(candidate ?? '') && keyFormat.test(expected ?? '') &&
    timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
}

export function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
}

async function limitedText(request, limit) {
  if (!request.body) throw new BridgeError('BAD_BODY', 'A request body is required.', 400);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let length = 0;
  const reader = request.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new BridgeError('BODY_TOO_LARGE', 'Request exceeds the maximum size.', 413);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function readJson(request) {
  try {
    return JSON.parse(await limitedText(request, 64 * 1024));
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('BAD_JSON', 'Send a UTF-8 JSON request.', 400);
  }
}

export async function readForm(request) {
  try {
    return new URLSearchParams(await limitedText(request, 4096));
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('BAD_FORM', 'Send a UTF-8 form.', 400);
  }
}
