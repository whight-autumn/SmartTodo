const { randomUUID } = require("node:crypto");
const { PREFIX } = require("./background-protocol.js");

const TTL = 5 * 60 * 1000;

function exact(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function registerBackgroundIpc({ ipcMain, dialog, getMainWindow, store, now = Date.now }) {
  const channels = [];
  let selection = null;
  let choosing = false;
  let disposed = false;

  function requireMain(event) {
    const window = getMainWindow();
    if (disposed || !window || window.isDestroyed() || event.sender !== window.webContents ||
        !event.senderFrame || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error("背景操作来源无效");
    }
    return window;
  }

  function present(record) {
    return record && { ...record, url: PREFIX + record.mediaId };
  }

  function detach() {
    const previous = selection;
    selection = null;
    if (previous) clearTimeout(previous.timer);
    return previous;
  }

  async function clear() {
    const previous = detach();
    if (previous) await store.release(previous.mediaId);
  }

  function handle(name, operation) {
    const channel = "background:" + name;
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        const window = requireMain(event);
        const needsPayload = name === "release" || name === "apply";
        if (args.length !== Number(needsPayload)) throw new Error("背景参数无效");
        return { ok: true, ...await operation({ event, window, value: args[0] }) };
      } catch (error) {
        const userMessage = !error.code && /^(背景|媒体|选择的媒体|正在迁移|正在选择)/.test(error.message || "");
        return { ok: false, message: userMessage ? error.message : "无法处理背景媒体，请检查文件或存储空间后重试。" };
      }
    });
    channels.push(channel);
  }

  handle("get", async ({ window }) => ({
    media: present(await store.read()),
    warning: store.getWarning?.() || "",
    visible: window.isVisible() && !window.isMinimized()
  }));
  handle("choose", async ({ event, window }) => {
    if (choosing) throw new Error("正在选择媒体");
    choosing = true;
    try {
      const result = await dialog.showOpenDialog(window, {
        title: "选择背景媒体", properties: ["openFile"],
        filters: [{ name: "图片和视频", extensions: ["jpg", "jpeg", "png", "webp", "mp4", "webm"] }]
      });
      requireMain(event);
      if (result.canceled || result.filePaths.length !== 1) return { canceled: true };
      await clear();
      const record = await store.stage(result.filePaths[0]);
      try { requireMain(event); } catch (error) {
        await store.release(record.mediaId);
        throw error;
      }
      const selectionId = randomUUID();
      const timer = setTimeout(() => {
        if (selection?.selectionId === selectionId) void clear().catch(error => console.warn("背景预览清理失败", error.code));
      }, TTL);
      timer.unref();
      selection = { selectionId, mediaId: record.mediaId, sender: event.senderFrame, expires: now() + TTL, timer };
      return { media: present(record), selectionId };
    } finally {
      choosing = false;
    }
  });

  handle("release", async ({ value, event }) => {
    if (!exact(value, ["selectionId"])) throw new Error("背景参数无效");
    if (selection?.selectionId === value.selectionId && selection.sender === event.senderFrame) await clear();
    return {};
  });

  handle("apply", async ({ value, event }) => {
    if (exact(value, ["selectionId", "blur", "transparency"])) {
      if (!selection || selection.selectionId !== value.selectionId || selection.sender !== event.senderFrame) {
        throw new Error("背景预览已失效，请重新选择");
      }
      if (selection.expires <= now()) {
        await clear();
        throw new Error("背景预览已过期，请重新选择");
      }
      const { mediaId } = detach();
      try {
        return { media: present(await store.apply({ mediaId, blur: value.blur, transparency: value.transparency })) };
      } catch (error) {
        await store.release(mediaId);
        throw error;
      }
    }
    if (!exact(value, ["mediaId", "blur", "transparency"]) || (await store.read())?.mediaId !== value.mediaId) {
      throw new Error("背景参数无效");
    }
    requireMain(event);
    return { media: present(await store.apply(value)) };
  });

  handle("restore", async () => {
    await store.restore();
    await clear();
    return { media: null };
  });

  return {
    dispose() {
      disposed = true;
      channels.forEach(channel => ipcMain.removeHandler(channel));
      void clear().catch(error => console.warn("背景预览清理失败", error.code));
    }
  };
}

module.exports = { registerBackgroundIpc };
