# crate-starter

A small Cloudflare Worker that creates a new crate on crates.io and sets up
trusted publishing for it. Computers that run coding agents then need no
crates.io token.

> **Limit who can edit this Worker before you store the crates.io token.** Agents
> get only read access to Cloudflare, and deploy keys only their own Worker. Anyone
> who can edit this Worker could replace it and misuse the token. See
> [Who can reach the token](#who-can-reach-the-token).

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
only in this Worker, and why nothing but the trusted laptop may be able to change the Worker.

## Who can reach the token

Cloudflare doesn't show a stored secret again, but the Worker's code can read it.
So whoever can replace the code can get the token. That includes every key that can
edit all Workers in the account, even if it is only meant to deploy another one.

This Worker shares its Cloudflare account with others. The setup relies on one
trusted laptop, on agents that can only read, and on deploy keys that reach only
their own Worker:

- **The trusted laptop** may stay signed in to Cloudflare with write access. It is
  used for few things. Anything that runs there, an agent included, can replace
  this Worker, so use agents there only for work that you would trust with that.
- **Agents on all other computers** reach Cloudflare only through a connector with
  read-only credentials. Those computers have no `cf` or `wrangler` sign-in, no
  Cloudflare API token or Global API Key, and no browser that agents can control
  and that is signed in to Cloudflare.
- **Keys that deploy other Workers**, such as those in the secrets of GitHub
  repositories, are account API tokens with the scope **Specified Workers** and the
  role `Editor`, for only the Workers that they deploy. See
  [Cloudflare's documentation](https://developers.cloudflare.com/workers/authorization/workers/).
- **No other API token** can edit all Workers, whatever it was made for. That counts
  for your own tokens and for the account's.

Keep it that way for as long as the token is stored. If agents or a deploy key need
write access to all Workers later, revoke the crates.io token first. A key that
creates new Workers needs that access, so create them from the trusted laptop and
give the deploy key access afterwards.

Other members of the account who can edit this Worker, or manage members or API
tokens, can reach the token too.

## Set it up

Do this on the trusted laptop. You need Git and Node 22.19 or later. Don't set up
automatic deploys, and don't store a Cloudflare token for this Worker in GitHub.

**1. Limit the access.** Do this before you store the crates.io token in step 5. Make
agents read-only and scope the deploy keys, as in
[the list above](#who-can-reach-the-token). Then go through
[your own API tokens](https://dash.cloudflare.com/profile/api-tokens) and
[the account's](https://dash.cloudflare.com/?to=/:account/api-tokens), and revoke or
scope every token that can edit all Workers.

**2. Get the code and sign in.** Clone this repository, open its folder and run:

```sh
npm ci --ignore-scripts
```

```sh
npx wrangler whoami
```

The last command shows the account that the Worker goes to. If you aren't signed
in, run `npx wrangler login` first.

**3. Read the code and deploy it.** Read `src/worker.js` and `wrangler.json`:
nothing else is uploaded. Then run:

```sh
./deploy
```

It shows the exact commit, asks you to type its short id, and refuses uncommitted
changes. Note the address that it prints. The Worker refuses every request until
step 5 is done.

**4. Make the crates.io token.** Open <https://crates.io/settings/tokens/new>:

- Name: `crate-starter`
- Expiration: 90 days, or longer if you don't want to repeat this step so often
- Scopes: only `publish-new` and `trusted-publishing`
- Crates: leave empty

Your crates.io account needs a verified email address. Keep the page open, since
the token is shown only once.

**5. Store the settings.** Do this right after the deploy in step 3. Each command
asks for a value and doesn't show it.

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

**6. Try it.** On a computer with agents, set `CRATE_STARTER_URL` and
`CRATE_STARTER_SECRET`, then run this with a free name and a real repository. It
changes nothing:

```sh
bin/new-crate some-free-name --repo OWNER/NAME --workflow release.yml --dry-run
```

A dry run doesn't use the crates.io token. Only the first real crate shows that
the token works.

## Deploy a new version

On the trusted laptop, pull and run `./deploy`. The script shows which files
changed since the last deploy from this laptop and prints the command that shows
the changes themselves. Read those before you confirm. If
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

**A key that can edit this Worker, or the account itself:** treat the
crates.io token as leaked and revoke it first. Then revoke the key, or change the
password and end all sessions. Check the account's members and API tokens, run
`./deploy` again from the laptop, and only then store new secrets.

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

## License

[MIT](LICENSE)
