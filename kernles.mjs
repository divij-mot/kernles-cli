#!/usr/bin/env node
// kernles: Kernles from the command line. See README.md, or run `npx kernles --help`.
//
// What it does, so that you can check it: it talks to one site only, Kernles's API (https://api.kernles.com unless you
// name another), over HTTPS, with Node's own fetch and no dependencies. It follows no redirects and sends a token only
// to the site it was made for. The token is kept in your user's config folder, readable by you alone. It reads the one file you
// name and sends it as it is, writes only spec.json, spec.md and machine.txt (for `spec`), and runs nothing it receives.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const SITE = "https://api.kernles.com"; // Kernles's API; the site itself is https://kernles.com
const OLD_SITE = "https://kernles.com"; // where version 0.1.0 sent everything: a token saved for it is the API's
const MAX_FILE = 1024 * 1024;
const MAX_ANSWER = 8 * 1024 * 1024; // the largest answer read from the API (the spec is well under 1 MB)
const WINDOWS = process.platform === "win32";

const HELP = `Kernles from the command line.

  npx kernles login                         sign in: open the address shown, type the code, press Allow
  npx kernles whoami                        who is signed in here, and today's runs used
  npx kernles spec [--dir DIR]              save today's spec.json, spec.md and machine.txt
  npx kernles submit FILE [--using TEXT]    submit a program to today's chip and wait for its result
  npx kernles logout                        forget the token kept here

Options: --site URL (another API, for development), --no-wait (submit without waiting).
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

async function request(site, path, { method = "GET", token, json, form, headers = {} } = {}) {
  let res;
  try {
    res = await fetch(site + path, {
      method,
      redirect: "manual", // a redirect is refused: the token goes to the site and nowhere else
      signal: AbortSignal.timeout(120_000),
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

async function login(site) {
  site = site || SITE;
  const start = await request(site, "/auth/device", { method: "POST", json: { client_name: `Kernles CLI on ${hostname().slice(0, 40)}` } });
  if (start.status !== 200) throw new Failed(`Could not start signing in: ${reason(start.body, start.status)}`);
  const { device_code, user_code, verification_uri, interval = 5, expires_in = 600 } = start.body;
  console.log(`Open ${clean(verification_uri)}, signed in with X,`);
  console.log(`type the code ${clean(user_code)} and press Allow.`);
  let every = Math.min(Math.max(Number(interval) || 5, 1), 60) * 1000;
  const until = Date.now() + Math.min(Number(expires_in) || 600, 900) * 1000;
  while (Date.now() < until) {
    await wait(every);
    const { status, body } = await request(site, "/auth/device/token", { method: "POST", json: { device_code } });
    if (status === 200) {
      saveToken({ site, token: body.access_token });
      console.log(`Signed in as ${clean(body.handle || "you")}.`);
      return;
    }
    if (body?.error === "slow_down") every += 5000;
    else if (body?.error !== "authorization_pending") throw new Failed(`Not signed in: ${reason(body, status)}`);
  }
  throw new Failed("The code expired. Run npx kernles login again.");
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

function logout() {
  const file = tokenFile();
  if (!existsSync(file)) return console.log("No token is kept here.");
  unlinkSync(file);
  console.log("Signed out here. Revoke the token on your account page too.");
}

// Main ---------------------------------------------------------------------------------------------------

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { site: { type: "string" }, dir: { type: "string" }, using: { type: "string" }, "no-wait": { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  const [command, file] = positionals;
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
  process.exitCode = 2;
});
