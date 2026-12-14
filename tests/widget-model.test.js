const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createWidgetSnapshot,
  normalizeWidgetSnapshot,
  selectWidgetTasks,
  formatWidgetReminder
} = require("../renderer/widget-model.js");

const NOW = Date.parse("2026-09-21T08:00:00.000Z");
const task = (id, overrides = {}) => ({
  id,
  title: id,
  parentId: null,
  remindTime: null,
  priority: "medium",
  pinned: false,
  done: false,
  createdAt: NOW - 1000,
  ...overrides
});

test("selects at most five unfinished tasks by overdue, due, pinned, high and stable order", () => {
  const tasks = [
    task("normal-a", { createdAt: NOW - 6000 }),
    task("high", { priority: "high" }),
    task("pinned", { pinned: true }),
    task("soon", { remindTime: new Date(NOW + 60 * 60 * 1000).toISOString() }),
    task("overdue", { remindTime: new Date(NOW - 1000).toISOString() }),
    task("normal-b", { createdAt: NOW - 7000 }),
    task("done", { done: true, priority: "high" })
  ];
  assert.deepEqual(
    selectWidgetTasks(tasks, NOW, 5).map(item => item.id),
    ["overdue", "soon", "pinned", "high", "normal-a"]
  );
});

test("snapshot contains only display fields and resolves a child parent title", () => {
  const snapshot = createWidgetSnapshot([
    task("parent", { title: "年度计划", pinned: true }),
    task("child", { title: "整理季度材料", parentId: "parent", priority: "high" })
  ], { theme: "dark", brightness: 95 }, NOW);
  assert.equal(snapshot.theme, "dark");
  assert.equal(snapshot.brightness, 95);
  assert.equal(snapshot.tasks.find(item => item.id === "child").parentTitle, "年度计划");
  assert.equal(snapshot.tasks.find(item => item.id === "child").hasVisibleParent, true);
  assert.ok(snapshot.tasks.every(item => !Object.hasOwn(item, "parentId")));
  assert.equal(Object.hasOwn(snapshot.tasks[0], "remarks"), false);
  assert.equal(Object.hasOwn(snapshot.tasks[0], "attachments"), false);
});

test("groups the five selected rows at the best family rank, with parents before children", () => {
  const source = [
    task("timesheet", { remindTime: new Date(NOW - 1000).toISOString() }),
    task("pcb", { parentId: "falcon", remindTime: new Date(NOW + 3600000).toISOString() }),
    task("schematic", { parentId: "falcon", priority: "high" }),
    task("automation", { priority: "high" }),
    task("falcon", { priority: "high" }),
    task("reserve")
  ];
  const selected = selectWidgetTasks(source, NOW);
  const snapshot = createWidgetSnapshot(source, {}, NOW);
  assert.deepEqual(snapshot.tasks.map(item => item.id), ["timesheet", "falcon", "pcb", "schematic", "automation"]);
  assert.deepEqual(new Set(snapshot.tasks.map(item => item.id)), new Set(selected.map(item => item.id)));
  assert.deepEqual(snapshot.tasks.map(item => item.hasVisibleParent), [false, false, true, true, false]);
});

test("keeps a child's known parent title when the parent misses the cut or is done", () => {
  const source = [
    task("urgent", { parentId: "deferred", remindTime: new Date(NOW - 1).toISOString() }),
    task("watch", { parentId: "completed", pinned: true }),
    task("other-a", { priority: "high" }),
    task("other-b", { priority: "high" }),
    task("other-c", { priority: "high" }),
    task("deferred", { title: "待处理的主任务" }),
    task("completed", { title: "已完成的主任务", done: true })
  ];
  const { tasks } = createWidgetSnapshot(source, {}, NOW);
  assert.deepEqual(tasks.map(item => item.id), ["urgent", "watch", "other-a", "other-b", "other-c"]);
  assert.deepEqual(tasks.slice(0, 2).map(item => [item.parentTitle, item.hasVisibleParent]), [
    ["待处理的主任务", false],
    ["已完成的主任务", false]
  ]);
});

test("uses parent IDs rather than titles for separate task families", () => {
  const { tasks } = createWidgetSnapshot([
    task("first-child", { parentId: "first", pinned: true }),
    task("second-child", { parentId: "second", priority: "high" }),
    task("second", { title: "同名" }),
    task("first", { title: "同名" })
  ], {}, NOW);
  assert.deepEqual(tasks.map(item => item.id), ["first", "first-child", "second", "second-child"]);
});

test("keeps selected ancestors ahead but never draws a branch across a missing intermediate row", () => {
  const source = [
    task("grandchild", { parentId: "middle", pinned: true }),
    task("unrelated", { priority: "high" }),
    task("root", { priority: "high" }),
    task("middle", { parentId: "root", done: true })
  ];
  const { tasks } = createWidgetSnapshot(source, {}, NOW);
  assert.deepEqual(tasks.map(item => item.id), ["root", "grandchild", "unrelated"]);
  assert.equal(tasks[1].parentTitle, "middle");
  assert.equal(tasks[1].hasVisibleParent, false);

  source.at(-1).done = false;
  const full = createWidgetSnapshot(source, {}, NOW).tasks;
  assert.deepEqual(full.map(item => item.id), ["root", "middle", "grandchild", "unrelated"]);
  assert.deepEqual(full.map(item => item.hasVisibleParent), [false, true, true, false]);
});

test("invalid parents and cycles cannot produce branches", () => {
  const { tasks } = createWidgetSnapshot([
    task("loop-a", { parentId: "loop-b" }),
    task("orphan", { parentId: "missing" }),
    task("loop-b", { parentId: "loop-a" }),
    task("self", { parentId: "self" }),
    task("attached-to-cycle", { parentId: "loop-b" })
  ], {}, NOW);
  assert.deepEqual(tasks.map(item => item.id), ["loop-a", "orphan", "loop-b", "self", "attached-to-cycle"]);
  assert.ok(tasks.every(item => item.hasVisibleParent === false));
  assert.equal(tasks[1].parentTitle, "");
});

test("ambiguous parent IDs preserve all five candidates without duplicating children", () => {
  const source = [
    task("duplicate", { title: "第一条主任务" }),
    task("child-a", { parentId: "duplicate" }),
    task("duplicate", { title: "第二条主任务" }),
    task("child-b", { parentId: "duplicate" }),
    task("child-c", { parentId: "duplicate" })
  ];
  const snapshot = createWidgetSnapshot(source, {}, NOW);
  assert.deepEqual(snapshot.tasks.map(item => item.title), source.map(item => item.title));
  assert.deepEqual(normalizeWidgetSnapshot(snapshot).tasks, snapshot.tasks);
  assert.ok(snapshot.tasks.every(item => !item.hasVisibleParent && !item.parentTitle));
});

test("snapshot exposes labels but not writable recurrence metadata", () => {
  const snapshot = createWidgetSnapshot([
    task("weekly", {
      recurrence: {
        type: "weekly",
        anchorAt: "2026-09-21T09:00:00.000Z",
        activeCycleKey: "W:2026-09-21",
        lastRolledAt: null
      }
    }),
    task("carry", {
      parentId: "weekly",
      systemMeta: {
        role: "recurrence-carryover",
        sourceTaskId: "weekly",
        sourceCycleKey: "W:2026-09-14",
        sourceCycleEndKey: "W:2026-09-14",
        missedCount: 1
      }
    })
  ], {}, NOW);
  assert.match(snapshot.tasks.find(item => item.id === "weekly").recurrenceLabel, /^每周/);
  assert.equal(snapshot.tasks.find(item => item.id === "carry").carryoverLabel, "上期未完成");
  assert.equal(Object.hasOwn(snapshot.tasks[0], "recurrence"), false);
  assert.equal(Object.hasOwn(snapshot.tasks[1], "systemMeta"), false);
});

test("normalizes malformed snapshots without accepting writable task data", () => {
  assert.deepEqual(normalizeWidgetSnapshot(null), {
    revision: 0, theme: "dark", brightness: 100, tasks: []
  });
  const normalized = normalizeWidgetSnapshot({
    revision: 2,
    theme: "light",
    brightness: 500,
    tasks: [
      { id: "safe", title: "保留", done: false, remarks: "不得进入任务笺" },
      { id: "string", title: "旧值", parentTitle: "保留", hasVisibleParent: "true" },
      { id: "child", title: "子任务", parentTitle: "保留", hasVisibleParent: true, parentId: "safe" }
    ]
  });
  assert.equal(normalized.brightness, 125);
  assert.equal(normalized.tasks[0].title, "保留");
  assert.equal(Object.hasOwn(normalized.tasks[0], "remarks"), false);
  assert.deepEqual(normalized.tasks.map(item => item.hasVisibleParent), [false, false, true]);
  assert.equal(Object.hasOwn(normalized.tasks[2], "parentId"), false);
});

test("formats overdue, due-soon and invalid reminders", () => {
  assert.equal(formatWidgetReminder(new Date(NOW - 1000).toISOString(), NOW), "已逾期");
  assert.equal(formatWidgetReminder(new Date(NOW + 30 * 60 * 1000).toISOString(), NOW), "30 分钟后");
  assert.equal(formatWidgetReminder("invalid", NOW), "");
});
