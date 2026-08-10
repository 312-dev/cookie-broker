// Cookie Broker - service worker.
//
// Role: SEEDER ONLY. It pushes the current cookie jar whenever the browser has
// something new, and otherwise stays out of the way. Keeping a session alive is
// the receiving app's job (see docs/PROTOCOL.md) - this side makes no attempt
// to refresh, renew, or schedule anything on the site's behalf.
//
// Push triggers:
//   1. chrome.cookies.onChanged for a watched cookie (debounced)
//   2. a periodic heartbeat alarm, which doubles as catch-up if the service
//      worker was torn down mid-debounce
//   3. manual, from the popup
//
// What it works on is a BINDING: one site, and the profile that asked for it.
// Nothing here takes a bare site, because the app to push to is a property of
// the profile, and following a site id back to a receiver on its own is how a
// jar ends up posted to the wrong server. Two installed profiles can want the
// same site, and they are two separate bindings with separate tokens.

import { allBindings, getToken, listProfiles, getProfile } from "./registry.js";
import { endpointsFor, apiUrl, contentScriptsFor, PROTOCOL_VERSION } from "./profile.js";
import { getJson, postJson, readPurchases, PURCHASE_LIMIT } from "./appapi.js";

const HEARTBEAT_MIN = 15; // comfortably above any alarm-granularity clamp
const DEBOUNCE_MS = 3000; // coalesce rotation bursts
const ALARM_HEARTBEAT = "cb-heartbeat";

// Visible in the service worker console: chrome://extensions -> this extension
// -> "service worker". Without this, a failed push is silent apart from a badge.
const log = (...args) => console.log("[cookie-broker]", ...args);

// Unique across profiles. Used for status rows, debounce timers and the
// in-flight set, all of which would collide if two profiles named the same
// site and only the site id were used.
const keyOf = (binding) => `${binding.profile.id}/${binding.site.id}`;

// ---------------------------------------------------------------------------
// status (chrome.storage.local)
// ---------------------------------------------------------------------------

async function setStatus(binding, patch) {
  const key = `status:${binding.profile.id}:${binding.site.id}`;
  const prev = (await chrome.storage.local.get(key))[key] || {};
  await chrome.storage.local.set({
    [key]: {
      ...prev,
      ...patch,
      profileId: binding.profile.id,
      profileName: binding.profile.name,
      siteId: binding.site.id,
      label: binding.site.label,
      at: new Date().toISOString(),
    },
  });
  await refreshBadge();
}

async function getStatus(binding) {
  const key = `status:${binding.profile.id}:${binding.site.id}`;
  return (await chrome.storage.local.get(key))[key] || {};
}

// The badge marks trouble and says nothing otherwise.
//
// Working is the state this spends nearly all of its life in, so a badge for
// it is a permanent decoration in a toolbar the reader is not looking at, and
// a mark that is always present is a mark nobody reads. Everything below
// therefore either needs attention or is blank: healthy, idle and
// nothing-installed all show no badge, and the popup is where the difference
// between them is spelled out.
async function refreshBadge() {
  const bindings = await allBindings();
  const states = bindings.length ? await Promise.all(bindings.map(getStatus)) : [];

  let text = "";
  let color = "";
  if (states.some((s) => s.code === "error")) {
    text = "err";
    color = "#cf222e";
  } else if (states.some((s) => s.code === "unconfigured")) {
    text = "cfg";
    color = "#cf222e";
  } else if (states.some((s) => s.code === "logged-out")) {
    text = "out";
    color = "#8a8a8a";
  }

  await chrome.action.setBadgeText({ text });
  if (text) await chrome.action.setBadgeBackgroundColor({ color });
}

// ---------------------------------------------------------------------------
// reading the jar
// ---------------------------------------------------------------------------

// Returns the jar for a site, or null when the required cookie is missing
// (logged out).
//
// The FULL jar matters, not just the session cookie. Load balancers commonly
// pin a session to one backend with a stickiness cookie; pushing the session id
// alone lets the receiver's requests scatter across backends and die early.
async function readJar(site) {
  let cookies = await chrome.cookies.getAll({ url: site.cookieUrl });
  let required = cookies.find((c) => c.name === site.requiredCookie);

  if (!required) {
    // Fall back to the whole registrable-domain space, in case the session
    // cookie is scoped to a host the cookieUrl does not cover.
    const all = await chrome.cookies.getAll({ domain: site.cookieDomain });
    required = all.find((c) => c.name === site.requiredCookie);
    if (required) cookies = all;
  }
  if (!required || !required.value) return null;

  // Deduplicate by name, preferring the most specific path.
  const byName = new Map();
  for (const c of cookies) {
    if (!c.value) continue;
    const prev = byName.get(c.name);
    if (!prev || (c.path || "/").length > (prev.path || "/").length) byName.set(c.name, c);
  }
  const jar = [...byName.values()];
  return {
    header: jar.map((c) => `${c.name}=${c.value}`).join("; "),
    cookies: jar.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      expirationDate: c.expirationDate,
    })),
  };
}

// ---------------------------------------------------------------------------
// pushing
// ---------------------------------------------------------------------------

// The token belongs to the profile, not the site: it authenticates this
// extension to one receiver, and that receiver is the same one for every site
// the profile names.
function authHeaders(profile, token) {
  if (profile.receiver.auth === "none") return {};
  if (!token) return null;
  if (profile.receiver.auth === "cf-access") {
    // A Cloudflare Access service token is a pair. It is stored as one string
    // with the halves separated by a colon, because a second box for the
    // second half of one credential is a thing people fill in wrong.
    const [clientId, ...rest] = token.split(":");
    const clientSecret = rest.join(":");
    if (!clientId || !clientSecret) return null;
    return { "CF-Access-Client-Id": clientId, "CF-Access-Client-Secret": clientSecret };
  }
  return { Authorization: `Bearer ${token}` };
}

// Sign-in tabs this extension opened, by binding key, so that one can be
// closed again when the session it was opened for comes back to life. Only
// tabs opened here are ever tracked, and so only those are ever closed:
// shutting a tab someone opened themselves is not a tidy-up, it is losing
// their work.
const signInTabs = new Map();

async function openSignIn(binding) {
  const { site } = binding;
  if (!site.signInUrl) throw new Error(`No sign-in page is configured for ${site.label}.`);
  const key = keyOf(binding);
  const existing = signInTabs.get(key);
  if (existing !== undefined) {
    // Already sent them once and it is still open. Raise it rather than
    // stacking a second copy of the same form.
    try {
      await chrome.tabs.update(existing, { active: true });
      return existing;
    } catch (e) {
      signInTabs.delete(key);
    }
  }
  const tab = await chrome.tabs.create({ url: site.signInUrl });
  signInTabs.set(key, tab.id);
  log(`openSignIn(${key}) opened tab ${tab.id}`);
  return tab.id;
}

// Closes the sign-in tab for a binding once its session is confirmed live, so
// a successful sign-in tidies up after itself.
async function closeSignInTab(key) {
  const tabId = signInTabs.get(key);
  if (tabId === undefined) return;
  signInTabs.delete(key);
  try {
    await chrome.tabs.remove(tabId);
    log(`closeSignInTab(${key}) closed tab ${tabId}`);
  } catch (e) {
    // Already gone, which is the common case: most people close the tab
    // themselves the moment the site lets them back in.
    log(`closeSignInTab(${key}) tab ${tabId} was already gone`);
  }
}

// Forget a tab the reader closed, so a later sign-in opens a fresh one rather
// than trying to raise a tab that no longer exists.
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [key, id] of signInTabs) {
    if (id === tabId) signInTabs.delete(key);
  }
});

const inFlight = new Set();

async function push(binding, reason) {
  const key = keyOf(binding);
  const { profile, site } = binding;
  if (inFlight.has(key)) return;
  inFlight.add(key);
  try {
    log(`push(${key}) reason=${reason}`);

    const token = await getToken(profile.id);
    const auth = authHeaders(profile, token);
    if (!auth) {
      log(`push(${key}) aborted: no token configured`);
      await setStatus(binding, {
        code: "unconfigured",
        reason,
        message: `No token set for ${profile.name}. Open the extension options.`,
      });
      return;
    }

    const jar = await readJar(site);
    if (!jar) {
      log(`push(${key}) aborted: ${site.requiredCookie} not present in this browser`);
      await setStatus(binding, {
        code: "logged-out",
        reason,
        message: `Not logged into ${site.label} in this browser.`,
      });
      return;
    }
    log(`push(${key}) read ${jar.cookies.length} cookies`);

    const { ingestUrl } = endpointsFor(profile, site);
    log(`push(${key}) POST ${ingestUrl}`);
    const res = await fetch(ingestUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({
        protocol: PROTOCOL_VERSION,
        site: site.id,
        source: reason,
        capturedAt: new Date().toISOString(),
        cookie: jar.header,
        cookies: jar.cookies,
      }),
    });

    if (!res.ok) {
      const message =
        res.status === 401 || res.status === 403
          ? `HTTP ${res.status}. Check the token for ${profile.name} in options.`
          : `HTTP ${res.status} from ${profile.name}.`;
      // The address and the cookie count are restated on the way out, and the
      // receiver's opinion of the session is cleared. setStatus merges over
      // what was there before, so a failure that only wrote a message would
      // leave the last SUCCESSFUL push's address and verdict on screen beside
      // it: the popup would name a server this attempt never reached, which
      // sends the reader looking for a token problem at the wrong host.
      await setStatus(binding, {
        code: "error", reason, message,
        target: ingestUrl,
        cookieCount: jar.cookies.length,
        serverSession: "",
        serverDetail: "",
      });
      return;
    }

    // The receiver probes the session for real and reports back, so the popup
    // can show whether the cookie actually WORKS, not merely that it arrived.
    const body = await res.json().catch(() => ({}));

    // Only the receiver's verdict closes a sign-in tab. The cookie arriving is
    // not the same event: a session cookie can be present and mean nothing,
    // which is exactly the state that sent someone to the sign-in page in the
    // first place. Closing on the cookie would shut the form while the login
    // was still failing.
    if (body.session === "live") await closeSignInTab(key);
    await setStatus(binding, {
      code: "ok",
      reason,
      serverSession: body.session || "unknown",
      serverDetail: body.detail || "",
      cookieCount: jar.cookies.length,
      target: ingestUrl,
      message: body.session === "live"
        ? "Synced, session live."
        : `Pushed, but ${profile.name} says the session is not live.`,
    });
  } catch (e) {
    // A plaintext LAN/tailnet receiver that is unreachable lands here. The
    // message is surfaced verbatim in the popup so it is self-diagnosing.
    log(`push(${key}) FAILED:`, e);
    await setStatus(binding, {
      code: "error",
      reason,
      message: String(e && e.message ? e.message : e),
    });
  } finally {
    inFlight.delete(key);
  }
}

async function pushAll(reason) {
  const bindings = await allBindings();
  await Promise.all(bindings.map((b) => push(b, reason)));
}

// ---------------------------------------------------------------------------
// debounce
//
// setTimeout rather than a short alarm on purpose: sub-minute alarm delays are
// clamped by Chrome in ways that vary by version and by packed-vs-unpacked. If
// the worker is torn down before the timer fires, the heartbeat alarm below is
// the safety net, so the worst case is a delayed push, never a lost one.
// ---------------------------------------------------------------------------

const timers = new Map();

function scheduleDebounced(binding) {
  const key = keyOf(binding);
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      push(binding, "rotation");
    }, DEBOUNCE_MS),
  );
}

// ---------------------------------------------------------------------------
// wiring. Listeners are registered synchronously at top level so that an idle
// service worker is woken by these events.
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_HEARTBEAT, { periodInMinutes: HEARTBEAT_MIN });
  pushAll("installed");
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_HEARTBEAT, { periodInMinutes: HEARTBEAT_MIN });
  pushAll("startup");
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_HEARTBEAT) pushAll("heartbeat");
});

// The callback stays synchronous. Registering it has to happen synchronously
// for an idle worker to be woken by the event, so the asynchronous part is
// done inside rather than by making the callback itself async.
chrome.cookies.onChanged.addListener((info) => {
  (async () => {
    const bindings = await allBindings();
    // Every binding that watches this cookie, not the first one. Two profiles
    // wanting the same site both need to hear about a rotation, and stopping
    // at the first match would leave the second holding a stale jar with
    // nothing to tell it otherwise.
    const matched = bindings.filter(
      (b) =>
        info.cookie.name === b.site.requiredCookie &&
        info.cookie.domain.includes(b.site.cookieDomain),
    );
    for (const binding of matched) {
      // "overwrite" is the removal half of a rotation, so it is not a logout.
      if (info.removed && info.cause !== "overwrite") {
        await setStatus(binding, {
          code: "logged-out",
          reason: "cookie-removed",
          message: `${binding.site.label} cookie removed (logged out).`,
        });
        continue;
      }
      scheduleDebounced(binding);
    }
  })();
});

// ---------------------------------------------------------------------------
// in-page scripts
// ---------------------------------------------------------------------------

// Brings the registered content scripts in line with the installed profiles.
//
// These are registered at runtime rather than declared in the manifest because
// a static matches list is fixed when the extension is packaged, and cannot
// know which shops an app written next year sells through. That is the same
// reason the site list moved into profiles, applied to the one thing that was
// left behind: the banner used to be nailed to two shop domains, and the app's
// own pages had to be localhost or be added to the manifest by hand.
//
// Nothing here widens what the extension may touch. Every pattern comes from a
// domain the profile already asked for and was granted, and Chrome refuses to
// register a script for a host it holds no permission over, so a withdrawn
// grant makes this fail rather than quietly succeed.
//
// Replaced wholesale rather than diffed: getRegisteredContentScripts is the
// truth about what is registered, and reconciling against a remembered list is
// how a script for a removed profile survives.
async function syncContentScripts() {
  const { profiles } = await listProfiles();
  const wanted = profiles.flatMap(contentScriptsFor);

  // What the banner needs to know before it can read a URL: which shop it is
  // standing on, and which fragment key marks an item. Published to storage
  // rather than answered over a message, because a content script can read
  // storage directly and a message cannot be sent without waking the service
  // worker. Asking would mean waking it on every page load of every shop in
  // every profile, including the overwhelming majority where the reader is
  // just browsing and there is no marker at all.
  await chrome.storage.local.set({
    "banner:config": profiles.filter((p) => p.integration).map((p) => {
      const byId = new Map(p.sites.map((s) => [s.id, s]));
      return {
        profileId: p.id,
        appName: p.name,
        marker: p.integration.marker,
        stores: p.integration.sites
          .map((id) => byId.get(id))
          .filter(Boolean)
          .map((s) => ({ id: s.id, label: s.label, domain: s.cookieDomain })),
      };
    }),
  });

  try {
    const existing = await chrome.scripting.getRegisteredContentScripts();
    if (existing.length) {
      await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
    }
    if (wanted.length) await chrome.scripting.registerContentScripts(wanted);
    log(`content scripts registered: ${wanted.map((s) => s.id).join(", ") || "none"}`);
  } catch (e) {
    // One bad registration must not take the seeder down with it: pushing
    // jars is the job, and the banner is a convenience on top of it.
    log("could not register content scripts:", e);
  }
}

chrome.runtime.onInstalled.addListener(syncContentScripts);
chrome.runtime.onStartup.addListener(syncContentScripts);

// A profile installed or removed changes what the badge should say and which
// pages should carry a banner, and nothing else would prompt either until the
// next heartbeat.
chrome.storage.local.onChanged.addListener((changes) => {
  if (Object.keys(changes).some((k) => k.startsWith("profile:"))) {
    refreshBadge();
    syncContentScripts();
  }
});

// ---------------------------------------------------------------------------
// diagnostics
//
// Turns a one-word badge into the specific reason. Every check here is one of
// the exact conditions push() short-circuits on, so whatever reads false is
// the thing to fix.
// ---------------------------------------------------------------------------

async function diagnose(binding) {
  const { profile, site } = binding;
  const { ingestUrl } = endpointsFor(profile, site);
  const out = {
    key: keyOf(binding),
    profile: profile.name,
    site: site.id,
    label: site.label,
    ingestUrl,
    cookieUrl: site.cookieUrl,
    requiredCookie: site.requiredCookie,
  };

  out.tokenSet = Boolean(authHeaders(profile, await getToken(profile.id)));

  // A grant can be withdrawn from chrome://extensions without telling the
  // extension, and when it has been, every cookie read below returns nothing
  // and every fetch fails. That is indistinguishable from being signed out at
  // a glance, so it is asked first and reported on its own line.
  out.permitted = await chrome.permissions.contains({
    origins: [`https://*.${site.cookieDomain}/*`, `${profile.receiver.origin}/*`],
  });

  const atUrl = await chrome.cookies.getAll({ url: site.cookieUrl });
  const atDomain = await chrome.cookies.getAll({ domain: site.cookieDomain });
  out.cookiesAtUrl = atUrl.length;
  out.cookiesAtDomain = atDomain.length;
  out.requiredFound =
    atUrl.some((c) => c.name === site.requiredCookie) ||
    atDomain.some((c) => c.name === site.requiredCookie);

  // Which cookies exist under the registrable domain but would NOT be sent to
  // cookieUrl, and so are never pushed. A host-only cookie set on the apex
  // while cookieUrl names www is invisible here in exactly this way, and a
  // session missing one auth cookie fails identically to a session missing
  // all of them. Names only, as everywhere in this file.
  const urlNames = new Set(atUrl.map((c) => c.name));
  out.onlyAtDomain = [...new Set(atDomain.filter((c) => !urlNames.has(c.name))
    .map((c) => `${c.name} (${c.domain})`))].sort();
  // Names only. Values are never logged or displayed anywhere.
  out.names = [...new Set([...atUrl, ...atDomain].map((c) => c.name))].sort();

  // Can we even reach the receiver? A withdrawn grant, a stopped server, and a
  // wrong port all land here and look identical in the badge.
  try {
    const probe = await fetch(ingestUrl, {
      method: "OPTIONS",
      headers: { "content-type": "application/json" },
    });
    out.reachable = true;
    out.reachStatus = probe.status;
  } catch (e) {
    out.reachable = false;
    out.reachError = String(e && e.message ? e.message : e);
  }

  log(`diagnose(${out.key})`, out);
  return out;
}

// Finds one binding by the composite key a caller was given. Returns null
// rather than throwing, so a popup left open across a profile being removed
// gets an answer instead of an unhandled rejection.
async function bindingByKey(key) {
  const bindings = await allBindings();
  return bindings.find((b) => keyOf(b) === key) || null;
}

// ---------------------------------------------------------------------------
// in-page integration
//
// An app may ask for one named in-page capability, "purchase-return": a bar on
// a shop's page after a purchase, offering to file it and to go back to the
// list. The profile says which shops, which URL marker, and which paths on its
// own server. It never says what is drawn or what is called; that is all here
// and in content/banner.js.
//
// The banner cannot reach the app directly. It runs inside a page the shop
// controls, so its own fetch would be cross-origin against the app and would
// die on the shop's CSP. It sends a message instead, and every branch below
// answers, because a rejected promise reaching sendResponse leaves the banner
// waiting with nothing to show.
// ---------------------------------------------------------------------------

// Brings an already-open app tab back into view instead of stacking a
// duplicate every time someone clicks "back to my list".
async function focusOrOpenAppTab(origin) {
  let tabs = [];
  try {
    // A match pattern's host may not carry a port, and an origin does
    // whenever the app is served on one. Chrome rejects the whole pattern as
    // invalid, so querying with the origin verbatim would throw every time
    // and quietly degrade to always opening a new tab. Query the portless
    // host and let the exact-address check below put the port back.
    const url = new URL(origin);
    tabs = await chrome.tabs.query({ url: `${url.protocol}//${url.hostname}/*` });
  } catch (e) {
    log("focusOrOpenAppTab: tabs.query threw, falling back to a new tab:", e);
  }

  // This is the real check; the query above is only a filter. It carries no
  // port, so another service on the same host would pass it, and Chrome
  // IGNORES the url property entirely when the extension holds no permission
  // for the pattern, returning every open tab rather than an error. Trusting
  // tabs[0] would therefore activate whatever the reader had open first. The
  // trailing `/` is load-bearing: an origin has no trailing slash, so a bare
  // startsWith would also accept a host that merely begins with ours.
  const tab = tabs.find((t) => t.url === origin || (t.url || "").startsWith(`${origin}/`));
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return "focused";
  }
  await chrome.tabs.create({ url: origin });
  return "opened";
}

// Compares parsed origins, never string prefixes. The referrer Chrome sends
// here is origin-only, e.g. "http://127.0.0.1:8080/" rather than the full page
// URL, because that is what strict-origin-when-cross-origin sends on a
// navigation to the shop, so a full-URL match would never fire. A blank or
// malformed referrer must read as "not a match" rather than throw: the caller
// has already committed to answering one way or the other.
function referrerIsFromApp(referrer, origin) {
  if (!referrer) return false;
  try {
    return new URL(referrer).origin === new URL(origin).origin;
  } catch (e) {
    return false;
  }
}

// Resolves the profile a banner message names, and refuses one that has no
// integration. A stale banner in an old tab can outlive the profile that put
// it there.
async function integrationProfile(profileId) {
  const profile = await getProfile(profileId).catch(() => null);
  if (!profile) throw new Error("That app is no longer connected.");
  if (!profile.integration) throw new Error(`${profile.name} no longer offers this.`);
  return profile;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const answer = (work) => {
    work.then((value) => sendResponse({ ok: true, ...value }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true; // async response
  };

  if (msg && msg.type === "push") {
    (async () => {
      if (!msg.key) return pushAll("manual");
      const binding = await bindingByKey(msg.key);
      if (!binding) throw new Error(`${msg.key} is not installed.`);
      return push(binding, "manual");
    })()
      .then(() => sendResponse({ done: true }))
      .catch((e) => sendResponse({ done: false, error: e.message }));
    return true;
  }

  if (msg && msg.type === "signin") {
    return answer((async () => {
      const binding = await bindingByKey(msg.key);
      if (!binding) throw new Error(`${msg.key} is not installed.`);
      return { tabId: await openSignIn(binding) };
    })());
  }

  if (msg && msg.type === "diagnose") {
    allBindings()
      .then((bindings) => Promise.all(bindings.map(diagnose)))
      .then((r) => sendResponse({ results: r }))
      .catch((e) => sendResponse({ results: [], error: e.message }));
    return true;
  }

  // What the popup draws. Built here rather than read from storage by the
  // popup, so "which sites exist" and "what state are they in" come from one
  // place and cannot disagree after a profile is removed.
  if (msg && msg.type === "status") {
    return answer(
      allBindings().then((bindings) =>
        Promise.all(bindings.map(async (b) => ({
          key: keyOf(b),
          profileId: b.profile.id,
          profileName: b.profile.name,
          siteId: b.site.id,
          label: b.site.label,
          canSignIn: Boolean(b.site.signInUrl),
          status: await getStatus(b),
        }))),
      ).then((sites) => ({ sites })),
    );
  }

  if (msg && msg.type === "app-item") {
    return answer((async () => {
      const profile = await integrationProfile(msg.profileId);
      return { item: await getJson(apiUrl(profile, "item", { id: msg.itemId }), profile.name) };
    })());
  }

  if (msg && msg.type === "app-job") {
    return answer((async () => {
      const profile = await integrationProfile(msg.profileId);
      return { job: await getJson(apiUrl(profile, "job", { id: msg.jobId }), profile.name) };
    })());
  }

  if (msg && msg.type === "app-purchases") {
    return answer((async () => {
      const profile = await integrationProfile(msg.profileId);
      const url = `${apiUrl(profile, "purchases", { store: msg.store })}?limit=${PURCHASE_LIMIT}`;
      return readPurchases(await getJson(url, profile.name));
    })());
  }

  if (msg && msg.type === "app-claim") {
    return answer((async () => {
      const profile = await integrationProfile(msg.profileId);
      const body = await postJson(
        apiUrl(profile, "claim", { id: msg.itemId }), { store: msg.store }, profile.name);
      return { jobId: body.job_id };
    })());
  }

  if (msg && msg.type === "app-pick") {
    return answer((async () => {
      const profile = await integrationProfile(msg.profileId);
      const body = await postJson(
        apiUrl(profile, "pick", { id: msg.itemId }),
        { store: msg.store, item_key: msg.itemKey, title: msg.title, subtitle: msg.subtitle },
        profile.name);
      return { jobId: body.job_id };
    })());
  }

  if (msg && msg.type === "app-return") {
    return answer((async () => {
      const profile = await integrationProfile(msg.profileId);
      // Two separate facts have to hold, and each side owns one. This side
      // knows the app's address, so it judges the referrer. Only the banner
      // can tell whether one step back is still the list rather than a page
      // the buyer browsed to since landing, so it says so in canGoBack. Read
      // a missing value as true: a banner from an older build sends no such
      // field, and the referrer test alone is what it used to rely on.
      const callerCanGoBack = !msg || msg.canGoBack !== false;
      if (callerCanGoBack && referrerIsFromApp(msg.referrer, profile.receiver.origin)) {
        // The shop tab got here from the app in this same tab, so the app is
        // still one history entry back. Going there via focus-or-open would
        // be a fresh navigation and lose exactly the state (scroll position,
        // filters, lazily-loaded rows) this whole feature exists to keep.
        return { action: "back" };
      }
      return { action: await focusOrOpenAppTab(profile.receiver.origin) };
    })());
  }
});

log("service worker loaded");
