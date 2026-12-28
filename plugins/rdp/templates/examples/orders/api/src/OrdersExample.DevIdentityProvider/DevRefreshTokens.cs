// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
using System.Security.Cryptography;
using Microsoft.IdentityModel.Tokens;

namespace OrdersExample.DevIdentityProvider;

/// <summary>
/// Opaque refresh tokens that rotate on every use. All tokens of one sign-in form a family:
/// reusing a rotated token, revoking any token, or ending the sign-in (end-session) ends the whole family.
/// </summary>
public sealed class DevRefreshTokens
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, IssuedToken> _tokens = [];
    private readonly HashSet<Guid> _revokedSignIns = [];

    public string Issue(DevSignIn signIn)
    {
        lock (_gate)
            return IssueLocked(signIn);
    }

    public RefreshRotation Rotate(string token)
    {
        lock (_gate)
        {
            if (!_tokens.TryGetValue(token, out var issued) || _revokedSignIns.Contains(issued.SignIn.Id))
                return new RefreshRotation(RefreshOutcome.Invalid, null, null);
            if (issued.Rotated)
            {
                _revokedSignIns.Add(issued.SignIn.Id);
                return new RefreshRotation(RefreshOutcome.Reused, null, null);
            }

            _tokens[token] = issued with { Rotated = true };
            return new RefreshRotation(RefreshOutcome.Rotated, IssueLocked(issued.SignIn), issued.SignIn);
        }
    }

    public void Revoke(string token)
    {
        lock (_gate)
        {
            if (_tokens.TryGetValue(token, out var issued))
                _revokedSignIns.Add(issued.SignIn.Id);
        }
    }

    public void RevokeSignIn(Guid signInId)
    {
        lock (_gate)
            _revokedSignIns.Add(signInId);
    }

    private string IssueLocked(DevSignIn signIn)
    {
        var token = Base64UrlEncoder.Encode(RandomNumberGenerator.GetBytes(32));
        _tokens[token] = new IssuedToken(signIn, Rotated: false);
        return token;
    }

    private sealed record IssuedToken(DevSignIn SignIn, bool Rotated);
}
