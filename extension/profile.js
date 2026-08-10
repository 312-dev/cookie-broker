// Broker profiles: the importable unit.
//
// A profile is one receiver plus the browser sessions it wants mirrored to
// itself. Installing one is how an app gets connected, so this file is the
// gate everything untrusted passes through, and it is deliberately the most
// suspicious code in the extension.
//
// Three rules hold the design up:
//
//   1. A profile is DATA. Never code. The obvious model here is Tampermonkey,
//      where the thing you install is a script, and that model is exactly what
//      must not be copied: a script running inside an extension that can read
//      HttpOnly cookies for a list of sites is not a plugin, it is a complete
//      compromise of every account on that list. So a profile is JSON with a
//      known set of fields, no patterns to execute, no callbacks, nothing that
//      is evaluated. Anything outside the schema is dropped rather than kept
//      for later.
//
//   2. A profile asks; Chrome decides. Nothing here grants access to anything.
//      It computes the match patterns a profile would need, and the options
//      page hands those to chrome.permissions.request(), which shows the
//      browser's own dialog naming the hosts. A profile that wants your bank
//      has to say so, in that dialog, in the host's own name.
//
//   3. A session cookie is the whole account, so it does not travel in the
//      clear. `receiverProblem` refuses plaintext to anywhere the traffic
//      could be read off-path, and allows it only to addresses that are
//      already your own machine or your own network.
//
// The functions here are pure and take no storage, which is what makes the
// rules testable without a browser. See docs/PROTOCOL.md for the wire format.

// Bumped only for a change a v1 reader could not survive. Adding an optional
// field is not one: unknown fields are dropped, so an older extension reading
// a newer profile keeps working with the parts it understands.
export const PROTOCOL_VERSION = 1;

// Enough for any real app, low enough that a malformed or hostile document
// cannot make the options page render forever.
const MAX_SITES = 32;
const MAX_TEXT = 200;

// Lowercase, no underscores, no leading digit. These become storage keys and
// appear in URLs via the {site} placeholder, so the character set is kept
// narrow enough that no caller has to think about escaping it.
const ID = /^[a-z][a-z0-9-]{0,63}$/;

// A cookie name as RFC 6265 defines a token: no spaces, no separators.
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;

const AUTH_MODES = new Set(["bearer", "cf-access", "none"]);

function text(value, field, { max = MAX_TEXT, required = true } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`${field} is missing.`);
    return "";
  }
  if (typeof value !== "string") throw new Error(`${field} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error(`${field} is empty.`);
  if (trimmed.length > max) throw new Error(`${field} is longer than ${max} characters.`);
  return trimmed;
}

function id(value, field) {
  const raw = text(value, field, { max: 64 });
  if (!ID.test(raw)) {
    throw new Error(`${field} must be lower-case letters, digits and dashes, starting with a letter.`);
  }
  return raw;
}

// Absolute http(s) only. Rejecting embedded credentials matters more than it
// looks: a profile could otherwise carry `https://user:pass@host/` and the
// address shown to a reader in the install preview would not be the address
// the request goes to.
function url(value, field, { schemes = ["https:", "http:"] } = {}) {
  const raw = text(value, field, { max: 2000 });
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${field} is not a full address (it needs the https:// part).`);
  }
  if (!schemes.includes(parsed.protocol)) {
    throw new Error(`${field} must start with ${schemes.join(" or ")}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${field} must not carry a username or password.`);
  }
  return parsed;
}

// A path the receiver serves, optionally with one {site} placeholder. Kept to
// a path rather than a full address so a profile cannot send the jar for one
// receiver to a different host than the one that was consented to.
function endpointPath(value, field) {
  const raw = text(value, field, { max: 500 });
  if (!raw.startsWith("/")) throw new Error(`${field} must start with a slash.`);
  if (raw.includes("..")) throw new Error(`${field} must not contain "..".`);
  const withoutSite = raw.split("{site}").join("");
  if (withoutSite.includes("{") || withoutSite.includes("}")) {
    throw new Error(`${field} may only use the {site} placeholder.`);
  }
  return raw;
}

// Loopback, the RFC 1918 ranges, and the carrier-grade NAT range that
// Tailscale and similar overlays hand out. Traffic to these either never
// leaves the machine or never leaves a network you control, which is the only
// circumstance where sending a live session cookie in the clear is defensible.
function isPrivateHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "[::1]") return true;
  if (h.endsWith(".local")) return true;

  const parts = h.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return false;
  const [a, b] = parts.map(Number);
  if (parts.some((p) => Number(p) > 255)) return false;
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10, CGNAT
  return false;
}

// Returns a sentence to show the reader, or "" when the address is acceptable.
// Phrased as a problem rather than a boolean so the options page has something
// to print: "refused" with no reason is what makes people turn a check off.
export function receiverProblem(parsed) {
  if (parsed.protocol === "https:") return "";
  if (isPrivateHost(parsed.hostname)) return "";
  return (
    `${parsed.origin} is plain http to a public address. What travels over ` +
    `that connection is a live session cookie, which is the whole account. ` +
    `Use https, or an address on your own machine or network.`
  );
}

// The match patterns this profile needs before it can do anything: one per
// cookie domain, one for the receiver. Chrome shows these to the reader in
// its own words, so this list is the honest statement of what installing a
// profile costs.
//
// A cookie domain becomes `https://*.example.com/*` rather than the exact host
// from cookieUrl, because the session cookie worth mirroring is normally set
// on the registrable domain and read back at a subdomain.
export function requiredOrigins(profile) {
  const out = new Set([`${profile.receiver.origin}/*`]);
  for (const site of profile.sites) {
    out.add(`https://*.${site.cookieDomain}/*`);
  }
  return [...out];
}

// Where one site's jar is posted, and where its liveness is read back.
export function endpointsFor(profile, site) {
  const fill = (path) => profile.receiver.origin + path.split("{site}").join(encodeURIComponent(site.id));
  return {
    ingestUrl: fill(profile.receiver.ingest),
    statusUrl: profile.receiver.status ? fill(profile.receiver.status) : "",
  };
}

function parseSite(raw, index) {
  if (!raw || typeof raw !== "object") throw new Error(`Site ${index + 1} is not a block of settings.`);
  const where = `Site ${index + 1}`;

  const siteId = id(raw.id, `${where} id`);
  const cookieUrl = url(raw.cookieUrl, `${where} (${siteId}) cookieUrl`);
  const cookieDomain = text(raw.cookieDomain, `${where} (${siteId}) cookieDomain`, { max: 253 }).toLowerCase();

  if (cookieDomain.startsWith(".")) {
    throw new Error(`${where} (${siteId}) cookieDomain must not start with a dot.`);
  }
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(cookieDomain)) {
    throw new Error(`${where} (${siteId}) cookieDomain is not a domain name.`);
  }

  // The domain has to actually cover the page the cookies are read at.
  // Without this a profile could name a believable site in the install
  // preview and quietly claim the cookies of an unrelated one.
  const host = cookieUrl.hostname.toLowerCase();
  if (host !== cookieDomain && !host.endsWith(`.${cookieDomain}`)) {
    throw new Error(
      `${where} (${siteId}): cookieUrl is ${host}, which is not part of ${cookieDomain}.`,
    );
  }

  const site = {
    id: siteId,
    label: text(raw.label, `${where} (${siteId}) label`, { max: 60 }),
    cookieUrl: cookieUrl.toString(),
    cookieDomain,
    requiredCookie: text(raw.requiredCookie, `${where} (${siteId}) requiredCookie`, { max: 128 }),
    signInUrl: "",
  };

  if (!COOKIE_NAME.test(site.requiredCookie)) {
    throw new Error(`${where} (${siteId}) requiredCookie is not a cookie name.`);
  }

  if (raw.signInUrl) {
    const signIn = url(raw.signInUrl, `${where} (${siteId}) signInUrl`, { schemes: ["https:"] });
    const signInHost = signIn.hostname.toLowerCase();
    // The sign-in page is opened in a real tab on request. It has to belong to
    // the site being mirrored, or a dead session becomes a way to steer
    // someone to an attacker's login form at a moment when typing a password
    // is exactly what they expect to be doing.
    if (signInHost !== cookieDomain && !signInHost.endsWith(`.${cookieDomain}`)) {
      throw new Error(
        `${where} (${siteId}): signInUrl is ${signInHost}, which is not part of ${cookieDomain}.`,
      );
    }
    site.signInUrl = signIn.toString();
  }

  return site;
}

// Turns a parsed JSON document into a profile, or throws with a sentence fit
// to show a reader. `sourceUrl` is where the document was fetched from, and is
// what `receiver.base` defaults to: a profile served by the app it describes
// should not name its own address, or it only works for whoever wrote it.
export function validateProfile(raw, { sourceUrl = "" } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("That is not a broker profile.");
  }
  if (raw.protocol !== PROTOCOL_VERSION) {
    throw new Error(
      `This profile speaks protocol ${JSON.stringify(raw.protocol)}; this extension speaks ${PROTOCOL_VERSION}.`,
    );
  }

  const receiverRaw = raw.receiver;
  if (!receiverRaw || typeof receiverRaw !== "object") {
    throw new Error("The profile does not say what receiver it is for.");
  }

  const baseText = receiverRaw.base || sourceUrl;
  if (!baseText) {
    throw new Error("The profile has no receiver address, and none was known from where it came from.");
  }
  const base = url(baseText, "receiver.base");
  const problem = receiverProblem(base);
  if (problem) throw new Error(problem);

  const sitesRaw = Array.isArray(raw.sites) ? raw.sites : null;
  if (!sitesRaw || !sitesRaw.length) throw new Error("The profile lists no sites.");
  if (sitesRaw.length > MAX_SITES) throw new Error(`The profile lists more than ${MAX_SITES} sites.`);

  const sites = sitesRaw.map(parseSite);
  const seen = new Set();
  for (const site of sites) {
    if (seen.has(site.id)) throw new Error(`The profile lists ${site.id} twice.`);
    seen.add(site.id);
  }

  const auth = text(receiverRaw.auth || "bearer", "receiver.auth", { max: 20 });
  if (!AUTH_MODES.has(auth)) {
    throw new Error(`receiver.auth must be one of ${[...AUTH_MODES].join(", ")}.`);
  }

  // Rebuilt field by field rather than copied. Whatever else the document
  // carried is gone by construction, which is a stronger guarantee than
  // deleting the keys this version happens to know are unwanted.
  return {
    protocol: PROTOCOL_VERSION,
    id: id(raw.id, "id"),
    name: text(raw.name, "name", { max: 80 }),
    homepage: raw.homepage ? url(raw.homepage, "homepage", { schemes: ["https:"] }).toString() : "",
    receiver: {
      origin: base.origin,
      ingest: endpointPath(receiverRaw.ingest || "/auth/ingest/{site}", "receiver.ingest"),
      status: receiverRaw.status ? endpointPath(receiverRaw.status, "receiver.status") : "",
      auth,
    },
    sites,
  };
}

// Convenience for the options page, which has a string and needs a sentence
// back when it is not a profile.
export function parseProfile(documentText, options) {
  let raw;
  try {
    raw = JSON.parse(documentText);
  } catch {
    throw new Error("That is not valid JSON.");
  }
  return validateProfile(raw, options);
}
