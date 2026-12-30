import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { secret, setup, wanted } from "./setup.js";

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
    [403, { repository: "bad-owner/repo" }],
    [403, { repository: "good-owner-2/repo" }],
    [400, { repository: "good-owner" }],
    [400, { repository: "good-owner/a/b" }],
    [400, { repository: "good-owner/.." }],
    [400, { repository: 'good-owner/a"b' }],
    [400, { repository: "good-owner/repo\n" }],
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
  const { send } = await setup(t);
  assert.equal((await send({ ...wanted, repository: "OTHER-owner/repo" })).status, 200);
});

test("needs the secret and has no other request", async (t) => {
  const { fake, send } = await setup(t);
  for (const authorization of [null, "", secret, "Bearer ", "Bearer wrong", `Bearer ${secret}x`]) {
    assert.equal((await send(wanted, { authorization })).status, 401);
  }
  assert.equal((await send(wanted, { path: "/other" })).status, 404);
  assert.equal((await send(wanted, { method: "GET" })).status, 404);
  assert.equal((await send(wanted, { method: "DELETE" })).status, 404);
  assert.deepEqual(fake.calls, []);
});

test("refuses everything until it is set up", async (t) => {
  for (const settings of [
    { AGENT_SECRET: "" },
    { AGENT_SECRET: "too-short" },
    { ALLOWED_OWNERS: " " },
    { CRATES_IO_TOKEN: "" },
    { DAILY_LIMIT: "" },
    { DAILY_LIMIT: "many" },
  ]) {
    const { fake, send } = await setup(t, { settings });
    const authorization = `Bearer ${settings.AGENT_SECRET ?? secret}`;
    assert.equal((await send(wanted, { authorization })).status, 500, JSON.stringify(settings));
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
  for (const change of [{ repository: "good-owner/other" }, { workflow: "x.yml" }, { environment: "x" }]) {
    assert.equal((await send({ ...wanted, ...change })).status, 409);
  }
  assert.deepEqual(fake.changes, before);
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

test("the new-crate command", async (t) => {
  const { fake, url } = await setup(t);
  const run = (args, env = {}) =>
    promisify(execFile)(new URL("../bin/new-crate", import.meta.url).pathname, args, {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, CRATE_STARTER_URL: url.href, CRATE_STARTER_SECRET: secret, ...env },
    }).then(
      ({ stdout }) => ({ code: 0, output: stdout }),
      ({ code, stderr }) => ({ code, output: stderr }),
    );
  const args = ["new-crate", "--repo", "good-owner/repo", "--workflow", "release.yml"];

  assert.match((await run([...args, "--dry-run"])).output, /^dry run: would create/);
  assert.deepEqual(fake.changes, []);
  assert.deepEqual(await run([...args, "--environment", "release"]), {
    code: 0,
    output: "created this crate: https://crates.io/crates/new-crate\n",
  });
  assert.equal(fake.crates.get("new-crate").configs[0].environment, "release");
  assert.deepEqual(await run(args, { CRATE_STARTER_SECRET: "wrong" }), {
    code: 1,
    output: "error: wrong or missing secret\n",
  });
  assert.equal((await run(["new-crate"])).code, 2);
  assert.equal((await run(args, { CRATE_STARTER_URL: "http://example.com" })).code, 2);
});
