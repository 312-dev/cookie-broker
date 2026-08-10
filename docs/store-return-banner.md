# Store return banner

A bar the extension injects at the top of a store page, so a purchase started
from Library Wishlist can be finished without going back to it.

Buying a track today is a round trip: click Buy, land on Qobuz in a new tab,
buy, find the wishlist tab again, click "I bought it". The last two steps are
the ones people forget, and a purchase nobody claims is a file that never
arrives. The banner collapses them into one button on the page you are already
looking at.

This lives here rather than in the app because the app cannot do it. A page
cannot inject anything into another origin, and Qobuz refuses framing outright
(`x-frame-options: deny` plus `content-security-policy: frame-ancestors
'self'`), so an in-app modal was never on the table. A content script is the
only thing that can put our interface on their page.

## Shape

```
Buy at Qobuz  ->  /api/buy/97?store=qobuz  ->  302 to qobuz.com/...#lw=97
                                                                   `- the marker

on qobuz.com:  content script sees #lw=97
               -> asks the background worker for track 97
               -> injects the bar
               -> "I bought it" -> background POSTs the claim
```

The marker is a fragment rather than a query parameter for two reasons: it is
never sent to the store's server, so nothing about the wishlist is disclosed to
Qobuz, and it survives the redirect without being something the store might
route on.

**Without the extension the marker is inert.** The store ignores an unknown
fragment, the tab opens as it does today, and the existing flow is unchanged.
The fallback needs no code; it is simply what happens when nothing is listening.

## Changes

### Extension (this repo)

| File | Change |
|---|---|
| `manifest.json` | add a `content_scripts` entry matching the supported stores |
| `content/banner.js` | new. Reads the marker, asks the worker for the track, injects the bar, sends the claim |
| `content/present.js` | new. Stamps `data-lw-extension="1"` on the app's own pages so the app can tell an extension is installed |
| `appapi.js` | new. The app client: base URL, timeouts, and one readable sentence per failure |
| `background.js` | new message handlers `lw-track`, `lw-claim` and `lw-return`, each answering `{ok:false, error}` rather than leaving the banner unanswered |
| `manifest.json` | a second `content_scripts` entry for `present.js` on the app's own origins |
| `options.html` / `options.js` | one field for the app's base URL, so the banner is not hardcoded to one deployment |
| `tests/banner.test.mjs` | new. Runs `banner.js` in a stubbed DOM, `node tests/banner.test.mjs` |

The app base URL belongs in options rather than in a broker profile. A profile
describes which sites an app wants a session for; this is the address the
banner talks to, which is a different question and is asked separately on the
options page.

### App (`312-dev/navidrome-wishlist`)

`buy()` appends `#lw=<track_id>` to the URL it redirects to. Nothing else about
the endpoint moves: it keeps answering with the link list when no store is
named, and the row template keeps naming one.

The buy anchors gain `data-buy`, and a delegated click handler navigates the
current tab instead of opening a new one when the extension's stamp is on the
page. That is what makes the return trip worth having: going back is then
ordinary history navigation, and the browser hands back the list it already
had, scroll position, typed filter and lazily-loaded rows included. Measured on
the running app, `pageshow` fires with `persisted` true and a typed filter value
is still in its input.

That only works because `libwish.js` already closes its EventSource on
`pagehide` and reopens it on `pageshow`. A page holding that stream open is not
eligible for the back/forward cache, so without it going back would be a cold
reload and this feature would restore nothing.

`target="_blank"` stays on every buy anchor. It is the whole behaviour with no
extension installed, and it is still what a modifier-click gets with one.

## Getting back

"Back to the wishlist" has two ways to work and picks between them, because
one of them is much better and is not always available.

When the buy was started in this tab, the app is one history entry back, and
`history.back()` returns the reader to the list the browser still holds: the
same scroll position, the same typed filter, the same lazily-loaded rows.
Focusing or reopening a tab is a fresh load and keeps none of that.

Neither side can decide that alone, so each states the fact it owns:

- the banner sends `document.referrer` and `canGoBack`, the latter being
  whether the `#lw=` marker is still in the hash, which is its only way to
  tell it is still on the page it landed on rather than three clicks deeper
  into the store,
- the worker compares the referrer's **origin** to the configured app, because
  the referrer arrives origin-only under the default referrer policy and a
  full-URL comparison would never match.

Both have to hold. Otherwise the worker focuses an open app tab or opens one,
which is what happens for a buy that was opened in a new tab in the first
place.

The marker test is a proxy and not a proof: a store could rewrite its own hash
without navigating and fool it in either direction. It is the only signal a
content script has, and being wrong costs one wasted history step.

## Three constraints that decide the design

**A content script's `fetch` carries the page's origin.** Calling the app from
inside `qobuz.com` is a cross-origin request that the store's CSP and our
absent CORS headers would both refuse. Every call therefore goes through the
background service worker, which holds the host permissions and is not bound by
the page's policy. This is not a workaround; it is the documented split.

**The store's CSP governs what the injected DOM may load.** No stylesheet from
our origin, no webfont, no image. The bar is styled by setting properties in
JavaScript, which the policy does not reach. It will not look like the app and
should not try to: a plain bar that renders everywhere beats a faithful one
that renders nowhere.

**The claim needs the store id, not just the track.** A claim naming no store
is refused wherever more than one is configured. The content script knows which
store it is on from its own URL, so it sends that rather than letting the
server guess.

## Security

The banner talks to an API with no authentication on it. That is survivable
only because the app is reachable on the tailnet and nowhere else, which is
also the reason the banner can call it at all. Two rules follow:

- **The app stays off the public internet.** If that ever changes, this feature
  is the first thing that has to grow an auth story, because it turns "anyone
  who can reach the port" into "any page you visit, if it guesses the address".
- **No token goes into the content script.** A content script runs on a page
  the store controls; anything it holds should be assumed readable. The claim
  call needs no credential today, and if it ever does, the credential stays in
  the background worker and the content script asks it to act.
- **`host_permissions` does not grow for the banner.** A `content_scripts`
  entry's `matches` is its own grant, so the bar runs on Bandcamp without
  Bandcamp appearing in `host_permissions`. Listing it there as well would also
  hand the background worker that site's cookie jar and the right to call its
  origin, neither of which the banner uses. Whether any profile also seeds
  Bandcamp is a separate question, and unaffected by this.

The banner reads nothing from the store page. It does not scrape a price, an
order id or a confirmation. It puts a button on the page and reports a track id
we already had.

## Verification

`tests/banner.test.mjs` covers the parts that need no browser: the marker
parses (alone and after another fragment key), no marker means no DOM and no
message at all, the claim carries the store id, a lookalike hostname sends
nothing, and a dead service worker leaves a sentence on the bar. It runs the
shipped file rather than restating it, which is what makes it worth running: it
was written against a fault that a syntax check cannot see, a `const` read
before its declaration, throwing on the one path where a marker is present.

The rest needs a real browser and a real shop. Each should be shown to fail
before it is shown to work, because every one of them can pass for the wrong
reason:

1. **The marker survives.** Click Buy, confirm the landing URL carries `#lw=`.
   Break it by removing the fragment and confirm no bar appears, so the bar is
   proven to be driven by the marker and not by being on Qobuz at all.
2. **The bar is absent without the marker.** Visit Qobuz directly. Nothing
   should be injected. This is the difference between a helper and an extension
   that decorates a shop you are browsing on your own time.
3. **The claim reaches the queue with its store.** Click "I bought it" and read
   the job row, not the toast: `provider_id` must be the store the banner was
   on. A claim that arrives without one is refused later, in a place that does
   not mention the banner.
4. **The wishlist updates without being touched.** Leave the app open in
   another tab. The row should move on its own, because the server publishes
   the change and the page is listening. If it does not, the event stream is
   the fault, not the banner.
5. **No extension, no change.** Disable the extension and buy something. The
   old flow must still work exactly as it did.

## Out of scope

- Bandcamp's checkout is a different shape and its pages are protected against
  scripted access; the match pattern goes in, but the bar is expected to be
  proven on Qobuz first.
- No attempt to detect that a purchase actually happened. The button is the
  user saying so, exactly as the row's own button is. The matcher is what
  decides whether the claim is real, and it already refuses what it cannot
  confirm.
