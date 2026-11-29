// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
// Layer: Infrastructure — adapter of the Session port: an expired session sends the browser to the BFF's
// sign-in route (a full page load, so the BFF can redirect to the identity provider), with the page it was
// on as `returnUrl`, so the user comes back there (the BFF keeps only a safe path).
import type { Session } from '../../application/ports/Session.ts';

const SIGN_IN = '/auth/signin';

export class BrowserSession implements Session {
  // `currentLocation`: the page's path + query, e.g. `/orders?tab=open`.
  constructor(
    private readonly navigate: (url: string) => void,
    private readonly currentLocation: () => string
  ) {}

  expired(): void {
    const location = this.currentLocation();
    this.navigate(location === '/' ? SIGN_IN : `${SIGN_IN}?returnUrl=${encodeURIComponent(location)}`);
  }
}
