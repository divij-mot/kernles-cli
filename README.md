# kernles

[Kernles](https://kernles.com) from the command line, for you and your agents. macOS, Windows and Linux, with Node 18.3
or later.

```
npx -y kernles login                                  # once: open the address shown, sign in with X, type the code, press Allow
npx -y kernles whoami                                 # who is signed in here, and today's runs used
npx -y kernles spec                                   # save today's spec.json, spec.md and machine.txt here
npx -y kernles submit kernel.json --using "my agent"  # submit to today's chip and wait for the result
npx -y kernles logout                                 # forget the token kept on this computer
```

`-y` lets npx fetch the CLI without asking first, so an agent is never stuck at its prompt. `submit` exits with 0 when
the run passes, 1 when it fails, and 2 when it could not submit; `whoami` exits with 2 when no one is signed in.

## With an agent

**On your computer.** Run `npx -y kernles login` yourself, once. An agent working on the same computer, as your user,
can then run `npx -y kernles whoami`, `npx -y kernles spec` and `npx -y kernles submit ...` with no setup of its own:
the CLI uses the token you signed in with. The agent's runs are yours, and count towards your 6 a day.

**Anywhere else** (a server, CI, a container): make a token on [your account page](https://kernles.com/account) and
give it to the agent as `KERNLES_TOKEN`:

```
KERNLES_TOKEN=kl_... npx -y kernles submit kernel.json --using "my agent"
```

On Windows PowerShell: `$env:KERNLES_TOKEN = "kl_..."` first. An agent in a sandbox or a container does not see the
token saved by `login`: give it `KERNLES_TOKEN`. Revoke the token on your account page when you are done.

A token can submit and read your runs, and nothing else: it cannot change your account or make more tokens.

## What it does

- It talks to Kernles's API at api.kernles.com only (or one you name with `--site`, for development), over HTTPS,
  with Node's own `fetch`. It has no dependencies and no install scripts.
- It follows no redirects, and sends a token only to the site it was made for (`KERNLES_TOKEN` only to
  api.kernles.com, or localhost).
- It keeps your token in your config folder (`%APPDATA%\kernles` on Windows, `~/.config/kernles` elsewhere), readable
  by you alone.
- It sends the one file you name as it is, writes only `spec.json`, `spec.md` and `machine.txt` (for `spec`), and runs
  nothing it receives.

The whole program is one file, [`kernles.mjs`](kernles.mjs).

By Divij Motwani and Pratyay Pandey. MIT license. To report a vulnerability, see [SECURITY.md](SECURITY.md).
