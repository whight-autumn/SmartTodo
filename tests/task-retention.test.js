const test = require("node:test");
const assert = require("node:assert/strict");
const retention = require("../renderer/task-retention.js");

const day = 86_400_000;

test("validates each preset and custom range", () => {
  for (const [mode, days] of Object.entries({ immediate: 0, day: 1, week: 7, month: 30 })) {
    assert.equal(retention.getRetentionMs({ mode }), days * day);
  }
  for (const days of [1, 3650]) {
    assert.equal(retention.getRetentionMs({ mode: "custom", days }), days * day);
  }
  for (const days of [0, 1.2, 3651, "7"]) {
    assert.equal(retention.normalizeRetentionPolicy({ mode: "custom", days }), null);
  }
});

test("malformed persisted mode arrays cannot activate immediate deletion", () => {
  const storage = { getItem: () => JSON.stringify({ mode: ["immediate"] }) };
  assert.deepEqual(retention.readRetentionPolicy(storage), { mode: "month" });
  const records = [
    JSON.stringify({ policy: { mode: ["immediate"] }, taskIds: ["a"], now: day }),
    "{truncated"
  ];
  for (const record of records) {
    let removed = false;
    let warned = false;
    assert.equal(retention.recoverRetentionChange({
      getItem: () => record,
      removeItem() { removed = true; }
    }, () => assert.fail("must not replay malformed records"), () => { warned = true; }), false);
    assert.ok(removed && warned);
  }
});

test("a confirmed cleanup removes only approved eligible tasks and promotes children", () => {
  const tasks = [
    { id: "a", done: true, completedAt: day },
    { id: "b", done: true, completedAt: day },
    { id: "child", parentId: "a", done: false }
  ];
  const next = retention.planRetentionCleanup(tasks, { mode: "day" }, 2 * day, ["a"]);
  assert.deepEqual(next.removedIds, ["a"]);
  assert.equal(next.tasks.find(task => task.id === "child").parentId, null);
});

test("recovery only replays the recorded cutoff and tasks after a partial write", () => {
  const data = new Map();
  const storage = {
    getItem: key => data.get(key) ?? null,
    removeItem: key => data.delete(key),
    setItem(key, value) {
      if (key === "smart_completed_retention") throw Error("injected failure");
      data.set(key, value);
    }
  };
  const replayed = [];
  const change = { policy: { mode: "week" }, taskIds: ["a"], now: 9 * day };
  assert.throws(() => retention.commitRetentionChange(storage, change, value => replayed.push(value)));
  assert.deepEqual(retention.readRetentionPolicy(storage), { mode: "month" });
  storage.setItem = (key, value) => data.set(key, value);
  retention.recoverRetentionChange(storage, value => replayed.push(value));
  assert.deepEqual(replayed, [change, change]);
  assert.deepEqual(retention.readRetentionPolicy(storage), change.policy);
  assert.equal(data.has("smart_completed_retention_pending"), false);
});
