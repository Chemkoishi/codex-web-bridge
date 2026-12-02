import { z } from 'zod';

export const threadId = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/);
export const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/);
export const modelList = z.array(modelId).min(1).max(20);
export const keyFormat = /^[A-Za-z0-9_-]{43}$/;
export const bindingFields = { thread_id: threadId, device_id: id };

export const httpsOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}, 'Use a lowercase HTTPS origin with no path or trailing slash.');
