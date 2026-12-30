import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import { makeToken, setup, stranger, wanted } from "./setup.js";

const fullRun = ["publish", "add", "patch"];

test("creates a crate and sets up its publisher", async (t) => {
  const { fake, send } = await setup(t);
  const answer = await send({ ...wanted, environment: "crates-io" });
  assert.deepEqual(answer, {
    status: 200,
    message: "created this crate",
    url: "https://crates.io/crates/new-crate",
  });
  assert.deepEqual(fake.changes, fullRun);
  const crate = fake.crates.get("new-crate");
  assert.equal(crate.trustpub_only, true);
  assert.equal(crate.versions[0].num, "0.0.0");
  assert.equal(crate.metadata.repository, "https://github.com/good-owner/some.repo");
  assert.deepEqual(crate.configs, [
    {
      crate: "new-crate",
      repository_owner: "good-owner",
      repository_name: "some.repo",
      workflow_filename: "release.yml",
      environment: "crates-io",
    },
  ]);
});

test("refuses a crate that exists, in any spelling", async (t) => {
  const { fake, send } = await setup(t);
  fake.addCrate("New_Crate");
  for (const name of ["New_Crate", "new-crate", "NEW-CRATE"]) {
    const answer = await send({ ...wanted, name });
    assert.equal(answer.status, 409);
    assert.match(answer.error, /exists already/);
  }
  assert.deepEqual(fake.changes, []);
});

test("refuses bad requests before calling crates.io", async (t) => {
  const { fake, send } = await setup(t);
  const cases = [
    [400, { name: "" }],
    [400, { name: "1abc" }],
    [400, { name: "_abc" }],
    [400, { name: "a b" }],
    [400, { name: "a/../serde" }],
    [400, { name: "ünicode" }],
    [400, { name: "a".repeat(65) }],
    [400, { name: ["abc"] }],
    [400, { workflow: ".github/workflows/release.yml" }],
    [400, { workflow: "release.sh" }],
    [400, { workflow: undefined }],
    [400, { environment: "" }],
    [400, { environment: 'a"b' }],
    [400, { dry_run: "yes" }],
    [400, { token: "x" }],
    [400, { repository: "good-owner/other" }],
  ];
  for (const [status, change] of cases) {
    const answer = await send({ ...wanted, ...change });
    assert.equal(answer.status, status, JSON.stringify(change));
    assert.ok(answer.error);
  }
  for (const body of ["", "null", "[]", "nonsense"]) assert.equal((await send(body)).status, 400);
  assert.deepEqual(fake.calls, []);
});

test("accepts any allowed owner, upper or lower case", async (t) => {
  const { fake, send } = await setup(t);
  assert.equal((await send(wanted, { claims: { repository: "OTHER-owner/repo" } })).status, 200);
  assert.equal(fake.crates.get("new-crate").configs[0].repository_owner, "OTHER-owner");
});

test("refuses other repositories", async (t) => {
  const { fake, send } = await setup(t);
  for (const repository of [
    "bad-owner/repo",
    "good-owner-2/repo",
    "good-owner",
    "good-owner/a/b",
    "good-owner/..",
    'good-owner/a"b',
    "good-owner/repo\n",
    null,
  ]) {
    assert.equal((await send(wanted, { claims: { repository } })).status, 403, repository);
  }
  assert.deepEqual(fake.calls, []);
});

test("needs a valid token from GitHub", async (t) => {
  const { fake, send, url } = await setup(t);
  const now = Math.floor(Date.now() / 1000);
  const aud = url.origin;
  const good = makeToken({ aud });
  const [header, payload, signature] = good.split(".");
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const otherPayload = encode({ ...JSON.parse(Buffer.from(payload, "base64url")), repository: "good-owner/other" });
  const tokens = {
    empty: "",
    nonsense: "wrong",
    "not JSON": "a.b.c",
    "without a signature": `${header}.${payload}.`,
    "algorithm none": `${encode({ alg: "none", kid: "test-key" })}.${payload}.`,
    "algorithm none with a signature": makeToken({ aud }, { header: { alg: "none" } }),
    "another algorithm": makeToken({ aud }, { header: { alg: "HS256" } }),
    "changed claims": `${header}.${otherPayload}.${signature}`,
    "signed by somebody else": makeToken({ aud }, { key: stranger.privateKey }),
    "a key that it brings along": makeToken(
      { aud },
      { key: stranger.privateKey, header: { jwk: stranger.publicKey.export({ format: "jwk" }) } },
    ),
    "an unknown key": makeToken({ aud }, { header: { kid: "other" } }),
    "no key": makeToken({ aud }, { header: { kid: undefined } }),
    "another issuer": makeToken({ aud, iss: "https://token.actions.githubusercontent.com.example.com" }),
    "another address": makeToken({ aud: "https://example.com" }),
    "no address": makeToken({}),
    "a list of addresses": makeToken({ aud: [aud, "https://example.com"] }),
    expired: makeToken({ aud, exp: now - 120 }),
    "no end": makeToken({ aud, exp: undefined }),
    "not valid yet": makeToken({ aud, nbf: now + 120 }),
    "no start": makeToken({ aud, nbf: undefined }),
  };
  for (const [what, token] of Object.entries(tokens)) {
    assert.equal((await send(wanted, { authorization: `Bearer ${token}` })).status, 401, what);
  }
  for (const authorization of [null, good, `Basic ${good}`]) {
    assert.equal((await send(wanted, { authorization })).status, 401);
  }
  assert.deepEqual(fake.calls, []);
  assert.equal((await send(wanted, { authorization: `Bearer ${good}` })).status, 200);
});

test("needs a workflow that was started by hand", async (t) => {
  const { fake, send } = await setup(t);
  for (const event_name of ["push", "pull_request", "pull_request_target", "issue_comment", "dynamic", undefined]) {
    assert.equal((await send(wanted, { claims: { event_name } })).status, 403, event_name);
  }
  for (const actor of ["github-actions[bot]", "some-app[bot]", "", undefined]) {
    assert.equal((await send(wanted, { claims: { actor } })).status, 403, actor);
  }
  assert.deepEqual(fake.calls, []);
});

test("refuses everything while GitHub's keys can't be read", async (t) => {
  const { fake, jwks, send } = await setup(t);
  const { json } = jwks;
  for (const answer of [{ status: 500, json }, { status: 200, json: {} }, { status: 200, json: null }]) {
    Object.assign(jwks, answer);
    assert.equal((await send(wanted)).status, 502);
  }
  assert.deepEqual(fake.calls, []);
});

test("has no other request", async (t) => {
  const { fake, send } = await setup(t);
  assert.equal((await send(wanted, { path: "/other" })).status, 404);
  assert.equal((await send(wanted, { method: "GET" })).status, 404);
  assert.equal((await send(wanted, { method: "DELETE" })).status, 404);
  assert.deepEqual(fake.calls, []);
});

test("refuses everything until it is set up", async (t) => {
  for (const settings of [
    { ALLOWED_OWNERS: " " },
    { CRATES_IO_TOKEN: "" },
    { DAILY_LIMIT: "" },
    { DAILY_LIMIT: "many" },
  ]) {
    const { fake, send } = await setup(t, { settings });
    assert.equal((await send(wanted)).status, 500, JSON.stringify(settings));
    assert.deepEqual(fake.calls, []);
  }
});

test("a repeated request changes nothing", async (t) => {
  const { fake, send } = await setup(t);
  await send(wanted);
  // Changes made by hand later must stay.
  fake.crates.get("new-crate").configs = [];
  fake.crates.get("new-crate").trustpub_only = false;
  const answer = await send(wanted);
  assert.equal(answer.status, 200);
  assert.match(answer.message, /nothing to do/);
  assert.deepEqual(fake.changes, fullRun);
  assert.equal((await send({ ...wanted, workflow: "other.yml" })).status, 409);
  assert.equal((await send({ ...wanted, name: "new_crate" })).status, 409);
  assert.deepEqual(fake.changes, fullRun);
});

for (const step of ["look up", "publish", "add", "patch"]) {
  for (const failure of ["refuse", "lose request", "lose answer"]) {
    test(`goes on after a failure: ${step}, ${failure}`, async (t) => {
      const { fake, send } = await setup(t);
      fake.failures[step] = failure;
      const first = await send(wanted);
      assert.equal(first.status, 502);
      assert.match(first.error, /crates\.io said no/);
      assert.ok(!first.error.includes(fake.token));
      assert.equal((await send(wanted)).status, 200);
      const crate = fake.crates.get("new-crate");
      assert.equal(crate.configs.length, 1);
      assert.equal(crate.trustpub_only, true);
      assert.match((await send(wanted)).message, /nothing to do/);
    });
  }
}

test("goes on after a failure while listing the publishers", async (t) => {
  const { fake, send } = await setup(t);
  fake.failures.add = "lose answer";
  await send(wanted);
  fake.failures.list = "lose request";
  assert.equal((await send(wanted)).status, 502);
  assert.equal((await send(wanted)).status, 200);
  assert.equal(fake.crates.get("new-crate").configs.length, 1);
});

test("goes on after crates.io didn't answer in time", async (t) => {
  const edit = (code) => code.replace("timeout(30_000)", "timeout(300)");
  const { fake, send } = await setup(t, { edit });
  fake.failures.publish = "hang";
  const answer = await send(wanted);
  assert.equal(answer.status, 502);
  assert.match(answer.error, /no answer from crates\.io/);
  await new Promise((resolve) => setTimeout(resolve, 1000)); // the crate appears late
  assert.match((await send(wanted)).message, /finished/);
  assert.deepEqual(fake.changes, fullRun);
});

test("doesn't finish a crate that has changed since", async (t) => {
  const changes = {
    "a newer version": (crate) => crate.versions.unshift({ num: "0.1.0", checksum: "11" }),
    "another file": (crate) => (crate.versions[0].checksum = "11"),
    "another version": (crate) => (crate.versions[0].num = "0.0.1"),
    "another publisher": (crate) =>
      crate.configs.push({ repository_owner: "x", repository_name: "y", workflow_filename: "z.yml" }),
  };
  for (const [what, change] of Object.entries(changes)) {
    const { fake, send } = await setup(t);
    fake.failures.add = "refuse";
    await send(wanted);
    change(fake.crates.get("new-crate"));
    const before = [...fake.changes];
    assert.equal((await send(wanted)).status, 409, what);
    assert.deepEqual(fake.changes, before, what);
  }
});

test("doesn't finish a half-done crate with other values", async (t) => {
  const { fake, send } = await setup(t);
  fake.failures.add = "refuse";
  await send(wanted);
  const before = [...fake.changes];
  for (const change of [{ workflow: "x.yml" }, { environment: "x" }]) {
    assert.equal((await send({ ...wanted, ...change })).status, 409);
  }
  assert.equal((await send(wanted, { claims: { repository: "good-owner/other" } })).status, 409);
  assert.deepEqual(fake.changes, before);
});

test("goes on when the repository is spelled in another case", async (t) => {
  const { fake, send } = await setup(t);
  fake.failures.add = "refuse";
  await send(wanted);
  const claims = { repository: "Good-Owner/Some.Repo" };
  assert.match((await send(wanted, { claims })).message, /finished/);
  assert.match((await send(wanted, { claims })).message, /nothing to do/);
  assert.equal(fake.crates.get("new-crate").configs.length, 1);
});

test("doesn't touch somebody else's crate after a lost publish", async (t) => {
  const { fake, send } = await setup(t);
  fake.failures.publish = "lose request";
  await send(wanted);
  fake.addCrate("new-crate", { versions: [{ num: "0.0.0", checksum: "11" }] });
  assert.equal((await send(wanted)).status, 409);
  assert.deepEqual(fake.changes, ["publish"]);
});

test("a token without publish-update can't publish to a crate that was missed", async (t) => {
  const { fake, send } = await setup(t);
  const crate = fake.addCrate("new-crate");
  const lookUp = fake["look up"];
  fake["look up"] = () => ({ status: 404, json: { errors: [{ detail: "does not exist" }] } });
  assert.equal((await send(wanted)).status, 502);
  fake["look up"] = lookUp;
  assert.match((await send(wanted)).error, /exists already/);
  assert.deepEqual(crate.versions.map((version) => version.num), ["1.0.0"]);
  assert.deepEqual(fake.changes, ["publish"]);
});

test("needs only the two scopes", async (t) => {
  for (const scope of ["publish-new", "trusted-publishing"]) {
    const { fake, send } = await setup(t);
    fake.scopes = [scope];
    const answer = await send(wanted);
    assert.equal(answer.status, 502);
    assert.match(answer.error, /required permissions/);
  }
});

test("limits the crates in 24 hours", async (t) => {
  const { fake, send } = await setup(t, { settings: { DAILY_LIMIT: "2" } });
  fake.failures.publish = "refuse";
  assert.equal((await send({ ...wanted, name: "refused" })).status, 502); // doesn't count
  fake.failures.publish = "lose request";
  assert.equal((await send({ ...wanted, name: "one" })).status, 502); // counts
  fake.failures.add = "refuse";
  assert.equal((await send({ ...wanted, name: "two" })).status, 502);
  assert.equal((await send({ ...wanted, name: "three" })).status, 429);
  assert.equal((await send({ ...wanted, name: "three", dry_run: true })).status, 429);
  // Finishing started crates is still possible.
  assert.equal((await send({ ...wanted, name: "one" })).status, 200);
  assert.equal((await send({ ...wanted, name: "two" })).status, 200);
});

test("the limit ends after the period", async (t) => {
  const edit = (code) => code.replace("24 * 60 * 60 * 1000", "1000");
  const { send } = await setup(t, { settings: { DAILY_LIMIT: "1" }, edit });
  assert.equal((await send({ ...wanted, name: "one" })).status, 200);
  assert.equal((await send({ ...wanted, name: "two" })).status, 429);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal((await send({ ...wanted, name: "two" })).status, 200);
});

test("a dry run changes nothing", async (t) => {
  const { fake, send } = await setup(t, { settings: { DAILY_LIMIT: "1" } });
  const dry = { ...wanted, dry_run: true };
  assert.match((await send(dry)).message, /would create/);
  assert.match((await send({ ...dry, name: "other" })).message, /would create/);
  assert.deepEqual(fake.changes, []);
  fake.failures.add = "refuse";
  await send(wanted);
  const before = [...fake.changes];
  assert.match((await send(dry)).message, /would finish/);
  assert.deepEqual(fake.changes, before);
});

test("runs one request at a time", async (t) => {
  const { fake, send } = await setup(t);
  const answers = await Promise.all([send(wanted), send(wanted), send(wanted)]);
  assert.ok(answers.some((answer) => answer.status === 200));
  assert.ok(answers.every((answer) => answer.status === 200 || /another request/.test(answer.error)));
  assert.deepEqual(fake.changes, fullRun);
});

test("the GitHub action", async (t) => {
  const { fake, url } = await setup(t);
  // Stands in for the part of GitHub that hands out tokens to a job.
  const github = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, "http://localhost");
    const okay = pathname === "/token" && searchParams.get("v") === "1" && request.headers.authorization === "Bearer job";
    response.writeHead(okay ? 200 : 403);
    response.end(JSON.stringify(okay ? { value: makeToken({ aud: searchParams.get("audience") }) } : {}));
  });
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  t.after(() => github.close());

  const inputs = { URL: url.href, NAME: "new-crate", WORKFLOW: "release.yml", ENVIRONMENT: "", "DRY-RUN": "false" };
  const job = {
    ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${github.address().port}/token?v=1`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "job",
  };
  const run = (changes = {}, env = job) => {
    const given = Object.entries({ ...inputs, ...changes }).map(([name, value]) => [`INPUT_${name}`, value]);
    return promisify(execFile)(process.execPath, [new URL("../action.js", import.meta.url).pathname], {
      env: { PATH: process.env.PATH, ...env, ...Object.fromEntries(given) },
    }).then(
      ({ stdout }) => ({ code: 0, output: stdout }),
      ({ code, stderr }) => ({ code, output: stderr }),
    );
  };

  assert.match((await run({ "DRY-RUN": "true" })).output, /^dry run: would create/);
  assert.match((await run({ URL: "http://example.com" })).output, /^::error::url must start/);
  assert.match((await run({ "DRY-RUN": "yes" })).output, /^::error::dry-run must be/);
  assert.match((await run({}, {})).output, /^::error::the job needs `permissions: id-token: write`/);
  assert.match((await run({}, { ...job, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" })).output, /^::error::no token from GitHub/);
  assert.match((await run({ NAME: "a b" })).output, /^::error::invalid crate name/);
  assert.deepEqual(fake.changes, []);
  assert.deepEqual(await run({ ENVIRONMENT: "release" }), {
    code: 0,
    output: "created this crate: https://crates.io/crates/new-crate\n",
  });
  const [config] = fake.crates.get("new-crate").configs;
  assert.equal(config.environment, "release");
  assert.equal(config.repository_name, "some.repo");
});
