// PORTH-748 storefront token test. "Get a token":
//   1. GET {proxy}/token?nonce=... on the store. Shopify signs it and forwards it to Porth's
//      storefront function, which finds the tenant the store is connected to and mints.
//   2. GET {api_base_url}/storefront/hello with the token: what Porth told EMS about the caller.
// Each step's time and answer is shown. A new visitor every time; nothing is stored.
(function () {
  "use strict";
  var root = document.getElementById("porth-storefront-test");
  if (!root) return;
  root.hidden = false;
  var out = root.querySelector("[data-out]");
  var copy = root.querySelector('[data-action="copy"]');
  var token = "";

  function nonce() {
    var bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }

  function show(lines) { out.textContent = lines.join("\n"); }

  async function step(lines, label, url, options) {
    var started = performance.now();
    try {
      var response = await fetch(url, options);
      var text = await response.text();
      var body;
      try { body = JSON.parse(text); } catch (e) { body = text.slice(0, 300); }
      lines.push(label + ": " + response.status + " in " + Math.round(performance.now() - started) + " ms");
      show(lines);
      return { ok: response.ok, body: body };
    } catch (error) {
      lines.push(label + ": failed after " + Math.round(performance.now() - started) + " ms: " + error);
      show(lines);
      return { ok: false, body: null };
    }
  }

  root.querySelector('[data-action="token"]').addEventListener("click", async function () {
    token = "";
    copy.disabled = true;
    var lines = [];
    var minted = await step(lines, "1. token", root.dataset.proxy + "/token?nonce=" + nonce(),
                            { headers: { Accept: "application/json" }, credentials: "same-origin" });
    if (!minted.ok || !minted.body || !minted.body.token) {
      lines.push(JSON.stringify(minted.body, null, 2));
      return show(lines);
    }
    token = minted.body.token;
    copy.disabled = false;
    lines.push("   expires " + minted.body.expires_at + ", use on " + minted.body.api_base_url);
    if (!minted.body.api_base_url) {
      lines.push("   no api_base_url in the answer: Porth knows no API host for this tenant");
      return show(lines);
    }
    var hello = await step(lines, "2. /storefront/hello", minted.body.api_base_url + "/storefront/hello",
                           { headers: { Authorization: "Bearer " + token } });
    lines.push(JSON.stringify(hello.body, null, 2));
    show(lines);
  });

  copy.addEventListener("click", function () {
    if (token) navigator.clipboard.writeText(token);
  });
})();
