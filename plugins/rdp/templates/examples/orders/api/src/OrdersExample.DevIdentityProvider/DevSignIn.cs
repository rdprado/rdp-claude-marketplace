// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
namespace OrdersExample.DevIdentityProvider;

// One sign-in: its id is the id_token's "sid" and names its refresh token family; its scope is the one
// asked at /authorize.
public sealed record DevSignIn(Guid Id, string Scope)
{
    // An id_token only for an OpenID Connect sign-in, as kr-identity does.
    public bool HasOpenId => Scope.Split(' ').Contains("openid", StringComparer.Ordinal);
}
