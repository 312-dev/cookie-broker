// Options page: install a profile, and manage the ones already installed.
//
// The order of operations here is the security design, not a UI preference.
// Nothing is stored until Chrome has granted the permissions, and Chrome is
// not asked until the reader has seen the list of what will be asked for. A
// profile that is validated, then granted, then saved cannot end up installed
// with access nobody agreed to, and cannot end up holding a grant for a
// profile that was never installed.

import { parseProfile, requiredOrigins } from "./profile.js";
import {
  normaliseAddress, fetchProfile, saveProfile, listProfiles, removeProfile,
  getToken, setToken, hasPermissions, requestPermissions, WELL_KNOWN_PATH,
} from "./registry.js";
import { DEFAULT_BASE_URL, getAppBaseUrl } from "./appapi.js";

const $ = (id) => document.getElementById(id);

// What has been read but not yet installed. Held here rather than re-fetched
// on install so that the document granted is provably the document previewed:
// re-reading would let the address answer differently the second time.
let pending = null;

function note(el, text, kind = "") {
  el.textContent = text;
  el.className = `note ${kind}`;
}

// ---------------------------------------------------------------------------
// connect
// ---------------------------------------------------------------------------

function showTab(which) {
  const byAddress = which === "address";
  $("tab-address").setAttribute("aria-selected", String(byAddress));
  $("tab-paste").setAttribute("aria-selected", String(!byAddress));
  $("pane-address").hidden = !byAddress;
  $("pane-paste").hidden = byAddress;
}

$("tab-address").addEventListener("click", () => showTab("address"));
$("tab-paste").addEventListener("click", () => showTab("paste"));

function clearPreview() {
  pending = null;
  $("preview").hidden = true;
  $("cancel").hidden = true;
  $("load").disabled = false;
  $("token").value = "";
}

$("cancel").addEventListener("click", () => {
  clearPreview();
  note($("connect-note"), "");
});

function showPreview(profile, where) {
  pending = { profile, sourceUrl: where };
  $("preview-name").textContent = profile.name;
  $("preview-where").textContent = profile.receiver.origin;

  const grants = $("preview-grants");
  grants.textContent = "";
  for (const origin of requiredOrigins(profile)) {
    const li = document.createElement("li");
    li.textContent = origin;
    grants.append(li);
  }

  const auth = profile.receiver.auth;
  $("token").hidden = auth === "none";
  $("token-hint").textContent =
    auth === "none"
      ? "This app asks for no token."
      : auth === "cf-access"
        ? "Cloudflare Access service token, as client-id:client-secret."
        : "Sent as a bearer token. The app owner sets this; it is not in the profile.";
  if (auth === "none") $("token-hint").textContent = "This app asks for no token.";

  $("preview").hidden = false;
  $("cancel").hidden = false;
  $("load").disabled = true;
}

$("load").addEventListener("click", async () => {
  note($("connect-note"), "");
  try {
    if ($("pane-paste").hidden) {
      const origin = normaliseAddress($("address").value);
      // Reading the profile is itself a request to that origin, so the grant
      // for it has to come first. This is the first of the two prompts, and
      // it is the honest one to ask first: everything after it depends on
      // trusting what this address says about itself.
      const granted = await requestPermissions([`${origin}/*`]);
      if (!granted) {
        note($("connect-note"), `Without permission to contact ${origin}, its profile cannot be read.`, "bad");
        return;
      }
      note($("connect-note"), `Reading ${origin}${WELL_KNOWN_PATH} ...`);
      showPreview(await fetchProfile(origin), origin);
    } else {
      showPreview(parseProfile($("paste").value), "");
    }
    note($("connect-note"), "");
  } catch (e) {
    note($("connect-note"), e.message, "bad");
  }
});

$("install").addEventListener("click", async () => {
  if (!pending) return;
  const { profile, sourceUrl } = pending;
  try {
    const granted = await requestPermissions(requiredOrigins(profile));
    if (!granted) {
      note($("connect-note"), "Chrome refused, or the request was dismissed. Nothing was installed.", "bad");
      return;
    }
    // Saved only after the grant, so a dismissed prompt cannot leave a profile
    // installed that silently does nothing.
    await saveProfile(profile, { sourceUrl });
    if (!$("token").hidden) await setToken(profile.id, $("token").value);

    clearPreview();
    $("address").value = "";
    $("paste").value = "";
    note($("connect-note"), `${profile.name} installed.`, "good");
    await renderInstalled();
    chrome.runtime.sendMessage({ type: "push" });
  } catch (e) {
    note($("connect-note"), e.message, "bad");
  }
});

// ---------------------------------------------------------------------------
// installed
// ---------------------------------------------------------------------------

async function renderInstalled() {
  const host = $("installed");
  host.textContent = "";

  const { profiles, broken } = await listProfiles();

  if (!profiles.length && !broken.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "Nothing installed yet. Connect an app above.";
    host.append(p);
    return;
  }

  for (const profile of profiles) {
    const box = document.createElement("div");
    box.className = "profile";

    const title = document.createElement("h3");
    title.textContent = profile.name;
    const where = document.createElement("p");
    where.className = "where";
    where.textContent = profile.receiver.origin;
    box.append(title, where);

    const sites = document.createElement("ul");
    sites.className = "sites";
    for (const site of profile.sites) {
      const li = document.createElement("li");
      li.textContent = `${site.label} (${site.cookieDomain})`;
      sites.append(li);
    }
    box.append(sites);

    // Asked rather than remembered: a grant can be withdrawn from
    // chrome://extensions at any time, and the extension is not told.
    const permitted = await hasPermissions(profile);
    if (!permitted) {
      const warn = document.createElement("p");
      warn.className = "note bad";
      warn.textContent = "Chrome no longer holds the permissions this needs, so nothing is being pushed.";
      const fix = document.createElement("button");
      fix.textContent = "Ask again";
      fix.addEventListener("click", async () => {
        await requestPermissions(requiredOrigins(profile));
        await renderInstalled();
      });
      box.append(warn, fix);
    }

    if (profile.receiver.auth !== "none") {
      const label = document.createElement("label");
      label.textContent = "Token";
      label.htmlFor = `token-${profile.id}`;
      const input = document.createElement("input");
      input.type = "password";
      input.id = `token-${profile.id}`;
      input.autocomplete = "off";
      input.value = await getToken(profile.id);
      box.append(label, input);
    }

    const row = document.createElement("div");
    row.className = "row";

    const save = document.createElement("button");
    save.className = "primary";
    save.textContent = "Save & sync";
    save.addEventListener("click", async () => {
      const input = $(`token-${profile.id}`);
      if (input) await setToken(profile.id, input.value);
      save.textContent = "Saved, syncing...";
      await chrome.runtime.sendMessage({ type: "push" });
      save.textContent = "Save & sync";
    });

    const remove = document.createElement("button");
    remove.className = "danger";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      // The host permissions are left in place. Another profile may want the
      // same site, and revoking a shared grant on behalf of one of them
      // breaks the other with no message anywhere. They are removable from
      // chrome://extensions, where what else uses them is visible.
      await removeProfile(profile.id);
      await renderInstalled();
      note($("connect-note"), `${profile.name} removed. Its site permissions are still granted; remove them from chrome://extensions if you want them gone.`);
    });

    row.append(save, remove);
    box.append(row);
    host.append(box);
  }

  for (const bad of broken) {
    const box = document.createElement("div");
    box.className = "profile";
    const title = document.createElement("h3");
    title.textContent = bad.id;
    const why = document.createElement("p");
    why.className = "note bad";
    why.textContent = `Stored, but no longer usable: ${bad.reason}`;
    const remove = document.createElement("button");
    remove.className = "danger";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      await removeProfile(bad.id);
      await renderInstalled();
    });
    box.append(title, why, remove);
    host.append(box);
  }
}

// ---------------------------------------------------------------------------
// the banner's app address
// ---------------------------------------------------------------------------

async function renderApp() {
  const stored = (await chrome.storage.local.get("config:app"))["config:app"] || {};
  $("app-baseUrl").value = stored.baseUrl || "";
  $("app-hint").textContent = `Leave blank for ${DEFAULT_BASE_URL}. Must be inside the extension's permissions.`;
}

$("save-app").addEventListener("click", async () => {
  const raw = ($("app-baseUrl").value || "").trim().replace(/\/+$/, "");
  if (raw) {
    await chrome.storage.local.set({ "config:app": { baseUrl: raw } });
  } else {
    await chrome.storage.local.remove("config:app");
  }
  $("app-saved").textContent = `Saved. Banner will use ${await getAppBaseUrl()}`;
});

renderInstalled();
renderApp();
