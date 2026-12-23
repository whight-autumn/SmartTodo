const test = require("node:test");
const assert = require("node:assert/strict");
const tasks = require("../renderer/task-model");
const recurrence = require("../renderer/recurrence-model");

const date = (year, month, day, hour = 9, seconds = 0) =>
  new Date(year, month - 1, day, hour, 0, seconds).toISOString();
const now = Date.parse(date(2026, 12, 23));
const record = (id, fields = {}) => ({
  id, title: id, remarks: "", remindTime: null, priority: "low", parentId: null,
  done: false, completedAt: null, pinned: false, createdAt: 100, updatedAt: null,
  recurrence: recurrence.createRecurrence("none"), attachments: [], systemMeta: null,
  ...fields
});
const edit = (list, task, changes, baseline = tasks.getTaskEditValues(task)) =>
  tasks.planTaskEdit(list, task.id, baseline, changes, now);

test("edits a stable record, without reopening or rewriting other tasks", () => {
  const task = record("main", { done: true, completedAt: 120, pinned: true, updatedAt: 130 });
  const sibling = record("sibling");
  const list = [task, sibling];
  const result = edit(list, task, { title: " 新名称 ", remarks: "带空格  ", priority: "medium" });
  assert.deepEqual(result, { ok: true, changed: true, task: {
    ...task, title: "新名称", remarks: "带空格  ", priority: "medium", updatedAt: now
  } });
  assert.deepEqual(list, [record("main", { done: true, completedAt: 120, pinned: true, updatedAt: 130 }), sibling]);
  assert.equal(edit(list, task, { title: "main" }).task, task);
  const legacy = { ...task, title: "  保留原有空格  " };
  assert.equal(edit([legacy], legacy, { title: legacy.title, remarks: "新备注" }).task.title, legacy.title);
  assert.equal(edit(list, task, { title: " " }).field, "title");
  assert.equal(edit(list, task, { remindTime: "invalid" }).field, "remindTime");
  assert.equal(edit(list, task, { recurrenceType: "weekly" }).field, "remindTime");
});

test("moving a high subtask changes the two effective parent priorities", () => {
  const a = record("a");
  const b = record("b");
  const high = record("high", { priority: "high", parentId: "a", remindTime: date(2026, 12, 24) });
  const medium = record("medium", { priority: "medium", parentId: "a" });
  const list = [a, b, high, medium];
  const result = edit(list, high, { parentId: "b" });
  assert.deepEqual(result.task, { ...high, parentId: "b", updatedAt: now });
  const next = list.map(item => item === high ? result.task : item);
  const original = tasks.buildTaskPriorityIndex(list).effectiveById;
  const updated = tasks.buildTaskPriorityIndex(next).effectiveById;
  assert.deepEqual([original.get("a"), original.get("b")], ["high", "low"]);
  assert.deepEqual([updated.get("a"), updated.get("b")], ["medium", "high"]);
  assert.equal(edit(list, high, { parentId: null }).task.parentId, null);
  assert.equal(edit(list, b, { parentId: "a" }).task.parentId, "a");
});

test("only explicit changes require a new eligible parent", () => {
  const task = record("editing", { parentId: "legacy" });
  const legacy = record("legacy", { parentId: "closed" });
  const closed = record("closed", { done: true });
  const active = record("active");
  const duplicateA = record("duplicate");
  const duplicateB = record("duplicate");
  const list = [task, legacy, closed, active, duplicateA, duplicateB];
  assert.deepEqual(tasks.getTaskEditParentChoices(list, task.id).map(item => item.id), ["active"]);
  assert.equal(edit(list, task, { title: "修改" }).task.parentId, "legacy");
  for (const id of ["editing", "closed", "legacy", "duplicate", "missing"]) {
    if (id !== task.parentId) assert.equal(edit(list, task, { parentId: id }).field, "parentId");
  }
  assert.equal(edit(list, active, { parentId: "editing" }).field, "parentId");
  assert.equal(edit(list, task, { parentId: "active" }).ok, true);
  assert.equal(edit([active, active], active, { title: "ambiguous" }).ok, false);
});

test("protects descendants and carryovers and requires explicitly removing repetition", () => {
  const parent = record("parent");
  const child = record("child", { parentId: "parent", done: true });
  const carry = record("carry", { parentId: "parent", systemMeta: { role: "recurrence-carryover" } });
  const target = record("target");
  const list = [parent, child, carry, target];
  assert.equal(edit(list, parent, { parentId: "target" }).field, "parentId");
  assert.equal(edit([parent, carry, target], parent, { parentId: "target" }).field, "parentId");
  assert.equal(edit(list, carry, { parentId: "target" }).field, "parentId");
  const repeating = record("repeat", { remindTime: date(2026, 12, 24), recurrence: recurrence.createRecurrence("weekly", date(2026, 12, 24)) });
  assert.equal(edit([repeating, target], repeating, { parentId: "target" }).field, "recurrenceType");
  const converted = edit([repeating, target], repeating, { parentId: "target", recurrenceType: "none" });
  assert.equal(converted.task.recurrence.type, "none");
  assert.equal(converted.task.remindTime, repeating.remindTime);
});

test("keeps untouched monthly and yearly anchors, and begins edited plans at the current or future cycle", () => {
  for (const [type, anchor, occurrence] of [
    ["monthly", date(2026, 1, 31), date(2026, 2, 28, 9, 24)],
    ["yearly", date(2024, 2, 29), date(2026, 2, 28, 9, 56)]
  ]) {
    const plan = recurrence.createRecurrence(type, anchor);
    plan.activeCycleKey = recurrence.getCycleKey(type, occurrence);
    const task = record(type, { remindTime: occurrence, recurrence: plan });
    const changed = edit([task], task, { remarks: "新备注" }).task;
    assert.equal(changed.remindTime, occurrence);
    assert.deepEqual(changed.recurrence, plan);
    assert.equal(recurrence.getReminderFingerprint(changed), recurrence.getReminderFingerprint(task));
  }
  const main = record("main", { done: true, completedAt: 500 });
  const child = record("child", { parentId: main.id, done: true, completedAt: 501 });
  for (const schedule of [date(2026, 11, 9), date(2027, 1, 23)]) {
    const result = edit([main, child], main, { remindTime: schedule, recurrenceType: "daily" });
    const expectedCycle = recurrence.getCycleKey("daily", Math.max(now, Date.parse(schedule)));
    assert.equal(result.task.recurrence.activeCycleKey, expectedCycle);
    assert.equal(result.task.remindTime, recurrence.getOccurrenceReminder(result.task.recurrence, expectedCycle));
    assert.equal(result.task.done, true);
    assert.equal(result.task.completedAt, 500);
    assert.equal(tasks.rollRecurringTasks([result.task, child], now).changed, false);
  }
  const once = record("once", { remindTime: date(2026, 12, 24) });
  assert.equal(edit([once], once, { remindTime: null }).task.remindTime, null);
});

test("changing only the reminder hour on a clamped occurrence keeps its calendar anchor", () => {
  const anchor = date(2026, 1, 31, 9);
  const occurrence = date(2026, 2, 28, 9);
  const plan = recurrence.createRecurrence("monthly", anchor);
  plan.activeCycleKey = recurrence.getCycleKey("monthly", occurrence);
  const task = record("month-end", { remindTime: occurrence, recurrence: plan });
  const changed = tasks.planTaskEdit([task], task.id, tasks.getTaskEditValues(task),
    { remindTime: date(2026, 2, 28, 11) }, Date.parse(date(2026, 2, 28, 8))).task;
  assert.equal(changed.recurrence.anchorAt, date(2026, 1, 31, 11));
  assert.equal(recurrence.getOccurrenceReminder(changed.recurrence, "M:2026-03"), date(2026, 3, 31, 11));
});

test("merges latest completion but protects concurrent changes to edited fields and schedule", () => {
  const initial = record("main", { remindTime: date(2026, 12, 24) });
  const baseline = tasks.getTaskEditValues(initial);
  const latest = { ...initial, done: true, completedAt: 500, pinned: true };
  const merged = edit([latest], latest, { title: "new" }, baseline).task;
  assert.equal(merged.done, true);
  assert.equal(merged.completedAt, 500);
  assert.equal(merged.pinned, true);
  const rolled = { ...latest, remindTime: date(2026, 12, 25), recurrence: recurrence.createRecurrence("weekly", date(2026, 12, 25)) };
  assert.equal(edit([rolled], rolled, { remindTime: date(2026, 12, 26) }, baseline).field, "remindTime");
  assert.equal(edit([rolled], rolled, { title: "new" }, baseline).task.remindTime, rolled.remindTime);
  assert.equal(edit([{ ...latest, title: "elsewhere" }], latest, { title: "new" }, baseline).field, "title");
});
