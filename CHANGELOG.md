# Changelog

## [0.1.1]

- Sign-in refuses an ID token that has expired or has no valid `exp`, with 60
  seconds of tolerance for clock differences. Before, `exp` wasn't checked. A
  refresh that brings such a token keeps the previous ID token, so the user
  stays signed in. A stored ID token may still outlive its `exp`.
- An ID token that also names another app as its audience is refused, and so
  is a refreshed one for a different user.
- A sign-in with `maxAge` or `prompt: "login"` is refused, with the code
  `sign_in_too_old`, when the ID token's `auth_time` is older than asked for.
  Before, only Authalla checked it.
- `maxAge` is rounded down to whole seconds, and one that isn't 0 or more
  throws. Before, such a value was dropped, so the user wasn't asked to sign in
  again.
- When a refresh brings an ID token for another tenant, app or user, or one
  that can't be read, the session ends at once and `useAuth().sessionError`
  says why. Before, the user stayed signed in until a later refresh failed,
  with no reason given.

## [0.1.0]

First release.

- Sign-in and sign-out with the tokens sealed in an httpOnly cookie, refreshed
  by the proxy and by `getAccessToken()`.
- `auth()`, `requireSession()` and `getAccessToken()` on the server;
  `useAuth()`, `<SignedIn>` and `<SignedOut>` in the browser.
- The User API: the user's profile, email, sessions, connected apps and
  passkeys, from the server or the browser.
- `addPasskey()`, and `prompt: "login"` and `maxAge` for a fresh sign-in.
- `<AuthallaProvider session>` takes the promise from `clientSession()`, so
  the root layout doesn't block prerendering with Cache Components.
- `signInUrl()` and a server `signOut()` for Server Components and Server
  Actions.
- `useAuth({ suspense: true })`, so a component waits for the session
  instead of rendering a loading state first.
- `requireSession()` comes back to the current page by default.
- `user.picture`, the user's profile picture from a social login.
- `auth()` refreshes an expiring access token in Server Actions and Route
  Handlers, so a revoked session is signed out there too.
- The `/me` route forwards only plain paths, answers with `nosniff` and a
  CSP, and refuses request bodies over 64 KiB.
