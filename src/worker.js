// crate-starter: creates a new crate on crates.io and sets up trusted
// publishing for it. It never changes a crate that it didn't create.
//
// This file is the whole Worker. It has no dependencies and is uploaded as is.

import { DurableObject } from "cloudflare:workers";

const CRATES_IO = "https://crates.io/api/v1";
const GITHUB = "https://token.actions.githubusercontent.com";
const VERSION = "0.0.0";
const DAY = 24 * 60 * 60 * 1000;

/** A problem to report to the caller. Anything else that is thrown is a bug. */
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- requests

export default {
  async fetch(request, env) {
    try {
      checkSetup(env);
      const repository = await callingRepository(request, env);
      if (request.method !== "POST" || new URL(request.url).pathname !== "/crates") {
        throw new Refusal(404, "the only request is POST /crates");
      }
      const { dryRun, ...wanted } = parseRequest(await request.text(), repository);

      // There is one Starter object, so all requests share one record.
      const starter = env.STARTER.get(env.STARTER.idFromName("starter"));
      const { status, body } = await starter.start(wanted, dryRun);
      return Response.json(body, { status });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return Response.json({ error: error.message }, { status: error.status });
    }
  },
};

function checkSetup(env) {
  const ready =
    env.CRATES_IO_TOKEN &&
    env.ALLOWED_OWNERS?.trim() &&
    Number(env.DAILY_LIMIT) > 0;
  if (!ready) throw new Refusal(500, "this Worker is not set up, see its README");
}

/**
 * Returns the owner and name of the repository whose workflow sent the request.
 * GitHub signs a token that says so. It is only good for the address it was
 * made for, and for a few minutes.
 */
async function callingRepository(request, env) {
  const token = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(request.headers.get("Authorization") ?? "");
  if (!token) throw new Refusal(401, "a token from GitHub Actions is missing");
  const [, header, payload, signature] = token;
  let head, claims, signatureBytes;
  try {
    head = JSON.parse(new TextDecoder().decode(base64url(header)));
    claims = JSON.parse(new TextDecoder().decode(base64url(payload)));
    signatureBytes = base64url(signature);
  } catch {
    throw new Refusal(401, "the token is not valid");
  }
  // The key comes from GitHub, never from the token, and the algorithm is fixed.
  const jwk = (await githubKeys()).find((key) => key.kid === head?.kid && key.kty === "RSA");
  if (!jwk) throw new Refusal(401, "the token is not signed by GitHub");
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e }, algorithm, false, ["verify"]);
  const signed = new TextEncoder().encode(`${header}.${payload}`);
  if (head.alg !== "RS256" || !(await crypto.subtle.verify(algorithm, key, signatureBytes, signed))) {
    throw new Refusal(401, "the token is not signed by GitHub");
  }

  const now = Date.now() / 1000;
  if (claims.iss !== GITHUB) throw new Refusal(401, "the token is not from GitHub Actions");
  if (claims.aud !== new URL(request.url).origin) throw new Refusal(401, "the token was made for another address");
  // The clocks may differ by a minute.
  if (!(claims.exp > now - 60) || !(claims.nbf <= now + 60)) throw new Refusal(401, "the token is not valid now");
  // Starting a workflow by hand needs write access to the repository.
  if (claims.event_name !== "workflow_dispatch") {
    throw new Refusal(403, "the workflow must be started by hand (workflow_dispatch)");
  }
  // Another workflow, perhaps one that outsiders can trigger, starts it as a bot.
  if (typeof claims.actor !== "string" || claims.actor === "" || claims.actor.endsWith("[bot]")) {
    throw new Refusal(403, "the workflow must be started by a person, not by a bot");
  }
  // These end up in URLs and in a Cargo.toml, like the fields of the request.
  const match = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})$/.exec(claims.repository);
  if (!match || match[2] === "." || match[2] === "..") throw new Refusal(403, "unexpected repository name");
  const [, owner, repo] = match;
  const allowed = env.ALLOWED_OWNERS.split(",").map((entry) => entry.trim().toLowerCase());
  if (!allowed.includes(owner.toLowerCase())) {
    throw new Refusal(403, `repositories of ${owner} are not allowed`);
  }
  return { owner, repo };
}

async function githubKeys() {
  try {
    const response = await fetch(`${GITHUB}/.well-known/jwks`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const { keys } = await response.json();
    if (response.ok && Array.isArray(keys)) return keys;
  } catch {
    // Reported below.
  }
  throw new Refusal(502, "GitHub's keys can't be read, try again");
}

/**
 * Checks every field strictly. The values end up in URLs and in a Cargo.toml,
 * and none of the characters allowed here has a special meaning in either.
 */
function parseRequest(text, { owner, repo }) {
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    throw new Refusal(400, "the request is not valid JSON");
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Refusal(400, "the request must be a JSON object");
  }
  const { name, workflow, environment = null, dry_run = false, ...unknown } = input;
  if (Object.keys(unknown).length > 0) {
    throw new Refusal(400, `unknown field: ${Object.keys(unknown)[0]}`);
  }
  const matches = (value, pattern) => typeof value === "string" && pattern.test(value);

  if (!matches(name, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/)) {
    throw new Refusal(400, "invalid crate name: use up to 64 letters, digits, - or _, starting with a letter");
  }
  if (!matches(workflow, /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/)) {
    throw new Refusal(400, "invalid workflow: use only the file name, such as release.yml");
  }
  if (environment !== null && !matches(environment, /^[A-Za-z0-9_.-]{1,100}$/)) {
    throw new Refusal(400, "invalid environment: use letters, digits, -, _ or .");
  }
  if (typeof dry_run !== "boolean") throw new Refusal(400, "dry_run must be true or false");
  return { name, owner, repo, workflow, environment, dryRun: dry_run };
}

// ----------------------------------------------------------------- the work

/**
 * Does the work and remembers which crates it started. Each record holds the
 * request, the checksum of the published file and how far the work got.
 */
export class Starter extends DurableObject {
  busy = false;

  async start(wanted, dryRun) {
    if (this.busy) {
      return { status: 409, body: { error: "another request is running, try again in a minute" } };
    }
    this.busy = true;
    try {
      const message = await this.work(wanted, dryRun);
      console.log(`${wanted.name} for ${wanted.owner}/${wanted.repo}: ${message}`);
      return { status: 200, body: { message, url: `https://crates.io/crates/${wanted.name}` } };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      console.log(`${wanted.name} for ${wanted.owner}/${wanted.repo}: ${error.message}`);
      return { status: error.status, body: { error: error.message } };
    } finally {
      this.busy = false;
    }
  }

  async work(wanted, dryRun) {
    // crates.io treats these spellings as the same name.
    const key = `crate:${wanted.name.toLowerCase().replaceAll("_", "-")}`;
    const before = await this.ctx.storage.get(key);
    const existing = await this.findCrate(wanted.name);
    let record;

    if (existing) {
      // Only a crate that this Worker started, and that nobody has touched
      // since, may be finished.
      if (!before) throw new Refusal(409, "this crate exists already");
      if (!sameRequest(before.wanted, wanted)) {
        throw new Refusal(409, "this crate was started with other values, finish it by hand on crates.io");
      }
      if (before.done) return "nothing to do, this crate was set up before";
      if (!isOurPlaceholder(existing, before)) {
        throw new Refusal(409, "this crate has changed since it was started, finish it by hand on crates.io");
      }
      if (dryRun) return "dry run: would finish setting up this crate";
      record = before;
    } else {
      await this.checkDailyLimit(key);
      if (dryRun) return `dry run: would create this crate and let ${wanted.workflow} publish it`;
      const file = await buildCrate(wanted);
      record = { wanted, sha256: hex(await sha256(file)), startedAt: Date.now(), publisherAdded: false, done: false };
      // Saved first, so that a crate is known here even if the answer is lost.
      await this.ctx.storage.put(key, record);
      try {
        await this.publish(wanted, file);
      } catch (error) {
        // A clear no means that no crate was made, so it shouldn't count.
        if (error.refusedByCratesIo) {
          if (before) await this.ctx.storage.put(key, before);
          else await this.ctx.storage.delete(key);
        }
        throw error;
      }
    }

    if (!record.publisherAdded) {
      if (!existing || !(await this.hasPublisher(wanted))) await this.addPublisher(wanted);
      record.publisherAdded = true;
      await this.ctx.storage.put(key, record);
    }
    if (!existing?.crate.trustpub_only) await this.requireTrustedPublishing(wanted.name);
    record.done = true;
    await this.ctx.storage.put(key, record);
    return existing ? "finished setting up this crate" : "created this crate";
  }

  async checkDailyLimit(key) {
    const records = await this.ctx.storage.list({ prefix: "crate:" });
    let today = 0;
    for (const [otherKey, record] of records) {
      if (otherKey !== key && record.startedAt > Date.now() - DAY) today += 1;
    }
    if (today >= Number(this.env.DAILY_LIMIT)) {
      throw new Refusal(429, `the limit of ${this.env.DAILY_LIMIT} new crates in 24 hours is reached`);
    }
  }

  // ------------------------------------------------------ calls to crates.io

  /** Returns the crate with its versions, or null if there is none. */
  async findCrate(name) {
    const path = `/crates/${name}?include=versions`;
    const { status, body } = await this.call("look up the crate", "GET", path, { okay: [200, 404] });
    if (status === 404) return null;
    if (!body?.crate) throw new Refusal(502, "crates.io gave an unexpected answer to: look up the crate");
    return body;
  }

  /**
   * The token has no `publish-update` scope, so crates.io itself refuses this
   * if the crate exists after all.
   */
  async publish({ name, owner, repo }, file) {
    const metadata = {
      name,
      vers: VERSION,
      deps: [],
      features: {},
      authors: [],
      description: description(owner, repo),
      documentation: null,
      homepage: null,
      readme: readme(name, owner, repo),
      readme_file: "README.md",
      keywords: [],
      categories: [],
      license: "MIT",
      license_file: null,
      repository: `https://github.com/${owner}/${repo}`,
      badges: {},
      links: null,
    };
    const json = new TextEncoder().encode(JSON.stringify(metadata));
    const body = concat([uint32(json.length), json, uint32(file.length), file]);
    await this.call("publish the placeholder", "PUT", "/crates/new", { body, token: true });
  }

  /** Says whether the wanted publisher is there. Any other publisher is a no-go. */
  async hasPublisher({ name, owner, repo, workflow, environment }) {
    const path = `/trusted_publishing/github_configs?crate=${name}`;
    const { body } = await this.call("list the publishers", "GET", path, { token: true });
    if (!Array.isArray(body?.github_configs)) {
      throw new Refusal(502, "crates.io gave an unexpected answer to: list the publishers");
    }
    const isWanted = (config) =>
      config.repository_owner.toLowerCase() === owner.toLowerCase() &&
      config.repository_name.toLowerCase() === repo.toLowerCase() &&
      config.workflow_filename === workflow &&
      (config.environment ?? null) === environment;
    if (!body.github_configs.every(isWanted)) {
      throw new Refusal(409, "this crate has another publisher by now, finish it by hand on crates.io");
    }
    return body.github_configs.length > 0;
  }

  async addPublisher({ name, owner, repo, workflow, environment }) {
    const github_config = {
      crate: name,
      repository_owner: owner,
      repository_name: repo,
      workflow_filename: workflow,
      environment,
    };
    await this.call("add the publisher", "POST", "/trusted_publishing/github_configs", {
      json: { github_config },
      token: true,
    });
  }

  async requireTrustedPublishing(name) {
    await this.call("turn off publishing with tokens", "PATCH", `/crates/${name}`, {
      json: { crate: { trustpub_only: true } },
      token: true,
    });
  }

  async call(step, method, path, { json, body, token = false, okay = [200] }) {
    const headers = { "User-Agent": "crate-starter", Accept: "application/json" };
    if (token) headers.Authorization = this.env.CRATES_IO_TOKEN;
    if (json) headers["Content-Type"] = "application/json";

    let status, answer;
    try {
      const response = await fetch(CRATES_IO + path, {
        method,
        headers,
        body: json ? JSON.stringify(json) : body,
        redirect: "manual", // never send the token anywhere else
        signal: AbortSignal.timeout(30_000),
      });
      status = response.status;
      answer = await response.text();
    } catch {
      throw new Refusal(502, `no answer from crates.io to: ${step}. Send the same request again to go on.`);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(answer);
    } catch {
      // Reported below if it matters.
    }
    if (okay.includes(status) && !(status === 200 && parsed?.errors)) return { status, body: parsed };

    const detail = String(parsed?.errors?.[0]?.detail ?? "no reason given").slice(0, 500);
    const refusal = new Refusal(502, `crates.io said no (${status}) to: ${step}. ${detail}`);
    refusal.refusedByCratesIo = status >= 400 && status < 500;
    throw refusal;
  }
}

function sameRequest(a, b) {
  // GitHub doesn't tell upper and lower case apart in these two, and a
  // repository can be renamed to another spelling.
  const sameRepository = ["owner", "repo"].every((field) => a[field].toLowerCase() === b[field].toLowerCase());
  return sameRepository && ["name", "workflow", "environment"].every((field) => a[field] === b[field]);
}

/** True if the crate holds exactly the one file that this Worker published. */
function isOurPlaceholder({ crate, versions }, record) {
  return (
    crate.name === record.wanted.name &&
    versions?.length === 1 &&
    versions[0].num === VERSION &&
    versions[0].checksum === record.sha256
  );
}

// ---------------------------------------------------------- the .crate file

function description(owner, repo) {
  return `Placeholder. The first real version will be published from github.com/${owner}/${repo}.`;
}

function readme(name, owner, repo) {
  return `# ${name}

This version is an empty placeholder. crates.io needs a first version before
trusted publishing can be set up.

The real versions are published from <https://github.com/${owner}/${repo}>.
`;
}

/** Builds the .crate file: a gzipped tar with three small files. */
async function buildCrate({ name, owner, repo }) {
  const files = {
    "Cargo.toml": `[package]
name = "${name}"
version = "${VERSION}"
edition = "2021"
description = "${description(owner, repo)}"
readme = "README.md"
license = "MIT"
repository = "https://github.com/${owner}/${repo}"

[lib]
name = "${name.replaceAll("-", "_")}"
path = "src/lib.rs"
`,
    "README.md": readme(name, owner, repo),
    "src/lib.rs": `//! Placeholder, see <https://github.com/${owner}/${repo}>.\n`,
  };
  const parts = [];
  for (const [path, text] of Object.entries(files)) {
    const data = new TextEncoder().encode(text);
    parts.push(tarHeader(`${name}-${VERSION}/${path}`, data.length), data);
    parts.push(new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024)); // two empty blocks end a tar file
  const gzip = new Blob(parts).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(gzip).arrayBuffer());
}

/** Makes a ustar header. The longest path here is 81 bytes, the field holds 100. */
function tarHeader(path, size) {
  const header = new Uint8Array(512);
  const write = (offset, text) => header.set(new TextEncoder().encode(text), offset);
  const octal = (number, digits) => number.toString(8).padStart(digits, "0");
  write(0, path);
  write(100, octal(0o644, 7)); // mode
  write(108, octal(0, 7)); // user
  write(116, octal(0, 7)); // group
  write(124, octal(size, 11));
  write(136, octal(1577836800, 11)); // time: 2020-01-01, always the same
  write(148, " ".repeat(8)); // the checksum counts as spaces while it is computed
  write(156, "0"); // a normal file
  write(257, "ustar\0" + "00");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  write(148, octal(checksum, 6) + "\0 ");
  return header;
}

// ------------------------------------------------------------ small helpers

function uint32(number) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, number, true);
  return bytes;
}

function concat(parts) {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
}

function base64url(text) {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
}

function sha256(bytes) {
  return crypto.subtle.digest("SHA-256", bytes);
}

function hex(buffer) {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
