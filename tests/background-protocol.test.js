const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createBackgroundProtocolHandler } = require("../src/main/appearance/background-protocol.js");

test("background protocol serves only a known media ID with bounded range responses", async () => {
  const id = randomUUID();
  const handler = createBackgroundProtocolHandler({
    resolveMedia: async value => value === id ? { path: __filename, size: 80, type: "video/webm" } : null
  });
  const url = `smarttodo-background://media/${id}`;
  const partial = await handler(new Request(url, { headers: { Range: "bytes=2-6" } }));
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), "bytes 2-6/80");
  assert.equal((await partial.arrayBuffer()).byteLength, 5);
  assert.equal((await handler(new Request(url, { headers: { Range: "bytes=80-" } }))).status, 416);
  assert.equal((await handler(new Request(url, { method: "HEAD" }))).headers.get("content-length"), "80");
  assert.equal((await handler(new Request(url + "?path=other"))).status, 404);
  assert.equal((await handler(new Request(`smarttodo-background://media/${randomUUID()}`))).status, 404);
});
