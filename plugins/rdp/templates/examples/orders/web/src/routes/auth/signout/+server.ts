// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
// BFF entry: POST /auth/signout (a form post; the CSRF check in the hooks covers it).
import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ cookies, locals }) => {
  const next = await locals.auth.signOut(cookies, locals.trace.traceId);
  // External on purpose: the provider's end-session URL is built by the BFF from IdentityProvider:Authority
  // and PostLogoutRedirectUri, never from the request (or it is the BFF's own /signed-out).
  redirect(303, next, { external: true });
};
