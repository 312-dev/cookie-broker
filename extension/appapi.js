// HTTP to a connected app, called from the background service worker only.
//
// The content script that shows the banner runs inside the shop's page, so its
// own fetch() would carry the shop's origin: that is cross-origin against the
// app, and dies on the shop's CSP plus the fact that the app sends no CORS
// headers back. Routing through here means the request goes out from the
// service worker instead, bound by granted host permissions rather than by the
// page's policy.
//
// This file knows no paths. It used to hold /api/track and friends as
// constants, which meant the extension had one app's URL scheme compiled into
// it and no second app could ever be connected. Those now come from the
// profile, and the worker composes the address with apiUrl(). What is left
// here is the part that is the same for everybody: a timeout, and turning
// every failure mode into one sentence a reader can act on.

const REQUEST_TIMEOUT_MS = 10000;

// The app caps a purchase listing and stops there without saying so, which is
// the kind of silent truncation that reads as "you did not buy that". Ask for
// the ceiling and let the caller notice when it comes back exactly full.
export const PURCHASE_LIMIT = 200;

// `label` is the app's own name, used in messages. The banner has no other way
// to explain itself: it only ever sees whatever string ends up in
// Error.message, in a page the shop controls.
async function request(url, { label = "the app", ...options } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(url, {
      ...options,
      // /api/* has no authentication, and a banner in a shop's page must never
      // cause one to be sent.
      credentials: "omit",
      signal: controller.signal,
    });
  } catch (e) {
    if (e && e.name === "AbortError") {
      throw new Error(`${label} did not respond within ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    // A stopped server, a withdrawn permission, a tailnet that is down: fetch
    // throws a generic TypeError for all of them. Naming the app rather than
    // echoing the browser's message keeps this readable in a shop's page.
    throw new Error(`Could not reach ${label}.`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    if (res.status === 404) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `That item was not found in ${label}.`);
    }
    if (res.status === 409) {
      // The app is telling the reader something specific and useful, most
      // often that its copy of the shop session has died. Passing its own
      // sentence through beats replacing it with a status code: "you own
      // nothing" and "we cannot see your account" look identical otherwise.
      const body = await res.json().catch(() => ({}));
      if (body.error) throw new Error(body.error);
    }
    throw new Error(`${label} returned an error (HTTP ${res.status}).`);
  }

  // A 200 whose body is not JSON means the app and this client have drifted
  // apart: the wrong app behind that address, or a proxy returning an HTML
  // error page with a 200. Still "not usable", not a crash.
  return res.json().catch(() => {
    throw new Error(`${label} sent back something this extension could not read.`);
  });
}

export async function getJson(url, label) {
  return request(url, { method: "GET", label });
}

export async function postJson(url, body, label) {
  return request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    label,
  });
}

// Reads a purchase listing.
//
// A named function rather than two lines at the call site, because the field
// names here are a contract with a separate repository and nothing else in
// either one fails when they drift. That happened: the app renamed this count
// and both test suites stayed green, because the extension's other tests stub
// at the message layer and never read a field off the wire.
//
// `hidden` is how many the app left out of the list because they are already
// filed against an item. Carried through rather than dropped: a list that
// quietly shrinks reads as the shop having lost a purchase.
export function readPurchases(body) {
  return {
    purchases: (body && body.purchases) || [],
    hiddenOwned: (body && body.hidden) || 0,
  };
}
