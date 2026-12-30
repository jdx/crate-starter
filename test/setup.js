// Runs the real Worker file in Cloudflare's local runtime. Every call that it
// makes to the outside goes to the fake crates.io or gets the fake GitHub keys.

import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { FakeCratesIo } from "./fake-crates-io.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const config = JSON.parse(read("wrangler.json"));

export const wanted = { name: "new-crate", workflow: "release.yml" };

const issuer = "https://token.actions.githubusercontent.com";
const github = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = [{ ...github.publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" }];

/** Makes a token like GitHub's. `aud` is the address of the Worker. */
export function makeToken(claims, { key = github.privateKey, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const text = [
    encode({ typ: "JWT", alg: "RS256", kid: "test-key", ...header }),
    encode({
      iss: issuer,
      nbf: now - 10,
      exp: now + 300,
      event_name: "workflow_dispatch",
      actor: "somebody",
      repository: "good-owner/some.repo",
      ...claims,
    }),
  ].join(".");
  return `${text}.${sign("sha256", Buffer.from(text), key).toString("base64url")}`;
}

export async function setup(t, { settings = {}, edit = (code) => code } = {}) {
  const fake = new FakeCratesIo();
  const jwks = { status: 200, json: { keys } };
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: edit(read(config.main)),
    compatibilityDate: config.compatibility_date,
    bindings: {
      ...config.vars,
      CRATES_IO_TOKEN: fake.token,
      ALLOWED_OWNERS: "good-owner, Other-Owner",
      ...settings,
    },
    durableObjects: { STARTER: { className: "Starter", useSQLite: true } },
    async outboundService(request) {
      if (request.url === `${issuer}/.well-known/jwks`) return Response.json(jwks.json, { status: jwks.status });
      const body = Buffer.from(await request.arrayBuffer());
      const { status, json } = await fake.handle(request.method, new URL(request.url), request.headers, body);
      return Response.json(json, { status });
    },
  }));
  t.after(() => worker.dispose());
  const url = await worker.ready;

  async function send(body, { claims, authorization, method = "POST", path = "/crates" } = {}) {
    if (authorization === undefined) authorization = `Bearer ${makeToken({ aud: url.origin, ...claims })}`;
    const response = await fetch(new URL(path, url), {
      method,
      headers: authorization ? { Authorization: authorization } : {},
      body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json()) };
  }
  return { fake, jwks, send, url };
}
