const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, ipcMain, protocol } = require("electron");
const { registerWidgetIpc } = require("../src/main/widget/widget-ipc.js");
const { normalizeWidgetSnapshot } = require("../renderer/widget-model.js");
const { createBackgroundStore } = require("../src/main/appearance/background-store.js");
const { registerBackgroundIpc } = require("../src/main/appearance/background-ipc.js");
const { createBackgroundProtocolHandler } = require("../src/main/appearance/background-protocol.js");

protocol.registerSchemesAsPrivileged([{
  scheme: "smarttodo-background", privileges: { standard: true, secure: true, stream: true }
}]);

const project = path.join(__dirname, "..");
const scratch = path.join(project, "_build_aux", "tmp", "PL-002");
fs.mkdirSync(scratch, { recursive: true });
const testProfile = fs.mkdtempSync(path.join(scratch, "customization-"));
app.setPath("userData", testProfile);
app.disableHardwareAcceleration();

function evaluate(window, fn) {
  return window.webContents.executeJavaScript(`(${fn})()`);
}

async function capture(window, name) {
  await evaluate(window, async () => {
    document.getElementById("toast-container").replaceChildren();
    await document.fonts.ready;
    await new Promise(resolve => setTimeout(resolve, 280));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const image = await window.webContents.capturePage();
  fs.writeFileSync(path.join(scratch, name), image.resize({ width: Math.min(image.getSize().width, 1440) }).toPNG());
}

app.whenReady().then(async () => {
  const main = new BrowserWindow({
    show: true, opacity: 0, skipTaskbar: true, width: 1400, height: 820,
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
  let selectedMedia;
  const backgroundStore = createBackgroundStore({ runtimePath: testProfile });
  protocol.handle("smarttodo-background", createBackgroundProtocolHandler(backgroundStore));
  const backgroundRegistration = registerBackgroundIpc({
    ipcMain, getMainWindow: () => main, store: backgroundStore,
    dialog: { async showOpenDialog() { return { canceled: false, filePaths: [selectedMedia] }; } }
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
  ipcMain.handle("task-attachment:get-url", () => "");
  try {
    await main.loadFile(path.join(project, "renderer/index.html"));
    await widget.loadFile(path.join(project, "renderer/widget.html"));
    await evaluate(main, () => {
      const sample = (id, days) => ({
        id, title: id, done: days !== null, completedAt: days === null ? null : Date.now() - days * 86_400_000
      });
      const attachment = { id: "shared", name: "shared.txt", storageName: "shared.txt", size: 12, addedAt: Date.now() };
      localStorage.setItem("smart_tasks", JSON.stringify([
        { ...sample("within-month", 20), attachments: [attachment] }, sample("past-month", 31),
        { ...sample("main-task", null), attachments: [{ ...attachment, sourceTaskId: "within-month" }] },
        sample("widget-task", null)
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
      for (let i = 0; i < 100 && JSON.parse(localStorage.getItem("smart_completed_retention_cleanup") || "[]").length; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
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
    const sharedRequests = reconciled.flat().filter(entry => entry.taskId === "within-month");
    assert.ok(sharedRequests.some(entry => entry.storageNames.includes("shared.txt")));
    assert.deepEqual(sharedRequests.at(-1)?.storageNames, []);
    console.log("PASS customization: task defaults, cancel, shared attachments, main and widget completion");
    await evaluate(main, () => {
      for (const title of ["整理今日待办", "核对项目进度"]) {
        document.getElementById("task-title").value = title;
        document.getElementById("task-title").form.requestSubmit();
      }
    });

    const fixture = await evaluate(main, () => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const context = canvas.getContext("2d");
      const wash = context.createLinearGradient(0, 0, 640, 360);
      wash.addColorStop(0, "#10182b");
      wash.addColorStop(0.55, "#263830");
      wash.addColorStop(1, "#292135");
      context.fillStyle = wash;
      context.fillRect(0, 0, 640, 360);
      context.fillStyle = "#bca272";
      context.beginPath();
      context.arc(458, 129, 58, 0, Math.PI * 2);
      context.fill();
      return canvas.toDataURL("image/png").split(",")[1];
    });
    selectedMedia = path.join(testProfile, "test-image.png");
    fs.writeFileSync(selectedMedia, Buffer.from(fixture, "base64"));
    const choose = async () => evaluate(main, async () => {
      const button = document.getElementById("background-choose");
      button.click();
      const apply = document.getElementById("background-apply");
      for (let i = 0; i < 350 && apply.disabled && button.disabled; i++) {
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      if (apply.disabled) throw new Error(document.getElementById("background-status").textContent);
    });
    const showAppearance = () => evaluate(main, () => {
      document.getElementById("global-settings-btn").click();
      document.getElementById("settings-tab-appearance").click();
    });
    const waitBackground = async () => evaluate(main, async () => {
      for (let i = 0; i < 100 && !document.body.classList.contains("has-app-background"); i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return document.body.classList.contains("has-app-background");
    });
    await showAppearance();
    await choose();
    const beforeApply = await evaluate(main, () => {
      const transparency = document.getElementById("background-transparency");
      transparency.value = "15";
      transparency.dispatchEvent(new Event("input"));
      return {
        main: document.getElementById("app-background").childElementCount,
        opacity: getComputedStyle(document.querySelector("#background-preview img")).opacity
      };
    });
    assert.deepEqual(beforeApply, { main: 0, opacity: "0.85" });
    await capture(main, "appearance-preview.png");
    await evaluate(main, () => document.getElementById("background-apply").click());
    assert.equal(await waitBackground(), true);
    assert.equal((await backgroundStore.read()).transparency, 15);
    const sourceImage = selectedMedia;
    fs.unlinkSync(sourceImage);

    const reopened = new Promise(resolve => main.webContents.once("did-finish-load", resolve));
    main.reload();
    await reopened;
    assert.equal(await waitBackground(), true);
    await evaluate(main, () => {
      if (document.documentElement.dataset.theme !== "light") document.getElementById("theme-toggle").click();
      if (!document.querySelector(".ai-panel").classList.contains("is-collapsed")) {
        document.getElementById("ai-collapse-btn").click();
      }
    });
    const checkMaterial = async () => {
      const material = await evaluate(main, async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const transitions = [...document.querySelectorAll(".app-shell .panel")]
          .flatMap(panel => panel.getAnimations())
          .filter(animation => animation.playState === "running");
        await Promise.allSettled(transitions.map(animation => animation.finished));
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const pixel = canvas.getContext("2d");
        const rgba = (...layers) => {
          pixel.clearRect(0, 0, 1, 1);
          for (const layer of layers) {
            pixel.fillStyle = layer;
            pixel.fillRect(0, 0, 1, 1);
          }
          return pixel.getImageData(0, 0, 1, 1).data;
        };
        const luminance = ([r, g, b]) => [r, g, b].map(value => {
          const channel = value / 255;
          return channel < 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        }).reduce((light, channel, index) => light + channel * [0.2126, 0.7152, 0.0722][index], 0);
        const contrast = (one, two) => {
          const levels = [luminance(one), luminance(two)].sort((a, b) => b - a);
          return (levels[0] + 0.05) / (levels[1] + 0.05);
        };
        const style = selector => getComputedStyle(document.querySelector(selector));
        const wash = getComputedStyle(document.getElementById("app-background"), "::after").backgroundColor;
        const worstBackground = document.documentElement.dataset.theme === "light" ? "#000" : "#fff";
        const panel = style(".task-workbench");
        const button = style(".ai-panel.is-collapsed .icon-btn");
        const task = style(".task-row");
        const screen = document.getElementById("app-background").getBoundingClientRect();
        const media = document.querySelector("#app-background .background-media").getBoundingClientRect();
        return {
          washAlpha: rgba(wash)[3],
          panelAlpha: rgba(panel.backgroundColor)[3],
          panelBorder: rgba(panel.borderTopColor)[3],
          collapsedAlpha: rgba(style(".ai-panel.is-collapsed").backgroundColor)[3],
          headerAlpha: rgba(style(".brand-bar").backgroundColor)[3],
          headerImage: style(".brand-bar").backgroundImage,
          taskAlpha: rgba(task.backgroundColor)[3],
          coversScreen: media.left <= screen.left && media.right >= screen.right &&
            media.top <= screen.top && media.bottom >= screen.bottom,
          actionOpacity: button.opacity,
          secondaryContrast: contrast(rgba(panel.getPropertyValue("--text-secondary").trim()),
            rgba(worstBackground, wash, panel.backgroundColor)),
          taskContrast: contrast(rgba(task.getPropertyValue("--text-muted").trim()),
            rgba(worstBackground, wash, panel.backgroundColor, task.backgroundColor))
        };
      });
      assert.ok(material.washAlpha >= 165 && material.washAlpha <= 220, JSON.stringify(material));
      assert.ok(material.panelAlpha <= 40 && material.panelBorder <= 15, JSON.stringify(material));
      assert.equal(material.collapsedAlpha, 0);
      assert.equal(material.headerAlpha, 0);
      assert.equal(material.headerImage, "none");
      assert.ok(material.taskAlpha > material.panelAlpha && material.taskAlpha < 185, JSON.stringify(material));
      assert.equal(material.coversScreen, true, "blur overscan covers all window edges");
      assert.equal(material.actionOpacity, "1");
      assert.ok(material.secondaryContrast >= 4.5 && material.taskContrast >= 4.5, JSON.stringify(material));
    };
    await checkMaterial();
    await capture(main, "appearance-light.png");
    await evaluate(main, () => document.getElementById("theme-toggle").click());
    await checkMaterial();
    await evaluate(main, () => document.getElementById("ai-collapse-btn").click());
    await capture(main, "appearance-dark.png");
    await showAppearance();
    const invalid = path.join(testProfile, "broken-image.png");
    fs.writeFileSync(invalid, Buffer.from("89504e470d0a1a0a", "hex"));
    selectedMedia = invalid;
    assert.equal(await evaluate(main, async () => {
      const button = document.getElementById("background-choose");
      for (let i = 0; i < 100 && button.disabled; i++) await new Promise(resolve => setTimeout(resolve, 20));
      button.click();
      const status = document.getElementById("background-status");
      for (let i = 0; i < 100 && status.dataset.type !== "error"; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return status.textContent.includes("无法读取此媒体");
    }), true, "undecodable media reports an error");
    assert.equal((await backgroundStore.read()).type, "image/png");
    assert.equal(await waitBackground(), true);

    const sampleVideo = async type => main.webContents.executeJavaScript(`(async () => {
      const type = ${JSON.stringify(type)};
      if (!MediaRecorder.isTypeSupported(type)) return null;
      const canvas = document.createElement("canvas");
      canvas.width = 96;
      canvas.height = 64;
      const context = canvas.getContext("2d");
      const stream = canvas.captureStream(15);
      const recorder = new MediaRecorder(stream, { mimeType: type });
      const chunks = [];
      recorder.addEventListener("dataavailable", event => chunks.push(event.data));
      const stopped = new Promise(resolve => recorder.addEventListener("stop", resolve, { once: true }));
      recorder.start();
      for (let frame = 0; frame < 5; frame++) {
        context.fillStyle = frame % 2 ? "#294639" : "#dbc89d";
        context.fillRect(0, 0, 96, 64);
        await new Promise(resolve => setTimeout(resolve, 85));
      }
      recorder.stop();
      await stopped;
      stream.getTracks().forEach(track => track.stop());
      const blob = new Blob(chunks);
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    })()`);
    const video = await sampleVideo("video/webm;codecs=vp8");
    assert.ok(video?.length > 128, "Chromium generated a WebM fixture");
    selectedMedia = path.join(testProfile, "test-video.webm");
    fs.writeFileSync(selectedMedia, Buffer.from(video));
    await choose();
    const videoDetails = await evaluate(main, () => {
      const media = document.querySelector("#background-preview video");
      return { ready: media.readyState >= 2, muted: media.muted, loop: media.loop,
        previous: Boolean(document.querySelector("#app-background img")) };
    });
    assert.deepEqual(videoDetails, { ready: true, muted: true, loop: true, previous: true });
    await evaluate(main, () => document.getElementById("background-apply").click());
    for (let i = 0; i < 100 && (await backgroundStore.read())?.type !== "video/webm"; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal((await backgroundStore.read()).type, "video/webm");
    await evaluate(main, () => document.getElementById("settings-modal").close());
    await main.webContents.debugger.attach("1.3");
    await main.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }]
    });
    assert.equal(await evaluate(main, async () => {
      for (let i = 0; i < 100; i++) {
        const media = document.querySelector("#app-background video");
        if (media?.paused && media.readyState >= 2 && media.currentTime < 0.05) return true;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return false;
    }), true, "reduced motion holds the video at its first frame");
    main.webContents.debugger.detach();
    await showAppearance();
    const mp4 = await sampleVideo("video/mp4;codecs=avc1.42001f");
    if (mp4?.length) {
      selectedMedia = path.join(testProfile, "test-video.mp4");
      fs.writeFileSync(selectedMedia, Buffer.from(mp4));
      await choose();
      assert.ok(await evaluate(main, () => document.querySelector("#background-preview video").readyState >= 2));
      console.log("PASS customization: MP4 decode");
    } else {
      console.log("INFO customization: Chromium MediaRecorder has no MP4 encoder");
    }
    await evaluate(main, () => document.getElementById("background-restore").click());
    for (let i = 0; i < 100 && await backgroundStore.read(); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(await backgroundStore.read(), null);
    console.log("PASS customization: image preview, explicit apply, reload, WebM decode and restore");
  } finally {
    registration.dispose();
    backgroundRegistration.dispose();
    main.destroy();
    widget.destroy();
  }
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
