// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
import { describe, expect, it } from 'vitest';
import { BrowserSession } from '#infrastructure/session/BrowserSession.ts';

// The session with a fake browser: it records where it was sent, from the location the test gives.
function sessionAt(location: string) {
  const visited: string[] = [];
  const session = new BrowserSession(
    (url) => visited.push(url),
    () => location
  );
  return { session, visited };
}

describe('BrowserSession', () => {
  it('sends the browser to sign in with the current path and query to come back to', () => {
    // Arrange
    const { session, visited } = sessionAt('/orders/42?tab=fills&from=a b');

    // Act
    session.expired();

    // Assert
    expect(visited).toEqual(['/auth/signin?returnUrl=%2Forders%2F42%3Ftab%3Dfills%26from%3Da%20b']);
  });

  it('sends the browser to plain sign-in from the home page', () => {
    // Arrange
    const { session, visited } = sessionAt('/');

    // Act
    session.expired();

    // Assert
    expect(visited).toEqual(['/auth/signin']);
  });
});
