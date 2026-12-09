const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createBackgroundStore } = require("../src/main/appearance/background-store.js");

const pngHeader = Buffer.from("89504e470d0a1a0a", "hex");

test("stage, apply, reload and restore a managed background independently of the source", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "smarttodo-media-"));
  t.after(async () => {
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true });
  });
  const source = path.join(root, "sample.png");
  await fs.writeFile(source, pngHeader);
  const store = createBackgroundStore({ runtimePath: root });
  const stage = await store.stage(source);
  assert.equal(stage.type, "image/png");
  assert.equal(await store.read(), null);
  assert.equal(Object.hasOwn(stage, "path"), false);
  const active = await store.apply({ mediaId: stage.mediaId, blur: 14, transparency: 60 });
  await fs.unlink(source);
  const restarted = createBackgroundStore({ runtimePath: root });
  assert.deepEqual(await restarted.read(), active);
  assert.deepEqual(await fs.readFile((await restarted.resolveMedia(stage.mediaId)).path), pngHeader);
  await restarted.restore();
  assert.equal(await restarted.read(), null);
  assert.equal(await restarted.resolveMedia(stage.mediaId), null);
});

test("invalid media, invalid adjustments and a migration freeze preserve the active state", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "smarttodo-media-"));
  t.after(async () => {
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true });
  });
  const source = path.join(root, "sample.png");
  const store = createBackgroundStore({ runtimePath: root });
  await fs.writeFile(source, "invalid");
  await assert.rejects(store.stage(source), /格式/);
  await fs.writeFile(source, pngHeader);
  const stage = await store.stage(source);
  await assert.rejects(store.apply({ mediaId: stage.mediaId, blur: 25, transparency: 30 }), /参数/);
  const resume = await store.suspendWrites();
  await assert.rejects(store.stage(source), /迁移/);
  resume();
  await store.apply({ mediaId: stage.mediaId, blur: 12, transparency: 35 });
  assert.equal((await store.read()).mediaId, stage.mediaId);
});
