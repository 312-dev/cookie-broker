// Store return banner - content script.
//
// Role: turn "buy at the store, then remember to go back and click I bought
// it" into one button on the store page itself. That second trip is the step
// people forget, and an unclaimed purchase is a file that never downloads.
// See ../../docs/store-return-banner.md for the shape this implements.
//
// Classic script, not a module (see manifest.json content_scripts): it can
// import nothing, so the store-id matching below is a deliberately small
// re-implementation of the same registrable-domain rule, not a shortcut.
//
// Wrapped in an IIFE so an early `return` can bail out cleanly - a bare
// top-level `return` is a syntax error in a classic script.
(async function () {
  "use strict";

  const HOST_ID = "lw-return-banner-host";

  // A claim is queued rather than run inline, so "claimed" is the start of the
  // work and not the end of it. These are the app's own claim phases (see
  // CLAIM_PHASES in libwish/jobs.py), said in words that mean something to the
  // person who just bought the record rather than to the queue.
  const PHASE_TEXT = {
    session: "Checking your store session.",
    enumerate: "Looking through your purchases.",
    match: "Matching your purchase to this track.",
    download: "Downloading the file.",
    verify: "Checking the file is what it claims to be.",
  };

  const POLL_MS = 1500;
  // Roughly three minutes. A claim that has neither finished nor failed by
  // then has stopped reporting, and a bar that polls a shop's tab forever is
  // worse than one that stops and says nothing more.
  const POLL_LIMIT = 120;
  // One source of truth: the bar's own height, and the distance the page below
  // it is pushed down. They have to agree or the bar covers content or floats
  // over a gap.
  const BAR_H = 44;

  // ---------------------------------------------------------------------
  // configuration
  //
  // None of this is known here. Which shop this is, what the app is called,
  // and which fragment key marks an item all come from the installed profile,
  // and the worker answers with them before anything is drawn. That is what
  // lets a second app be connected without editing this file: the profile
  // carries the configuration, and the behaviour stays here.
  // ---------------------------------------------------------------------

  let config = null;

  // Read straight from storage rather than asked over a message. A content
  // script may read chrome.storage directly, and a message cannot be sent
  // without waking the service worker, which would mean waking it on every
  // page of every shop any profile mentions, almost always to be told there
  // is no marker and nothing to do.
  //
  // The hostname is matched the careful way, exact or on a dot boundary. A
  // plain includes("qobuz.com") would also match notqobuz.com.evil.example,
  // which is precisely the host that would try it.
  async function loadConfig() {
    let apps = [];
    try {
      apps = (await chrome.storage.local.get("banner:config"))["banner:config"] || [];
    } catch (e) {
      return null; // extension reloaded out from under this page
    }
    const host = location.hostname.toLowerCase();
    for (const app of apps) {
      for (const store of app.stores || []) {
        const d = (store.domain || "").toLowerCase();
        if (!d) continue;
        if (host === d || host.endsWith(`.${d}`)) {
          return {
            profileId: app.profileId, appName: app.appName, marker: app.marker,
            storeId: store.id, storeLabel: store.label,
          };
        }
      }
    }
    return null;
  }

  // The app appends #<marker>=<id> (possibly after other fragment keys) to the
  // redirect URL it sends the buyer to. An absent or non-numeric value is
  // treated the same as "no marker" - this is what makes the fallback need no
  // code: visit the shop on your own, and .get() is null, full stop.
  function readTrackId() {
    if (!config) return null;
    const raw = new URLSearchParams(location.hash.slice(1)).get(config.marker);
    if (raw === null) return null;
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  // A tiny stroked icon, built through the DOM. createElementNS rather than
  // createElement because an <svg> made in the HTML namespace parses but never
  // renders, which is a silent failure rather than an error.
  function svg(viewBox, paths) {
    const NS = "http://www.w3.org/2000/svg";
    const root = document.createElementNS(NS, "svg");
    root.setAttribute("viewBox", viewBox);
    root.setAttribute("fill", "none");
    root.setAttribute("stroke", "currentColor");
    root.setAttribute("stroke-width", "2");
    root.setAttribute("stroke-linecap", "round");
    root.setAttribute("stroke-linejoin", "round");
    root.setAttribute("aria-hidden", "true");
    for (const d of paths) {
      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", d);
      root.append(path);
    }
    return root;
  }

  // ---------------------------------------------------------------------
  // background messaging
  //
  // sendMessage() normally resolves with whatever the background handler
  // returns, {ok:true,...} or {ok:false,error}. It REJECTS instead when
  // there is no live receiver at all - the service worker crashed or Chrome
  // could not wake it - and a raw rejection is a different shape than every
  // caller below is written to handle. Catch it once here and repackage it
  // in the same {ok:false,error} shape, so every caller has exactly one
  // failure path regardless of which end broke.
  // ---------------------------------------------------------------------

  const NO_ANSWER = {
    ok: false,
    error: "The extension isn't responding. Try reloading the page.",
  };

  async function sendMessage(msg) {
    try {
      // A listener that returns without ever calling sendResponse resolves
      // this to undefined rather than rejecting, and every caller below reads
      // .ok straight off the result. Falling back here keeps that from
      // becoming a TypeError thrown inside a click handler, where nothing
      // would show it to the buyer.
      return (await chrome.runtime.sendMessage(msg)) || NO_ANSWER;
    } catch (e) {
      return NO_ANSWER;
    }
  }

  // ---------------------------------------------------------------------
  // "back to the wishlist"
  //
  // Two different things can happen when the buyer clicks this, and only the
  // background worker can tell them apart: it knows the app's own address,
  // which the referrer check needs, and this content script never does (see
  // the background-messaging comment above for why nothing here reaches the
  // app directly). So the banner reports what it can observe - document.
  // referrer - and lets the worker choose between history.back() and
  // focusing or opening an app tab.
  // ---------------------------------------------------------------------

  async function handleReturn() {
    // Going back is one history step, and one step is the wishlist only
    // while the buyer is still on the page they landed on. Qobuz is a
    // single-page app (see readTrackId above), so browsing three items deep
    // never reloads the document and never changes document.referrer; going
    // back then lands on an intermediate store page rather than the list.
    //
    // The #lw=<id> marker is the one thing that does move, because the app
    // put it in the hash on arrival and the store's own routing rewrites the
    // hash as the buyer navigates. Treating its presence as "still the
    // landing page" is a proxy and not a proof: a store could rewrite its
    // hash without going anywhere and fool this in either direction. It is
    // the only signal a content script has.
    //
    // The worker judges the other half, whether the referrer is the app at
    // all, because the app's address lives over there. Both have to hold.
    const res = await sendMessage({
      type: "app-return", profileId: config.profileId,
      referrer: document.referrer,
      canGoBack: readTrackId() !== null,
    });
    // Nothing follows the call deliberately: it unloads this document, so
    // any state this function set afterwards could never be seen.
    if (res.ok && res.action === "back") history.back();
    return res;
  }

  // ---------------------------------------------------------------------
  // entry
  // ---------------------------------------------------------------------

  // Asked on every shop page this is registered for, before the marker can
  // even be read, since the marker is part of the answer. An app that has
  // since been removed answers "not configured" and this does nothing at all,
  // which is also what a stale content script from a removed profile does
  // until Chrome tears it down.
  // Declared before the early return below, not after it. onHashChange reads
  // this, and the no-config path registers that listener and returns without
  // ever reaching a declaration placed further down: `let` would leave it in
  // the temporal dead zone for the whole life of the page, so the first hash
  // change on a shop with no app would throw instead of doing nothing.
  let trackId = null;

  // A marker is `key=value` in the fragment, so a hash with no `=` in it
  // cannot be carrying one. Checked before anything else so that browsing a
  // shop normally costs nothing at all: no storage read, no message, no DOM.
  // The hashchange listener picks up a marker that arrives later.
  if (location.hash.includes("=")) config = await loadConfig();
  if (config === null) {
    window.addEventListener("hashchange", onHashChange);
    return;
  }

  trackId = readTrackId();

  if (trackId === null) {
    // Qobuz is a single-page app: the tab can be sitting on qobuz.com with
    // no marker at load and pick one up later purely via a hash change, with
    // no navigation and so no fresh content-script injection to catch it.
    // This listener is the ONLY thing that runs when there is no marker -
    // no DOM, no message to the background - so a bookmark visit to the
    // store looks exactly like it does without the extension installed.
    window.addEventListener("hashchange", onHashChange);
    return;
  }

  showBanner(trackId);

  async function onHashChange() {
    // Once the bar is up it stays until the buyer dismisses or claims it;
    // it must not blink out because a later in-store click changed the
    // fragment again. This also means the listener only ever fires the
    // showBanner path once per page - after that it is a no-op forever.
    if (trackId !== null) return;
    // A shop that is a single-page app rewrites its own fragment constantly,
    // so this is reached on pages that never had a marker and never will.
    // The config is fetched on the first hash that could carry one, and kept.
    if (config === null && location.hash.includes("=")) config = await loadConfig();
    if (config === null) return;
    const id = readTrackId();
    if (id === null) return;
    trackId = id;
    showBanner(trackId);
  }

  // ---------------------------------------------------------------------
  // banner
  // ---------------------------------------------------------------------

  function showBanner(id) {
    // Defense in depth against a second injection landing on a page that
    // already has a bar: if the extension reloads (a new build, or dev
    // "Reload") while this tab stays open, Chrome can leave the old content
    // script's listeners live in a stale, disconnected context alongside a
    // freshly injected one for the same document. Both would see the same
    // marker. Checking for the host element rather than a module-scope flag
    // catches that case too, since the two copies do not share scope.
    if (document.documentElement.querySelector("#" + HOST_ID)) return;

    // Resolved by the worker from the profile's own site list, never from
    // anything this page said about itself, so a shop cannot claim to be a
    // different shop in order to be offered a different account's purchases.
    const storeId = config.storeId;
    const storeLabel = config.storeLabel || storeId || "the shop";

    const state = {
      phase: "loading", // loading -> ready -> claiming -> claimed | error
      track: null, // {artist, title} once fetched; independent of phase
      trackError: "",
      message: "",
      jobId: null,
      job: null, // the last job row read back, once a claim is queued
      signInPrompted: false, // they have been sent to the store's sign-in form
    };
    // Set by removeBanner so the poll below stops instead of talking to a bar
    // that is no longer on the page.
    let dismissed = false;

    const host = document.createElement("div");
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: "open" });

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(bannerCss());
    shadow.adoptedStyleSheets = [sheet];

    const bar = document.createElement("div");
    bar.className = "bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", `${config.appName} purchase helper`);

    const word = document.createElement("span");
    word.className = "word";
    // The connected app's own name, out of its profile. Hardcoding one here
    // meant every app's bar was branded as whichever app happened to be built
    // against first.
    word.textContent = config.appName;

    // Drawn rather than fetched: an icon file would be a subresource, and the
    // store's CSP decides whether our subresources load. Built with the same
    // 2px stroke the app's own icon set uses, so it reads as the same family.
    const warn = svg("0 0 24 24", [
      "M12 3 L22 20 L2 20 Z",
      "M12 10 L12 14",
      "M12 17 L12 17.01",
    ]);
    warn.setAttribute("class", "warn");

    const meta = document.createElement("span");
    meta.className = "meta";
    // The one region whose text changes on its own (track details arriving,
    // claim progress, an error) - aria-live is what makes a screen reader
    // announce that without the buyer needing to refocus anything.
    meta.setAttribute("aria-live", "polite");
    meta.setAttribute("aria-atomic", "true");

    const actions = document.createElement("div");
    actions.className = "actions";

    const returnBtn = document.createElement("button");
    returnBtn.type = "button";
    returnBtn.className = "btn btn-return";
    returnBtn.textContent = `Back to ${config.appName}`;

    const primaryBtn = document.createElement("button");
    primaryBtn.type = "button";
    primaryBtn.className = "btn btn-primary";

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "btn btn-dismiss";
    dismissBtn.textContent = "×";
    dismissBtn.setAttribute("aria-label", "Dismiss");

    // An indeterminate sliver along the bar's own bottom edge. Indeterminate
    // because the app reports which phase a claim is in, never how far
    // through it is, and a bar that fills to a percentage nobody measured is
    // a lie told smoothly.
    const progress = document.createElement("div");
    progress.className = "progress";
    const progressBar = document.createElement("span");
    progressBar.className = "progress__bar";
    progress.append(progressBar);

    actions.append(returnBtn, primaryBtn, dismissBtn);
    bar.append(warn, word, meta, actions, progress);
    shadow.append(bar);

    // ---------------------------------------------------------------------
    // the picker
    //
    // Lives in the shadow root beside the bar rather than on the wishlist,
    // because the reader is standing in the shop with the purchase in front
    // of them and sending them elsewhere to name it is the round trip this
    // whole feature exists to remove.
    // ---------------------------------------------------------------------

    const modal = document.createElement("div");
    modal.className = "modal";
    modal.hidden = true;

    const panel = document.createElement("div");
    panel.className = "modal__panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", "lw-modal-title");

    const modalTitle = document.createElement("h2");
    modalTitle.className = "modal__title";
    modalTitle.id = "lw-modal-title";
    modalTitle.textContent = "Which purchase is this?";

    const modalLede = document.createElement("p");
    modalLede.className = "modal__lede";

    const filter = document.createElement("input");
    filter.className = "modal__filter";
    filter.type = "search";
    filter.setAttribute("placeholder", "Filter by title, artist or release");
    filter.setAttribute("aria-label", "Filter your purchases");

    const modalBody = document.createElement("div");
    modalBody.className = "modal__body";
    modalBody.setAttribute("role", "listbox");
    modalBody.setAttribute("aria-label", "Your purchases");

    const modalNote = document.createElement("p");
    modalNote.className = "modal__note";

    const modalFoot = document.createElement("div");
    modalFoot.className = "modal__foot";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-quiet";
    cancelBtn.textContent = "Cancel";

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "btn btn-primary";
    confirmBtn.textContent = "File this purchase";
    confirmBtn.disabled = true;

    modalFoot.append(cancelBtn, confirmBtn);
    panel.append(modalTitle, modalLede, filter, modalBody, modalNote, modalFoot);
    modal.append(panel);
    shadow.append(modal);
    // The bar is fixed, so on its own it would sit on top of whatever the shop
    // draws at the very top of the page and hide it: on Qobuz that is the
    // logo. Pushing the root element down by the bar's height gives the page
    // its first 44px back.
    //
    // What this does NOT move is a shop whose own header is position:fixed,
    // because a fixed element is placed against the viewport rather than the
    // document. Neither store does that today (measured on Qobuz: its header
    // is in normal flow). If one starts to, the bar overlapping a header is a
    // better failure than a page shifted twice or one that cannot scroll back.
    const previousMargin = {
      value: document.documentElement.style.getPropertyValue("margin-top"),
      priority: document.documentElement.style.getPropertyPriority("margin-top"),
    };
    // `important` because a shop is free to declare its own html margin, and
    // ours has to win or the page keeps its content hidden under the bar.
    document.documentElement.style.setProperty("margin-top", `${BAR_H}px`, "important");

    // documentElement, not body: an SPA can swap out <body> wholesale on a
    // route change, which would silently detach a bar hung off it.
    document.documentElement.append(host);

    // Every path that takes the bar away goes through here. Leaving the page
    // offset by 44px after the bar is gone would be a gap at the top of a shop
    // that nothing on the page explains and nothing but a reload clears.
    function removeBanner() {
      if (previousMargin.value) {
        document.documentElement.style.setProperty(
          "margin-top", previousMargin.value, previousMargin.priority);
      } else {
        document.documentElement.style.removeProperty("margin-top");
      }
      dismissed = true;
      host.remove();
    }

    function render() {
      meta.textContent = metaText();

      // A refused claim is worth offering again: the usual cause is claiming
      // before the shop has finished recording the purchase, and the fix is
      // to press it a minute later. A claim still working is not.
      const refused = state.job && state.job.state === "failed";

      // A claim that failed because the app's copy of the store session is
      // dead is not a claim to retry: pressing it again fails the same way
      // until someone signs in. Offer that instead, and go back to offering
      // the retry once they have been sent there, because only they can tell
      // us the sign-in worked.
      const signedOut = Boolean(refused && state.job.error_code === "signed_out"
        && !state.signInPrompted);

      // A failure has to survive not being read. The buyer is on a shop's
      // page doing something else, the bar is 44px of a page they did not
      // come here to look at, and a grey line of text in it is exactly the
      // thing that gets skimmed past. So the whole bar goes to the app's
      // failure red, which is reserved for this and nothing else, and stays
      // that way until it is dealt with: nothing dismisses it on a timer.
      const failed = refused || state.phase === "error";

      // A refusal reached at the `match` phase means the store listed
      // purchases and none of them scored high enough. That is the one
      // failure a person can settle themselves, by pointing at the purchase
      // on the wishlist, so the way back stops being an exit and becomes the
      // fix. A refusal at `enumerate` found nothing to point at and gets no
      // such offer.
      const pickable = Boolean(refused && state.job.phase === "match");
      bar.className = failed ? "bar is-failed" : "bar";
      // assertive, not polite: a polite region waits for a pause that may
      // never come while someone is reading a store page.
      meta.setAttribute("aria-live", failed ? "assertive" : "polite");

      // On while anything is actually in flight, and only then. A looping
      // animation with nothing behind it teaches people to ignore the next
      // one that means something.
      const working =
        state.phase === "loading" ||
        state.phase === "claiming" ||
        (state.phase === "claimed" && !failed
          && !(state.job && state.job.state === "finished"));
      progress.className = working ? "progress is-on" : "progress";
      const busy = (state.phase === "claiming" || state.phase === "claimed") && !refused;
      primaryBtn.disabled = busy;
      primaryBtn.textContent =
        state.phase === "claiming"
          ? "Claiming..."
          : signedOut
            ? `Sign in to ${storeLabel}`
            : pickable
              ? "Pick the purchase"
              : refused
                ? "Try again"
                : state.phase === "claimed"
                  ? "Claimed"
                  : "I bought it";

      // Once the claim is in, going back is the only thing left to do here,
      // so the bar leads with it rather than leaving it looking like the
      // secondary choice it was a moment ago. A failure leaves the emphasis on
      // the action that answers it, which is the picker or the retry.
      const lead = state.phase === "claimed" && !refused;
      returnBtn.className = lead ? "btn btn-return is-lead" : "btn btn-return";
    }

    function metaText() {
      switch (state.phase) {
        case "loading":
          return "Looking up this track.";
        case "claiming":
          return "Queuing the claim.";
        case "claimed":
          return state.job ? jobText(state.job) : "Claimed. Waiting for the queue.";
        case "error":
          // The background's own sentence, verbatim - it already says what
          // happened; restating it in different words would just be a
          // second, possibly conflicting, description of the same failure.
          return state.message;
        case "ready":
        default: {
          const t = state.track;
          if (t && typeof t.artist === "string" && typeof t.title === "string") {
            return `${t.artist} · ${t.title}`;
          }
          // The track lookup failing does not stop a claim from working -
          // the claim only needs the id and store, both already known - so
          // this is informational, not a reason to block the buttons.
          return state.trackError
            ? `Couldn't load the track details: ${state.trackError}`
            : "Ready to claim this purchase.";
        }
      }
    }

    function jobText(job) {
      if (job.state === "failed") {
        // The app's own refusal, verbatim: "Qobuz reports no purchases at
        // all" tells the buyer what to do next, and any wording invented
        // here would be a second account of a decision made elsewhere.
        return job.error || "The claim did not go through.";
      }
      if (job.state === "finished") return "Done. It is in your library.";
      if (job.state === "queued") return "Waiting for a free worker.";
      return PHASE_TEXT[job.phase] || "Working on it.";
    }

    // Reads the job back until it reaches a state it will not leave. The app
    // publishes these as events to its own page, but neither half of this
    // extension can listen: EventSource does not exist in a service worker,
    // and a content script opening one against another origin is a
    // cross-origin request the app sends no CORS headers for. Asking
    // repeatedly for one row is the plain way to get the same facts.
    async function followJob(jobId) {
      for (let i = 0; i < POLL_LIMIT; i++) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        if (dismissed) return;

        const res = await sendMessage({ type: "app-job", profileId: config.profileId, jobId });
        if (!res.ok) {
          // The claim itself was accepted, so this is a reporting failure and
          // not a failed purchase. Saying so is the difference between "we
          // lost sight of it" and "it was refused", which are very different
          // things to tell someone who has just paid for a record.
          state.job = { state: "running", phase: null };
          meta.textContent = `Claimed, but the status is unavailable: ${res.error}`;
          return;
        }

        state.job = res.job;
        render();
        if (res.job.state === "finished" || res.job.state === "failed") return;
      }
    }

    // ---------------------------------------------------------------------
    // picker behaviour
    // ---------------------------------------------------------------------

    let picked = null;
    let allPurchases = [];
    let hiddenOwned = 0;
    // Mirrors PURCHASE_LIMIT in appapi.js. A classic content script cannot
    // import it, and the number is only used to say "this list is capped".
    const PURCHASE_LIMIT = 200;

    function wanted() {
      const t = state.track;
      return t && t.artist && t.title ? `${t.artist} · ${t.title}` : "this track";
    }

    function setNote(text) {
      modalNote.textContent = text || "";
      modalNote.hidden = !text;
    }

    function closeModal() {
      modal.hidden = true;
      picked = null;
      // Back to the control that opened it, so a keyboard reader is not
      // dropped at the top of the shop's page.
      primaryBtn.focus();
    }

    async function openModal() {
      picked = null;
      confirmBtn.disabled = true;
      modal.hidden = false;
      modalLede.textContent =
        `Choose the purchase in your ${storeLabel} account that is ${wanted()}. `
        + "This files it without the usual check, so make sure it is the right one.";
      modalBody.textContent = "";
      setNote("Reading your purchases.");
      cancelBtn.focus();

      const res = await sendMessage({ type: "app-purchases", profileId: config.profileId, store: storeId });
      if (!res.ok) {
        setNote(res.error);
        return;
      }
      hiddenOwned = res.hiddenOwned || 0;
      if (!res.purchases.length) {
        setNote(hiddenOwned
          ? `Every purchase ${storeLabel} lists is already in your library.`
          : `No purchases came back from ${storeLabel}.`);
        return;
      }
      setNote("");
      // Kept whole so filtering never has to ask the store again.
      allPurchases = rankByLikeness(res.purchases);
      filter.value = "";
      renderPurchases();
    }

    // Words worth matching on, lowercased and stripped of the punctuation
    // that differs between a shop's spelling and a scrobble's.
    function words(text) {
      return String(text || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ")
        .split(/\s+/).filter((w) => w.length > 1);
    }

    // Most-likely-first, so the answer is usually the top row rather than
    // something to hunt for. This is a reading order and nothing more: the
    // matcher's own scoring is what this whole panel exists to overrule, so
    // scoring again here would be the same judgement in a smaller font.
    function rankByLikeness(purchases) {
      const want = new Set([...words(state.track && state.track.artist),
                            ...words(state.track && state.track.title)]);
      if (!want.size) return purchases.slice();
      const overlap = (p) => {
        const has = new Set([...words(p.title), ...words(p.artist), ...words(p.release_title)]);
        let n = 0;
        for (const w of want) if (has.has(w)) n++;
        return n;
      };
      return purchases.map((p, i) => ({ p, i, n: overlap(p) }))
        // The original index breaks ties, so equally likely purchases stay in
        // the order the store gave, which is newest first where it can.
        .sort((a, b) => (b.n - a.n) || (a.i - b.i))
        .map((x) => x.p);
    }

    function matchesFilter(p, query) {
      if (!query) return true;
      const hay = `${p.title || ""} ${p.artist || ""} ${p.release_title || ""}`.toLowerCase();
      return query.split(/\s+/).filter(Boolean).every((term) => hay.includes(term));
    }

    function renderPurchases() {
      const query = filter.value.trim().toLowerCase();
      const shown = allPurchases.filter((p) => matchesFilter(p, query));
      modalBody.textContent = "";

      if (!shown.length) {
        setNote(`Nothing matches "${filter.value.trim()}".`);
        confirmBtn.disabled = true;
        return;
      }
      // Always says how many of how many, and says plainly when the account
      // holds more than the app would hand over. A list that quietly stops at
      // its ceiling reads as "you never bought that".
      const capped = allPurchases.length >= PURCHASE_LIMIT;
      setNote([
        query ? `${shown.length} of ${allPurchases.length} purchases.` : `${allPurchases.length} purchases.`,
        capped ? `That is the most recent ${PURCHASE_LIMIT}, which is all the app will list.` : "Most likely first.",
        // Named rather than simply missing. A list that shrinks without
        // saying why reads as the shop having lost something.
        hiddenOwned ? `${hiddenOwned} already in your library ${hiddenOwned === 1 ? "is" : "are"} not shown.` : "",
      ].filter(Boolean).join(" "));

      for (const p of shown) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "modal__item";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", "false");

        const title = document.createElement("span");
        title.className = "modal__item-title";
        title.textContent = p.title || "Untitled";

        const sub = document.createElement("span");
        sub.className = "modal__item-sub";
        // Whatever the store gave, in the order a person scans it. A missing
        // field is left out rather than filled with a placeholder, so nothing
        // on screen is invented.
        sub.textContent = [p.artist, p.release_title,
          p.purchased_at ? new Date(p.purchased_at * 1000).toLocaleDateString() : null]
          .filter(Boolean).join(" · ");

        row.append(title, sub);
        row.addEventListener("click", () => {
          picked = p;
          for (const other of modalBody.querySelectorAll(".modal__item")) {
            other.setAttribute("aria-selected", other === row ? "true" : "false");
          }
          confirmBtn.disabled = false;
        });
        modalBody.append(row);
      }
    }

    confirmBtn.addEventListener("click", async () => {
      if (!picked || confirmBtn.disabled) return;
      confirmBtn.disabled = true;
      setNote("Filing it.");
      const res = await sendMessage({
        type: "app-pick", profileId: config.profileId, itemId: id, store: storeId,
        itemKey: picked.item_key, title: picked.title, artist: picked.artist,
      });
      if (!res.ok) {
        setNote(res.error);
        confirmBtn.disabled = false;
        return;
      }
      closeModal();
      // Straight back into the same reporting the ordinary claim gets, so a
      // hand-picked claim is followed to its outcome like any other.
      state.phase = "claimed";
      state.job = null;
      state.jobId = res.jobId;
      render();
      followJob(res.jobId);
    });

    filter.addEventListener("input", () => {
      // Filtering can hide whatever was chosen, and a confirm button armed
      // against a row nobody can see is how the wrong record gets filed.
      picked = null;
      confirmBtn.disabled = true;
      renderPurchases();
    });

    cancelBtn.addEventListener("click", closeModal);
    modal.addEventListener("click", (e) => {
      // The scrim, not the panel. Clicking inside must not close it.
      if (e.target === modal) closeModal();
    });
    // On the dialog rather than the whole shadow root: focus is moved inside
    // when it opens, so this catches Escape wherever the reader is within it,
    // without the bar's own controls answering a key meant for the shop.
    modal.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeModal();
    });

    render();

    loadTrack();
    async function loadTrack() {
      const res = await sendMessage({ type: "app-item", profileId: config.profileId, itemId: id });
      if (res.ok) {
        state.track = res.item;
      } else {
        state.trackError = res.error;
      }
      state.phase = "ready";
      render();
    }

    primaryBtn.addEventListener("click", async () => {
      // A refused claim is claimable again, so "claimed" alone does not close
      // this off; only a claim that is still in flight does. This mirrors the
      // `busy` test in render(), which is what decides whether the button is
      // even clickable.
      const refused = state.job && state.job.state === "failed";
      if (state.phase === "claiming" || (state.phase === "claimed" && !refused)) return;

      // The signed-out branch is not a claim at all. It sends the reader to
      // the store's sign-in form and stops: the worker closes that tab once
      // the receiver confirms the session is live again, and the button turns
      // back into the retry so the next press is the claim they came for.
      if (refused && state.job.error_code === "signed_out" && !state.signInPrompted) {
        const res = await sendMessage({
          type: "signin", key: `${config.profileId}/${storeId}`,
        });
        if (!res.ok) {
          state.phase = "error";
          state.message = res.error;
          render();
          return;
        }
        state.signInPrompted = true;
        render();
        return;
      }

      // A refusal the matcher reached by scoring is answered by naming the
      // purchase, not by scoring it again.
      if (refused && state.job.phase === "match") {
        openModal();
        return;
      }

      if (!storeId) {
        // Every match pattern in manifest.json is a known store, so this
        // should be unreachable in practice - it exists so an unrecognised
        // host fails with a plain sentence instead of a claim silently
        // missing its provider_id.
        state.phase = "error";
        state.message = "Can't tell which store this is from the page address.";
        render();
        return;
      }

      state.phase = "claiming";
      // A retry starts from nothing known, so the previous job's refusal must
      // not stay on screen describing the new one.
      state.job = null;
      render();

      const res = await sendMessage({ type: "app-claim", profileId: config.profileId, itemId: id, store: storeId });
      if (res.ok) {
        state.phase = "claimed";
        state.jobId = res.jobId;
        render();
        // Deliberately no auto-dismiss. Claiming is the moment the buyer is
        // most likely to want to leave the shop, and taking the bar away a
        // few seconds later takes the way back with it, stranding them on a
        // store page with nothing to click. It goes when they dismiss it or
        // when they follow it back to the list.
        followJob(res.jobId);
      } else {
        state.phase = "error";
        state.message = res.error;
        render();
      }
    });

    returnBtn.addEventListener("click", async () => {
      returnBtn.disabled = true;
      const res = await handleReturn();
      // Nothing to re-enable this button for on a successful "back": the
      // navigation it triggers unloads the document before this line's
      // effect would ever be seen. Left unconditional because it is also
      // exactly what the ok:false and focused/opened paths need.
      returnBtn.disabled = false;
      if (!res.ok) {
        state.phase = "error";
        state.message = res.error;
        render();
      }
    });

    dismissBtn.addEventListener("click", removeBanner);
  }

  // ---------------------------------------------------------------------
  // style
  //
  // No <style> element and no style="" attribute: the STORE's CSP governs
  // what we inject into ITS document, and style-src blocks both of those
  // regardless of what our own extension is allowed to do. A constructable
  // stylesheet is CSSOM, built and applied entirely through JS APIs, so it
  // is not something style-src has a hook for. `all: initial` on the
  // top-level selectors matters here too: the shadow root stops the store's
  // CSS *rules* from matching our elements, but ordinary CSS inheritance
  // (color, font-family, line-height...) still flows across the shadow
  // boundary from whatever the store's own html/body computed for
  // documentElement. Resetting to `initial` before setting our own values
  // is what makes the bar render the same on every page instead of
  // inheriting a shop's font and text color by accident.
  //
  // A function rather than a const so that the style can stay at the bottom
  // of the file where it reads best. showBanner() runs above, during the
  // IIFE's first pass, and a `const` declared down here would still be in its
  // temporal dead zone at that point: reading it throws, and it throws only
  // on the one path that matters, the one where a marker is present.
  // ---------------------------------------------------------------------

  function bannerCss() {
    // The app's own tokens, quoted from libwish/web/input.css. Archivo will
    // not be installed on a store page and cannot be loaded (see the CSP note
    // above), so the stack falls through to the system face; naming it costs
    // nothing and is correct on the rare machine that has it.
    const FONT = "Archivo, 'Helvetica Neue', Arial, sans-serif";
    const INK = "#1e2226";
    const SLEEVE = "#f7f7f3";
    const FADE = "#6a7078";
    const STAMP = "#5a2a7a";
    // The app's own failure colour, which its tokens reserve for failure and
    // nothing else. Using it here means a refusal looks the same on a shop's
    // page as it does on the row it came from.
    const FLAG = "#9e2b25";

    return `
    :host {
      all: initial;
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: ${BAR_H}px;
      z-index: 2147483647;
      display: block;
    }
    @media (prefers-reduced-motion: no-preference) {
      :host { animation: lw-slide-in 180ms ease-out; }
    }
    @keyframes lw-slide-in {
      from { transform: translateY(-100%); opacity: 0; }
      to { transform: none; opacity: 1; }
    }
    .bar {
      all: initial;
      box-sizing: border-box;
      position: relative;
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      height: 100%;
      padding: 0 14px;
      background: ${SLEEVE};
      border-bottom: 1px solid rgba(30, 34, 38, 0.15);
      font-family: ${FONT};
    }
    .bar.is-failed {
      background: ${FLAG};
      border-bottom-color: rgba(0, 0, 0, 0.25);
    }
    .bar.is-failed .word,
    .bar.is-failed .meta {
      color: ${SLEEVE};
    }

    .warn {
      display: none;
      flex: 0 0 auto;
      width: 17px;
      height: 17px;
      color: ${SLEEVE};
    }
    .bar.is-failed .warn { display: block; }

    /* Sits on the bar's own bottom edge rather than above the page, so it
       cannot be mistaken for something the shop is loading. */
    .progress {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 2px;
      overflow: hidden;
      opacity: 0;
    }
    .progress.is-on { opacity: 1; }
    .progress__bar {
      display: block;
      width: 38%;
      height: 100%;
      background: ${STAMP};
      transform: translateX(-100%);
    }
    .progress.is-on .progress__bar {
      animation: lw-indeterminate 1150ms linear infinite;
    }
    @keyframes lw-indeterminate {
      from { transform: translateX(-100%); }
      to { transform: translateX(300%); }
    }
    /* Reduced motion keeps the signal and drops the movement: a dimmed full
       width still says "working", which is the whole job of the sliver. */
    @media (prefers-reduced-motion: reduce) {
      .progress.is-on .progress__bar {
        animation: none;
        width: 100%;
        transform: none;
        opacity: 0.4;
      }
    }
    .word {
      flex: 0 0 auto;
      font-family: ${FONT};
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: ${FADE};
      white-space: nowrap;
    }
    .meta {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: ${FONT};
      font-size: 13px;
      font-weight: 600;
      color: ${INK};
    }
    .actions {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn {
      all: initial;
      box-sizing: border-box;
      font-family: ${FONT};
      font-size: 12px;
      font-weight: 600;
      line-height: 1;
      padding: 7px 12px;
      border-radius: 2px;
      border: 1px solid transparent;
      cursor: pointer;
      white-space: nowrap;
      text-align: center;
    }
    .btn:focus-visible {
      outline: 2px solid ${INK};
      outline-offset: 2px;
    }
    .btn:disabled {
      cursor: default;
      opacity: 0.55;
    }
    .btn-primary {
      background: ${STAMP};
      border-color: ${STAMP};
      color: ${SLEEVE};
    }
    .btn-primary:hover:not(:disabled) {
      opacity: 0.9;
    }
    /* A spent button goes quiet rather than dimming: a faded purple next to
       the live purple of the way back reads as two offers, one of which is
       broken. This one is a record of what happened, not an action. */
    .btn-primary:disabled {
      background: transparent;
      border-color: rgba(30, 34, 38, 0.28);
      color: ${FADE};
      opacity: 1;
    }
    .btn-return {
      background: transparent;
      border-color: rgba(30, 34, 38, 0.35);
      color: ${INK};
    }
    .btn-return:hover:not(:disabled) {
      background: rgba(30, 34, 38, 0.06);
    }
    /* After a claim there is one action left, so it takes the weight the
       "I bought it" button has just given up. */
    .btn-return.is-lead {
      background: ${STAMP};
      border-color: ${STAMP};
      color: ${SLEEVE};
    }
    .btn-return.is-lead:hover:not(:disabled) {
      background: ${STAMP};
      opacity: 0.9;
    }
    .btn-dismiss {
      background: transparent;
      border-color: transparent;
      color: ${FADE};
      padding: 7px 9px;
      font-size: 15px;
    }
    .btn-dismiss:hover {
      color: ${INK};
    }

    /* On the red bar every control is re-stated: the ink and purple above are
       chosen against a near-white ground and neither is legible on this one.

       These four selectors are deliberately MUTUALLY EXCLUSIVE, so no button
       can match two of them and no ordering question arises. Written any other
       way, a hover rule and a base rule land on the same specificity and the
       later one wins, which is how a solid white button turned translucent on
       hover and read as disabled. Each pair below is a base and its own hover,
       one specificity step apart, and the negations keep the sets apart. */

    /* Solid: the one action being offered. */
    .bar.is-failed .btn-primary,
    .bar.is-failed .btn-return.is-lead {
      background: ${SLEEVE};
      border-color: ${SLEEVE};
      color: ${FLAG};
    }
    .bar.is-failed .btn-primary:hover:not(:disabled),
    .bar.is-failed .btn-return.is-lead:hover:not(:disabled) {
      background: #ffffff;
      border-color: #ffffff;
    }

    /* Quiet: still available, not the point. */
    .bar.is-failed .btn-return:not(.is-lead) {
      background: transparent;
      border-color: rgba(247, 247, 243, 0.5);
      color: ${SLEEVE};
    }
    .bar.is-failed .btn-return:not(.is-lead):hover:not(:disabled) {
      background: rgba(247, 247, 243, 0.16);
      border-color: ${SLEEVE};
    }
    /* The picker. Fixed to the viewport, not the bar, because it is a
       decision rather than a status line and needs room to be read. */
    .modal {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: ${BAR_H + 16}px 16px 16px;
      background: rgba(30, 34, 38, 0.55);
      box-sizing: border-box;
    }
    .modal[hidden] { display: none; }
    .modal__panel {
      all: initial;
      box-sizing: border-box;
      display: block;
      width: 100%;
      max-width: 560px;
      max-height: calc(100vh - ${BAR_H + 32}px);
      overflow: auto;
      padding: 18px;
      background: ${SLEEVE};
      border: 1px solid rgba(30, 34, 38, 0.25);
      /* 4px against the controls' 2px: the container is the outer radius and
         a shared one would make the nesting read as a mistake. */
      border-radius: 4px;
      font-family: ${FONT};
      color: ${INK};
    }
    .modal__title {
      all: initial;
      display: block;
      font-family: ${FONT};
      font-size: 15px;
      font-weight: 700;
      color: ${INK};
    }
    .modal__lede {
      all: initial;
      display: block;
      margin: 6px 0 14px;
      font-family: ${FONT};
      font-size: 12px;
      line-height: 1.5;
      color: ${FADE};
    }
    .modal__filter {
      all: initial;
      box-sizing: border-box;
      display: block;
      width: 100%;
      margin: 0 0 10px;
      padding: 7px 9px;
      font-family: ${FONT};
      font-size: 12.5px;
      color: ${INK};
      background: #ffffff;
      border: 1px solid rgba(30, 34, 38, 0.28);
      border-radius: 2px;
    }
    .modal__filter:focus-visible { outline: 2px solid ${INK}; outline-offset: 1px; }
    .modal__body { display: block; max-height: 46vh; overflow: auto; }
    .modal__item {
      all: initial;
      box-sizing: border-box;
      display: block;
      width: 100%;
      padding: 9px 11px;
      margin-bottom: 6px;
      cursor: pointer;
      font-family: ${FONT};
      background: #ffffff;
      border: 1px solid rgba(30, 34, 38, 0.18);
      border-radius: 2px;
    }
    .modal__item:hover { border-color: rgba(30, 34, 38, 0.5); }
    .modal__item:focus-visible { outline: 2px solid ${INK}; outline-offset: 2px; }
    .modal__item[aria-selected="true"] {
      border-color: ${STAMP};
      box-shadow: inset 0 0 0 1px ${STAMP};
    }
    .modal__item-title {
      display: block;
      font-size: 13px;
      font-weight: 600;
      color: ${INK};
    }
    .modal__item-sub {
      display: block;
      margin-top: 2px;
      font-size: 11.5px;
      color: ${FADE};
    }
    .modal__note {
      all: initial;
      display: block;
      margin: 8px 0 0;
      font-family: ${FONT};
      font-size: 12px;
      color: ${FADE};
    }
    .modal__note[hidden] { display: none; }
    .modal__foot {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 16px;
    }
    .btn-quiet {
      background: transparent;
      border-color: rgba(30, 34, 38, 0.35);
      color: ${INK};
    }
    .btn-quiet:hover:not(:disabled) { background: rgba(30, 34, 38, 0.06); }

    .bar.is-failed .btn-dismiss {
      border-color: transparent;
      color: rgba(247, 247, 243, 0.75);
    }
    .bar.is-failed .btn-dismiss:hover { color: ${SLEEVE}; }
    .bar.is-failed .btn:focus-visible { outline-color: ${SLEEVE}; }
  `;
  }
})();
