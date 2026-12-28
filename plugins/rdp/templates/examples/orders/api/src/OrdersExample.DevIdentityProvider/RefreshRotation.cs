// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
namespace OrdersExample.DevIdentityProvider;

// NewToken and SignIn: set only when Rotated.
public sealed record RefreshRotation(RefreshOutcome Outcome, string? NewToken, DevSignIn? SignIn);
