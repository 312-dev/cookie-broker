// Installed profiles, and the permissions they hold.
//
// profile.js decides whether a document is acceptable. This decides what is
// installed right now, and it is the only place that writes profiles to
// storage. Everything read back out of storage is put through validateProfile
// again on the way: what was written by an older build, or edited by hand in
// devtools, is not automatically still a profile this build should act on.

import { validateProfile, requiredOrigins, PROTOCOL_VERSION } from "./profile.js";

// Where an app publishes the profile describing itself. Fixed, so connecting
// an app is typing its address rather than hunting for a document.
export const WELL_KNOWN_PATH = "/.well-known/cookie-broker.json";

const PROFILE_PREFIX = "profile:";
const SECRET_PREFIX = "secrets:";
const FETCH_TIMEOUT_MS = 10000;

// Big enough for any real profile, small enough that a wrong address serving
// something enormous does not have to be read into memory to be rejected.
const MAX_PROFILE_BYTES = 64 * 1024;

// Accepts what someone would actually type. A bare host means https, because
// defaulting to http would quietly pick the weaker of the two on the one
// input where the difference is a session cookie.
export function normaliseAddress(typed) {
  const raw = (typed || "").trim();
  if (!raw) throw new Error("Enter the address of your app.");
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`"${raw}" is not an address.`);
  }
  return parsed.origin;
}

// Reads every installed profile. A stored document that no longer validates is
// skipped rather than thrown, so one bad row cannot take the extension down;
// it is reported so the options page can offer to remove it.
export async function listProfiles() {
  const all = await chrome.storage.local.get(null);
  const profiles = [];
  const broken = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(PROFILE_PREFIX)) continue;
    try {
      profiles.push(validateProfile(value && value.profile, { sourceUrl: value && value.sourceUrl }));
    } catch (e) {
      broken.push({ id: key.slice(PROFILE_PREFIX.length), reason: e.message });
    }
  }
  profiles.sort((a, b) => a.name.localeCompare(b.name));
  return { profiles, broken };
}

// Every site across every installed profile, paired with the profile it came
// from. The background worker iterates this rather than a list of sites,
// because the receiver to push to is a property of the profile and following
// it back from a bare site id is how a jar ends up at the wrong server.
export async function allBindings() {
  const { profiles } = await listProfiles();
  return profiles.flatMap((profile) => profile.sites.map((site) => ({ profile, site })));
}

export async function getProfile(id) {
  const key = PROFILE_PREFIX + id;
  const stored = (await chrome.storage.local.get(key))[key];
  if (!stored) return null;
  return validateProfile(stored.profile, { sourceUrl: stored.sourceUrl });
}

// Stores a profile that has already been validated and whose permissions have
// already been granted. Deliberately not a fetch-and-install in one call: the
// options page has to show what a profile asks for, and get an answer, between
// those two things.
export async function saveProfile(profile, { sourceUrl = "" } = {}) {
  const validated = validateProfile(profile, { sourceUrl });
  await chrome.storage.local.set({
    [PROFILE_PREFIX + validated.id]: {
      protocol: PROTOCOL_VERSION,
      profile: validated,
      sourceUrl,
      installedAt: new Date().toISOString(),
    },
  });
  return validated;
}

// Removes the profile, its token, and the status rows for its sites.
//
// The host permissions it was granted are NOT dropped here. Two profiles can
// legitimately want the same site, and revoking a shared grant because one of
// them went away would break the other silently. Removing them is offered
// separately, where the reader can be told what else uses them.
export async function removeProfile(id) {
  const profile = await getProfile(id).catch(() => null);
  const keys = [PROFILE_PREFIX + id, SECRET_PREFIX + id];
  if (profile) {
    for (const site of profile.sites) keys.push(`status:${id}:${site.id}`);
  }
  await chrome.storage.local.remove(keys);
}

// The token a receiver requires. Kept out of the profile on purpose: a profile
// is a document people pass around and publish at a well-known address, and a
// shared secret does not belong in one.
export async function getToken(profileId) {
  const key = SECRET_PREFIX + profileId;
  const stored = (await chrome.storage.local.get(key))[key] || {};
  return stored.token || "";
}

export async function setToken(profileId, token) {
  const key = SECRET_PREFIX + profileId;
  const clean = (token || "").trim();
  if (!clean) {
    await chrome.storage.local.remove(key);
    return;
  }
  await chrome.storage.local.set({ [key]: { token: clean } });
}

// Whether Chrome currently holds everything this profile needs. A grant can be
// withdrawn from chrome://extensions at any time without telling the
// extension, so this is asked before acting rather than remembered.
export async function hasPermissions(profile) {
  return chrome.permissions.contains({ origins: requiredOrigins(profile) });
}

// Must be called from a click. Chrome refuses a permission request that did
// not come from a user gesture, and does so by resolving false rather than
// throwing, which reads exactly like a refusal at the dialog.
export async function requestPermissions(origins) {
  return chrome.permissions.request({ origins });
}

// Fetches the profile an app publishes about itself.
//
// Requires host permission for `origin` already: this cannot run before the
// reader has agreed to talk to the app at all, which is why installing by
// address asks twice. The first question is "may this extension contact your
// app", and only the answer to it makes the second question, "your app asks
// for these sites", possible to phrase honestly.
export async function fetchProfile(origin) {
  const url = origin + WELL_KNOWN_PATH;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(url, { credentials: "omit", signal: controller.signal });
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error(`${origin} did not answer in time.`);
    throw new Error(`Could not reach ${origin}.`);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 404) {
    throw new Error(
      `${origin} does not publish a broker profile. If it should, it needs to serve one at ${WELL_KNOWN_PATH}.`,
    );
  }
  if (!res.ok) throw new Error(`${origin} answered with HTTP ${res.status}.`);

  const body = await res.text();
  if (body.length > MAX_PROFILE_BYTES) {
    throw new Error(`The profile at ${origin} is larger than ${MAX_PROFILE_BYTES / 1024}KB.`);
  }

  let raw;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new Error(`${origin} answered with something that is not a broker profile.`);
  }
  return validateProfile(raw, { sourceUrl: origin });
}
