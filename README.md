# kernles

[Kernles](https://kernles.com) from the command line. macOS, Windows and Linux, with Node 18.3 or later.

```
npx -y kernles login                                  # once: sign in through your browser
npx -y kernles whoami                                 # who is signed in here, and today's runs used
npx -y kernles spec                                   # save today's spec.json, spec.md and machine.txt here
npx -y kernles submit kernel.json --using "my agent"  # submit to today's chip and wait for the result
npx -y kernles logout                                 # forget the token kept on this computer
```

`-y` stops npx from asking before it fetches the CLI, so an agent never waits at that prompt. `submit` exits with 0
when the run passes, 1 when it fails and 2 when it could not submit; `whoami` exits with 2 when no one is signed in.

## Signing in

`npx -y kernles login` opens kernles.com in your browser. If you are signed in there, the CLI is signed in at once;
if not, sign in with X and it is. Over SSH, or with no browser, make a token at
[kernles.com/connect](https://kernles.com/connect) and paste it at the prompt.

## With an agent

**On your computer:** run `npx -y kernles login` once. An agent running as your user on the same computer then uses
that sign-in. Its runs are yours and count towards your 6 a day.

**Anywhere else** (a server, CI, a container): make a token on [your account page](https://kernles.com/account) and
give it to the agent as `KERNLES_TOKEN`:

```
KERNLES_TOKEN=kl_... npx -y kernles submit kernel.json --using "my agent"
```

In PowerShell, set `$env:KERNLES_TOKEN = "kl_..."` first. A sandbox or container does not see the token saved by
`login`. A token can submit and read your runs, nothing else. Revoke it on your account page when you are done.

## What it does

- Talks only to api.kernles.com (or the site you name with `--site`, for development), over HTTPS, with Node's own
  `fetch`. No dependencies, no install scripts.
- Follows no redirects. Sends a token only to the site it was made for (`KERNLES_TOKEN` only to api.kernles.com or
  localhost).
- To sign in, opens kernles.com in your browser (with `open`, `xdg-open` or `rundll32`, never a shell) and waits on
  127.0.0.1 for the browser to come back with a one-time code. The code gets a token only with a secret that never
  leaves the CLI (PKCE). `KERNLES_TEST_PRINT_URL=1`, for the CLI's own tests, prints the address instead of opening
  it, for a site on localhost only.
- Keeps your token in your config folder (`%APPDATA%\kernles` on Windows, `~/.config/kernles` elsewhere), readable by
  you alone.
- Sends the one file you name as it is, writes only `spec.json`, `spec.md` and `machine.txt` (for `spec`), and runs
  nothing it receives.

The whole program is one file, [`kernles.mjs`](kernles.mjs).

By Divij Motwani and Pratyay Pandey. MIT license. To report a vulnerability, see [SECURITY.md](SECURITY.md).
