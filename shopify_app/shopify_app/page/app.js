// The People and roles page. It shows what the function says is saved, and sends back what
// the person changed. Who they are and whether they may change it is the function's to
// decide: nothing here is a check, and nothing here talks to Shopify's API.
"use strict";

const at = (id) => document.getElementById(id);
const WORDS = {
  not_allowed: "Only the store owner, or someone with the tenant-admin role, can see and change this page. Ask them to give you a role.",
  not_verified: "Shopify hasn't verified your email address. Verify it in your Shopify account, then open this page again.",
  page_token: "Shopify didn't confirm who you are. Open this page again from your Shopify admin.",
  shopify_unavailable: "Shopify isn't answering. Try again in a minute.",
  not_configured: "EMS isn't set up to use this Shopify app yet.",
  failed: "EMS isn't answering. Try again in a minute.",
};

// Of a save. One that got no answer may still have gone through, so it never says it didn't.
const NOT_SAVED = {
  changed: "Someone else changed the roles while you had this open, so yours weren't saved. Load them again, then make your changes.",
  shopify_unavailable: "Shopify didn't confirm the save. Load the roles again to see what is saved.",
  failed: "EMS didn't confirm the save. Load the roles again to see what is saved.",
};

let saved = null; // what the function last said is saved
let savedAs = ""; // the same, as this page would send it
let people = []; // what is on the page: [{email, roles: Set, gone: [role, …]}]
let busy = false;

function make(tag, props = {}, ...inside) {
  const it = Object.assign(document.createElement(tag), props);
  it.append(...inside);
  return it;
}

async function ask(method, body) {
  if (!window.shopify?.idToken) throw new Error("page_token");
  let answer;
  for (let tries = 0; tries < 2; tries += 1) {
    const token = await window.shopify.idToken();
    answer = await fetch("api/roles", {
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

const offered = () => saved.offered.map((role) => role.name);
const asSent = () => people.map((p) => ({ email: p.email, roles: offered().filter((r) => p.roles.has(r)) }));
const unchanged = () => !people.some((p) => p.gone.length) && !saved.unreadable
  && JSON.stringify(asSent()) === savedAs;

function take(answer) {
  saved = answer;
  const names = new Set(offered());
  people = saved.people.map((p) => ({
    email: p.email,
    roles: new Set(p.roles.filter((r) => names.has(r))),
    gone: p.roles.filter((r) => !names.has(r)),
  }));
  savedAs = JSON.stringify(asSent());
}

function row(person) {
  const problem = make("p", { className: "problem" });
  if (!person.roles.size) problem.textContent = "Choose at least one role, or remove this person.";
  const who = make("th", { scope: "row" }, person.email, problem);
  if (person.gone.length) {
    who.append(make("p", { className: "aside", textContent: `Also has ${person.gone.join(", ")}, which EMS no longer offers. Saving takes it away.` }));
  }
  const boxes = offered().map((role) => {
    const box = make("input", { type: "checkbox", checked: person.roles.has(role), disabled: busy });
    box.setAttribute("aria-label", `${role} for ${person.email}`);
    box.addEventListener("change", () => {
      person.roles[box.checked ? "add" : "delete"](role);
      problem.textContent = person.roles.size ? "" : "Choose at least one role, or remove this person.";
      buttons();
    });
    return make("td", {}, make("label", {}, box, make("span", { textContent: role })));
  });
  const remove = make("button", { type: "button", className: "remove", textContent: "Remove", disabled: busy });
  remove.setAttribute("aria-label", `Remove ${person.email}`);
  remove.addEventListener("click", () => {
    const n = people.indexOf(person);
    people.splice(n, 1);
    draw();
    (at("people").rows[Math.min(n, people.length - 1)]?.querySelector(".remove") || at("email")).focus();
  });
  return make("tr", {}, who, ...boxes, make("td", {}, remove));
}

function buttons() {
  at("save").disabled = busy || unchanged() || people.some((p) => !p.roles.size);
  at("save").textContent = busy ? "Saving…" : "Save";
  at("discard").disabled = busy || unchanged();
  at("add").disabled = busy;
}

function draw() {
  at("store").textContent = saved.store;
  at("columns").replaceChildren(
    make("th", { scope: "col", textContent: "Person" }),
    ...saved.offered.map((role) => make("th", { scope: "col" }, role.name, make("small", { textContent: role.says }))),
    make("th", { scope: "col" }, make("span", { className: "unseen", textContent: "Remove" })));
  at("people").replaceChildren(...people.map(row));
  at("nobody").hidden = people.length > 0;
  at("editor").hidden = false;
  buttons();
}

function add() {
  const email = at("email").value.trim().toLowerCase();
  const bad = !email || !at("email").checkValidity() ? "Enter an email address, like ada@example.com."
    : people.some((p) => p.email === email) ? "That person is already listed." : "";
  at("email-problem").textContent = bad;
  if (bad) return at("email").focus();
  people.push({ email, roles: new Set(), gone: [] });
  at("email").value = "";
  draw();
  at("people").lastElementChild.querySelector("input").focus();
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
    tell("bad", WORDS[why.message] || WORDS.failed);
    at("again").hidden = why.message === "not_allowed";
  }
}

async function save(event) {
  event.preventDefault();
  if (at("save").disabled) return;
  busy = true;
  draw();
  try {
    take(await ask("PUT", { people: asSent(), digest: saved.digest }));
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

at("add").addEventListener("click", add);
at("email").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); add(); } // adds the person; never saves
});
at("editor").addEventListener("submit", save);
at("discard").addEventListener("click", () => { take(saved); tell("", ""); at("email-problem").textContent = ""; draw(); });
at("again").addEventListener("click", load);
window.addEventListener("beforeunload", (event) => { if (saved && !unchanged()) event.preventDefault(); });
load();
