/* ==========================================================
   SmartTodo · 桌面版主进程
   ========================================================== */

const { app, BrowserWindow, Notification, Tray, Menu, ipcMain, nativeImage, screen, shell, dialog, session, protocol } = require("electron");
const path = require("path");
const fs = require("fs");
const {
  buildManagedUserDataPath,
  buildTaskAttachmentPath,
  resolveRuntimeDataPath,
  migrateLegacyUserData: migrateLegacyUserDataFiles
} = require("./src/main/paths/main-paths.js");
const { readBootstrapState } = require("./src/main/runtime/runtime-data-manager.js");
const { createTaskAttachmentStore } = require("./src/main/attachments/task-attachment-store.js");
const { registerTaskAttachmentIpc } = require("./src/main/attachments/task-attachment-ipc.js");
const WidgetModel = require("./renderer/widget-model.js");
const { createWidgetController } = require("./src/main/widget/widget-controller.js");
const { registerWidgetIpc } = require("./src/main/widget/widget-ipc.js");
const { registerAppSettingsIpc } = require("./src/main/settings/app-settings-ipc.js");
const { createBackgroundStore } = require("./src/main/appearance/background-store.js");
const { createBackgroundProtocolHandler } = require("./src/main/appearance/background-protocol.js");
const { registerBackgroundIpc } = require("./src/main/appearance/background-ipc.js");

protocol.registerSchemesAsPrivileged([{
  scheme: "smarttodo-background", privileges: { standard: true, secure: true, stream: true }
}]);

// Chromium's accelerated native date/time editor can leave some Windows GPU
// combinations on a black compositor frame after segment text is selected.
// SmartTodo's lightweight UI is more reliable with software composition.
app.disableHardwareAcceleration();

// Only the primary process may inspect or migrate the runtime profile.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

const appDataPath = app.getPath("appData");
const defaultRuntimePath = buildManagedUserDataPath(appDataPath);
let runtimePath;
try {
  const bootstrapState = readBootstrapState({ appDataPath, defaultRuntimePath });
  ({ runtimePath } = resolveRuntimeDataPath({
    appDataPath,
    defaultRuntimePath,
    homePath: app.getPath("home"),
    appPath: app.getAppPath()
  }));
  // A pending migration owns startup even when it falls back to the default.
  if (!bootstrapState.pendingMigration &&
      path.relative(defaultRuntimePath, bootstrapState.activeRuntimePath) === "" &&
      path.relative(defaultRuntimePath, runtimePath) === "") {
    migrateLegacyUserData();
  }
} catch (error) {
  const message = error.code === "ERR_RUNTIME_DATA_UNAVAILABLE"
    ? "无法安全恢复原运行数据，已停止启动以避免创建空数据。请保留原目录和备份目录后重试。"
    : "无法安全初始化运行数据，已停止启动。请保留原目录和备份目录后重试。";
  try {
    dialog.showErrorBox("SmartTodo 运行数据不可用", message);
  } finally {
    app.quit();
  }
  return;
}
app.setPath("userData", runtimePath);
const backgroundStore = createBackgroundStore({ runtimePath });
const taskAttachmentStore = createTaskAttachmentStore({
  rootPath: buildTaskAttachmentPath(runtimePath)
});
const { openExternalUrl } = registerTaskAttachmentIpc({
  ipcMain,
  shell,
  attachmentStore: taskAttachmentStore
});

let mainWindow = null;
let tray = null;
let widgetController = null;
let widgetIpcRegistration = null;
let settingsIpcRegistration = null;
let backgroundIpcRegistration = null;
let isQuitting = false;
const APP_VERSION = app.getVersion();
const startHidden = process.argv.includes("--hidden");
const WINDOW_TITLE_BAR_HEIGHT = 36;

function buildTitleBarOverlay(theme = "dark") {
  return {
    color: "#00000000",
    symbolColor: theme === "light" ? "#17211e" : "#ebe6dc",
    height: WINDOW_TITLE_BAR_HEIGHT
  };
}

/* ---------- 创建主窗口 ---------- */
function createMainWindow() {
  mainWindow = new BrowserWindow({
    show: !startHidden,
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 620,
    title: `SmartTodo V${APP_VERSION} · by 萤火`,
    backgroundColor: "#111815",
    titleBarStyle: "hidden",
    titleBarOverlay: buildTitleBarOverlay(),
    icon: path.join(__dirname, "assets/icon.png"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "src", "preload", "main-preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // 加载本地渲染页面
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));

  // 新窗口打开外链时用系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url).catch(error => {
      console.error("打开外部链接失败：", error.message);
    });
    return { action: "deny" };
  });

  // 窗口关闭（非退出时隐藏到托盘）
  mainWindow.on("close", e => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.on("show", () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send("window-shown");
    }
  });
  const owner = mainWindow;
  const sendBackgroundVisibility = () => {
    if (!owner.isDestroyed()) owner.webContents.send("background:visibility", owner.isVisible() && !owner.isMinimized());
  };
  for (const event of ["show", "hide", "minimize", "restore"]) owner.on(event, sendBackgroundVisibility);
}

function migrateLegacyUserData() {
  try {
    migrateLegacyUserDataFiles({ appDataPath });
  } catch (error) {
    console.warn("旧运行数据迁移失败，将继续使用新目录：", error.message);
  }
}

/* ---------- 系统托盘 ---------- */
function createTray() {
  const iconPath = path.join(__dirname, "assets/tray-icon.png");
  let trayIcon;
  try {
    trayIcon = nativeImage.createFromPath(iconPath);
    if (trayIcon.isEmpty()) {
      // 占位图标（若图标文件缺失）
      trayIcon = nativeImage.createEmpty();
    }
  } catch {
    trayIcon = nativeImage.createEmpty();
  }

  tray = new Tray(trayIcon);
  tray.setToolTip(`SmartTodo V${APP_VERSION} · by 萤火`);
  updateTrayMenu();
  tray.on("click", showMainWindow);
}

function updateTrayMenu() {
  if (!tray) return;
  const contextMenu = Menu.buildFromTemplate([
    {
      label: "打开主界面",
      click: showMainWindow
    },
    {
      label: "桌面任务笺",
      type: "checkbox",
      checked: widgetController?.isVisible() || false,
      click: item => widgetController?.setVisible(item.checked)
    },
    { type: "separator" },
    {
      label: "退出",
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);
}

function showMainWindow() {
  if (!mainWindow) {
    createMainWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.focus();
}

/* ---------- IPC：原生通知 ---------- */
ipcMain.handle("notify", (event, { title, body }) => {
  try {
    if (Notification.isSupported()) {
      const notification = new Notification({
        title: title || "SmartTodo",
        body: body || "",
        icon: path.join(__dirname, "assets/icon.png"),
        silent: false
      });
      notification.on("click", showMainWindow);
      notification.show();
      return true;
    }
  } catch (e) {
    console.error("通知失败：", e);
  }
  return false;
});

ipcMain.handle("get-app-version", () => app.getVersion());
ipcMain.handle("get-data-path", () => runtimePath);
ipcMain.handle("window:set-theme", (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error("窗口主题请求来源无效");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      Object.keys(payload).length !== 1 || !Object.hasOwn(payload, "theme") ||
      !["light", "dark"].includes(payload.theme)) {
    throw new Error("窗口主题参数无效");
  }
  mainWindow.setTitleBarOverlay(buildTitleBarOverlay(payload.theme));
  return true;
});

/* ---------- 应用生命周期 ---------- */
app.whenReady().then(() => {
  protocol.handle("smarttodo-background", createBackgroundProtocolHandler(backgroundStore));
  backgroundIpcRegistration = registerBackgroundIpc({
    ipcMain, dialog, store: backgroundStore, getMainWindow: () => mainWindow
  });
  widgetController = createWidgetController({
    BrowserWindow,
    screen,
    fs,
    path,
    userDataPath: app.getPath("userData"),
    preloadPath: path.join(__dirname, "src", "preload", "widget-preload.js"),
    htmlPath: path.join(__dirname, "renderer", "widget.html"),
    onVisibilityChanged(visible) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("widget:visibility", { visible });
      }
      updateTrayMenu();
    },
    isQuitting: () => isQuitting
  });
  widgetIpcRegistration = registerWidgetIpc({
    ipcMain,
    getMainWindow: () => mainWindow,
    getWidgetWindow: widgetController.getWindow,
    setWidgetVisible: widgetController.setVisible,
    isWidgetVisible: widgetController.isVisible,
    showMainWindow,
    normalizeSnapshot: WidgetModel.normalizeWidgetSnapshot
  });
  settingsIpcRegistration = registerAppSettingsIpc({
    ipcMain,
    dialog,
    app,
    getMainWindow: () => mainWindow,
    getRuntimePath: () => runtimePath,
    appDataPath,
    homePath: app.getPath("home"),
    appPath: app.getAppPath(),
    async flushBeforeRelaunch() {
      const resumeBackgroundWrites = await backgroundStore.suspendWrites();
      try {
        session.defaultSession.flushStorageData();
        widgetController.flushOrThrow();
        return resumeBackgroundWrites;
      } catch (error) {
        resumeBackgroundWrites();
        throw error;
      }
    }
  });
  createMainWindow();
  if (!startHidden) showMainWindow();
  widgetController.create();
  createTray();

  app.on("activate", () => {
    showMainWindow();
  });
});

// 防止多实例
app.on("second-instance", (_event, commandLine) => {
  if (!commandLine.includes("--hidden")) showMainWindow();
});

// 关闭窗口时退出（macOS 除外）
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    // 保留托盘，不退出
  }
});

app.on("before-quit", () => {
  isQuitting = true;
  settingsIpcRegistration?.dispose();
  backgroundIpcRegistration?.dispose();
  widgetIpcRegistration?.dispose();
  widgetController?.flush();
  widgetController?.dispose();
});
