// A stand-in for crates.io. It follows the rules of the real server that matter
// here, read from https://github.com/rust-lang/crates.io.

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

const canon = (name) => name.toLowerCase().replaceAll("_", "-");
const no = (status, detail) => ({ status, json: { errors: [{ detail }] } });

export class FakeCratesIo {
  token = "fake-token";
  scopes = ["publish-new", "trusted-publishing"];
  crates = new Map();
  calls = [];
  /** step -> "refuse" | "lose request" | "lose answer" | "hang"; used up by one call */
  failures = {};

  addCrate(name, { versions = [{ num: "1.0.0", checksum: "00" }], owned = true } = {}) {
    const crate = { name, versions, owned, trustpub_only: false, configs: [], file: null };
    this.crates.set(canon(name), crate);
    return crate;
  }

  get changes() {
    return this.calls.filter((call) => call !== "look up" && call !== "list");
  }

  async handle(method, url, headers, body) {
    if (url.origin !== "https://crates.io") throw new Error(`call to ${url.origin}`);
    const path = url.pathname;
    const step =
      method === "PUT" && path === "/api/v1/crates/new" ? "publish"
      : method === "POST" && path === "/api/v1/trusted_publishing/github_configs" ? "add"
      : method === "GET" && path === "/api/v1/trusted_publishing/github_configs" ? "list"
      : method === "PATCH" && /^\/api\/v1\/crates\/[^/]+$/.test(path) ? "patch"
      : method === "GET" && /^\/api\/v1\/crates\/[^/]+$/.test(path) ? "look up"
      : null;
    if (!step) throw new Error(`unexpected call: ${method} ${path}`);
    this.calls.push(step);

    const failure = this.failures[step];
    delete this.failures[step];
    if (failure === "refuse") return no(400, "made-up reason");
    if (failure === "lose request") return no(500, "Internal Server Error");
    if (failure === "hang") await new Promise((resolve) => setTimeout(resolve, 1000));
    if (!headers.get("user-agent")) return no(403, "no user agent");
    if (step === "look up" && headers.get("authorization")) throw new Error("token sent without need");
    const answer = this[step](url, headers, body);
    return failure === "lose answer" ? no(500, "Internal Server Error") : answer;
  }

  denied(headers, scope) {
    if (headers.get("authorization") !== this.token) return no(403, "authentication failed");
    if (!this.scopes.includes(scope)) {
      return no(403, "this token does not have the required permissions to perform this action");
    }
    return null;
  }

  "look up"(url) {
    const crate = this.crates.get(canon(url.pathname.split("/").at(-1)));
    if (!crate) return no(404, "crate does not exist");
    const { name, trustpub_only, versions } = crate;
    return { status: 200, json: { crate: { name, trustpub_only }, versions } };
  }

  publish(url, headers, body) {
    const jsonLength = body.readUInt32LE(0);
    const metadata = JSON.parse(body.subarray(4, 4 + jsonLength).toString());
    const file = body.subarray(8 + jsonLength);
    if (file.length !== body.readUInt32LE(4 + jsonLength)) return no(400, "invalid tarball length");
    const existing = this.crates.get(canon(metadata.name));
    const denied = this.denied(headers, existing ? "publish-update" : "publish-new");
    if (denied) return denied;
    if (existing) return no(400, "crate exists");
    gunzipSync(file);
    const checksum = createHash("sha256").update(file).digest("hex");
    const crate = this.addCrate(metadata.name, { versions: [{ num: metadata.vers, checksum }] });
    crate.file = file;
    crate.metadata = metadata;
    return { status: 200, json: { crate: { name: metadata.name }, warnings: {} } };
  }

  owned(headers, name) {
    const crate = this.crates.get(canon(name));
    if (!crate) return { denied: no(404, "crate does not exist") };
    const denied = this.denied(headers, "trusted-publishing");
    if (denied) return { denied };
    if (!crate.owned) return { denied: no(400, "You are not an owner of this crate") };
    return { crate };
  }

  list(url, headers) {
    const { denied, crate } = this.owned(headers, url.searchParams.get("crate"));
    return denied ?? { status: 200, json: { github_configs: crate.configs, meta: {} } };
  }

  add(url, headers, body) {
    const config = JSON.parse(body).github_config;
    const { denied, crate } = this.owned(headers, config.crate);
    if (denied) return denied;
    crate.configs.push(config);
    return { status: 200, json: { github_config: config } };
  }

  patch(url, headers, body) {
    const { denied, crate } = this.owned(headers, url.pathname.split("/").at(-1));
    if (denied) return denied;
    crate.trustpub_only = JSON.parse(body).crate.trustpub_only;
    return { status: 200, json: { crate: { name: crate.name } } };
  }
}
