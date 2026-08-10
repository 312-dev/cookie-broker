// Tests for the store return banner. Run with `node tests/banner.test.mjs`;
// there is nothing to install.
//
// It evaluates the shipped content/banner.js text in a stubbed DOM rather than
// re-stating its logic, which is the only reason it is worth having: a syntax
// check cannot see a const read before its declaration, and that fault throws
// on exactly one path, the one where a marker is present. A test that never
// executes the file would miss it the same way.
//
// The stubs are deliberately thin. They record what the script did (nodes
// built, messages sent, listeners registered) rather than emulating a browser,
// so a failure here points at the banner's behaviour and not at the shim.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(
  new URL("../extension/content/banner.js", import.meta.url),
  "utf8",
);

// runTimers makes the setTimeout stub actually fire, which is what lets a
// scenario drive the job poll. It is off by default so the scenarios that only
// care about a timer having been scheduled stay in control of the clock.
const DEFAULT_BANNER_CONFIG = [{
  profileId: "library-wishlist",
  appName: "Library Wishlist",
  marker: "lw",
  stores: [
    { id: "qobuz", label: "Qobuz", domain: "qobuz.com" },
    { id: "bandcamp", label: "Bandcamp", domain: "bandcamp.com" },
  ],
}];

function makeContext({
  hash, hostname, referrer = "", respond, runTimers = false,
  config = DEFAULT_BANNER_CONFIG,
}) {
  const calls = { created: [], messages: [], listeners: [], timeouts: [], backCalls: 0, storageReads: [] };

  const el = (tag) => {
    const node = {
      tag,
      children: [],
      attrs: {},
      handlers: {},
      // A real element drops its children when textContent is assigned, and
      // the banner relies on exactly that to empty the purchase list before
      // redrawing it. A plain property would leave the old rows behind and
      // every filter would look like it appended.
      _text: "",
      get textContent() { return this._text; },
      set textContent(v) { this._text = v; if (v === "") this.children.length = 0; },
      className: "",
      id: "",
      disabled: false,
      style: {},
      hidden: false,
      setAttribute(k, v) { this.attrs[k] = v; },
      append(...kids) { this.children.push(...kids); },
      addEventListener(ev, fn) { this.handlers[ev] = fn; },
      remove() { this.removed = true; },
      focus() { this.focused = true; },
      // Thin on purpose: the banner only ever asks for its own items by
      // class, so matching on className is enough and keeps the shim from
      // growing into a selector engine nobody is testing.
      querySelectorAll(sel) {
        const want = sel.replace(/^\./, "");
        return this.children.filter((c) => (c.className || "").split(" ").includes(want));
      },
      attachShadow() {
        this.shadow = { adoptedStyleSheets: [], append: (...k) => this.children.push(...k) };
        return this.shadow;
      },
    };
    calls.created.push(node);
    return node;
  };

  // Enough of CSSStyleDeclaration for the root-offset code: it sets a
  // margin with `important` and has to put back whatever priority it found.
  const makeStyle = () => {
    const props = new Map();
    return {
      setProperty(k, v, priority) { props.set(k, { v, priority: priority || "" }); },
      removeProperty(k) { props.delete(k); },
      getPropertyValue(k) { return props.has(k) ? props.get(k).v : ""; },
      getPropertyPriority(k) { return props.has(k) ? props.get(k).priority : ""; },
    };
  };

  const documentElement = {
    kids: [],
    style: makeStyle(),
    querySelector: () => null,
    append(...k) { this.kids.push(...k); },
  };
  calls.root = documentElement;

  // A plain object, not a getter/setter pair: tests mutate `location.hash`
  // directly (see the guard-failure scenario below) to stand in for the
  // store's own in-page routing changing the fragment after the bar is up.
  const location = { hash, hostname };

  // Records rather than navigates, same reasoning as everything else here -
  // there is no real history to go back through in a stubbed DOM, only a
  // call the banner is expected to make (or not make) at the right time.
  const history = { back() { calls.backCalls++; } };

  const sandbox = {
    calls,
    console,
    URLSearchParams,
    location,
    history,
    // createElementNS answers with the same recording node as createElement.
    // The banner only ever sets attributes and appends children on the icons
    // it draws, so nothing here needs to know about namespaces; what matters
    // is that the call exists, since an <svg> built in the wrong namespace
    // parses fine and then silently fails to render.
    document: { createElement: el, createElementNS: (_ns, tag) => el(tag), documentElement, referrer },
    window: { addEventListener: (ev) => calls.listeners.push(ev) },
    // Fires on the microtask queue rather than after `ms`, so a poll loop
    // written around real delays runs to completion in a test without any of
    // them actually elapsing.
    setTimeout: (fn, ms) => { calls.timeouts.push(ms); if (runTimers) setImmediate(fn); },
    CSSStyleSheet: class { replaceSync(css) { this.css = css; } },
    chrome: {
      storage: {
        local: {
          get: async (key) => {
            calls.storageReads.push(key);
            return key === "banner:config" ? { "banner:config": config } : {};
          },
        },
      },
      runtime: {
        sendMessage: async (msg) => { calls.messages.push(msg); return respond(msg); },
      },
    },
  };
  sandbox.globalThis = sandbox;
  return { sandbox, calls, location };
}

const results = [];
const check = (name, cond, detail = "") =>
  results.push({ name, pass: Boolean(cond), detail });

const tick = () => new Promise((r) => setImmediate(r));

// --- 1. no marker: nothing at all happens -----------------------------------
{
  const { sandbox, calls } = makeContext({
    hash: "", hostname: "www.qobuz.com", respond: () => ({ ok: true }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  check("no marker builds no DOM", calls.created.length === 0, `created=${calls.created.length}`);
  check("no marker sends no message", calls.messages.length === 0, `msgs=${calls.messages.length}`);
  // A fragment with no `=` cannot hold `key=value`, so there is nothing to
  // look up. Browsing a shop normally should cost the page nothing at all,
  // and a storage read is the cheapest thing that would still be something.
  check("no marker reads no configuration",
    calls.storageReads.length === 0, JSON.stringify(calls.storageReads));
  check("no marker still listens for hashchange", calls.listeners.includes("hashchange"));
}

// --- 2. marker present: the bar is built and the track is fetched -----------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=97",
    hostname: "www.qobuz.com",
    respond: () => ({ ok: true, item: { subtitle: "CHVRCHES", title: "Lies" } }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  check("marker builds the bar", calls.created.length > 0, `created=${calls.created.length}`);
  check("marker asks for the track",
    calls.messages.some((m) => m.type === "app-item" && m.itemId === 97),
    JSON.stringify(calls.messages));
  const meta = calls.created.find((n) => n.className === "meta");
  check("track details reach the bar", meta && meta.textContent.includes("CHVRCHES"),
    meta ? meta.textContent : "no meta node");
}

// --- 2b. the bar makes room for itself, and gives it back ------------------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=97", hostname: "www.qobuz.com",
    respond: () => ({ ok: true, item: { subtitle: "A", title: "B" } }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const margin = () => calls.root.style.getPropertyValue("margin-top");
  check("the page is pushed down by the bar's height", margin() === "44px", margin());
  check("the offset wins over the shop's own margin",
    calls.root.style.getPropertyPriority("margin-top") === "important");

  const dismiss = calls.created.find((n) => n.className === "btn btn-dismiss");
  dismiss.handlers.click();
  check("dismissing gives the page its layout back", margin() === "", margin());
}

// --- 3. an existing fragment does not hide the marker ----------------------
{
  const { sandbox, calls } = makeContext({
    hash: "#player&lw=42", hostname: "www.qobuz.com",
    respond: () => ({ ok: true, item: { subtitle: "A", title: "B" } }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  check("marker after another fragment key still parses",
    calls.messages.some((m) => m.itemId === 42), JSON.stringify(calls.messages));
}

// --- 4. the claim names the store it is standing on ------------------------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com",
    respond: (m) => (m.type === "app-claim" ? { ok: true, jobId: 3 } : { ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const primary = calls.created.find((n) => n.className === "btn btn-primary");
  await primary.handlers.click();
  await tick();
  const claim = calls.messages.find((m) => m.type === "app-claim");
  check("claim names the store", claim && claim.store === "qobuz", JSON.stringify(claim));

  // A claimed purchase is the moment the buyer most wants to leave the shop,
  // so the bar must still be there to leave by, and the way back has to take
  // the lead now that "I bought it" has nothing left to do.
  const host = calls.created.find((n) => n.id === "lw-return-banner-host");
  check("the bar is still there after a claim", host && !host.removed);
  const returnBtn = calls.created.find((n) => n.className.startsWith("btn btn-return"));
  check("the way back becomes the lead action",
    returnBtn && returnBtn.className === "btn btn-return is-lead", returnBtn && returnBtn.className);
}

// --- 4b. the claim is followed to its outcome ------------------------------
{
  // Two polls: still working, then refused. The second is the one that
  // matters, because it is the answer the buyer never used to see.
  const rows = [
    { state: "running", phase: "enumerate" },
    { state: "failed", phase: "enumerate", error: "Qobuz reports no purchases at all." },
  ];
  let poll = 0;
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", runTimers: true,
    respond: (m) => {
      if (m.type === "app-claim") return { ok: true, jobId: 6 };
      if (m.type === "app-job") return { ok: true, job: rows[Math.min(poll++, rows.length - 1)] };
      return { ok: true, item: {} };
    },
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const primary = calls.created.find((n) => n.className === "btn btn-primary");
  await primary.handlers.click();
  for (let i = 0; i < 8; i++) await tick();

  const meta = calls.created.find((n) => n.className === "meta");
  const jobAsks = calls.messages.filter((m) => m.type === "app-job");
  check("the claim's job is followed", jobAsks.length >= 2 && jobAsks[0].jobId === 6,
    JSON.stringify(jobAsks));
  check("the refusal reaches the bar in the app's own words",
    meta && meta.textContent === "Qobuz reports no purchases at all.", meta && meta.textContent);
  check("polling stops once the job is terminal", jobAsks.length === 2, `${jobAsks.length} polls`);
  check("a refusal offers the claim again",
    primary.disabled === false && primary.textContent === "Try again",
    `${primary.textContent} disabled=${primary.disabled}`);

  // A failure that reads like every other line in the bar is one that gets
  // skimmed past on a page the buyer came to for something else.
  const bar = calls.created.find((n) => n.className.startsWith("bar"));
  // Split rather than startsWith: the class is "progress" on its own when the
  // animation is off, and a prefix test would also catch "progress__bar".
  const progress = calls.created.find((n) => n.className.split(" ")[0] === "progress");
  const metaNode = calls.created.find((n) => n.className === "meta");
  check("a refusal turns the whole bar red", bar && bar.className === "bar is-failed",
    bar && bar.className);
  check("a refusal is announced without waiting for a pause",
    metaNode && metaNode.attrs["aria-live"] === "assertive",
    metaNode && metaNode.attrs["aria-live"]);
  check("a finished job stops the progress animation",
    progress && progress.className === "progress", progress && progress.className);

  // This refusal came from `enumerate`: the store listed nothing, so there is
  // nothing for the reader to point at and no offer to make.
  const backBtn = calls.created.find((n) => n.className.startsWith("btn btn-return"));
  check("a refusal with no purchases keeps the plain way back",
    backBtn && backBtn.textContent === "Back to Library Wishlist", backBtn && backBtn.textContent);
  check("and is not dressed as something the reader can settle",
    bar.className === "bar is-failed", bar.className);
}

// --- 4d. a refusal the reader CAN settle offers to let them ----------------
{
  // `match` means the store did list purchases and none scored high enough.
  // That is the one refusal a person can resolve, by pointing at the purchase
  // on the wishlist, so the bar says so instead of offering a retry that
  // would score the same purchases the same way.
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", runTimers: true,
    respond: (m) => {
      if (m.type === "app-claim") return { ok: true, jobId: 11 };
      if (m.type === "app-job") {
        return { ok: true, job: { state: "failed", phase: "match",
                                  error: "Nothing in your Qobuz account scored high enough." } };
      }
      if (m.type === "app-purchases") {
        return { ok: true, purchases: [
          { item_key: "k1", title: "Like a Stone", subtitle: "Audioslave" },
          { item_key: "k2", title: "Like a Stone", subtitle: "Audioslave",
            purchased_at: 1600000000 },
        ] };
      }
      if (m.type === "app-pick") return { ok: true, jobId: 31 };
      return { ok: true, item: {} };
    },
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const primary = calls.created.find((n) => n.className === "btn btn-primary");
  await primary.handlers.click();
  for (let i = 0; i < 6; i++) await tick();
  check("a match refusal offers to settle it by hand",
    primary.textContent === "Pick the purchase", primary.textContent);

  // Opening the picker must ask the store what is in the account. Asking for
  // another claim instead would score the same purchases the same way.
  await primary.handlers.click();
  await tick();
  check("opening the picker reads the account, not another claim",
    calls.messages.some((m) => m.type === "app-purchases" && m.store === "qobuz")
      && calls.messages.filter((m) => m.type === "app-claim").length === 1,
    JSON.stringify(calls.messages.map((m) => m.type)));

  const items = calls.created.filter((n) => n.className === "modal__item");
  check("every purchase is offered", items.length === 2, `${items.length} items`);

  // Nothing may be filed until one is chosen: this bypasses the matcher, so
  // the choice is the only thing standing between a reader and the wrong file.
  const confirm = calls.created.find((n) => n.textContent === "File this purchase");
  check("nothing can be filed before one is chosen", confirm.disabled === true);
  items[1].handlers.click();
  check("choosing one arms the confirm", confirm.disabled === false);
  check("and marks it as the chosen one",
    items[1].attrs["aria-selected"] === "true" && items[0].attrs["aria-selected"] === "false",
    `${items[0].attrs["aria-selected"]} / ${items[1].attrs["aria-selected"]}`);

  await confirm.handlers.click();
  await tick();
  const pick = calls.messages.find((m) => m.type === "app-pick");
  check("the pick names the purchase the reader chose",
    pick && pick.itemKey === "k2" && pick.store === "qobuz" && pick.itemId === 7,
    JSON.stringify(pick));
}

// --- 4f. a long purchase list stays usable --------------------------------
{
  // 40 purchases, with the one that actually matches buried near the end, so
  // ordering has to do real work rather than happening to be right.
  const many = Array.from({ length: 40 }, (_, i) => ({
    item_key: `k${i}`, title: `Filler Track ${i}`, subtitle: `Someone ${i}`,
  }));
  many.push({ item_key: "real", title: "Like a Stone", subtitle: "Audioslave" });

  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", runTimers: true,
    respond: (m) => {
      if (m.type === "app-item") return { ok: true, item: { subtitle: "Audioslave", title: "Like a Stone" } };
      if (m.type === "app-claim") return { ok: true, jobId: 41 };
      if (m.type === "app-job") {
        return { ok: true, job: { state: "failed", phase: "match", error: "No close enough match." } };
      }
      if (m.type === "app-purchases") return { ok: true, purchases: many, hiddenOwned: 3 };
      return { ok: true, item: {} };
    },
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const primary = calls.created.find((n) => n.className === "btn btn-primary");
  await primary.handlers.click();
  for (let i = 0; i < 6; i++) await tick();
  await primary.handlers.click();
  await tick();

  const body = calls.created.find((n) => n.className === "modal__body");
  const titleOf = (row) => row.children[0].textContent;
  check("the likeliest purchase is first, not buried",
    titleOf(body.children[0]) === "Like a Stone", titleOf(body.children[0]));
  check("all of them are still reachable", body.children.length === 41,
    `${body.children.length} rows`);

  const note = calls.created.find((n) => n.className === "modal__note");
  check("the count is stated rather than left to be scrolled",
    /41 purchases/.test(note.textContent), note.textContent);
  // Withheld, not vanished. A shorter list with no explanation reads as the
  // shop having lost a purchase.
  check("purchases already in the library are accounted for, not just absent",
    /3 already in your library are not shown/.test(note.textContent), note.textContent);

  // Filtering must narrow the list and disarm a selection that just vanished.
  const filterEl = calls.created.find((n) => n.className === "modal__filter");
  const confirm = calls.created.find((n) => n.textContent === "File this purchase");
  body.children[0].handlers.click();
  check("a chosen row arms the confirm", confirm.disabled === false);
  filterEl.value = "audioslave";
  filterEl.handlers.input();
  check("filtering narrows to what was typed",
    body.children.length === 1 && titleOf(body.children[0]) === "Like a Stone",
    `${body.children.length} rows`);
  check("and disarms a choice the filter just hid", confirm.disabled === true);
}

// --- 4c. a working claim says which part of the work it is on --------------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", runTimers: true,
    respond: (m) => {
      if (m.type === "app-claim") return { ok: true, jobId: 9 };
      if (m.type === "app-job") return { ok: true, job: { state: "running", phase: "download", phase_text: "Downloading the file." } };
      return { ok: true, item: {} };
    },
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const primary = calls.created.find((n) => n.className === "btn btn-primary");
  await primary.handlers.click();
  for (let i = 0; i < 4; i++) await tick();
  const meta = calls.created.find((n) => n.className === "meta");
  check("the app's own sentence for the phase is what is shown",
    meta && meta.textContent === "Downloading the file.", meta && meta.textContent);
  check("a claim still working stays unclickable", primary.disabled === true);
  // Split rather than startsWith: the class is "progress" on its own when the
  // animation is off, and a prefix test would also catch "progress__bar".
  const progress = calls.created.find((n) => n.className.split(" ")[0] === "progress");
  const bar = calls.created.find((n) => n.className.startsWith("bar"));
  check("work in flight runs the progress animation",
    progress && progress.className === "progress is-on", progress && progress.className);
  check("work in flight is not dressed as a failure",
    bar && bar.className === "bar", bar && bar.className);
}

// --- 4e. a dead store session offers a sign-in, not a pointless retry ------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", runTimers: true,
    respond: (m) => {
      if (m.type === "app-claim") return { ok: true, jobId: 21 };
      if (m.type === "app-job") {
        return { ok: true, job: { state: "failed", phase: "session",
                                  error_code: "signed_out",
                                  error: "Qobuz session is not signed in" } };
      }
      if (m.type === "signin") return { ok: true, tabId: 99 };
      return { ok: true, item: {} };
    },
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const primary = calls.created.find((n) => n.className === "btn btn-primary");
  await primary.handlers.click();
  for (let i = 0; i < 6; i++) await tick();
  check("a dead session offers the sign-in", primary.textContent === "Sign in to Qobuz",
    primary.textContent);

  await primary.handlers.click();
  await tick();
  check("pressing it asks the worker for the sign-in page, not another claim",
    calls.messages.some((m) => m.type === "signin" && m.key === "library-wishlist/qobuz")
      && calls.messages.filter((m) => m.type === "app-claim").length === 1,
    JSON.stringify(calls.messages.map((m) => m.type)));
  check("and then it becomes the retry, since only they know it worked",
    primary.textContent === "Try again", primary.textContent);
}

// --- 5. a lookalike hostname is not a store -------------------------------
//
// notqobuz.com.evil.example ends with "qobuz.com" as a plain substring, and is
// exactly the host that would be registered to try it. The configured domain
// has to match the hostname outright or on a dot boundary.
//
// This used to build a bar and then decline to claim from it. It now refuses
// earlier: with no configured shop for the host there is nothing to draw, so
// the check is that the page is left completely alone, which is a stronger
// statement than the one it replaced.
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "notqobuz.com.evil.example",
    respond: () => ({ ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  check("lookalike host builds no bar", calls.created.length === 0, `created=${calls.created.length}`);
  check("lookalike host sends no claim",
    !calls.messages.some((m) => m.type === "app-claim"), JSON.stringify(calls.messages));
  check("lookalike host does not even ask the app about the item",
    calls.messages.length === 0, JSON.stringify(calls.messages));
}

// --- 5a. the bar wears the connected app's name, not a built-in one --------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com",
    config: [{
      profileId: "sanerbox", appName: "Sanerbox", marker: "lw",
      stores: [{ id: "qobuz", label: "Qobuz", domain: "qobuz.com" }],
    }],
    respond: () => ({ ok: true, item: { subtitle: "A", title: "B" } }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const texts = calls.created.map((n) => n.textContent).join(" | ");
  check("the bar is branded with the app that asked for it",
    texts.includes("Sanerbox"), texts.slice(0, 200));
  check("no app name is baked into the extension",
    !texts.includes("Library Wishlist"), texts.slice(0, 200));
  check("the way back names that app too",
    texts.includes("Back to Sanerbox"), texts.slice(0, 200));
}

// --- 5b. a shop a profile does not name is left alone ----------------------
//
// The same refusal, arrived at differently: the host is a real shop, but no
// installed profile asked for it. Nothing about the page changes.
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.deezer.com",
    respond: () => ({ ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  check("an unconfigured shop builds no bar", calls.created.length === 0, `created=${calls.created.length}`);
  check("an unconfigured shop still watches for a marker arriving later",
    calls.listeners.includes("hashchange"));
}

// --- 5c. with no app connected at all, the extension is invisible ----------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", config: [],
    respond: () => ({ ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  check("no connected app means no bar", calls.created.length === 0, `created=${calls.created.length}`);
  check("no connected app means no traffic", calls.messages.length === 0,
    JSON.stringify(calls.messages));
}

// --- 6. a dead service worker is explained, not swallowed ------------------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com",
    respond: () => { throw new Error("Receiving end does not exist."); },
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const meta = calls.created.find((n) => n.className === "meta");
  check("a dead worker leaves a sentence on the bar",
    meta && /extension isn't responding/.test(meta.textContent), meta && meta.textContent);
}

// --- 7. "back to the wishlist" reports what it can observe -----------------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", referrer: "http://localhost:5173/",
    respond: (m) => (m.type === "app-return" ? { ok: true, action: "back" } : { ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const returnBtn = calls.created.find((n) => n.className === "btn btn-return");
  returnBtn.handlers.click();
  await tick();
  check("the return message carries the referrer",
    calls.messages.some((m) => m.type === "app-return" && m.referrer === "http://localhost:5173/"),
    JSON.stringify(calls.messages));
  check("the return message says whether going back is still an option",
    calls.messages.some((m) => m.type === "app-return" && m.canGoBack === true),
    JSON.stringify(calls.messages));
}

// --- 8. action:"back" goes back exactly once --------------------------------
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", referrer: "http://localhost:5173/",
    respond: (m) => (m.type === "app-return" ? { ok: true, action: "back" } : { ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const returnBtn = calls.created.find((n) => n.className === "btn btn-return");
  returnBtn.handlers.click();
  await tick();
  check("action:back calls history.back() exactly once", calls.backCalls === 1, `backCalls=${calls.backCalls}`);
}

// --- 9. action:"focused" means the worker already acted, banner does nothing
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", referrer: "http://localhost:5173/",
    respond: (m) => (m.type === "app-return" ? { ok: true, action: "focused" } : { ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const returnBtn = calls.created.find((n) => n.className === "btn btn-return");
  returnBtn.handlers.click();
  await tick();
  check("action:focused calls history.back() zero times", calls.backCalls === 0, `backCalls=${calls.backCalls}`);
}

// --- 10. the marker-gone guard: worker says "back" but we've since --------
//         moved on, so going back is off the table -------------------------
{
  const { sandbox, calls, location } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", referrer: "http://localhost:5173/",
    // Mirrors what background.js does with the pair: it takes "back" off the
    // table when the caller says it cannot, whatever the referrer says.
    // Answering "opened" distinctly is how this proves the tab path really
    // ran, rather than only that history.back() did not.
    respond: (m) => (m.type === "app-return"
      ? { ok: true, action: m.canGoBack === false ? "opened" : "back" }
      : { ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  // Stand-in for Qobuz's own SPA routing rewriting the hash as the buyer
  // browses further into the store after the bar went up - see the comment
  // on handleReturn in banner.js for why this is the guard's only signal.
  location.hash = "#some-other-route";
  const returnBtn = calls.created.find((n) => n.className === "btn btn-return");
  returnBtn.handlers.click();
  await tick();
  const returns = calls.messages.filter((m) => m.type === "app-return");
  check("marker gone: no history.back() even though the referrer still matches",
    calls.backCalls === 0, `backCalls=${calls.backCalls}`);
  check("marker gone: says so rather than misreporting the referrer",
    returns.length === 1 && returns[0].canGoBack === false
      && returns[0].referrer === "http://localhost:5173/",
    JSON.stringify(returns));
}

// --- 11. ok:false leaves the sentence on the bar, and the bar itself up ---
{
  const { sandbox, calls } = makeContext({
    hash: "#lw=7", hostname: "www.qobuz.com", referrer: "http://localhost:5173/",
    respond: (m) => (m.type === "app-return"
      ? { ok: false, error: "No wishlist address is configured." }
      : { ok: true, item: {} }),
  });
  vm.runInNewContext(SRC, sandbox);
  await tick();
  const returnBtn = calls.created.find((n) => n.className === "btn btn-return");
  returnBtn.handlers.click();
  await tick();
  const meta = calls.created.find((n) => n.className === "meta");
  check("a failed return puts the worker's sentence on the bar",
    meta && meta.textContent === "No wishlist address is configured.", meta && meta.textContent);
  // Literal, not imported: HOST_ID lives inside banner.js's IIFE scope,
  // invisible from here the same way readTrackId and the rest are - this
  // mirrors it rather than reaching in for it.
  const host = calls.created.find((n) => n.id === "lw-return-banner-host");
  check("a failed return leaves the bar in place", host && !host.removed, host);
}

let failed = 0;
for (const r of results) {
  if (!r.pass) failed++;
  console.log(`${r.pass ? "ok  " : "FAIL"}  ${r.name}${r.pass ? "" : "   <- " + r.detail}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
