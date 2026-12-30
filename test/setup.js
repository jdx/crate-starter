// Runs the real Worker file in Cloudflare's local runtime. Every call that it
// makes to the outside goes to the fake crates.io.

import { readFileSync } from "node:fs";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { FakeCratesIo } from "./fake-crates-io.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const config = JSON.parse(read("wrangler.json"));

export const secret = "test-secret-".padEnd(40, "x");
export const wanted = { name: "new-crate", repository: "good-owner/some.repo", workflow: "release.yml" };

export async function setup(t, { settings = {}, edit = (code) => code } = {}) {
  const fake = new FakeCratesIo();
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: edit(read(config.main)),
    compatibilityDate: config.compatibility_date,
    bindings: {
      ...config.vars,
      CRATES_IO_TOKEN: fake.token,
      AGENT_SECRET: secret,
      ALLOWED_OWNERS: "good-owner, Other-Owner",
      ...settings,
    },
    durableObjects: { STARTER: { className: "Starter", useSQLite: true } },
    async outboundService(request) {
      const body = Buffer.from(await request.arrayBuffer());
      const { status, json } = await fake.handle(request.method, new URL(request.url), request.headers, body);
      return Response.json(json, { status });
    },
  }));
  t.after(() => worker.dispose());
  const url = await worker.ready;

  async function send(body, { authorization = `Bearer ${secret}`, method = "POST", path = "/crates" } = {}) {
    const response = await fetch(new URL(path, url), {
      method,
      headers: authorization ? { Authorization: authorization } : {},
      body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json()) };
  }
  return { fake, send, url };
}
