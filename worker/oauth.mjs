import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { matchesKey, readForm } from './http.mjs';
import { CHATGPT_ORIGIN, SCOPE, handleMcp } from './mcp.mjs';
import { Queue } from './queue.mjs';

const CLIENT_ID = CHATGPT_ORIGIN + '/oauth/client.json';
const form = '<!doctype html><html lang="en"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>Connect Codex Web Bridge</title><h1>Connect Codex Web Bridge</h1>' +
  '<p>Allow ChatGPT to read receipts and send tasks to this deployment’s bound Codex thread.</p>' +
  '<form method="post"><label>Owner key <input name="owner_key" type="password" ' +
  'autocomplete="off" maxlength="43" required></label> <button>Connect</button></form></html>';

const authorizeHeaders = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

export function oauthProvider(config) {
  const defaultHandler = {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (url.pathname !== '/authorize') return new Response('Not found', { status: 404 });
      if (!['GET', 'POST'].includes(request.method)) return new Response(null, { status: 405 });
      if (url.searchParams.get('client_id') !== CLIENT_ID) {
        return new Response('This deployment accepts the ChatGPT CIMD client.', { status: 400, headers: authorizeHeaders });
      }
      if (request.method === 'POST') {
        const origin = request.headers.get('origin');
        if (origin !== config.origin || !request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) {
          return new Response('Invalid form origin.', { status: 403, headers: authorizeHeaders });
        }
        const fields = await readForm(request);
        if (!matchesKey(fields.get('owner_key'), env.OWNER_KEY)) {
          return new Response('Owner key rejected. Go back and try again.', { status: 403, headers: authorizeHeaders });
        }
      }
      const auth = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      if (auth.codeChallengeMethod !== 'S256' || !auth.codeChallenge || !auth.state ||
          auth.scope.some((scope) => scope !== SCOPE)) {
        return new Response('Use authorization code with S256 PKCE and the bridge scope.', {
          status: 400, headers: authorizeHeaders,
        });
      }
      if (request.method === 'GET') {
        return new Response(form, { headers: { ...authorizeHeaders, 'content-type': 'text/html; charset=utf-8' } });
      }
      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: auth,
        userId: 'owner',
        scope: [SCOPE],
        metadata: { label: 'Codex Web Bridge owner' },
        props: { owner: true },
      });
      return new Response(null, { status: 302, headers: { ...authorizeHeaders, location: redirectTo } });
    },
  };

  return new OAuthProvider({
    apiRoute: '/mcp',
    apiHandler: {
      fetch(request, env, ctx) {
        if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404 });
        if (ctx.props?.owner !== true) return new Response(null, { status: 403 });
        return handleMcp(request, new Queue(env.DB, config), config);
      },
    },
    defaultHandler,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: {
      resource: config.origin + '/mcp',
      authorization_servers: [config.origin],
      resource_name: 'Codex Web Bridge',
      bearer_methods_supported: ['header'],
    },
  });
}
