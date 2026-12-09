const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { registerBackgroundIpc } = require("../src/main/appearance/background-ipc.js");

test("only the main frame can choose and use a short-lived background capability", async () => {
  const handlers = new Map();
  const frame = {};
  const contents = { mainFrame: frame };
  const main = { webContents: contents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false };
  const mediaId = randomUUID();
  const media = { mediaId, name: "sample.png", type: "image/png", blur: 12, transparency: 35 };
  let active = null;
  let now = 0;
  const registration = registerBackgroundIpc({
    ipcMain: { handle: (key, callback) => handlers.set(key, callback), removeHandler: key => handlers.delete(key) },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ["private path"] }) },
    getMainWindow: () => main, now: () => now,
    store: {
      read: async () => active, stage: async () => media, release: async () => {},
      restore: async () => { active = null; },
      apply: async value => { active = { ...media, ...value }; return active; }
    }
  });
  const invoke = (key, payload, senderFrame = frame) => {
    const args = payload === undefined ? [] : [payload];
    return handlers.get("background:" + key)({ sender: contents, senderFrame }, ...args);
  };
  assert.equal((await invoke("choose", undefined, {})).ok, false);
  assert.equal((await invoke("get")).visible, true);
  let selection = await invoke("choose");
  assert.equal(selection.media.mediaId, mediaId);
  assert.equal(JSON.stringify(selection).includes("private path"), false);
  now = 600_000;
  assert.equal((await invoke("apply", { selectionId: selection.selectionId, blur: 12, transparency: 35 })).ok, false);
  selection = await invoke("choose");
  const apply = { selectionId: selection.selectionId, blur: 8, transparency: 40 };
  assert.equal((await invoke("apply", apply)).media.blur, 8);
  assert.equal((await invoke("apply", apply)).ok, false);
  assert.equal((await invoke("apply", { mediaId, blur: 10, transparency: 20 })).ok, true);
  assert.equal((await invoke("restore")).ok, true);
  registration.dispose();
  assert.equal(handlers.size, 0);
});
