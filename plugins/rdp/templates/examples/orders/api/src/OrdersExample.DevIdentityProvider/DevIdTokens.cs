// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace OrdersExample.DevIdentityProvider;

/// <summary>
/// The id_tokens (JWT, RS256) of the dev user, for the client <c>ClientId</c>: issued with each token answer of
/// an OpenID sign-in, and read back as the end-session's <c>id_token_hint</c>.
/// </summary>
public sealed class DevIdTokens(
    DevSigningKey signingKey, IOptions<DevIdentityProviderOptions> options, TimeProvider time)
{
    private const string SidClaim = "sid";

    public string Issue(Guid signInId)
    {
        var now = time.GetUtcNow().UtcDateTime;
        var descriptor = new SecurityTokenDescriptor
        {
            Issuer = options.Value.Issuer,
            Audience = options.Value.ClientId,
            Claims = new Dictionary<string, object>
            {
                [JwtRegisteredClaimNames.Sub] = DevAccessTokenIssuer.DevUserId,
                [SidClaim] = signInId.ToString(),
            },
            IssuedAt = now,
            NotBefore = now,
            Expires = now.Add(DevAccessTokenIssuer.Lifetime),
            SigningCredentials = new SigningCredentials(signingKey.SecurityKey, SecurityAlgorithms.RsaSha256),
        };
        return new JsonWebTokenHandler().CreateToken(descriptor);
    }

    // The sign-in an id_token names, or null when this provider didn't issue it for ClientId. Its lifetime
    // is not checked: the BFF keeps the latest id_token for the whole session, long after it expired, and
    // OIDC RP-Initiated Logout 1.0 lets the provider take an expired hint.
    public async Task<Guid?> SignInOfAsync(string idToken)
    {
        var validation = await new JsonWebTokenHandler().ValidateTokenAsync(idToken, new TokenValidationParameters
        {
            ValidIssuer = options.Value.Issuer,
            ValidAudience = options.Value.ClientId,
            IssuerSigningKey = signingKey.SecurityKey,
            ValidateLifetime = false,
        });
        if (!validation.IsValid || validation.SecurityToken is not JsonWebToken token)
            return null;
        return token.TryGetPayloadValue<string>(SidClaim, out var sid) && Guid.TryParse(sid, out var id) ? id : null;
    }
}
