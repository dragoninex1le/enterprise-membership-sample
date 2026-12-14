// The Users and roles page. It shows what the function says is saved, and sends back what
// the person changed. Who they are and whether they may change it is the function's to
// decide: nothing here is a check, and nothing here talks to Shopify's API.
//
// Connecting the store to a tenant is Porth's, which is on this page's own address under
// /porth and checks the same token. Porth keeps the connection; the store doesn't.
"use strict";

const at = (id) => document.getElementById(id);
const WORDS = {
  not_allowed: "Only the store owner, or someone with the tenant-admin role, can see and change this page.",
  not_verified: "Shopify hasn't verified your email address. Verify it in your Shopify account, then open this page again.",
  page_token: "Shopify didn't confirm who you are. Open this page again from your Shopify admin.",
  shopify_unavailable: "Shopify isn't answering. Try again in a minute.",
  not_configured: "This page can't start: the app's client secret isn't installed on our side yet. Nothing needs changing in Shopify.",
  failed: "EMS isn't answering. Try again in a minute.",
};

// Of a save. One that got no answer may still have gone through, so it never says it didn't.
const NOT_SAVED = {
  changed: "Someone else has changed the roles since you opened this, so your changes can't be saved. Load them again, then make yours.",
  shopify_unavailable: "Shopify didn't confirm the save. Load the roles again to see what is saved.",
  failed: "EMS didn't confirm the save. Load the roles again to see what is saved.",
};

// Of a code, by what Porth answers.
const NOT_CONNECTED = {
  wrong_code: "That isn't a code for this store. Check it, and the store's name, with whoever gave it to you.",
  code_expired: "That code has run out. Ask whoever gave it to you for a new one.",
  too_many_codes: "Too many wrong codes. Wait a while, then try again.",
  not_in_charge: "Only the store owner can connect the store.",
  person: WORDS.not_verified,
  credential: WORDS.page_token,
  page_token: WORDS.page_token,
  unavailable: WORDS.shopify_unavailable,
};
const CONNECTIONS = "/porth/auth/connections";

let connection = null; // what Porth last said: {connected, tenant_id, tenant_name, url}
let approval = null; // the tenant a right code was for, until the sign-in that finishes it
let typing = false; // whether the box for the code is open
let saved = null; // what the function last said is saved
let savedAs = ""; // the same, as this page would send it
let own = []; // the roles this store added, as the page has them now
let people = []; // what is on the page: [{email, name, roles: Set, saved, staff}]
let busy = false;

function make(tag, props = {}, ...inside) {
  const it = Object.assign(document.createElement(tag), props);
  it.append(...inside);
  return it;
}

async function ask(method, body, path = "api/roles") {
  if (!window.shopify?.idToken) throw new Error("page_token");
  let answer;
  for (let tries = 0; tries < 2; tries += 1) {
    const token = await window.shopify.idToken();
    answer = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (answer.status !== 401) break; // a token lives a minute: one more try, with a new one
  }
  const said = await answer.json().catch(() => ({}));
  if (!answer.ok) throw Object.assign(new Error(said.error || "failed"), { detail: said.detail, status: answer.status });
  return said;
}

function tell(kind, words) {
  at("notice").hidden = !words;
  at("notice").className = `notice ${kind}`;
  at("notice").textContent = words;
}

const everyStores = () => saved.offered.filter((role) => !role.own);
const allRoles = () => [...everyStores().map((role) => role.name), ...own];
const byEmail = (a, b) => (a.email < b.email ? -1 : 1);
// Shopify's users with no role are only there to choose from: they aren't saved.
const asSent = () => ({
  roles: own,
  people: people.filter((p) => p.saved || p.roles.size).map((p) => ({ email: p.email, roles: allRoles().filter((r) => p.roles.has(r)) })).sort(byEmail),
});
const unchanged = () => !saved.unreadable && JSON.stringify(asSent()) === savedAs;

const onPage = (p) => ({ ...p, roles: new Set(p.roles) });

function take(answer) {
  saved = answer;
  own = saved.offered.filter((role) => role.own).map((role) => role.name);
  // Whoever is waiting for a role comes first, unless that is most of the store.
  const order = saved.staff_list ? -1 : 1;
  people = saved.people.map(onPage)
    .sort((a, b) => order * (Boolean(a.roles.size) - Boolean(b.roles.size)) || byEmail(a, b));
  savedAs = JSON.stringify(asSent());
}

// Take what is saved now and keep what is changed on the page. Answers whether it could:
// someone new can't undo anyone's work, but a change to who has which role could.
function catchUp(fresh) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const tied = (answer) => answer.people.filter((p) => p.roles.length)
    .map(({ email, roles }) => ({ email, roles })).sort(byEmail);
  if (!same(fresh.offered, saved.offered) || !same(tied(fresh), tied(saved))) return false;
  const known = new Set([...saved.people, ...people].map((p) => p.email));
  const kept = new Set(fresh.people.filter((p) => p.saved).map((p) => p.email));
  const mine = { own, people };
  take(fresh);
  own = mine.own;
  people = [...fresh.people.filter((p) => !known.has(p.email)).map(onPage),
    ...mine.people.map((p) => ({ ...p, saved: p.saved || kept.has(p.email) }))];
  return true;
}

function roleLine(name, says, mine) {
  const line = make("li", {}, make("strong", { textContent: name }), make("span", { textContent: says }));
  if (!mine) return line;
  const remove = make("button", { type: "button", className: "remove", textContent: "Remove", disabled: busy });
  remove.setAttribute("aria-label", `Remove the role ${name}`);
  remove.addEventListener("click", () => {
    own.splice(own.indexOf(name), 1);
    people.forEach((p) => p.roles.delete(name));
    draw();
    at("role").focus();
  });
  line.append(remove);
  return line;
}

function row(person) {
  const standing = make("p", { className: "aside standing" });
  const say = () => {
    standing.textContent = [person.email === saved.you.email && "You.",
      saved.staff_list && !person.staff && "Not one of the store's users in Shopify now.",
      !person.roles.size && "No role, so no access."].filter(Boolean).join(" ");
  };
  say();
  const named = person.name && person.name.toLowerCase() !== person.email;
  const who = make("div", {}, make("strong", { textContent: named ? person.name : person.email }),
    ...(named ? [make("p", { className: "aside", textContent: person.email })] : []), standing);
  const boxes = allRoles().map((role) => {
    const box = make("input", { type: "checkbox", checked: person.roles.has(role), disabled: busy });
    box.setAttribute("aria-label", `${role} for ${person.email}`);
    box.addEventListener("change", () => {
      person.roles[box.checked ? "add" : "delete"](role);
      say();
      buttons();
    });
    return make("label", {}, box, role);
  });
  const line = make("li", {}, who, make("div", { className: "choices" }, ...boxes));
  if (person.staff) return line; // Shopify says they work here: only their roles can go
  const remove = make("button", { type: "button", className: "remove", textContent: "Remove", disabled: busy });
  remove.setAttribute("aria-label", `Remove ${person.email}`);
  remove.addEventListener("click", () => {
    const n = people.indexOf(person);
    people.splice(n, 1);
    draw();
    (at("people").children[Math.min(n, people.length - 1)]?.querySelector(".remove")
      || at(saved.staff_list ? "users-tab" : "email")).focus();
  });
  line.append(remove);
  return line;
}

function buttons() {
  at("save").disabled = busy || unchanged();
  at("save").textContent = busy ? "Saving…" : "Save";
  at("discard").disabled = busy || unchanged();
  at("add").disabled = busy;
  at("add-role").disabled = busy;
}

function draw() {
  at("store").textContent = saved.store;
  at("roles").replaceChildren(
    ...everyStores().map((role) => roleLine(role.name, role.says, false)),
    ...own.map((name) => roleLine(name, "Does what the role with this name in EMS can do.", true)));
  at("people").replaceChildren(...people.map(row));
  at("from-shopify").hidden = !saved.staff_list;
  at("by-hand").hidden = saved.staff_list;
  at("editor").hidden = false;
  buttons();
  drawConnection();
}

const called = ({ tenant_id: id, tenant_name: name }) => (name && name !== id ? `${name} (${id})` : id);

function drawConnection() {
  // Without `saved` they may not change this page, so all they need from here is the way in.
  at("connection").hidden = !connection || (!saved && !connection.connected);
  if (at("connection").hidden) return;
  const { connected, failed } = connection;
  // What is saved, not what is ticked: sign-in reads the saved roles.
  const hasRole = saved?.people.some((p) => p.email === saved.you.email && p.roles.length);
  const open = !connected && !failed;
  at("connected-to").textContent = failed ? "EMS isn't answering, so this page can't show whether the store is connected."
    : connected ? `This store is connected to ${called(connection)} in EMS.`
      : ["This store isn't connected to EMS yet, so nobody can sign in with Shopify.",
        !saved.you.owner ? "Only the store owner can connect it."
          : !hasRole && "Give yourself a role below and save it, then connect."].filter(Boolean).join(" ");
  at("connected-to").hidden = open && Boolean(approval); // the question says it all
  at("open-ems").hidden = !connected;
  if (connected) at("open-ems").href = connection.url;
  at("connect").hidden = !open || !saved.you.owner || typing || Boolean(approval);
  at("connect").disabled = !hasRole;
  at("code-form").hidden = !open || !typing;
  at("confirm").hidden = !open || !approval;
  if (approval) {
    at("confirm-what").textContent = `Connect ${saved.store} to ${called(approval)}?`;
    at("sign-in").href = approval.sign_in_url;
  }
}

async function loadConnection() {
  try {
    connection = await ask("GET", undefined, `${CONNECTIONS}?protocol=shopify`);
  } catch (why) {
    // A Porth that can't connect stores yet has nothing to show.
    connection = why.status === 404 ? null : { failed: true };
  }
  if (connection?.connected) {
    if (approval) tell("good", `Connected to ${called(connection)}.`);
    typing = false;
    approval = null;
  }
  drawConnection();
}

async function giveCode(event) {
  event.preventDefault();
  const code = at("code").value.trim();
  at("code-problem").textContent = code ? "" : "Enter the code.";
  if (!code) return at("code").focus();
  at("check-code").disabled = true;
  try {
    approval = await ask("POST", { protocol: "shopify", code }, CONNECTIONS);
    typing = false;
    at("code").value = "";
    drawConnection();
    at("confirm-what").focus();
  } catch (why) {
    at("code-problem").textContent = NOT_CONNECTED[why.message] || WORDS.failed;
    at("code").focus();
  }
  at("check-code").disabled = false;
}

function stopConnecting() {
  typing = false;
  approval = null;
  at("code-problem").textContent = "";
  drawConnection();
  at("connect").focus();
}

function addRole() {
  const name = at("role").value.trim().replace(/\s+/g, " ");
  const bad = !name ? "Give the role a name, like Store manager."
    : allRoles().some((r) => r.toLowerCase() === name.toLowerCase()) ? "There is already a role with that name." : "";
  at("role-problem").textContent = bad;
  if (!bad) {
    own.push(name);
    at("role").value = "";
    draw();
  }
  at("role").focus();
}

function add() {
  const email = at("email").value.trim().toLowerCase();
  const bad = !email || !at("email").checkValidity() ? "Enter an email address, like ada@example.com."
    : people.some((p) => p.email === email) ? "That user is already listed." : "";
  at("email-problem").textContent = bad;
  if (bad) return at("email").focus();
  people.push({ email, name: "", roles: new Set(), saved: true, staff: false });
  at("email").value = "";
  draw();
  at("people").lastElementChild.querySelector("input").focus();
}

// For someone who may not change roles: opening the page puts them on the list, and with a
// role they can open EMS from it.
async function introduce() {
  saved = null;
  try {
    const { roles } = await ask("POST", undefined, "api/me");
    if (roles.length) loadConnection();
    tell("note", roles.length
      ? `Your roles in EMS: ${roles.join(", ")}. Only the store owner, or someone with the tenant-admin role, can change them.`
      : "You're on the list of users, with no role yet. Ask the store owner, or someone with the tenant-admin role, to give you one on this page.");
  } catch (why) {
    tell("bad", WORDS[why.message] || WORDS.not_allowed);
  }
}

const TABS = ["users", "roles"];
function open(name) {
  for (const tab of TABS) {
    at(`${tab}-tab`).setAttribute("aria-selected", tab === name);
    at(`${tab}-tab`).tabIndex = tab === name ? 0 : -1;
    at(`${tab}-panel`).hidden = tab !== name;
  }
}

async function load() {
  at("again").hidden = true;
  at("editor").hidden = true;
  at("connection").hidden = true;
  tell("", "Loading…");
  try {
    take(await ask("GET"));
    draw();
    loadConnection();
    tell("note", saved.unreadable
      ? "The roles saved for this store can't be read, so nobody can sign in with Shopify. Saving here replaces them." : "");
  } catch (why) {
    if (why.message === "not_allowed") return introduce();
    tell("bad", WORDS[why.message] || WORDS.failed);
    at("again").hidden = false;
  }
}

async function send() {
  const put = () => ask("PUT", { ...asSent(), digest: saved.digest });
  try {
    return await put();
  } catch (why) {
    // Someone opening the app adds them to the list, and that alone must not stop a save.
    if (why.message !== "changed" || !catchUp(await ask("GET"))) throw why;
    return put();
  }
}

async function save(event) {
  event.preventDefault();
  if (at("save").disabled) return;
  busy = true;
  draw();
  try {
    take(await send());
    tell("good", "Saved.");
  } catch (why) {
    tell("bad", NOT_SAVED[why.message]
      || (why.message === "invalid" ? `Not saved: ${why.detail || "something in the list isn't right"}.`
        : WORDS[why.message] || NOT_SAVED.failed));
    at("again").hidden = why.message === "invalid";
  }
  busy = false;
  draw();
}

for (const tab of TABS) {
  at(`${tab}-tab`).addEventListener("click", () => open(tab));
  at(`${tab}-tab`).addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const other = TABS.find((t) => t !== tab); // there are two, so either arrow is the other one
    open(other);
    at(`${other}-tab`).focus();
  });
}
for (const [field, button, act] of [["role", "add-role", addRole], ["email", "add", add]]) {
  at(button).addEventListener("click", act);
  at(field).addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); if (!busy) act(); } // adds it; never saves
  });
}
at("connect").addEventListener("click", () => { typing = true; drawConnection(); at("code").focus(); });
at("code-form").addEventListener("submit", giveCode);
at("code").addEventListener("input", () => { at("code-problem").textContent = ""; });
at("cancel-code").addEventListener("click", stopConnecting);
at("cancel-confirm").addEventListener("click", stopConnecting);
// Back from the tab they signed in on.
document.addEventListener("visibilitychange", () => { if (!document.hidden && approval) loadConnection(); });
at("editor").addEventListener("submit", save);
at("discard").addEventListener("click", () => { take(saved); tell("", ""); at("email-problem").textContent = ""; at("role-problem").textContent = ""; draw(); });
at("again").addEventListener("click", load);
window.addEventListener("beforeunload", (event) => { if (saved && !unchanged()) event.preventDefault(); });
load();
