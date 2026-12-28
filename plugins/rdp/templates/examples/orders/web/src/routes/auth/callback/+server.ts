// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
// BFF entry: GET /auth/callback, where the identity provider sends the browser back with the one-time code.
import { redirect } from '@sveltejs/kit';
import { clientIpOf } from '#bff/clientIp.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ cookies, getClientAddress, locals, url }) => {
  const outcome = await locals.auth.completeSignIn(
    cookies,
    { code: url.searchParams.get('code'), state: url.searchParams.get('state') },
    clientIpOf(getClientAddress),
    locals.trace.traceId
  );
  redirect(303, outcome.kind === 'signed-in' ? outcome.returnPath : '/signed-out');
};
