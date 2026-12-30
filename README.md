# crate-starter

A small Cloudflare Worker that creates a new crate on crates.io and sets up
trusted publishing for it. Computers that run coding agents then need no
crates.io token.

crates.io only lets you set up trusted publishing for a crate that exists. For
one request the Worker therefore

1. publishes version 0.0.0, an empty placeholder that links to the repository,
2. adds the repository's workflow as the trusted publisher,
3. turns off publishing with tokens for that crate.

## Use

```sh
export CRATE_STARTER_URL=https://crate-starter.EXAMPLE.workers.dev
export CRATE_STARTER_SECRET=...   # the shared secret

bin/new-crate my-crate --repo OWNER/NAME --workflow release.yml --dry-run
bin/new-crate my-crate --repo OWNER/NAME --workflow release.yml
```

Add `--environment NAME` if the workflow uses a GitHub environment. The command
is a single file that needs only Node, so it can be copied elsewhere.

If it stops halfway, run the same command again. It goes on where it stopped.

The first real version must be higher than 0.0.0. crates.io doesn't allow crates
that only hold a name for a long time, so ask for one when the real version is
near.

## What it refuses

- A crate that exists, in any spelling (`my-crate`, `My_Crate`).
- A repository whose owner isn't in `ALLOWED_OWNERS`.
- Invalid names, and more than `DAILY_LIMIT` new crates in 24 hours.

It finishes a half-done crate only if it started that crate itself, the request
is the same, the crate still holds only the placeholder file it published, and
nobody has added another publisher. After that it never touches the crate again.
It has no request that changes or removes anything else.

## What the secrets can do

**The shared secret** can only ask for new crates. Somebody who has it can use up
names in your crates.io account, up to the daily limit, and you would have to
delete those crates by hand on crates.io. Each of those crates can only be published
from a repository of an allowed owner, so anyone who can push to that repository
can publish it. The secret can't change, publish or remove any other crate.

**The crates.io token** is much stronger. It needs two scopes, and no smaller set
works:

| Scope | Needed for |
| --- | --- |
| `publish-new` | the placeholder |
| `trusted-publishing` | the publisher, and turning off tokens |

Without `publish-update`, crates.io itself refuses a new version of a crate that
exists. But `trusted-publishing` counts for all your crates: somebody with this
token could add their own repository as a publisher of any of them. crates.io
can't limit a token to crates that don't exist yet. That is why the token lives
only in this Worker, in an account that agents can't reach.

## Set it up

Do all of this on a laptop where no agents run. You need Git and Node 22.19 or
later.

**1. Create the Cloudflare account.** Make a new account with its own email
address or alias, its own long password and a passkey or security key. Don't
invite other accounts, and create no API tokens. Never sign in to it in a browser
that agents can control. The free plan is enough. Open **Workers & Pages** once
and choose a `workers.dev` name.

**2. Get the code and sign in.** Clone this repository, open its folder and run:

```sh
npm ci --ignore-scripts
```

```sh
npx wrangler login
```

```sh
npx wrangler whoami
```

The last command must show the new account and no other.

**3. Read the code and deploy it.** Read `src/worker.js` and `wrangler.json`:
nothing else is uploaded. Then run:

```sh
./deploy
```

It shows the exact commit, asks you to type its short id, and refuses uncommitted
changes. Note the address that it prints. The Worker refuses every request until
the next step is done.

**4. Make the crates.io token.** Open <https://crates.io/settings/tokens/new>:

- Name: `crate-starter`
- Expiration: 365 days, or less if you don't mind repeating this step
- Scopes: only `publish-new` and `trusted-publishing`
- Crates: leave empty

Your crates.io account needs a verified email address. Keep the page open, since
the token is shown only once.

**5. Store the settings.** Each command asks for a value and doesn't show it.

```sh
npx wrangler secret put CRATES_IO_TOKEN
```

For the shared secret, first make a random value:

```sh
openssl rand -hex 32
```

```sh
npx wrangler secret put AGENT_SECRET
```

The allowed GitHub owners, separated by commas. They aren't secret, but stored
this way a change to this repository can't change them:

```sh
npx wrangler secret put ALLOWED_OWNERS
```

**6. Try it.** On the computer with the agents, set `CRATE_STARTER_URL` and
`CRATE_STARTER_SECRET`, then run this with a free name and a real repository. It
changes nothing:

```sh
bin/new-crate some-free-name --repo OWNER/NAME --workflow release.yml --dry-run
```

A dry run doesn't use the crates.io token. Only the first real crate shows that
the token works.

**7. Sign out.** This removes the Cloudflare sign-in from the laptop until the
next deploy:

```sh
npx wrangler logout
```

## Deploy a new version

Pull, sign in with `npx wrangler login`, run `./deploy`, sign out. The script
shows which files changed since the last deploy from this laptop and prints the
command that shows the changes themselves. Read those before you confirm. If
`package-lock.json` changed, look at that too: it decides which `wrangler` runs
while you are signed in.

## Replace a leaked secret

**The shared secret:** make a new value with `openssl rand -hex 32`, store it with
`npx wrangler secret put AGENT_SECRET`, and give it to the computers that use it.
The old one stops working at once. Then look for crates you don't know at
<https://crates.io/me/crates>.

**The crates.io token:** revoke it first, at <https://crates.io/settings/tokens>.
Then look at the trusted publishers of your crates and remove any that you don't
know. crates.io also sends an email for every publisher that is added. At the end
make a new token as in step 4 and store it with
`npx wrangler secret put CRATES_IO_TOKEN`.

**The Cloudflare account:** revoke the crates.io token first, then change the
password, end all sessions and check the account's members and API tokens.

## Settings and logs

`DAILY_LIMIT` is in `wrangler.json`. The Worker writes one line for each request
that passes the first checks, with the crate, the repository and the result. You
find them under the Worker's **Logs** in the Cloudflare dashboard. They hold no
secrets.

## Tests

```sh
npm ci --ignore-scripts
npm test
```

They run the real Worker file in Cloudflare's local runtime against a fake
crates.io, and check the generated `.crate` file with the real `cargo`. They need
no account and create no crates.
