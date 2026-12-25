#!/usr/bin/env node
// kernles: Kernles from the command line. See README.md, or run `npx kernles --help`.
//
// What it does, so that you can check it: it talks to one site only, Kernles's API (https://api.kernles.com unless you
// name another), over HTTPS, with Node's own fetch and no dependencies. It follows no redirects and sends a token only
// to the site it was made for. The token is kept in your user's config folder, readable by you alone. It reads the one file you
// name and sends it as it is, writes only spec.json, spec.md and machine.txt (for `spec`), and runs nothing it receives.
// To sign in, it opens kernles.com in your browser and waits on 127.0.0.1 for the browser to come back with a one-time
// code, which it trades for a token with a secret that never leaves it (PKCE); or you paste a token made on the site.

import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const SITE = "https://api.kernles.com"; // Kernles's API
const WEB = "https://kernles.com"; // its site, where the browser signs in
const OLD_SITE = "https://kernles.com"; // where version 0.1.0 sent everything: a token saved for it is the API's
const MAX_FILE = 1024 * 1024;
const MAX_ANSWER = 8 * 1024 * 1024; // the largest answer read from the API (the spec is well under 1 MB)
const WINDOWS = process.platform === "win32";

const HELP = `Kernles from the command line.

  npx kernles login                         sign in through your browser (or paste a token)
  npx kernles whoami                        who is signed in here, and today's runs used
  npx kernles spec [--dir DIR]              save today's spec.json, spec.md and machine.txt
  npx kernles submit FILE [--using TEXT]    submit a program to today's chip and wait for its result
  npx kernles logout                        revoke the token kept here, and forget it

Options: --site URL (another API, for development), --no-wait (submit without waiting), --version.
An agent can skip login and set KERNLES_TOKEN to a token made on its owner's account page.`;

class Failed extends Error {}

// What a server sends is printed without control or invisible characters (no cursor moves, colours, or text that
// reads backwards), so it cannot dress itself up in the terminal.
const clean = (text) => String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 500);

const isLocal = (url) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

function siteOf(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Failed(`Not a site: ${raw}`);
  }
  const local = isLocal(url);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Failed("The site must use https://");
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new Failed("Give the site as https://name, nothing after it.");
  return url.origin;
}

// The token ------------------------------------------------------------------------------------------

function tokenFile() {
  const config = WINDOWS ? process.env.APPDATA || join(homedir(), "AppData", "Roaming") : process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "kernles", "token.json");
}

function readToken(site) {
  if (process.env.KERNLES_TOKEN) {
    // A token from the environment goes to Kernles's API, or to this computer for development: never to another site.
    if (site && site !== SITE && !isLocal(new URL(site))) throw new Failed(`KERNLES_TOKEN is sent only to ${SITE} (or localhost), not ${site}.`);
    return { token: process.env.KERNLES_TOKEN, site: site || SITE };
  }
  const file = tokenFile();
  if (!existsSync(file)) throw new Failed("Not signed in. Run: npx kernles login");
  if (!WINDOWS && (statSync(file).mode & 0o077) !== 0) throw new Failed(`${file} can be read by others. Run: chmod 600 "${file}"`);
  let saved;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
    saved.site = siteOf(saved.site);
    if (saved.site === OLD_SITE) saved.site = SITE;
  } catch {
    throw new Failed(`${file} is damaged. Run: npx kernles login`);
  }
  if (site && site !== saved.site) throw new Failed(`Your token is for ${saved.site}, not ${site}. Run: npx kernles login --site ${site}`);
  return saved;
}

function saveToken(saved) {
  const file = tokenFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  if (!WINDOWS) chmodSync(file, 0o600);
}

// Requests ---------------------------------------------------------------------------------------------

async function request(site, path, { method = "GET", token, json, form, headers = {}, timeout = 120_000 } = {}) {
  let res;
  try {
    res = await fetch(site + path, {
      method,
      redirect: "manual", // a redirect is refused: the token goes to the site and nowhere else
      signal: AbortSignal.timeout(timeout),
      headers: {
        Accept: "application/json",
        ...(json ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: json ? JSON.stringify(json) : form,
    });
  } catch (error) {
    throw new Failed(`Could not reach ${site} (${clean(error.cause?.code || error.message)}).`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_ANSWER) throw new Failed(`${site} sent an answer larger than 8 MB.`);
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  let body = null;
  try {
    body = JSON.parse(bytes.toString("utf8"));
  } catch {}
  return { status: res.status, body, bytes };
}

const reason = (body, status) => clean(body?.error_description || body?.error || `HTTP ${status}`);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function today(site) {
  const { status, body } = await request(site, "/api/today");
  if (status !== 200) throw new Failed(`No chip today: ${reason(body, status)}`);
  if (!Number.isInteger(body?.chip?.no)) throw new Failed(`${site} did not answer as Kernles does.`);
  return body.chip;
}

// Commands ---------------------------------------------------------------------------------------------

// Signing in ---------------------------------------------------------------------------------------------
//
// `login` opens kernles.com/cli in the browser with the SHA-256 of a secret made here (PKCE), and listens on 127.0.0.1
// for the browser to come back with a one-time code; the code and the secret then get a token from the API. The code
// is worth nothing without the secret, which never leaves this process. Meanwhile, or with no browser, a token made on
// kernles.com/connect can be pasted at the terminal. The first to finish wins.

const LOGIN_MINUTES = 10;
const CODE = /^[A-Za-z0-9_-]{43}$/;
const TOKEN = /^kl_[A-Za-z0-9_-]{16,200}$/;
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b./g; // keys such as the arrows, and a terminal's paste markers

/** The site whose pages go with an API: kernles.com for Kernles's own; another (development) serves both. */
const webOf = (site) => (site === SITE ? WEB : site);

/** What the CLI calls itself on the account's token list: "Kernles CLI on laptop" (ASCII, at most 60 characters). */
const clientName = () => `Kernles CLI on ${hostname().replace(/[^A-Za-z0-9._-]/g, "").slice(0, 45) || "this computer"}`;

class Stopped extends Failed {}

/**
 * Whether a browser can open on the screen of whoever is at this terminal. Not over SSH (it would open on the other
 * computer, or not at all, and the other computer's 127.0.0.1 is not this one), nor on Linux without a display.
 */
function browserHere() {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return false;
  if (process.platform === "darwin" || WINDOWS) return true;
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

// For the CLI's own tests only (cli/test, e2e/backend.spec.ts): KERNLES_TEST_PRINT_URL=1 prints the sign-in address
// instead of opening a browser, when the site is on this computer. For any other site it is ignored.
const printOnly = (site) => process.env.KERNLES_TEST_PRINT_URL === "1" && isLocal(new URL(site));

/** Opens the address in the default browser, with no shell in between (an argument list): true once it is on its way. */
function openBrowser(url) {
  const [command, args] =
    process.platform === "darwin" ? ["open", [url]] : WINDOWS ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  return new Promise((done) => {
    let child;
    try {
      child = spawn(command, args, { stdio: "ignore", detached: !WINDOWS, windowsHide: true });
    } catch {
      return done(false);
    }
    const starting = setTimeout(() => done(true), 3000); // still starting the browser after 3 s: on its way
    child.once("error", () => (clearTimeout(starting), done(false)));
    child.once("exit", (code) => (clearTimeout(starting), done(code === 0)));
    child.unref();
  });
}

const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The code and the secret it was asked for with, for a token. */
async function trade(site, code, verifier) {
  const { status, body } = await request(site, "/auth/cli/token", { method: "POST", json: { code, code_verifier: verifier } });
  if (status !== 200 || typeof body?.access_token !== "string" || !TOKEN.test(body.access_token)) throw new Failed(`Not signed in: ${reason(body, status)}`);
  return { token: body.access_token, handle: body.handle };
}

/**
 * Listens on 127.0.0.1, on a port the system picks, for one GET /callback?code=&state= with the state sent out (and
 * the Host it was sent to); anything else is 404. Its code is traded for a token, which `signedIn` saves; then the
 * browser is sent on to the site's /cli/done (/cli/done?failed=1 if the trade failed, which `stop` reports).
 */
async function listen({ site, web, state, verifier, signedIn, stop }) {
  const server = createServer();
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, ok);
  });
  const port = server.address().port;
  let taken = false;
  server.on("request", async (req, res) => {
    const raw = req.url || "";
    const at = raw.indexOf("?");
    const query = new URLSearchParams(at < 0 ? "" : raw.slice(at + 1));
    const [states, codes] = [query.getAll("state"), query.getAll("code")];
    const ours = !taken && req.method === "GET" && (at < 0 ? raw : raw.slice(0, at)) === "/callback" && req.headers.host === `127.0.0.1:${port}` &&
      states.length === 1 && same(states[0], state) && codes.length === 1 && CODE.test(codes[0]);
    if (!ours) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close" }).end("Not found.\n");
      return;
    }
    taken = true;
    let failed = false;
    try {
      const { token, handle } = await trade(site, codes[0], verifier);
      signedIn(token, handle);
    } catch (error) {
      failed = true;
      stop(error);
    }
    res.writeHead(302, { Location: `${web}/cli/done${failed ? "?failed=1" : ""}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Connection: "close" }).end();
  });
  return {
    port,
    close() {
      server.close();
      server.closeIdleConnections?.();
      setTimeout(() => server.closeAllConnections?.(), 1000).unref();
    },
  };
}

/**
 * Asks at the terminal for a token, showing * for each character typed or pasted, and checks it with /api/me before
 * `signedIn` saves it; one that does not work is asked for again. Ctrl-C (or Ctrl-D on an empty line) stops.
 */
function askForToken({ site, question, signedIn, stop }) {
  const input = process.stdin;
  let typed = "";
  let active = false;
  let over = false;
  const write = (text) => process.stdout.write(text);
  const ask = (text) => {
    if (over) return;
    typed = "";
    active = true;
    write(text);
  };
  const check = async (token) => {
    if (!TOKEN.test(token)) return ask("That is not a token (one starts with kl_). Paste it again: ");
    let answer;
    try {
      answer = await request(site, "/api/me", { token });
    } catch (error) {
      return ask(`${error.message} Paste it again: `);
    }
    if (answer.status === 200 && typeof answer.body?.handle === "string") return void signedIn(token, answer.body.handle);
    if (answer.status === 401) return ask("That token does not work. Paste another: ");
    return ask(`Could not check the token: ${reason(answer.body, answer.status)}. Paste it again: `);
  };
  const onData = (chunk) => {
    if (!active) return; // while a token is checked, keys are dropped
    for (const ch of String(chunk).replace(ESCAPES, "")) {
      if (ch === "\x03" || (ch === "\x04" && !typed)) {
        active = false;
        write("\n");
        return stop(new Stopped("Stopped. Not signed in."));
      }
      if (ch === "\r" || ch === "\n") {
        if (!typed.trim()) continue;
        active = false;
        write("\n");
        return void check(typed.trim());
      }
      if (ch === "\x7f" || ch === "\b") {
        if (typed) write("\b \b");
        typed = typed.slice(0, -1);
      } else if (ch === "\x15") {
        write("\b \b".repeat(typed.length)); // Ctrl-U
        typed = "";
      } else if (ch >= " " && ch <= "~" && typed.length < 300) {
        typed += ch;
        write("*");
      }
    }
  };
  input.setRawMode(true);
  input.setEncoding("utf8");
  input.on("data", onData);
  input.resume();
  ask(question);
  return {
    cancel() {
      if (over) return;
      over = true;
      if (active) write("\n");
      active = false;
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
    },
  };
}

async function login(site) {
  site = site || SITE;
  const web = webOf(site);
  const tokenAt = `a token at ${web}/connect`;
  const tty = Boolean(process.stdin.isTTY && typeof process.stdin.setRawMode === "function");
  let browser = browserHere();
  if (!browser && !tty) throw new Failed(`Not signed in: no browser here. Make ${tokenAt} and set KERNLES_TOKEN to it.`);

  let over = false;
  let settle;
  const outcome = new Promise((resolve, reject) => (settle = { resolve, reject }));
  const signedIn = (token, handle) => {
    if (over) return false;
    over = true;
    saveToken({ site, token });
    settle.resolve(handle);
    return true;
  };
  const stop = (error) => {
    if (over) return;
    over = true;
    settle.reject(error);
  };
  const timer = setTimeout(() => stop(new Failed(`Not signed in: no answer in ${LOGIN_MINUTES} minutes. Run npx kernles login again.`)), LOGIN_MINUTES * 60_000);
  let server = null;
  let prompt = null;
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    prompt?.cancel();
    server?.close();
  };
  try {
    let opened = false;
    if (browser) {
      const verifier = randomBytes(32).toString("base64url");
      const state = randomBytes(16).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      try {
        server = await listen({ site, web, state, verifier, signedIn, stop });
      } catch {
        browser = false; // nowhere to come back to: the token is the way in
      }
      if (server) {
        const url = `${web}/cli?${new URLSearchParams({ port: String(server.port), state, challenge, client: clientName() })}`;
        if (printOnly(site)) {
          console.log(`Sign-in address (test): ${url}`);
          opened = true;
        } else if ((opened = await openBrowser(url))) {
          console.log(`Opened ${new URL(web).host} in your browser to sign in.`);
        } else {
          console.log(`Could not open a browser. To sign in, open this address on this computer:\n  ${url}`);
        }
      }
    }
    if (!browser && !tty) throw new Failed(`Not signed in: no browser here. Make ${tokenAt} and set KERNLES_TOKEN to it.`);
    const lead = !browser ? `Make ${tokenAt}` : opened ? `No browser? Make ${tokenAt}` : `Or make ${tokenAt}`;
    if (tty) prompt = askForToken({ site, question: `${lead} and paste it here: `, signedIn, stop });
    else console.log(`${lead} and set KERNLES_TOKEN to it.`);
    const handle = await outcome;
    end();
    console.log(`Signed in as ${clean(handle || "you")}.`);
  } finally {
    end();
  }
}

async function spec(site, dir) {
  site = site || SITE;
  const chip = await today(site);
  const folder = resolve(dir || ".");
  mkdirSync(folder, { recursive: true });
  for (const [name, path] of [["spec.json", `/api/chips/${chip.no}/spec.json`], ["spec.md", `/api/chips/${chip.no}/spec.md`], ["machine.txt", `/api/chips/${chip.no}/machine.txt`]]) {
    const { status, body, bytes } = await request(site, path, { headers: { Accept: "*/*" } });
    if (status !== 200) throw new Failed(`Could not download ${name}: ${reason(body, status)}`);
    writeFileSync(join(folder, name), bytes);
    console.log(`Saved ${join(folder, name)}`);
  }
  console.log(`No. ${chip.no}, ${clean(chip.name)}: baseline ${Number(chip.baselineCycles).toLocaleString("en-US")} cycles.`);
}

async function submit(site, file, using, noWait) {
  if (!file) throw new Failed("Name the program: npx kernles submit kernel.json");
  const { token, site: tokenSite } = readToken(site);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Failed(`No such file: ${file}`);
  const program = readFileSync(file);
  if (program.length === 0 || program.length > MAX_FILE) throw new Failed("The file must be between 1 byte and 1 MB.");
  const label = clean(using || "").trim().slice(0, 40) || "By hand";
  const chip = await today(tokenSite);
  const form = new FormData();
  form.set("harness", label);
  form.set("kernel", new Blob([program], { type: "application/json" }), basename(file));
  // The same file, label and chip give the same key: sending it again returns the same run and does not count twice.
  const key = createHash("sha256").update(`${chip.no}\n${label}\n`).update(program).digest("hex");
  let { status, body: run } = await request(tokenSite, `/api/chips/${chip.no}/submissions`, { method: "POST", token, form, headers: { "Idempotency-Key": key } });
  if (status !== 200 && status !== 201) throw new Failed(`Not submitted: ${reason(run, status)}`);
  console.log(`Submitted to No. ${chip.no}: run ${clean(run.id)}${status === 200 ? " (sent before)" : ""}.`);
  if (noWait) return;
  const until = Date.now() + 30 * 60_000;
  while (run.status === "queued" || run.status === "running") {
    if (Date.now() > until) throw new Failed(`No result yet for run ${clean(run.id)}. See it on the site.`);
    await wait(2000);
    ({ status, body: run } = await request(tokenSite, `/api/submissions/${encodeURIComponent(run.id)}`, { token }));
    if (status !== 200) throw new Failed(`Could not read the run: ${reason(run, status)}`);
  }
  if (run.status === "passed") console.log(`Passed: ${Number(run.cycles).toLocaleString("en-US")} cycles.`);
  else {
    console.log(`Failed: ${clean(run.failure || "no reason given")}`);
    process.exitCode = 1;
  }
}

async function whoami(site) {
  let saved;
  try {
    saved = readToken(site);
  } catch (error) {
    if (error instanceof Failed && error.message.startsWith("Not signed in")) throw new Failed("Not signed in. Run: npx kernles login (or set KERNLES_TOKEN)");
    throw error;
  }
  const { status, body } = await request(saved.site, "/api/me", { token: saved.token });
  if (status === 401) throw new Failed("Not signed in: that token no longer works. Run: npx kernles login (or set KERNLES_TOKEN)");
  if (status !== 200 || typeof body?.handle !== "string") throw new Failed(`Could not read your account: ${reason(body, status)}`);
  console.log(`Signed in as ${clean(body.handle)}.`);
  const day = body.today;
  if (Number.isInteger(day?.chipNo) && Number.isInteger(day?.used) && Number.isInteger(day?.limit)) {
    const best = Number.isInteger(day.bestCycles) ? `, best ${day.bestCycles.toLocaleString("en-US")} cycles` : "";
    console.log(`Today: No. ${day.chipNo}, ${day.used} of ${day.limit} runs used${best}.`);
  }
}

async function logout() {
  const file = tokenFile();
  if (!existsSync(file)) return console.log("No token is kept here.");
  let saved = null;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
    saved.site = siteOf(saved.site);
    if (saved.site === OLD_SITE) saved.site = SITE;
    if (typeof saved.token !== "string" || !TOKEN.test(saved.token)) saved = null;
  } catch {
    saved = null; // damaged: forgotten, with nothing to revoke
  }
  let revoked = false;
  if (saved) {
    try {
      // The token revokes itself, at the site it was made for (DELETE /api/me/token). 401: it worked nowhere already.
      const { status } = await request(saved.site, "/api/me/token", { method: "DELETE", token: saved.token, timeout: 15_000 });
      revoked = status === 204 || status === 401;
    } catch {} // the site could not be reached
  }
  unlinkSync(file);
  console.log(revoked ? "Signed out: the token is revoked." : "Signed out here. Revoke the token on your account page.");
}

/** The version in package.json beside this file. */
function version() {
  try {
    return JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
  } catch {
    return "unknown";
  }
}

// Main ---------------------------------------------------------------------------------------------------

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      site: { type: "string" },
      dir: { type: "string" },
      using: { type: "string" },
      "no-wait": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, file] = positionals;
  if (values.version) return console.log(version());
  const site = values.site && siteOf(values.site);
  if (values.help || !command) return console.log(HELP);
  if (command === "login") return login(site);
  if (command === "spec") return spec(site, values.dir);
  if (command === "submit") return submit(site, file, values.using, values["no-wait"]);
  if (command === "whoami") return whoami(site);
  if (command === "logout") return logout();
  throw new Failed(`Unknown command: ${command}. Run npx kernles --help`);
}

main().catch((error) => {
  console.error(`kernles: ${error instanceof Failed || error.code?.startsWith?.("ERR_PARSE_ARGS") ? error.message : error.stack || error}`);
  process.exitCode = error instanceof Stopped ? 130 : 2;
});
