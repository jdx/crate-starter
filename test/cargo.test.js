// Checks the .crate file with the real cargo: a registry on this computer
// serves it, and another crate depends on it.

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { setup, wanted } from "./setup.js";

let skip = false;
try {
  execFileSync("cargo", ["--version"]);
} catch {
  skip = "cargo is not installed";
}

// The longest name, so that the tar header is tested at its limit.
for (const name of ["new-crate", "a-".repeat(31) + "bc"]) {
  test(`cargo accepts the file of ${name}`, { skip }, async (t) => {
    const { fake, send } = await setup(t);
    assert.equal((await send({ ...wanted, name })).status, 200);
    const { file, versions } = fake.crates.get(name);

    const server = createServer((request, response) => {
      const { origin } = new URL(`http://${request.headers.host}`);
      if (request.url === "/config.json") {
        response.end(JSON.stringify({ dl: `${origin}/file`, api: origin }));
      } else if (request.url === "/file/" + `${name}/0.0.0/download`) {
        response.end(file);
      } else if (request.url === `/${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`) {
        const entry = { name, vers: "0.0.0", deps: [], cksum: versions[0].checksum, features: {}, yanked: false };
        response.end(JSON.stringify(entry) + "\n");
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dir = mkdtempSync(join(tmpdir(), "crate-starter-"));
    t.after(() => {
      server.close();
      rmSync(dir, { recursive: true });
    });

    const env = { ...process.env, CARGO_TARGET_DIR: join(dir, "target") };
    env.CARGO_REGISTRIES_FAKE_INDEX = `sparse+http://127.0.0.1:${server.address().port}/`;
    const cargo = (args, cwd) => promisify(execFile)("cargo", args, { cwd, env });

    mkdirSync(join(dir, "user/src"), { recursive: true });
    writeFileSync(
      join(dir, "user/Cargo.toml"),
      `[package]\nname = "user"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${name} = { version = "=0.0.0", registry = "fake" }\n`,
    );
    writeFileSync(join(dir, "user/src/main.rs"), `use ${name.replaceAll("-", "_")} as _;\nfn main() {}\n`);
    await cargo(["build"], join(dir, "user"));

    // cargo's own checks before publishing pass as well, without a warning.
    execFileSync("tar", ["xzf", "-", "-C", dir], { input: file });
    const { stderr } = await cargo(["package", "--offline"], join(dir, `${name}-0.0.0`));
    assert.doesNotMatch(stderr, /warning/);
  });
}
