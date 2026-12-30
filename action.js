// The GitHub action: asks the crate-starter Worker for a new crate for the
// repository that it runs in. It has no dependencies.

const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();

function stop(message) {
  console.error(`::error::${String(message).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
  process.exit(1);
}

const url = URL.parse("/crates", input("url"));
const isLocal = url?.hostname === "127.0.0.1"; // for tests
if (url?.protocol !== "https:" && !isLocal) stop("url must start with https://");
if (!["true", "false"].includes(input("dry-run"))) stop("dry-run must be true or false");

const { ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN } = process.env;
if (!ACTIONS_ID_TOKEN_REQUEST_URL) stop("the job needs `permissions: id-token: write`");

let token;
try {
  // The token is only good for the address that it names.
  const request = new URL(ACTIONS_ID_TOKEN_REQUEST_URL);
  request.searchParams.set("audience", url.origin);
  const response = await fetch(request, { headers: { Authorization: `Bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  token = (await response.json()).value;
} catch (error) {
  stop(`no token from GitHub (${error.cause?.code ?? error.message})`);
}
if (!token) stop("no token from GitHub");

try {
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: input("name"),
      workflow: input("workflow"),
      environment: input("environment") || null,
      dry_run: input("dry-run") === "true",
    }),
  });
  const answer = await response.json();
  if (!response.ok) stop(answer.error);
  console.log(`${answer.message}: ${answer.url}`);
} catch (error) {
  stop(`no usable answer from the Worker (${error.cause?.code ?? error.message}). Run the workflow again.`);
}
