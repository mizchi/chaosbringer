/**
 * Tiny fixture HTTP server that serves pages covering the main chaos
 * scenarios chaosbringer is designed to surface. Keep this deliberately
 * small and readable — it's the dogfood target, not a real app.
 */

import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

interface Route {
  body: string;
  status?: number;
  contentType?: string;
}

const pages: Record<string, Route> = {
  "/": {
    body: html({
      title: "Home",
      nav: true,
      body: `
        <h1>Fixture Home</h1>
        <p>Landing page with a mix of good links, bad links, and interactive elements.</p>
        <ul>
          <li><a href="/about">About (good)</a></li>
          <li><a href="/broken-link">Broken link (404)</a></li>
          <li><a href="/console-error">Page with console.error</a></li>
          <li><a href="/js-exception">Page with JS exception</a></li>
          <li><a href="/unhandled-rejection">Page with unhandled promise rejection</a></li>
          <li><a href="/network-error">Page with network error</a></li>
          <li><a href="/form">Form page</a></li>
          <li><a href="/api-consumer">API consumer (fetches /api/data)</a></li>
          <li><a href="/spa/items/42">SPA route</a></li>
          <li><a href="https://example.com/">External (should be blocked)</a></li>
        </ul>
        <button type="button" onclick="window.alert('clicked')">A harmless button</button>
      `,
    }),
  },

  "/about": {
    body: html({
      title: "About",
      nav: true,
      body: `<h1>About</h1><p>Nothing to see here.</p><a href="/">back</a>`,
    }),
  },

  "/console-error": {
    body: html({
      title: "Console error",
      nav: true,
      body: `
        <h1>Console error</h1>
        <p>Logs a console.error on load.</p>
        <script>console.error("fixture: intentional console error");</script>
        <a href="/">back</a>
      `,
    }),
  },

  "/js-exception": {
    body: html({
      title: "JS exception",
      nav: true,
      body: `
        <h1>JS exception</h1>
        <script>throw new Error("fixture: boom");</script>
        <a href="/">back</a>
      `,
    }),
  },

  "/unhandled-rejection": {
    body: html({
      title: "Unhandled rejection",
      nav: true,
      body: `
        <h1>Unhandled rejection</h1>
        <script>Promise.reject(new Error("fixture: unhandled"));</script>
        <a href="/">back</a>
      `,
    }),
  },

  "/network-error": {
    body: html({
      title: "Network error",
      nav: true,
      body: `
        <h1>Network error</h1>
        <p>References a missing asset.</p>
        <img src="/does-not-exist.png" alt="broken">
        <a href="/">back</a>
      `,
    }),
  },

  "/form": {
    body: html({
      title: "Form",
      nav: true,
      body: `
        <h1>Form</h1>
        <form onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'submitted'">
          <label>Name <input type="text" name="name" required></label>
          <label>Email <input type="email" name="email" required></label>
          <button type="submit">Submit</button>
        </form>
        <p id="out"></p>
        <a href="/">back</a>
      `,
    }),
  },

  // Page that fetches /api/data on load; if the API fails the DOM reflects it.
  // Useful for exercising fault injection + invariant assertions together.
  "/api-consumer": {
    body: html({
      title: "API Consumer",
      nav: true,
      body: `
        <h1>API Consumer</h1>
        <p id="status">loading…</p>
        <p id="value"></p>
        <script>
          fetch("/api/data")
            .then((r) => r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)))
            .then((data) => {
              document.getElementById("status").textContent = "ok";
              document.getElementById("value").textContent = JSON.stringify(data);
            })
            .catch((err) => {
              document.getElementById("status").textContent = "error: " + err.message;
            });
        </script>
        <a href="/">back</a>
      `,
    }),
  },

  // Retry-on-failure consumer: the first attempt is allowed to fail and the
  // page tries once more. Exercises occurrence-indexed fault schedules
  // (`{ decisions: ["inject", "pass"] }` must end in "ok after retry", while
  // a probability-1 rule leaves it in "error").
  "/api-retry": {
    body: html({
      title: "API Retry",
      nav: true,
      body: `
        <h1>API Retry</h1>
        <p id="status">loading…</p>
        <p id="attempts">0</p>
        <script>
          let attempts = 0;
          const get = () => {
            attempts++;
            document.getElementById("attempts").textContent = String(attempts);
            return fetch("/api/data").then((r) =>
              r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))
            );
          };
          get()
            .then(() => { document.getElementById("status").textContent = "ok"; })
            .catch(() =>
              get()
                .then(() => { document.getElementById("status").textContent = "ok after retry"; })
                .catch((err) => {
                  document.getElementById("status").textContent = "error: " + err.message;
                })
            );
        </script>
        <a href="/">back</a>
      `,
    }),
  },

  // The classic missed `catch`: the fetch is guarded, `res.json()` is not.
  // A body that rejects therefore escapes as an unhandled rejection even
  // though the page "handles fetch errors". Exercises `reject-body`.
  "/api-json-consumer": {
    body: html({
      title: "API JSON Consumer",
      nav: true,
      body: `
        <h1>API JSON Consumer</h1>
        <p id="status">loading…</p>
        <script>
          async function load() {
            let res;
            try {
              res = await fetch("/api/data");
            } catch (err) {
              document.getElementById("status").textContent = "network error";
              return;
            }
            // Outside the try — a rejecting body is unhandled.
            const data = await res.json();
            document.getElementById("status").textContent = "ok:" + data.items.length;
          }
          load();
        </script>
        <a href="/">back</a>
      `,
    }),
  },

  "/api/data": {
    body: JSON.stringify({ ok: true, items: [1, 2, 3] }),
    contentType: "application/json; charset=utf-8",
  },

  // SPA-like route that renders a shell and reports "not found" in the DOM
  "/spa/items/42": {
    body: html({
      title: "SPA item",
      nav: true,
      body: `
        <h1>SPA Item</h1>
        <div id="app">Loading…</div>
        <script>
          setTimeout(() => {
            document.getElementById('app').textContent = 'Item 42';
          }, 20);
        </script>
        <a href="/">back</a>
      `,
    }),
  },

  // SPA navigation via the History API — the page itself never reloads,
  // and there are NO `<a href>` to /spa-router/*. Static link extraction
  // would miss every one of these. The crawler's pushState / replaceState
  // hook should pick them up via window.__chaosNavigations.
  "/spa-router": {
    body: html({
      title: "SPA Router",
      // No nav — otherwise the chaos driver picks the nav anchors first
      // (link weight 3 > button weight 2) and never clicks the SPA buttons.
      body: `
        <h1>SPA Router</h1>
        <p>Buttons below call <code>history.pushState</code> with a fresh route. No anchor tags.</p>
        <button type="button" id="go-dashboard">Dashboard</button>
        <button type="button" id="go-settings">Settings</button>
        <button type="button" id="go-profile">Profile</button>
        <div id="route" style="margin-top:1em">/</div>
        <script>
          // One-shot autoroute on mount so 'load-time' pushStates are also
          // exercised separately from button-driven ones.
          history.replaceState({}, '', '/spa-router/auto');

          for (const [id, target] of [
            ['go-dashboard', '/spa-router/dashboard'],
            ['go-settings',  '/spa-router/settings'],
            ['go-profile',   '/spa-router/profile'],
          ]) {
            document.getElementById(id).addEventListener('click', () => {
              history.pushState({}, '', target);
              document.getElementById('route').textContent = target;
            });
          }
        </script>
      `,
    }),
  },

  // -------- Intentionally vulnerable auth pages, used by the
  //          auth-attack-driver E2E tests. DO NOT mirror these patterns
  //          in real apps.
  "/login": {
    body: html({
      title: "Log in",
      body: `
        <h1>Log in</h1>
        <form id="form">
          <label>Username <input name="username" id="username" autocomplete="username" /></label>
          <label>Password <input name="password" id="password" type="password" autocomplete="current-password" /></label>
          <button type="submit">Sign in</button>
        </form>
        <div id="error" role="alert" data-test="error" style="color:red"></div>
        <script>
          // Vulnerable session fixation — set a deterministic session cookie
          // BEFORE login. A correct implementation would set it AFTER
          // successful auth, with a fresh value.
          if (!document.cookie.match(/(^|; )sid=/)) {
            document.cookie = 'sid=fixed-pre-auth-' + Math.floor(Date.now() / 86400000) + '; path=/';
          }
          const form = document.getElementById('form');
          const err  = document.getElementById('error');
          form.addEventListener('submit', (ev) => {
            ev.preventDefault();
            const u = document.getElementById('username').value || "";
            const p = document.getElementById('password').value || "";
            // Vulnerable SQL bypass — naive "concatenate then check" mock.
            if (u.toLowerCase().includes("' or ") || u === "admin'--") {
              window.location.href = '/auth-thanks?via=sqli';
              return;
            }
            // Vulnerable username enumeration — distinct messages.
            if (u === "admin" || u === "chaosbringer-test@example.invalid") {
              if (p === "secret") {
                // Simulate session establishment: set a cookie + localStorage
                // so storage-state snapshots have something to capture.
                document.cookie = 'session=user-' + encodeURIComponent(u) + '; path=/';
                try { localStorage.setItem('authed_as', u); } catch {}
                window.location.href = '/auth-thanks?via=login';
                return;
              }
              err.textContent = 'Wrong password for ' + u;
            } else {
              err.textContent = 'No such user: ' + u;
            }
            // Vulnerable XSS — reflects via innerHTML.
            if (u.includes('<') || u.includes('"')) {
              err.innerHTML = 'Login error for ' + u;
            }
          });
        </script>
      `,
    }),
  },

  "/signup": {
    body: html({
      title: "Sign up",
      body: `
        <h1>Create account</h1>
        <form id="form">
          <label>Email <input name="email" id="email" type="email" autocomplete="email" /></label>
          <label>Password <input name="password" id="password" type="password" autocomplete="new-password" /></label>
          <button type="submit">Sign up</button>
        </form>
        <div id="error" role="alert" data-test="error" style="color:red"></div>
        <script>
          const form = document.getElementById('form');
          const err  = document.getElementById('error');
          form.addEventListener('submit', (ev) => {
            ev.preventDefault();
            const e = document.getElementById('email').value || "";
            const p = document.getElementById('password').value || "";
            if (!e || !p) {
              err.textContent = 'Missing fields';
              return;
            }
            // Vulnerable XSS — reflects email back via innerHTML.
            if (e.includes('<') || e.includes('"')) {
              err.innerHTML = 'Welcome ' + e;
              return;
            }
            // Vulnerable weak-password policy — no checks at all, accepts
            // everything from "password" down.
            window.location.href = '/auth-thanks?via=signup';
          });
        </script>
      `,
    }),
  },

  "/auth-thanks": {
    body: html({
      title: "Authenticated",
      body: `<h1 data-test="auth-thanks">Welcome</h1><p>Authenticated successfully.</p>`,
    }),
  },

  "/forgot-password": {
    body: html({
      title: "Forgot password",
      body: `
        <h1>Forgot password</h1>
        <p>Enter your email — we will display a reset link inline (dev mode).</p>
        <form id="form">
          <label>Email <input name="email" id="email" type="email" autocomplete="email" /></label>
          <button type="submit">Send reset link</button>
        </form>
        <div id="result" data-test="reset-link"></div>
        <script>
          // Intentionally weak token: fixed prefix + day-of-week + sequential
          // suffix counter. A real implementation would use crypto.randomUUID().
          let counter = Number(localStorage.getItem('cb_reset_counter') ?? '0');
          document.getElementById('form').addEventListener('submit', (ev) => {
            ev.preventDefault();
            counter += 1;
            localStorage.setItem('cb_reset_counter', String(counter));
            const day = new Date().getDay();
            const token = 'reset_fixed_prefix_v1_' + day + '_' + String(counter).padStart(4, '0');
            document.getElementById('result').textContent = 'Reset URL: /reset?token=' + token;
          });
        </script>
      `,
    }),
  },

  // WebMCP-style page that self-declares testable scenarios on
  // `window.__chaosbringer`. Used by the `loadPageScenarios` E2E.
  "/page-scenarios": {
    body: html({
      title: "Self-declared scenarios",
      body: `
        <h1>Page-declared scenarios fixture</h1>
        <p>Publishes two scenarios for the harness to harvest.</p>
        <script>
          window.__chaosbringer = {
            version: 1,
            scenarios: [
              {
                name: "demo/visit-about",
                description: "Click About link",
                goal: "completion",
                preconditions: [{ urlPattern: "/page-scenarios" }],
                steps: [
                  { kind: "click", selector: 'a[href="/about"]' }
                ],
                postconditions: [{ urlPattern: "/about" }]
              },
              {
                name: "demo/visit-form",
                steps: [
                  { kind: "navigate", url: "/form" }
                ]
              }
            ]
          };
        </script>
        <nav>
          <a href="/about">About</a>
          <a href="/form">Form</a>
        </nav>
      `,
    }),
  },
};

function html({ title, body, nav }: { title: string; body: string; nav?: boolean }): string {
  const header = nav
    ? `<nav><a href="/">Home</a> | <a href="/about">About</a> | <a href="/form">Form</a></nav>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body>
  ${header}
  <main>${body}</main>
</body></html>`;
}

function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = (req.url || "/").split("?")[0]!;
  const route = pages[url];
  if (route) {
    res.writeHead(route.status ?? 200, {
      "content-type": route.contentType ?? "text/html; charset=utf-8",
    });
    res.end(route.body);
    return;
  }
  res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
  res.end(html({ title: "Not Found", body: `<h1>404</h1><p>${url}</p>` }));
}

export function startFixtureServer(port = 0): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind fixture server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// Run standalone: `pnpm tsx fixtures/site/server.ts`. Compare real paths, not
// URLs: import.meta.url is percent-encoded and argv[1] is not, so a checkout
// path with a space would never count as main. import.meta.filename is also
// the symlink-resolved path while argv[1] is the path as typed, so a checkout
// under a symlink (macOS /tmp, /var/folders) would not count either.
const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename;
if (isMain) {
  const port = Number(process.env.PORT || 4455);
  startFixtureServer(port).then(({ url }) => {
    console.log(`Fixture server listening on ${url}`);
    console.log("Routes:", Object.keys(pages).join(", "));
  });
}
