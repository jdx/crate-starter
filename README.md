# crate-starter

A small Cloudflare Worker that creates a new crate on crates.io and sets up
trusted publishing for it. A GitHub workflow asks for the crate and proves with
GitHub's own token (OIDC) which repository it belongs to. So no repository and no
computer needs a crates.io token or any other secret for it.

> **Limit who can edit this Worker before you deploy it.** Anyone who can edit it
> could replace it, even before the crates.io token is stored, and then misuse the
> token. See [Who can reach the token](#who-can-reach-the-token).

crates.io only lets you set up trusted publishing for a crate that exists. For
one request the Worker therefore

1. publishes version 0.0.0, an empty placeholder that links to the repository,
2. adds the repository's workflow as the trusted publisher,
3. turns off publishing with tokens for that crate.

## Use

Add this workflow to the default branch of the repository that will publish the
crate. Replace the address, the commit and the last two lines with yours:

```yaml
name: new crate
on:
  workflow_dispatch:
    inputs:
      name:
        description: The name of the new crate
        required: true
      dry-run:
        description: Check everything, but change nothing
        type: boolean
        default: true
permissions: {}
jobs:
  new-crate:
    runs-on: ubuntu-latest
    permissions:
      id-token: write # shows crate-starter which repository this is
    steps:
      - uses: jdx/crate-starter@COMMIT
        with:
          url: https://crate-starter.EXAMPLE.com
          name: ${{ inputs.name }}
          dry-run: ${{ inputs.dry-run }}
          workflow: release.yml # the workflow that will publish the crate
          environment: release # its GitHub environment, leave out if it has none
```

Then start it by hand, on GitHub or with `gh`:

```sh
gh workflow run new-crate.yml -f name=my-crate -f dry-run=true
```

If it stops halfway, start it again with the same values. It goes on where it
stopped.

The first real version must be higher than 0.0.0. crates.io doesn't allow crates
that only hold a name for a long time, so ask for one when the real version is
near.

## What it refuses

- A crate that exists, in any spelling (`my-crate`, `My_Crate`).
- A request without a valid token from GitHub Actions that was made for the address of
  this Worker.
- A repository whose owner isn't in `ALLOWED_OWNERS`.
- A workflow that wasn't started by hand (`workflow_dispatch`), or that a bot started,
  such as another workflow.
- Invalid names, and more than `DAILY_LIMIT` new crates in 24 hours.

It finishes a half-done crate only if it started that crate itself, the request
is the same, the crate still holds only the placeholder file it published, and
nobody has added another publisher. After that it never touches the crate again.
It has no request that changes or removes anything else.

## Who can do what

**Anyone with write access to a repository of an allowed owner** can start such a
workflow and ask for new crates, for that repository only. They can use up names in
your crates.io account, up to the daily limit, and you would have to delete those
crates by hand on crates.io. They can't change, publish or remove any other crate.

**The crates.io token** in the Worker is much stronger. It needs two scopes, and no smaller set
works:

| Scope | Needed for |
| --- | --- |
| `publish-new` | the placeholder |
| `trusted-publishing` | the publisher, and turning off tokens |

Without `publish-update`, crates.io itself refuses a new version of a crate that
exists. But `trusted-publishing` counts for all your crates: somebody with this
token could add their own repository as a publisher of any of them. crates.io
can't limit a token to crates that don't exist yet. That is why the token lives
only in this Worker, and why nobody but you may be able to change the Worker.

## Who can reach the token

Cloudflare doesn't show a stored secret again, but the Worker's code can read it.
So whoever can replace the code can get the token. That includes every key that can
edit all Workers in the account, even if it is only meant to deploy another one.

The Worker can share its Cloudflare account with others if all of this is true:

- **Coding agents** have at most read access to Cloudflare. This counts for
  connectors, `cf` and `wrangler` sign-ins, API tokens and signed-in browsers. An
  agent on a computer that is signed in with write access can replace this Worker.
- **Keys that deploy other Workers**, such as those in the secrets of GitHub
  repositories, are account API tokens with the scope **Specified Workers** and the
  role `Editor`, for only the Workers that they deploy. See
  [Cloudflare's documentation](https://developers.cloudflare.com/workers/authorization/workers/).
- **No other API token** can edit this Worker, whatever it was made for. That counts
  for your own tokens and for the account's, for tokens that can edit all Workers
  and for tokens whose **Specified Workers** include this one. A token that can hand
  out access counts too, because it can manage API tokens, members or user groups.
- **No Global API Key** is stored on a computer that agents use or in GitHub. It can
  do everything that you can, and it can't be scoped.
- **No other member** of the account can edit this Worker, or manage members or API
  tokens.

Keep it that way for as long as the token is stored. If something else needs write
access to all Workers later, revoke the crates.io token first. A key can't be scoped
to a Worker that doesn't exist yet, so create new Workers yourself and give their
deploy key access afterwards.

## Set it up

Do this on a computer that you trust with write access to your Cloudflare account.
You need Git and Node 22.19 or later. Don't set up automatic deploys, and don't store
a Cloudflare token for this Worker in GitHub.

**1. Limit the access.** Do this before the deploy in step 3. Otherwise somebody could
replace the code in between, and step 5 would give the token to their code. Make
everything in [the list above](#who-can-reach-the-token) true:

- Go through [your own API tokens](https://dash.cloudflare.com/profile/api-tokens) and
  [the account's](https://dash.cloudflare.com/?to=/:account/api-tokens). Revoke or
  scope every token that can edit all Workers. If this Worker exists already, do the
  same with every token whose **Specified Workers** include it.
- On the same two pages, revoke every token that can hand out access. Those have one of
  these permissions with `Edit` or `Write`: **API Tokens**, **Account API Tokens** or
  **Account Settings**. **SCIM Provisioning** counts too. The last two can change the
  account's members and user groups, and what they may edit.
- If your Global API Key is stored where agents or GitHub workflows can read it,
  remove it there and change it in your Cloudflare profile.

If something could edit this Worker after it was deployed, go through
[Somebody could edit this Worker](#somebody-could-edit-this-worker) instead of storing
the token right away.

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
nothing else is uploaded. In your own copy, change the address in `routes` to a
domain in your Cloudflare account, or remove `routes` and set `workers_dev` to
`true` to get a `workers.dev` address, and commit that. Then run:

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

The allowed GitHub owners, separated by commas. They aren't secret, but stored
this way a change to this repository can't change them:

```sh
npx wrangler secret put ALLOWED_OWNERS
```

**6. Try it.** Add the workflow from [Use](#use) to a repository and start it with a
free name and `dry-run` on. It changes nothing.

A dry run doesn't use the crates.io token. Only the first real crate shows that
the token works.

## Deploy a new version

Pull and run `./deploy` on the same computer. The script shows which files changed
since the last deploy from there and prints the command that shows
the changes themselves. Read those before you confirm. If
`package-lock.json` changed, look at that too: it decides which `wrangler` runs
while you are signed in.

## Replace a leaked token

Revoke the crates.io token first, at <https://crates.io/settings/tokens>.
Then look at the trusted publishers of your crates and remove any that you don't
know. crates.io also sends an email for every publisher that is added. At the end
make a new token as in step 4 and store it with
`npx wrangler secret put CRATES_IO_TOKEN`.

### Somebody could edit this Worker

This is the case when a key that can edit it leaked, when the account itself was
taken over, or when the access wasn't limited before the first deploy. The code and
all the stored settings may have been replaced, so do this in order:

1. If a crates.io token was stored, revoke it at <https://crates.io/settings/tokens>.
   Look at the trusted publishers of your crates and remove any that you don't know.
2. Shut out whoever had access. Revoke the API token that leaked. If it was the Global
   API Key, change that key: a new password doesn't make the old key invalid. If the
   account was taken over, change the password, end all sessions and change the Global
   API Key too. Then check the account's members and API tokens for any that you don't
   know, and make [the list](#who-can-reach-the-token) true again.
3. Run `./deploy`, so that the code is yours again.
4. Only then store both settings again, as in steps 4 and 5 of the setup: a new
   `CRATES_IO_TOKEN` and `ALLOWED_OWNERS`.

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
