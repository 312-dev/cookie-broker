// Library Wishlist app API client, called from the background service worker
// only. The content script that shows the "buy" banner runs inside the
// store's page, so its own fetch() would carry the store's origin: that is
// cross-origin against our app, and dies on the store's CSP plus the fact
// that /api/* sends no CORS headers back. Routing through here means the
// request goes out from the service worker instead, which is bound by
// host_permissions rather than the page's policy.

// Used whenever chrome.storage.local has no "config:app" yet, or the stored
// baseUrl is blank. One constant so there is one place to change it. Exported
// so the options page can quote the same value in its "leave blank" hint
// instead of hard-coding a second copy that could drift from this one.
//
// The default is your own machine, and deliberately not a real deployment.
// Anywhere else is somebody's server, and a fresh install that silently
// starts talking to one is a worse failure than a fresh install that cannot
// reach anything until you say where your app lives. Set the real address on
// the options page; if it is not localhost, it also needs adding to
// `host_permissions` and to the `content_scripts` entry for present.js.
export const DEFAULT_BASE_URL = "http://localhost:8080";

const REQUEST_TIMEOUT_MS = 10000;

// Reads the configured app address, trailing slash always stripped so
// callers can join a path with a plain template string. options.js also
// strips on save, but a stray value written by hand (or an older build)
// should not silently start double-slashing every request.
export async function getAppBaseUrl() {
  const stored = (await chrome.storage.local.get("config:app"))["config:app"] || {};
  const baseUrl = (stored.baseUrl || "").trim().replace(/\/+$/, "");
  return baseUrl || DEFAULT_BASE_URL;
}

// Wraps fetch with a timeout and turns every failure mode into one sentence
// a non-technical reader can act on. The banner has no other way to explain
// itself: it only ever sees whatever string ends up in Error.message.
async function request(path, options) {
  const baseUrl = await getAppBaseUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`${baseUrl}${path}`, { ...options, signal: controller.signal });
  } catch (e) {
    if (e && e.name === "AbortError") {
      throw new Error(`${baseUrl} did not respond within ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    // A stopped server, a wrong host, a tailnet that is down: fetch throws a
    // generic TypeError for all of them. Naming the app rather than echoing
    // the browser's own message keeps this readable in a page the store owns.
    throw new Error(`Could not reach the Library Wishlist app at ${baseUrl}.`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    if (res.status === 404) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || "That track was not found in Library Wishlist.");
    }
    throw new Error(`Library Wishlist returned an error (HTTP ${res.status}).`);
  }

  // A 200 with a body that is not valid JSON means the app and this client
  // have drifted out of sync (wrong app behind that address, a proxy
  // returning an HTML error page with a 200, etc). That is still "not
  // usable", not a crash, so it gets the same one-sentence treatment rather
  // than a raw SyntaxError reaching the banner.
  return res.json().catch(() => {
    throw new Error("Library Wishlist sent back something this extension could not read.");
  });
}

// GET /api/track/:id -> the track row, or throws with a message fit for the banner.
export async function getTrack(id) {
  return request(`/api/track/${id}`, {
    method: "GET",
    credentials: "omit", // /api/* has no auth; a banner in a store page must never hold one
  });
}

// GET /api/jobs/:id -> the job row: state, phase, error, error_code.
//
// A claim is deliberately not done inline by the app: it contacts the store,
// matches, downloads and verifies, which is far longer than a request should
// hold open. The app's own page learns the outcome over an event stream, but
// that is not available here (EventSource does not exist in a service worker,
// and a content script cannot open one against another origin), so the banner
// asks for this row instead until the job reaches a terminal state.
export async function getJob(id) {
  return request(`/api/jobs/${id}`, { method: "GET", credentials: "omit" });
}

// GET /api/purchases/:store -> { purchases: [...] }, what the account owns.
//
// Answers 409 with code "signed_out" when the app's copy of the store session
// has died, which request() surfaces as its own sentence rather than as an
// empty list: "you own nothing" and "we cannot see your account" look
// identical to a reader and are not the same thing at all.
// The app caps this at 200 and stops there without saying so, which is the
// kind of silent truncation that reads as "you did not buy that". Ask for the
// ceiling and let the caller notice when it came back exactly full.
export const PURCHASE_LIMIT = 200;

// The app leaves out a purchase already filed against a track, and says how
// many in `hidden`. Passed through rather than dropped: a list that quietly
// shrinks reads as the shop having lost a purchase. The wire field is a bare
// count because the app carries the reason for it in its own panel; the
// banner's reader is mid-purchase on a store page and needs the number, not
// the bookkeeping.
export async function getPurchases(storeId) {
  const body = await request(
    `/api/purchases/${encodeURIComponent(storeId)}?limit=${PURCHASE_LIMIT}`,
    { method: "GET", credentials: "omit" },
  );
  return { purchases: body.purchases || [], hiddenOwned: body.hidden || 0 };
}

// POST /api/claim/:id/pick -> { job_id }. Files one named purchase against the
// track, skipping the matcher. The identity sent is the one the reader was
// shown, so the app records what they actually chose from.
export async function postPick(id, { store, itemKey, title, artist }) {
  const body = await request(`/api/claim/${id}/pick`, {
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ store, item_key: itemKey, title, artist }),
  });
  return body.job_id;
}

// POST /api/claim/:id -> { job_id }. `store` is the store id the banner is claiming for
// (e.g. "qobuz"), not the app's own identity.
export async function postClaim(id, store) {
  const body = await request(`/api/claim/${id}`, {
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ store }),
  });
  return body.job_id;
}
