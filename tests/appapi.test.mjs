// Tests for the app HTTP client. Run with `node tests/appapi.test.mjs`.
//
// Two things live here that nothing else covers.
//
// The first is `readPurchases`, which is a contract with a separate
// repository. The banner tests stub at the message layer, so they hand the
// banner a reply already shaped the way it expects and never read a field name
// off the wire. That gap is not hypothetical: the app renamed this count and
// both suites stayed green.
//
// The second is what a reader is told when a request fails. The banner runs in
// a page the shop controls and has no other way to explain itself; whatever
// ends up in Error.message is the entire explanation, so each failure mode is
// asserted as the sentence it produces rather than as a status code.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../extension/appapi.js", import.meta.url), "utf8")
  .replace(/^export /gm, "") + `
globalThis.api = { getJson, postJson, readPurchases, PURCHASE_LIMIT };
`;

function load({ body, status = 200, json = true, hang = false, refuse = false } = {}) {
  const calls = { requests: [] };
  const context = {
    fetch: async (url, options) => {
      calls.requests.push({ url, options });
      if (hang) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (refuse) throw new TypeError("Failed to fetch");
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => {
          if (!json) throw new SyntaxError("not json");
          return body;
        },
      };
    },
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  };
  vm.createContext(context);
  vm.runInContext(SRC, context);
  return { api: context.api, calls };
}

const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, error: e }); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

async function message(fn) {
  try { await fn(); } catch (e) { return e.message; }
  throw new Error("expected this to fail, and it succeeded");
}

await test("the hidden count is read from the field the app actually sends", async () => {
  const { api } = load();
  assert(api.readPurchases({ purchases: [{ item_key: "a" }], hidden: 3 }).hiddenOwned === 3,
    "did not read `hidden`");
});

await test("nothing hidden reports zero, and so does a build that cannot tell", async () => {
  const { api } = load();
  // The app sends `hidden` on every response, zero included, so a reader can
  // render the note without guessing whether an absent key means none were
  // hidden or means an older build.
  assert(api.readPurchases({ purchases: [], hidden: 0 }).hiddenOwned === 0, "explicit zero");
  assert(api.readPurchases({ purchases: [{}] }).hiddenOwned === 0, "absent reads as none");
  assert(api.readPurchases({ purchases: [{}] }).purchases.length === 1, "the list still survives");
  assert(api.readPurchases(undefined).purchases.length === 0, "an empty answer is not a crash");
});

await test("no request ever carries a cookie", async () => {
  // /api/* has no authentication, and the banner runs in a page the shop
  // controls. Sending credentials would hand the app's cookies to a request a
  // shop's page asked for.
  const { api, calls } = load({ body: {} });
  await api.getJson("https://app.example/api/track/1", "App");
  await api.postJson("https://app.example/api/claim/1", { store: "qobuz" }, "App");
  assert(calls.requests.length === 2, "expected two requests");
  for (const r of calls.requests) {
    assert(r.options.credentials === "omit", `credentials sent to ${r.url}`);
  }
});

await test("a post sends JSON, and says so", async () => {
  const { api, calls } = load({ body: { job_id: 7 } });
  const body = await api.postJson("https://app.example/api/claim/1", { store: "qobuz" }, "App");
  assert(body.job_id === 7, "response did not come back");
  const sent = calls.requests[0].options;
  assert(sent.headers["content-type"] === "application/json", "missing content type");
  assert(JSON.parse(sent.body).store === "qobuz", "body was not serialised");
});

await test("an app that is unreachable is named, not the browser's error", async () => {
  // fetch throws a bare TypeError for a stopped server, a wrong host and a
  // withdrawn permission alike, and none of those words help a reader.
  const { api } = load({ refuse: true });
  const msg = await message(() => api.getJson("https://app.example/api/track/1", "Library Wishlist"));
  assert(msg === "Could not reach Library Wishlist.", msg);
});

await test("a timeout says how long it waited, and names the app", async () => {
  const { api } = load({ hang: true });
  const msg = await message(() => api.getJson("https://app.example/api/track/1", "Library Wishlist"));
  assert(msg.includes("Library Wishlist"), msg);
  assert(msg.includes("10 seconds"), msg);
});

await test("a 404 shows the app's own sentence when it sent one", async () => {
  const { api } = load({ status: 404, body: { error: "That track is not on your list." } });
  const msg = await message(() => api.getJson("https://app.example/api/track/1", "App"));
  assert(msg === "That track is not on your list.", msg);
});

await test("a 409 passes the app's explanation through rather than a status code", async () => {
  // The app uses this to say its copy of the shop session has died. "You own
  // nothing" and "we cannot see your account" look identical to a reader and
  // are not the same thing.
  const { api } = load({ status: 409, body: { error: "Qobuz session is not signed in", code: "signed_out" } });
  const msg = await message(() => api.getJson("https://app.example/api/purchases/qobuz", "App"));
  assert(msg === "Qobuz session is not signed in", msg);
});

await test("any other failure names the app and the status", async () => {
  const { api } = load({ status: 500, body: {} });
  const msg = await message(() => api.getJson("https://app.example/api/track/1", "Library Wishlist"));
  assert(msg.includes("Library Wishlist") && msg.includes("500"), msg);
});

await test("a 200 that is not JSON is a readable sentence, not a SyntaxError", async () => {
  // A proxy returning an HTML error page with a 200, or the wrong app behind
  // that address. Still "not usable", not a crash.
  const { api } = load({ json: false });
  const msg = await message(() => api.getJson("https://app.example/api/track/1", "Library Wishlist"));
  assert(msg.includes("Library Wishlist") && msg.includes("could not read"), msg);
});

await test("the purchase ceiling is a number the caller can ask for", async () => {
  const { api } = load();
  assert(typeof api.PURCHASE_LIMIT === "number" && api.PURCHASE_LIMIT > 0, "no limit exported");
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}`);
  if (!r.ok) console.log(`     ${r.error.message}`);
}
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
