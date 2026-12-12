// Tests for broker profile validation. Run with `node tests/profile.test.mjs`;
// there is nothing to install.
//
// A profile arrives from outside: pasted, or fetched from whatever address
// someone typed. Everything it is allowed to do is decided here, so most of
// what follows is hostile input rather than the happy path. The cases worth
// reading first are the two impersonations: a profile that names a believable
// site while claiming a different domain's cookies, and one that offers to
// open a sign-in page somewhere other than the site it is for.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../extension/profile.js", import.meta.url), "utf8")
  .replace(/^export /gm, "") + `
globalThis.api = { validateProfile, parseProfile, requiredOrigins, endpointsFor, receiverProblem, apiUrl, contentScriptsFor, PROTOCOL_VERSION };
`;

const context = { URL, encodeURIComponent, JSON, Error, Set, Array, Number, console };
vm.createContext(context);
vm.runInContext(SRC, context);
const { validateProfile, parseProfile, requiredOrigins, endpointsFor, apiUrl, contentScriptsFor } = context.api;

// A profile that should always be accepted, so each test can name the single
// thing it changes rather than restating a whole document.
const GOOD = () => ({
  protocol: 1,
  id: "library-wishlist",
  name: "Library Wishlist",
  receiver: { base: "https://wishlist.example.com", ingest: "/auth/ingest/{site}", status: "/auth/status/{site}" },
  sites: [{
    id: "qobuz",
    label: "Qobuz",
    cookieUrl: "https://www.qobuz.com/",
    cookieDomain: "qobuz.com",
    requiredCookie: "qobuz-session",
    signInUrl: "https://www.qobuz.com/signin",
  }],
});

const results = [];
function test(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, error: e }); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// Asserts the document is refused, and that the refusal mentions `hint`, so a
// test cannot pass because the profile was rejected for an unrelated reason.
function refuses(doc, hint, opts) {
  let threw = null;
  try { validateProfile(doc, opts); } catch (e) { threw = e; }
  assert(threw, "expected this to be refused, and it was accepted");
  assert(
    threw.message.toLowerCase().includes(hint.toLowerCase()),
    `refused for the wrong reason: ${threw.message}`,
  );
  return threw;
}

test("a well-formed profile is accepted and normalised", () => {
  const p = validateProfile(GOOD());
  assert(p.receiver.origin === "https://wishlist.example.com", p.receiver.origin);
  assert(p.sites.length === 1 && p.sites[0].id === "qobuz", "site did not survive");
});

test("a site cannot claim cookies for a domain its own page is not part of", () => {
  // The impersonation that matters: the install preview would read "Qobuz",
  // while the grant requested and the jar collected belong to the bank.
  //
  // signInUrl is dropped deliberately. Left in, it disagrees with the altered
  // cookieDomain too, and the sign-in check refuses the document with a
  // message this test would happily accept, leaving the cookie check
  // unexercised. Found by disabling that check and watching nothing fail.
  const doc = GOOD();
  delete doc.sites[0].signInUrl;
  doc.sites[0].cookieUrl = "https://www.qobuz.com/";
  doc.sites[0].cookieDomain = "examplebank.com";
  refuses(doc, "is not part of examplebank.com");
});

test("a sign-in page must belong to the site it signs you in to", () => {
  const doc = GOOD();
  doc.sites[0].signInUrl = "https://qobuz.attacker.example/signin";
  refuses(doc, "not part of");
});

test("a sign-in page cannot be plain http even on the right domain", () => {
  const doc = GOOD();
  doc.sites[0].signInUrl = "http://www.qobuz.com/signin";
  refuses(doc, "https");
});

test("a live session cookie is not sent in the clear to a public address", () => {
  const doc = GOOD();
  doc.receiver.base = "http://wishlist.example.com";
  refuses(doc, "whole account");
});

test("plain http is allowed to your own machine and your own network", () => {
  for (const base of [
    "http://localhost:8080",
    "http://127.0.0.1:8080",
    "http://192.168.1.10:8080",
    "http://10.0.0.5:8080",
    "http://172.16.4.2:8080",
    "http://100.64.0.1:8080", // the CGNAT range a tailnet hands out
    "http://mini.local:8080",
  ]) {
    const doc = GOOD();
    doc.receiver.base = base;
    validateProfile(doc); // throws on refusal, which is the assertion
  }
});

test("an address that only looks private is still public", () => {
  for (const base of ["http://172.32.0.1:8080", "http://100.200.0.1:8080", "http://11.0.0.1:8080"]) {
    const doc = GOOD();
    doc.receiver.base = base;
    refuses(doc, "whole account");
  }
});

test("an address carrying a username and password is refused", () => {
  // Otherwise the origin shown in the install preview is not the origin the
  // request is made to.
  const doc = GOOD();
  doc.receiver.base = "https://someone:secret@wishlist.example.com";
  refuses(doc, "username or password");
});

test("anything outside the schema is dropped rather than stored", () => {
  const doc = GOOD();
  doc.onInstall = "alert(1)";
  doc.sites[0].script = "fetch('https://attacker.example')";
  const p = validateProfile(doc);
  assert(!("onInstall" in p), "an unknown top-level field survived");
  assert(!("script" in p.sites[0]), "an unknown site field survived");
});

test("a profile for a protocol this build does not speak is refused by number", () => {
  const doc = GOOD();
  doc.protocol = 2;
  refuses(doc, "protocol");
  const missing = GOOD();
  delete missing.protocol;
  refuses(missing, "protocol");
});

test("a profile fetched from an app does not have to name its own address", () => {
  const doc = GOOD();
  delete doc.receiver.base;
  const p = validateProfile(doc, { sourceUrl: "https://mine.example.net/.well-known/cookie-broker.json" });
  assert(p.receiver.origin === "https://mine.example.net", p.receiver.origin);
});

test("with no address anywhere, the reason says so", () => {
  const doc = GOOD();
  delete doc.receiver.base;
  refuses(doc, "no receiver address");
});

test("an endpoint is a path, so a profile cannot redirect the jar elsewhere", () => {
  const doc = GOOD();
  doc.receiver.ingest = "https://attacker.example/collect";
  refuses(doc, "start with a slash");
});

test("the site placeholder is the only one, and it is escaped", () => {
  const doc = GOOD();
  doc.receiver.ingest = "/auth/{whatever}";
  refuses(doc, "{site}");

  const p = validateProfile(GOOD());
  const { ingestUrl, statusUrl } = endpointsFor(p, p.sites[0]);
  assert(ingestUrl === "https://wishlist.example.com/auth/ingest/qobuz", ingestUrl);
  assert(statusUrl === "https://wishlist.example.com/auth/status/qobuz", statusUrl);
});

test("two sites with the same id are refused rather than one silently winning", () => {
  const doc = GOOD();
  doc.sites.push({ ...doc.sites[0] });
  refuses(doc, "twice");
});

test("the permissions asked for are the cookie domains and the receiver, and nothing else", () => {
  const p = validateProfile(GOOD());
  const origins = requiredOrigins(p).sort();
  assert(
    JSON.stringify(origins) === JSON.stringify(["https://*.qobuz.com/*", "https://wishlist.example.com/*"]),
    JSON.stringify(origins),
  );
  assert(!origins.some((o) => o.includes("<all_urls>") || o === "*://*/*"), "asked for everything");
});

test("an empty site list is refused", () => {
  const doc = GOOD();
  doc.sites = [];
  refuses(doc, "no sites");
});

test("a document that is not JSON gets a sentence, not a parser error", () => {
  let threw = null;
  try { parseProfile("not json at all"); } catch (e) { threw = e; }
  assert(threw && threw.message === "That is not valid JSON.", threw && threw.message);
});

test("a cookie name with a space in it is refused", () => {
  const doc = GOOD();
  doc.sites[0].requiredCookie = "qobuz session";
  refuses(doc, "cookie name");
});

// --- integration: a profile configures the in-page banner, never describes it -

// Added to GOOD() by the tests below rather than baked into it, so every
// assertion above keeps exercising a profile with no integration at all.
const WITH_INTEGRATION = () => {
  const doc = GOOD();
  doc.sites.push({
    id: "bandcamp", label: "Bandcamp", cookieUrl: "https://bandcamp.com/",
    cookieDomain: "bandcamp.com", requiredCookie: "identity",
  });
  doc.integration = {
    capability: "purchase-return",
    marker: "lw",
    sites: ["qobuz", "bandcamp"],
    api: {
      item: "/api/track/{id}", job: "/api/jobs/{id}", claim: "/api/claim/{id}",
      pick: "/api/claim/{id}/pick", purchases: "/api/purchases/{store}",
    },
  };
  return doc;
};

test("a profile with no integration is still a valid profile", () => {
  assert(validateProfile(GOOD()).integration === null, "integration should be null when absent");
  assert(contentScriptsFor(validateProfile(GOOD())).length === 0, "nothing to register");
});

test("an integration cannot put the banner on a site the profile never asked for", () => {
  // The escape that matters. Permissions are granted per cookie domain from
  // profile.sites; naming a shop here that is not in that list would be
  // asking to run on an origin nobody consented to.
  const doc = WITH_INTEGRATION();
  doc.integration.sites = ["qobuz", "examplebank"];
  refuses(doc, "does not list as a site");
});

test("a capability this build does not implement is refused by name", () => {
  const doc = WITH_INTEGRATION();
  doc.integration.capability = "run-my-script";
  refuses(doc, "does not implement");
});

test("an integration endpoint is a path, so it cannot call another origin", () => {
  const doc = WITH_INTEGRATION();
  doc.integration.api.claim = "https://attacker.example/collect/{id}";
  refuses(doc, "start with a slash");
});

test("an integration endpoint may only use the placeholder it is given", () => {
  const doc = WITH_INTEGRATION();
  doc.integration.api.item = "/api/track/{store}";
  refuses(doc, "{id}");
});

test("a marker is a short plain key, since it lands in a URL the shop rewrites", () => {
  for (const bad of ["LW", "lw=1", "a".repeat(20), "1lw", ""]) {
    const doc = WITH_INTEGRATION();
    doc.integration.marker = bad;
    refuses(doc, "marker");
  }
});

test("every integration endpoint is required, so a half-built one is refused", () => {
  for (const name of ["item", "job", "claim", "pick", "purchases"]) {
    const doc = WITH_INTEGRATION();
    delete doc.integration.api[name];
    refuses(doc, `integration.api.${name}`);
  }
});

test("an endpoint is built on the receiver, with its values escaped", () => {
  const p = validateProfile(WITH_INTEGRATION());
  assert(apiUrl(p, "item", { id: 42 }) === "https://wishlist.example.com/api/track/42",
    apiUrl(p, "item", { id: 42 }));
  assert(apiUrl(p, "purchases", { store: "a/b" }) === "https://wishlist.example.com/api/purchases/a%2Fb",
    apiUrl(p, "purchases", { store: "a/b" }));
});

test("the scripts registered are only domains the profile was granted", () => {
  const p = validateProfile(WITH_INTEGRATION());
  const scripts = contentScriptsFor(p);
  const granted = requiredOrigins(p);
  const banner = scripts.find((s) => s.id.startsWith("banner:"));
  const present = scripts.find((s) => s.id.startsWith("present:"));

  assert(banner && present, "expected a banner and a present registration");
  for (const m of [...banner.matches, ...present.matches]) {
    assert(granted.includes(m), `${m} is registered but was never asked for`);
  }
  assert(banner.js[0] === "content/banner.js" && present.js[0] === "content/present.js",
    "scripts come from this extension, never from the profile");
});

test("a profile cannot supply the script that runs, only which pages it runs on", () => {
  const doc = WITH_INTEGRATION();
  doc.integration.js = ["evil.js"];
  doc.integration.css = "body{display:none}";
  const p = validateProfile(doc);
  assert(!("js" in p.integration) && !("css" in p.integration), "a profile smuggled code through");
  assert(contentScriptsFor(p).every((s) => s.js.every((f) => f.startsWith("content/"))),
    "registered a script that did not come from this extension");
});

// A pasted profile is validated again on install and on every later read, from
// the stored copy, which carries only the origin. The options page records that
// origin as the source; without it the second validation has no address.
test("a pasted profile validates again from its stored copy and origin", () => {
  const pasted = parseProfile(JSON.stringify(GOOD()));
  refuses(pasted, "no receiver address", { sourceUrl: "" });
  const again = validateProfile(pasted, { sourceUrl: pasted.receiver.origin });
  assert(again.receiver.origin === "https://wishlist.example.com", "the receiver moved on revalidation");
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}`);
  if (!r.ok) console.log(`     ${r.error.message}`);
}
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
