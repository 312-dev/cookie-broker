# Cookie Broker protocol, version 1

This describes what an application has to do to receive a browser session from
the Cookie Broker extension. It is the whole contract. Implement it and the
extension can mirror sessions to your app without either side knowing anything
about the other in advance.

The extension is deliberately not extensible by code. There are no plugins and
nothing you write runs inside it. What you publish is a document describing
what your app is and which sites it needs a session for, and the extension
reads that document as data. This is the main way it differs from the model it
otherwise resembles: a userscript manager runs what you install, and running
installed code inside something that can read `HttpOnly` cookies for a list of
sites would put every account on that list at the mercy of whoever wrote the
script.

## The two roles

**The extension seeds.** It reads the cookie jar for a site, once, when the jar
changes and on a timer, and posts it to your app. It never refreshes a session,
never retries logic of its own, and holds nothing but the jar it just read.

**Your app keeps.** Once you have the jar, staying signed in is yours: follow
the rotation the site performs on your own requests, probe on a timer so an
idle session does not age out, and say so when it finally dies. `receiver/`
in this repo is a working implementation of that side if you want one.

The split is what makes the extension unimportant. It can be closed for a week
without anything being lost.

## The profile

A profile is one receiver plus the sites it wants. Publish it as JSON at:

```
GET https://your-app.example/.well-known/cookie-broker.json
```

Someone connects your app by typing its address. The extension fetches this,
shows them what it asks for, and asks Chrome for the matching permissions.

```json
{
  "protocol": 1,
  "id": "library-wishlist",
  "name": "Library Wishlist",
  "homepage": "https://github.com/312-dev/navidrome-wishlist",
  "receiver": {
    "ingest": "/auth/ingest/{site}",
    "status": "/auth/status/{site}",
    "auth": "bearer"
  },
  "sites": [
    {
      "id": "qobuz",
      "label": "Qobuz",
      "cookieUrl": "https://www.qobuz.com/",
      "cookieDomain": "qobuz.com",
      "requiredCookie": "qobuz-session",
      "signInUrl": "https://www.qobuz.com/signin"
    }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `protocol` | yes | `1`. A document with any other value is refused by number rather than guessed at. |
| `id` | yes | Lower-case letters, digits and dashes. Identifies the installed profile. |
| `name` | yes | What a person sees. |
| `homepage` | no | `https` only. Shown so someone can find out what they are installing. |
| `receiver.ingest` | no | Path the jar is posted to. Defaults to `/auth/ingest/{site}`. |
| `receiver.status` | no | Path liveness is read from. Omit if you do not offer one. |
| `receiver.auth` | no | `bearer` (default), `cf-access`, or `none`. |
| `receiver.base` | no | Absolute address. Omit it. See below. |
| `sites[].id` | yes | Lower-case letters, digits and dashes. Substituted for `{site}`. |
| `sites[].label` | yes | What a person sees. |
| `sites[].cookieUrl` | yes | The URL whose jar is read. |
| `sites[].cookieDomain` | yes | The domain the session cookie belongs to. `cookieUrl` must be part of it. |
| `sites[].requiredCookie` | yes | Absent from the jar means signed out, and nothing is pushed. |
| `sites[].signInUrl` | no | `https`, and must be part of `cookieDomain`. Offered when a session has died. |

**Leave `receiver.base` out.** When the profile is fetched, the address it came
from is the address it describes, so writing it into the document only makes it
wrong for everyone who deploys your app somewhere else. Set it only when you
expect the profile to be pasted rather than fetched.

### What the extension refuses

An app author's profile can be rejected, and these are the reasons. They are
enforced in code, not documentation, and each one exists because of what the
alternative would allow.

- **`cookieUrl` must be part of `cookieDomain`.** Otherwise a profile could
  present itself as one site in the install preview while requesting a grant
  for, and collecting cookies from, another.
- **`signInUrl` must be `https` and part of `cookieDomain`.** It is opened in a
  real tab at the moment someone expects to type a password.
- **`ingest` and `status` are paths, not addresses.** A profile cannot send the
  jar anywhere except the origin it was consented to.
- **No plain `http` to a public address.** Allowed to loopback, to the RFC 1918
  ranges, to `100.64/10` where a tailnet lives, and to `.local`. What travels
  over that connection is a live session cookie, which is the whole account.
- **No credentials in any address.** The origin shown to a reader has to be the
  origin the request goes to.
- **Unknown fields are dropped**, not stored. The stored profile is rebuilt
  field by field from the schema.

## Ingest

```
POST {receiver.ingest with {site} substituted}
Authorization: Bearer <token>
Content-Type: application/json
```

```json
{
  "protocol": 1,
  "site": "qobuz",
  "source": "rotation",
  "capturedAt": "2026-08-10T18:22:31.004Z",
  "cookie": "qobuz-session=...; other=...",
  "cookies": [
    {
      "name": "qobuz-session",
      "value": "...",
      "domain": ".qobuz.com",
      "path": "/",
      "secure": true,
      "httpOnly": true,
      "sameSite": "lax",
      "expirationDate": 1793830000
    }
  ]
}
```

`cookies` is the full jar with the attributes a real cookie store needs.
`cookie` is the same jar flattened into what a `Cookie:` header would carry,
which is what most existing code actually wants, and it is what the receiver in
this repo reads. Send both; read whichever suits you.

`source` says what prompted the push (`rotation`, `heartbeat`, `manual`,
`startup`, `installed`). It is for your logs. Nothing should behave differently
because of it.

Answer `200` with a body saying what you found. Anything else is shown to the
reader as the reason the push failed, so a body of `{"error": "..."}` is worth
sending:

```json
{ "ok": true, "site": "qobuz", "session": "live" }
```

`session` is `live`, `dead` or `unknown`. Say `live` only if you checked. An
app that reports the state it was handed rather than the state it observed
will cheerfully report a dead session as fine, which is worse than not
answering, because it removes the signal that would have prompted a sign-in.

## Status

```
GET {receiver.status with {site} substituted}
Authorization: Bearer <token>
```

```json
{ "site": "qobuz", "session": "live", "checkedAt": "2026-08-10T18:25:00Z" }
```

Perform a real request. This endpoint exists to answer "is the session you are
holding still good", and stored state cannot answer that.

## Authentication

`bearer` sends `Authorization: Bearer <token>`, where the token is entered by
the person installing the profile and never appears in the profile itself.
Compare it with a constant-time comparison. `cf-access` sends the Cloudflare
Access service-token pair instead. `none` sends nothing, and is only reasonable
when the endpoint is not reachable from anywhere untrusted.

Endpoints that accept a session cookie should not exist at all until a token is
configured. Refusing to start is a better failure than starting open.

## Errors

Answer with JSON and a meaningful status. `401` for a bad token, `400` for a
jar you cannot use, `404` if the site id means nothing to you. The `error`
field is shown to a person, so write it as a sentence rather than a code.

## Versioning

`protocol` is `1`. It changes only for something a version 1 reader could not
survive. Adding an optional field is not that: unknown fields are dropped, so
an older extension reading a newer profile keeps working with the parts it
understands, and a newer extension reading an older profile gets the defaults.

## Not covered by version 1

The store return banner, which puts a bar on a shop's page after a purchase, is
a separate feature of this extension rather than part of this protocol. It is
specific to one app today and is configured on the options page.
