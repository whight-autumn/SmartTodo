const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");
const { registerWidgetIpc } = require("../src/main/widget/widget-ipc.js");
const { normalizeWidgetSnapshot } = require("../renderer/widget-model.js");

const project = path.join(__dirname, "..");
const scratch = path.join(project, "_build_aux", "tmp", "PL-002");
fs.mkdirSync(scratch, { recursive: true });
const testProfile = fs.mkdtempSync(path.join(scratch, "customization-"));
app.setPath("userData", testProfile);
app.disableHardwareAcceleration();

function evaluate(window, fn) {
  return window.webContents.executeJavaScript(`(${fn})()`);
}

app.whenReady().then(async () => {
  const main = new BrowserWindow({
    show: false, width: 1400, height: 820,
    webPreferences: { preload: path.join(project, "src/preload/main-preload.js"), backgroundThrottling: false }
  });
  const widget = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(project, "src/preload/widget-preload.js") }
  });
  const registration = registerWidgetIpc({
    ipcMain, getMainWindow: () => main, getWidgetWindow: () => widget,
    setWidgetVisible: () => false, isWidgetVisible: () => false, showMainWindow() {},
    normalizeSnapshot: normalizeWidgetSnapshot
  });
  ipcMain.handle("get-app-version", () => "1.5.0");
  ipcMain.handle("window:set-theme", () => true);
  ipcMain.handle("settings:consume-migration-result", () => null);
  ipcMain.handle("settings:get", () => ({ autoStart: { available: false }, dataPath: testProfile }));
  const reconciled = [];
  ipcMain.handle("task-attachment:reconcile", (_event, entries) => {
    reconciled.push(entries);
    return [];
  });
  try {
    await main.loadFile(path.join(project, "renderer/index.html"));
    await widget.loadFile(path.join(project, "renderer/widget.html"));
    await evaluate(main, () => {
      const sample = (id, days) => ({
        id, title: id, done: days !== null, completedAt: days === null ? null : Date.now() - days * 86_400_000
      });
      localStorage.setItem("smart_tasks", JSON.stringify([
        sample("within-month", 20), sample("past-month", 31), sample("main-task", null), sample("widget-task", null)
      ]));
    });
    const reloaded = new Promise(resolve => main.webContents.once("did-finish-load", resolve));
    main.reload();
    await reloaded;
    const pending = await evaluate(main, () => {
      document.getElementById("global-settings-btn").click();
      document.getElementById("settings-tab-storage").click();
      const mode = document.getElementById("retention-mode");
      const initialMode = mode.value;
      mode.value = "day";
      mode.dispatchEvent(new Event("change"));
      document.getElementById("retention-save").click();
      return {
        initialMode,
        prompt: document.getElementById("confirm-message").textContent,
        ids: JSON.parse(localStorage.getItem("smart_tasks")).map(task => task.id)
      };
    });
    assert.equal(pending.initialMode, "month");
    assert.match(pending.prompt, /1 条/);
    assert.deepEqual(pending.ids, ["within-month", "main-task", "widget-task"]);
    const canceled = await evaluate(main, async () => {
      const confirmation = document.getElementById("confirm-dialog");
      confirmation.close("cancel");
      for (let i = 0; i < 100 && document.getElementById("retention-save").disabled; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return localStorage.getItem("smart_completed_retention");
    });
    assert.equal(canceled, null);
    const afterCompletion = await evaluate(main, async () => {
      const mode = document.getElementById("retention-mode");
      mode.value = "immediate";
      mode.dispatchEvent(new Event("change"));
      document.getElementById("retention-save").click();
      const confirmation = document.getElementById("confirm-dialog");
      if (!confirmation.open) throw new Error(`No confirmation: ${document.getElementById("retention-status").textContent}`);
      document.getElementById("confirm-accept").click();
      for (let i = 0; i < 100 && document.getElementById("retention-save").disabled; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (JSON.parse(localStorage.getItem("smart_completed_retention"))?.mode !== "immediate") {
        throw new Error(document.getElementById("retention-status").textContent);
      }
      document.getElementById("settings-modal").close();
      const row = document.querySelector('li[data-id="main-task"] [data-action="toggle-complete"]');
      row.click();
      return JSON.parse(localStorage.getItem("smart_tasks")).map(task => task.id);
    });
    assert.deepEqual(afterCompletion, ["widget-task"]);
    const widgetResult = await evaluate(widget, async () => window.taskWidget.toggleTask("widget-task"));
    assert.equal(widgetResult.ok, true);
    assert.deepEqual(await evaluate(main, () => JSON.parse(localStorage.getItem("smart_tasks"))), []);
    console.log("PASS customization: task defaults, cancel, main and widget completion");
  } finally {
    registration.dispose();
    main.destroy();
    widget.destroy();
  }
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
