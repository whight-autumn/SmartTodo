const test = require("node:test");
const assert = require("node:assert/strict");
const {
  markTaskDone,
  pruneCompletedTasks,
  buildTaskIndex,
  buildTaskPriorityIndex
} = require("../renderer/task-model.js");

test("markTaskDone records completedAt and undo clears it", () => {
  const task = { id: "a", title: "任务", done: false, completedAt: null };
  markTaskDone(task, true, 1000);
  assert.equal(task.done, true);
  assert.equal(task.completedAt, 1000);
  markTaskDone(task, false, 2000);
  assert.equal(task.done, false);
  assert.equal(task.completedAt, null);
});

test("derives the highest unfinished child priority without changing the manual choice", () => {
  const parent = { id: "parent", priority: "low" };
  const medium = { id: "middle", parentId: "parent", priority: "medium" };
  const high = { id: "high", parentId: "parent", priority: "high" };
  const carryover = { id: "carry", parentId: "parent", priority: "high", systemMeta: { role: "recurrence-carryover" } };
  const tasks = [parent, medium, high, carryover];
  const priorities = () => buildTaskPriorityIndex(tasks);
  assert.equal(priorities().effectiveById.get("parent"), "high");
  assert.equal(priorities().inheritedIds.has("parent"), true);
  high.done = true;
  assert.equal(priorities().effectiveById.get("parent"), "medium");
  medium.done = true;
  assert.equal(priorities().effectiveById.get("parent"), "low");
  assert.equal(priorities().inheritedIds.has("parent"), false);
  high.done = false;
  assert.equal(priorities().effectiveById.get("parent"), "high");
  assert.equal(parent.priority, "low");
});

test("propagates through old nested tasks and falls back on malformed families", () => {
  const { effectiveById, inheritedIds } = buildTaskPriorityIndex([
    { id: "root", priority: "low" },
    { id: "middle", parentId: "root", priority: "low" },
    { id: "leaf", parentId: "middle", priority: "high" },
    { id: "a", parentId: "b", priority: "low" },
    { id: "b", parentId: "a", priority: "high" },
    { id: "orphan", parentId: "missing", priority: ["high"] }
  ]);
  assert.equal(effectiveById.get("root"), "high");
  assert.equal(effectiveById.get("middle"), "high");
  assert.equal(effectiveById.get("a"), "low");
  assert.equal(effectiveById.get("b"), "high");
  assert.equal(effectiveById.get("orphan"), "medium");
  assert.deepEqual([...inheritedIds].sort(), ["middle", "root"]);
});

test("pruneCompletedTasks expires tasks at 30 days by default", () => {
  const day = 24 * 60 * 60 * 1000;
  const now = 31 * day;
  const tasks = [
    { id: "old", done: true, completedAt: 0 },
    { id: "boundary", done: true, completedAt: now - 30 * day },
    { id: "new", done: true, completedAt: now - 29 * day },
    { id: "active", done: false, completedAt: null }
  ];
  assert.deepEqual(
    pruneCompletedTasks(tasks, now).map(task => task.id),
    ["new", "active"]
  );
});

test("buildTaskIndex groups and sorts children once", () => {
  const index = buildTaskIndex([
    { id: "p", parentId: null, priority: "medium", done: false, pinned: false, createdAt: 1 },
    { id: "low", parentId: "p", priority: "low", done: false, pinned: false, createdAt: 2 },
    { id: "high", parentId: "p", priority: "high", done: false, pinned: false, createdAt: 3 }
  ]);
  assert.deepEqual(index.childrenByParent.get("p").map(task => task.id), ["high", "low"]);
});
