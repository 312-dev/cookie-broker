# Receiver

`cookie_broker.py` is a single stdlib-only drop-in. It owns a browser-seeded
cookie jar and keeps it alive without any further help from the browser.

## If you run Library Wishlist

Nothing to wire. That app vendors this file and serves the endpoints below as
soon as `COOKIE_BROKER_TOKEN` is set in its environment; without the token they
do not exist at all. Set the same token on the extension's options page and you
are done.

## Wiring it into your own Flask app

Copy `cookie_broker.py` next to your app and construct one `SessionKeeper` per
site you want to mirror:

```python
from cookie_broker import SessionKeeper, SiteConfig, make_blueprint, ntfy_notifier

qobuz = SessionKeeper(SiteConfig(
    name="qobuz",
    jar_path="var/qobuz_jar.json",
    probe_url="https://www.qobuz.com/profile/downloads/track",
    keepalive_seconds=6 * 3600,
    on_dead=ntfy_notifier(os.environ["NTFY_URL"]),
))
qobuz.start_keepalive()
app.register_blueprint(make_blueprint({"qobuz": qobuz}))
```

`make_blueprint` raises without `COOKIE_BROKER_TOKEN` in the environment rather
than defaulting to open, so an endpoint that accepts live credentials cannot be
brought up unauthenticated by forgetting something.

`SiteConfig` also takes `legacy_header_path`, which writes the jar out a second
time as a flat `name=value; ...` header file. That exists for migrating an
older script that already reads a cookie file: point this at the path it
already uses and it keeps working unchanged while you move it over.

## Reading through the keeper

A session is refreshed by being used. Route your own requests through the
keeper rather than fetching alongside it:

```python
final_url, body, _ = qobuz.open("https://www.qobuz.com/profile/downloads/track")
html = body.decode("utf-8", "replace")
```

`open()` holds a lock across load/request/save, which also fixes a latent
concurrency hazard: if Qobuz ever rolls its session, two overlapping requests
(a Claim landing during a keepalive tick) would both send the pre-rotation
value and the loser would kill the session.

## Endpoints

| Route | Method | Purpose |
|---|---|---|
| `/auth/ingest` | POST | accept `{cookie, site}` from the extension, then verify it |
| `/auth/ingest/<site>` | POST | same, site in the path |
| `/auth/status` | GET | **live probe**, all sites |
| `/auth/status/<site>` | GET | live probe, one site |

Both require `Authorization: Bearer $COOKIE_BROKER_TOKEN`, compared with
`hmac.compare_digest`.

`/auth/status` deliberately performs a real request every call rather than
echoing stored state. The Rocket Money equivalent reported what it had been
handed, which meant it cheerfully reported `live` for a session that was
already dead - a status check that cannot fail is not a status check.

## Design notes worth keeping

**Absorb, except when logged out.** `open()` writes back any `Set-Cookie` the
site returns, but skips that when the response landed on a signin URL. Verified
the hard way: a dead probe against Qobuz returns a fresh *anonymous* session,
and absorbing it overwrites the last known real jar with a worthless one.

**Liveness is judged by the final URL after redirects**, not by sniffing the
body for login markup. Markup changes; a 302 to `/signin` does not.

**Alerts fire on the transition only**, so a dead session pings once instead of
every keepalive tick until you fix it.

**A browser User-Agent is set on every request.** A default urllib UA gets 403'd
outright by some WAFs, which is indistinguishable from an expired session at the
call site.

## Test results (2026-08-02, against live Qobuz)

Run from a scratch dir with `cookie_broker.py` on the path:

| Check | Result |
|---|---|
| Cookie header parsing | passes |
| Bogus session -> `dead` via `/signin` redirect | passes (proves the check can fail) |
| Dead probe preserves last-known jar | passes (after the absorb fix) |
| Legacy flat header file written | passes |
| Jar file mode | `0600` |
| Empty ingest rejected | passes |

Untested until deployed: a genuinely live session, whether Qobuz rotates
`qobuz-session` on authenticated requests, and the real idle TTL. The keepalive
default of 6h is a guess sized well under the ~5 days the last session survived.
