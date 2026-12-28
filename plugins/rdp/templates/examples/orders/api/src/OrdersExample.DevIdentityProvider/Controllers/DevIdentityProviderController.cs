// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Options;
using OrdersExample.Infrastructure.Ids;

namespace OrdersExample.DevIdentityProvider.Controllers;

/// <summary>
/// A fake OAuth 2.0 identity provider for Development: authorization code + PKCE (S256), rotating refresh
/// tokens, an id_token when the scope has <c>openid</c>, revoke, end-session. It answers on kr-identity's paths
/// and parameters (<c>authorize</c>, <c>oauth/token</c>, <c>oauth/revoke</c>, <c>oauth/end-session</c> under the
/// issuer), so a BFF written for kr-identity works against it unchanged.
/// It approves every sign-in as the dev user. Errors use the OAuth shape
/// (<c>{ "error": "invalid_grant" }</c>, RFC 6749 §5.2) because it stands in for a real provider.
/// </summary>
[ApiController]
[Route("dev-idp")]
public sealed class DevIdentityProviderController(
    DevAuthorizationCodes codes,
    DevRefreshTokens refreshTokens,
    DevAccessTokenIssuer accessTokens,
    DevIdTokens idTokens,
    IIdGenerator ids,
    IOptions<DevIdentityProviderOptions> options) : ControllerBase
{
    private const string InvalidRequest = "invalid_request";

    // client_id and client_secret are accepted as kr-identity takes them, and ignored: the fake trusts any
    // client. The scope goes with the code: an id_token only for "openid".
    [HttpGet("authorize")]
    public IActionResult Authorize(
        [FromQuery(Name = "redirect_uri")] string? redirectUri,
        [FromQuery(Name = "state")] string? state,
        [FromQuery(Name = "code_challenge")] string? codeChallenge,
        [FromQuery(Name = "code_challenge_method")] string? codeChallengeMethod,
        [FromQuery(Name = "client_id")] string? clientId = null,
        [FromQuery(Name = "scope")] string? scope = null)
    {
        // Never redirect to an address that isn't registered: that would hand the code to anyone.
        if (redirectUri is null || !options.Value.RedirectUris.Contains(redirectUri, StringComparer.Ordinal))
            return OAuthError(InvalidRequest);
        if (string.IsNullOrEmpty(codeChallenge) || codeChallengeMethod != "S256")
            return Redirect(WithQuery(redirectUri, ("error", InvalidRequest), ("state", state)));

        var code = codes.Issue(redirectUri, codeChallenge, scope ?? string.Empty);
        return Redirect(WithQuery(redirectUri, ("code", code), ("state", state)));
    }

    [HttpPost("oauth/token")]
    [Consumes("application/x-www-form-urlencoded")]
    public IActionResult Token(
        [FromForm(Name = "grant_type")] string? grantType,
        [FromForm(Name = "code")] string? code,
        [FromForm(Name = "redirect_uri")] string? redirectUri,
        [FromForm(Name = "code_verifier")] string? codeVerifier,
        [FromForm(Name = "refresh_token")] string? refreshToken,
        [FromForm(Name = "client_id")] string? clientId = null,
        [FromForm(Name = "client_secret")] string? clientSecret = null,
        [FromForm(Name = "scope")] string? scope = null)
    {
        Response.Headers.CacheControl = "no-store";
        return grantType switch
        {
            "authorization_code" => RedeemCode(code, redirectUri, codeVerifier),
            "refresh_token" => Refresh(refreshToken),
            _ => OAuthError("unsupported_grant_type"),
        };
    }

    [HttpPost("oauth/revoke")]
    [Consumes("application/x-www-form-urlencoded")]
    public IActionResult Revoke(
        [FromForm(Name = "token")] string? token,
        [FromForm(Name = "client_id")] string? clientId = null,
        [FromForm(Name = "client_secret")] string? clientSecret = null,
        [FromForm(Name = "scope")] string? scope = null)
    {
        if (string.IsNullOrEmpty(token))
            return OAuthError(InvalidRequest);

        // RFC 7009: 200 even for an unknown token, so the answer tells nothing about which tokens exist.
        refreshTokens.Revoke(token);
        return Ok();
    }

    // OIDC RP-Initiated Logout 1.0, minimal: only the registered client and post-logout URI, and a hint this
    // provider issued for that client. kr-identity shows a "Sign out?" page without a valid hint; the fake
    // has no pages, so it refuses instead. It approves every sign-in with no login cookie, so ending the
    // sign-in means revoking its refresh tokens (the hint's "sid" names their family).
    [HttpGet("oauth/end-session")]
    public async Task<IActionResult> EndSession(
        [FromQuery(Name = "client_id")] string? clientId,
        [FromQuery(Name = "id_token_hint")] string? idTokenHint,
        [FromQuery(Name = "post_logout_redirect_uri")] string? postLogoutRedirectUri)
    {
        var registered = options.Value;
        if (string.IsNullOrEmpty(clientId) || clientId != registered.ClientId)
            return OAuthError(InvalidRequest);
        // Never redirect to an address that isn't registered.
        if (string.IsNullOrEmpty(postLogoutRedirectUri) || postLogoutRedirectUri != registered.PostLogoutRedirectUri)
            return OAuthError(InvalidRequest);

        var signInId = string.IsNullOrEmpty(idTokenHint) ? null : await idTokens.SignInOfAsync(idTokenHint);
        if (signInId is null)
            return OAuthError(InvalidRequest);
        refreshTokens.RevokeSignIn(signInId.Value);
        return Redirect(registered.PostLogoutRedirectUri);
    }

    private IActionResult RedeemCode(string? code, string? redirectUri, string? codeVerifier)
    {
        if (string.IsNullOrEmpty(code) || string.IsNullOrEmpty(redirectUri) || string.IsNullOrEmpty(codeVerifier))
            return OAuthError(InvalidRequest);
        if (!codes.TryRedeem(code, redirectUri, codeVerifier, out var scope))
            return OAuthError("invalid_grant");

        // A new sign-in starts a new refresh token family.
        var signIn = new DevSignIn(ids.NewId(), scope);
        return Ok(Tokens(signIn, refreshTokens.Issue(signIn)));
    }

    private IActionResult Refresh(string? refreshToken)
    {
        if (string.IsNullOrEmpty(refreshToken))
            return OAuthError(InvalidRequest);

        var rotation = refreshTokens.Rotate(refreshToken);
        if (rotation is not { Outcome: RefreshOutcome.Rotated, NewToken: { } newToken, SignIn: { } signIn })
            return OAuthError("invalid_grant");
        return Ok(Tokens(signIn, newToken));
    }

    private DevTokenResponse Tokens(DevSignIn signIn, string refreshToken)
        => new(accessTokens.Issue(), refreshToken, (int)DevAccessTokenIssuer.Lifetime.TotalSeconds, "Bearer",
            signIn.HasOpenId ? idTokens.Issue(signIn.Id) : null);

    private BadRequestObjectResult OAuthError(string error) => BadRequest(new DevOAuthError(error));

    private static string WithQuery(string uri, params (string Name, string? Value)[] parameters)
        => QueryHelpers.AddQueryString(
            uri, parameters.Where(p => p.Value is not null).Select(p => KeyValuePair.Create(p.Name, p.Value)));
}
