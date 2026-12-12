// The Users and roles page. It shows what the function says is saved, and sends back what
// the person changed. Who they are and whether they may change it is the function's to
// decide: nothing here is a check, and nothing here talks to Shopify's API.
"use strict";

const at = (id) => document.getElementById(id);
const WORDS = {
  not_allowed: "Only the store owner, or someone with the tenant-admin role, can see and change this page.",
  not_verified: "Shopify hasn't verified your email address. Verify it in your Shopify account, then open this page again.",
  page_token: "Shopify didn't confirm who you are. Open this page again from your Shopify admin.",
  shopify_unavailable: "Shopify isn't answering. Try again in a minute.",
  not_configured: "EMS isn't set up to use this Shopify app yet.",
  failed: "EMS isn't answering. Try again in a minute.",
};

// Of a save. One that got no answer may still have gone through, so it never says it didn't.
const NOT_SAVED = {
  changed: "Someone else has changed the roles since you opened this, so your changes can't be saved. Load them again, then make yours.",
  shopify_unavailable: "Shopify didn't confirm the save. Load the roles again to see what is saved.",
  failed: "EMS didn't confirm the save. Load the roles again to see what is saved.",
};

let saved = null; // what the function last said is saved
let savedAs = ""; // the same, as this page would send it
let own = []; // the roles this store created, as the page has them now
let people = []; // what is on the page: [{email, roles: Set}]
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
  if (!answer.ok) throw Object.assign(new Error(said.error || "failed"), { detail: said.detail });
  return said;
}

function tell(kind, words) {
  at("notice").hidden = !words;
  at("notice").className = `notice ${kind}`;
  at("notice").textContent = words;
}

const emss = () => saved.offered.filter((role) => !role.own);
const allRoles = () => [...emss().map((role) => role.name), ...own];
const byEmail = (a, b) => (a.email < b.email ? -1 : 1);
const asSent = () => ({
  roles: own,
  people: people.map((p) => ({ email: p.email, roles: allRoles().filter((r) => p.roles.has(r)) })).sort(byEmail),
});
const unchanged = () => !saved.unreadable && JSON.stringify(asSent()) === savedAs;

const onPage = (p) => ({ email: p.email, roles: new Set(p.roles) });

function take(answer) {
  saved = answer;
  own = saved.offered.filter((role) => role.own).map((role) => role.name);
  people = saved.people.map(onPage).sort((a, b) => Boolean(a.roles.size) - Boolean(b.roles.size) || byEmail(a, b));
  savedAs = JSON.stringify(asSent());
}

// Take what is saved now and keep what is changed on the page. Answers who is new, or null
// when more than that has happened: people arriving can't undo anyone's work, the rest could.
function catchUp(fresh) {
  const had = new Set(saved.people.map((p) => p.email));
  const came = fresh.people.filter((p) => !had.has(p.email) && !p.roles.length);
  const rest = fresh.people.filter((p) => !came.includes(p));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(fresh.offered, saved.offered) || !same(rest.sort(byEmail), [...saved.people].sort(byEmail))) return null;
  const mine = { own, people };
  take(fresh);
  own = mine.own;
  people = [...came.map(onPage), ...mine.people];
  return came;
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
  const standing = make("p", { className: "aside" });
  const say = () => { standing.textContent = [person.email === saved.you.email && "You.", !person.roles.size && "No role, so no access."].filter(Boolean).join(" "); };
  say();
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
  const remove = make("button", { type: "button", className: "remove", textContent: "Remove", disabled: busy });
  remove.setAttribute("aria-label", `Remove ${person.email}`);
  remove.addEventListener("click", () => {
    const n = people.indexOf(person);
    people.splice(n, 1);
    draw();
    (at("people").children[Math.min(n, people.length - 1)]?.querySelector(".remove") || at("look")).focus();
  });
  return make("li", {}, make("div", {}, make("strong", { textContent: person.email }), standing),
    make("div", { className: "choices" }, ...boxes), remove);
}

function buttons() {
  at("save").disabled = busy || unchanged();
  at("save").textContent = busy ? "Saving…" : "Save";
  at("discard").disabled = busy || unchanged();
  at("look").disabled = busy;
  at("add-role").disabled = busy;
}

function draw() {
  at("store").textContent = saved.store;
  at("roles").replaceChildren(
    ...emss().map((role) => roleLine(role.name, role.says, false)),
    ...own.map((name) => roleLine(name, "Created for this store.", true)));
  at("people").replaceChildren(...people.map(row));
  at("editor").hidden = false;
  buttons();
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

async function look() {
  busy = true;
  draw();
  try {
    const came = catchUp(await ask("GET"));
    at("again").hidden = came !== null;
    if (!came) tell("bad", NOT_SAVED.changed);
    else tell("note", !came.length ? "Nobody new." : came.length === 1 ? "1 new user." : `${came.length} new users.`);
  } catch (why) {
    tell("bad", WORDS[why.message] || WORDS.failed);
  }
  busy = false;
  draw();
}

// For someone who may not change roles: opening the page puts them on the list.
async function introduce() {
  try {
    const { roles } = await ask("POST", undefined, "api/me");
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
  tell("", "Loading…");
  try {
    take(await ask("GET"));
    draw();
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
at("add-role").addEventListener("click", addRole);
at("role").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); if (!busy) addRole(); } // adds it; never saves
});
at("look").addEventListener("click", look);
at("editor").addEventListener("submit", save);
at("discard").addEventListener("click", () => { take(saved); tell("", ""); at("role-problem").textContent = ""; draw(); });
at("again").addEventListener("click", load);
window.addEventListener("beforeunload", (event) => { if (saved && !unchanged()) event.preventDefault(); });
load();
