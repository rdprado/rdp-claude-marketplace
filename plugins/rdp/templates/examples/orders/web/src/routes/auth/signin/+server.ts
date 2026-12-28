// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
// BFF entry: GET /auth/signin?returnUrl=/some/path sends the browser to the identity provider; after
// signing in it comes back to that path (the auth module keeps only a safe one).
import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ cookies, locals, url }) => {
  // External on purpose: the URL is built by the BFF from IdentityProvider:Authority, never from the request.
  redirect(302, locals.auth.startSignIn(cookies, url.searchParams.get('returnUrl')), { external: true });
};
