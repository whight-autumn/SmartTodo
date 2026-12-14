const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appSource = fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8");
const htmlSource = fs.readFileSync(path.join(__dirname, "..", "renderer", "index.html"), "utf8");

test("main renderer loads the widget model and provides one accessible entry", () => {
  assert.ok(htmlSource.indexOf('src="widget-model.js"') < htmlSource.indexOf('src="app.js"'));
  assert.match(htmlSource, /id="task-widget-toggle"[^>]+aria-label="显示桌面任务笺"/);
  assert.match(appSource, /const widgetModel = window\.WidgetModel/);
});

test("only a successful task save publishes a sanitized widget snapshot", () => {
  assert.match(appSource, /function publishTaskWidgetSnapshot\(\)/);
  const publishBody = appSource.match(/function publishTaskWidgetSnapshot\(\)\s*\{([\s\S]*?)\n\}/)?.[1] || "";
  assert.match(publishBody, /priority:\s*taskIndex\.effectiveById\.get\(task\.id\)/);
  assert.match(publishBody, /widgetModel\.createWidgetSnapshot\(displayTasks,/);
  const persistBody = appSource.match(/function persistTaskRecords\([^)]*\)\s*\{([\s\S]*?)\n\}/)?.[1] || "";
  assert.match(persistBody, /saveJSON\(STORAGE_KEYS\.tasks, nextTasks\)[\s\S]*tasks = nextTasks/);
  const saveBody = appSource.match(/function saveTasks\([^)]*\)\s*\{([\s\S]*?)\n\}/)?.[1] || "";
  assert.match(saveBody, /persistTaskRecords\(tasks\)[\s\S]*refreshSavedTasks\(publishWidget\)/);
});

test("widget completion is allowlisted and rolls back on persistence failure", () => {
  assert.match(appSource, /async function handleTaskWidgetAction\(action\)/);
  assert.match(appSource, /action\.type !== "toggle-complete"/);
  assert.match(appSource, /task\.done/);
  assert.match(appSource, /handleTaskCompletion\(task, true\)/);
  assert.match(appSource, /persistRetentionTasks\(plan\)/);
  assert.match(appSource, /任务保存失败，请在主界面重试/);
  assert.match(appSource, /completeTaskWidgetAction/);
});

test("retention preferences are available from the storage tab", () => {
  assert.match(htmlSource, /id="retention-mode"/);
  for (const mode of ["immediate", "day", "week", "month", "custom"]) {
    assert.match(htmlSource, new RegExp(`value="${mode}"`));
  }
  assert.match(htmlSource, /id="retention-days"[^>]+min="1"[^>]+max="3650"/);
});

test("theme and persisted brightness changes republish appearance", () => {
  assert.match(appSource, /localStorage\.setItem\(STORAGE_KEYS\.theme, next\);[\s\S]{0,500}publishTaskWidgetSnapshot/);
  assert.match(appSource, /if \(persist\)[\s\S]{0,300}publishTaskWidgetSnapshot/);
  assert.match(appSource, /onTaskWidgetVisibility/);
});

test("desktop note control initializes from native state and performs a true toggle", () => {
  assert.match(appSource, /getTaskWidgetVisibility/);
  assert.match(appSource, /toggleTaskWidgetVisibility/);
  assert.doesNotMatch(appSource, /setTaskWidgetVisible\?\.\(true\)/);
});

test("widget snapshots reconcile recurring tasks before publishing", () => {
  const publishBody = appSource.match(/function publishTaskWidgetSnapshot\([^)]*\)\s*\{([\s\S]*?)\n\}/)?.[1] || "";
  assert.match(publishBody, /applyRecurringTaskRollovers\(Date\.now\(\),\s*\{\s*publishWidget:\s*false\s*\}\)/);
  assert.ok(
    publishBody.indexOf("applyRecurringTaskRollovers") < publishBody.indexOf("createWidgetSnapshot"),
    "rollover must run before creating the widget snapshot"
  );
  assert.match(appSource, /function saveTasks\(\{\s*publishWidget\s*=\s*true\s*\}\s*=\s*\{\}\)/);
});
