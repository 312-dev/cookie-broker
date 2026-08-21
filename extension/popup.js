// Popup: one row per binding, plus diagnostics.
//
// Everything on this page is built as nodes and written with textContent,
// never as markup. That is not style. A profile's `name` and a site's `label`
// arrive from a document fetched off the network, and the cookie names in the
// diagnostics come from whatever sites the browser has visited. This page is
// an extension page with the full extension API behind it, so a string from
// either source reaching innerHTML is script execution in the one context that
// can read every cookie the extension is permitted to see.

const CLASS = { ok: "ok", error: "err", "logged-out": "out", unconfigured: "err" };
const LABEL = {
  ok: "synced",
  error: "error",
  "logged-out": "logged out",
  unconfigured: "no token",
};

function ago(iso) {
  if (!iso) return "never";
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h ago`;
  return `${Math.round(secs / 86400)}d ago`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// A sync writes one storage status per binding, each firing onChanged (see
// the listener at the bottom of this file) on top of the sync button's own
// explicit call below -- so several renders can be in flight together. Each
// one clears the list before its own `await`, so without this guard an
// earlier-started render can still land after a later one and append a
// second copy of every row on top of what the later render already drew.
// A generation counter lets a render recognize it's been superseded and
// bail before touching the DOM, rather than trying to serialize the calls.
let renderGeneration = 0;

async function render() {
  const generation = ++renderGeneration;
  const host = document.getElementById("sites");

  const res = await chrome.runtime.sendMessage({ type: "status" });
  if (generation !== renderGeneration) return; // a newer render has since started

  host.textContent = "";
  const sites = (res && res.sites) || [];

  if (!sites.length) {
    host.append(el("p", "empty", "No apps connected yet. Open settings to connect one."));
    return;
  }

  for (const entry of sites) {
    const st = entry.status || {};
    const code = st.code || "idle";

    const box = el("div", "site");
    const name = el("div", "name");
    // The profile is named alongside the site because two profiles can want
    // the same site, and two rows for the same shop with different states
    // would be unreadable.
    name.append(el("span", "", `${entry.label} - ${entry.profileName}`));
    name.append(el("span", `pill ${CLASS[code] || "idle"}`, LABEL[code] || "idle"));
    box.append(name);

    if (st.message) box.append(el("div", "msg", st.message));

    const meta = [
      `last push ${ago(st.at)}`,
      st.cookieCount ? `${st.cookieCount} cookies` : null,
      // The receiver's own verdict, which is a live probe rather than a
      // record of what it was handed.
      st.serverSession ? `server: ${st.serverSession}` : null,
      st.target ? st.target.replace(/^https?:\/\//, "") : null,
    ].filter(Boolean);
    box.append(el("div", "meta", meta.join(" · ")));

    // Offered on the receiver's verdict, not on the cookie being absent: a
    // session cookie can be present and mean nothing, which is exactly the
    // state worth offering a sign-in for.
    const dead = code === "logged-out" || (code === "ok" && st.serverSession && st.serverSession !== "live");
    if (entry.canSignIn && dead) {
      const button = el("button", "text signin", `Sign in to ${entry.label}`);
      button.addEventListener("click", async () => {
        button.disabled = true;
        const r = await chrome.runtime.sendMessage({ type: "signin", key: entry.key });
        if (r && !r.ok) {
          box.append(el("div", "msg", r.error));
          button.disabled = false;
        }
      });
      box.append(button);
    }

    host.append(box);
  }
}

// openOptionsPage rather than a link to options.html: it respects however the
// options page is declared, and reuses an already-open one instead of stacking
// a second copy every time the gear is clicked.
document.getElementById("settings").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  // A popup that stays open behind a newly focused tab is a popup the reader
  // has to dismiss by hand.
  window.close();
});

document.getElementById("sync").addEventListener("click", async () => {
  document.getElementById("note").textContent = "syncing...";
  await chrome.runtime.sendMessage({ type: "push" });
  document.getElementById("note").textContent = "";
  render();
});

document.getElementById("diag").addEventListener("click", async () => {
  const out = document.getElementById("diagout");
  out.textContent = "checking...";
  const res = await chrome.runtime.sendMessage({ type: "diagnose" });
  const results = (res && res.results) || [];

  out.textContent = "";
  if (!results.length) {
    out.append(el("div", "", res && res.error ? res.error : "Nothing connected to check."));
    return;
  }

  // Each line is a node, so a cookie named `<img onerror=...>` is displayed as
  // that text rather than parsed as markup.
  const line = (text, mark) => {
    const div = el("div");
    if (mark !== undefined) div.append(el("span", mark ? "good" : "bad", mark ? "OK  " : "BAD "));
    div.append(document.createTextNode(text));
    out.append(div);
  };

  for (const r of results) {
    out.append(el("div", "", `${r.label} - ${r.profile}`));
    line("permissions granted", r.permitted);
    line("token configured", r.tokenSet);
    line(
      `${r.requiredCookie} visible (${r.cookiesAtUrl} at url, ${r.cookiesAtDomain} at domain)`,
      r.requiredFound,
    );
    if (r.reachable) line(`receiver reachable (HTTP ${r.reachStatus})`, true);
    else line(`receiver unreachable: ${r.reachError}`, false);
    line(`    target ${r.ingestUrl}`);
    if (r.names && r.names.length) line(`    sees: ${r.names.join(", ")}`);
    // Called out separately because these are the ones that exist and are
    // still never pushed, which is the hardest state to spot from a count.
    if (r.onlyAtDomain && r.onlyAtDomain.length) {
      line(`    not sent to ${r.cookieUrl || "the read url"}: ${r.onlyAtDomain.join(", ")}`);
    }
    out.append(el("div", "", ""));
  }
});

chrome.storage.onChanged.addListener(render);
render();
