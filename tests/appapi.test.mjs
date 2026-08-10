// Tests for the app client. Run with `node tests/appapi.test.mjs`; there is
// nothing to install.
//
// This exists because of one class of fault the banner tests structurally
// cannot see. They stub at the message layer, handing the banner a reply that
// already has the shape it expects, so the field names the app actually sends
// over the wire are never read by anything under test. A rename on the app
// side therefore breaks nothing here and nothing there, and shows up only as a
// count that is silently always zero in a page the store owns.
//
// It happened: the route shipped `hidden` while this client read
// `hidden_owned`. Both repos were green.
//
// So these assertions are deliberately about wire field names rather than
// behaviour. They are a copy of the contract, and they are worth having only
// as long as they are checked against the app's own tests for the same route.
import { readFileSync } from "node:fs";
import vm from "node:vm";

// appapi.js is an ES module because the service worker loads it as one. Node
// will not import a bare .js file as a module without a package.json saying
// so, and adding one to ship a test would change what the extension is. The
// keyword is only reachability, and the file is otherwise ordinary script
// text, so dropping it costs nothing the test needs.
// A top-level `const` in a vm context is lexical and never becomes a property
// of the context object, so the module's constants are invisible to the test
// even though its functions are not. Handing them out explicitly keeps the
// assertions reading the shipped values rather than a second copy of them.
const SRC = readFileSync(
  new URL("../extension/appapi.js", import.meta.url),
  "utf8",
).replace(/^export /gm, "") + `
globalThis.PURCHASE_LIMIT = PURCHASE_LIMIT;
globalThis.DEFAULT_BASE_URL = DEFAULT_BASE_URL;
`;

// Records every request the client makes and answers with whatever the
// scenario supplies, so a test can assert on the URL as well as the parse.
function load({ body, status = 200, stored = {} }) {
  const calls = { requests: [] };

  const context = {
    chrome: {
      storage: { local: { get: async () => stored } },
    },
    fetch: async (url, options) => {
      calls.requests.push({ url, options });
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      };
    },
    AbortController: class {
      constructor() { this.signal = {}; }
      abort() {}
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  };

  vm.createContext(context);
  vm.runInContext(SRC, context);
  return { context, calls };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (e) {
    results.push({ name, ok: false, error: e });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

await test("the hidden count is read from the field the app actually sends", async () => {
  const { context } = load({ body: { store: "qobuz", purchases: [{ item_key: "a" }], hidden: 3 } });
  const out = await context.getPurchases("qobuz");
  assert(out.hiddenOwned === 3, `expected 3 hidden, got ${out.hiddenOwned}`);
  assert(out.purchases.length === 1, "the purchase list should survive the parse");
});

await test("a response with nothing hidden reports zero rather than undefined", async () => {
  // The app sends `hidden` on every response, zero included, so a reader can
  // render the note without having to guess whether an absent key means none
  // were hidden or means an older build that could not tell.
  const { context } = load({ body: { store: "qobuz", purchases: [], hidden: 0 } });
  const out = await context.getPurchases("qobuz");
  assert(out.hiddenOwned === 0, `expected 0, got ${out.hiddenOwned}`);
});

await test("a body from a build that predates the field does not throw", async () => {
  const { context } = load({ body: { store: "qobuz", purchases: [{ item_key: "a" }] } });
  const out = await context.getPurchases("qobuz");
  assert(out.hiddenOwned === 0, "an absent count reads as none hidden");
  assert(out.purchases.length === 1, "the list is still usable against an older app");
});

await test("the request asks for the ceiling the app caps at", async () => {
  const { context, calls } = load({ body: { purchases: [], hidden: 0 } });
  await context.getPurchases("qobuz");
  const url = calls.requests[0].url;
  assert(url.includes(`limit=${context.PURCHASE_LIMIT}`), `limit missing from ${url}`);
  assert(url.includes("/api/purchases/qobuz"), `wrong path: ${url}`);
});

await test("a store id is escaped rather than pasted into the path", async () => {
  const { context, calls } = load({ body: { purchases: [], hidden: 0 } });
  await context.getPurchases("a/b");
  assert(calls.requests[0].url.includes("a%2Fb"), `unescaped store id: ${calls.requests[0].url}`);
});

await test("no request from this client ever carries a cookie", async () => {
  // /api/* has no authentication and the banner runs in a page the store
  // controls. Sending credentials would be handing the app's cookies to a
  // request that a store page asked for.
  const { context, calls } = load({ body: { purchases: [], hidden: 0 } });
  await context.getPurchases("qobuz");
  await context.getTrack(1);
  await context.getJob(1);
  for (const r of calls.requests) {
    assert(r.options.credentials === "omit", `credentials sent to ${r.url}`);
  }
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}`);
  if (!r.ok) console.log(`     ${r.error.message}`);
}
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
