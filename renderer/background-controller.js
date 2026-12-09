(function exposeBackgroundController(root) {
  "use strict";

  function create({ document, desktop, notify }) {
    const byId = id => document.getElementById(id);
    const main = byId("app-background");
    const preview = byId("background-preview");
    const chooseButton = byId("background-choose");
    const applyButton = byId("background-apply");
    const restoreButton = byId("background-restore");
    const blur = byId("background-blur");
    const transparency = byId("background-transparency");
    const motionPreference = document.defaultView.matchMedia("(prefers-reduced-motion: reduce)");
    const supported = Boolean(desktop?.getBackground);
    let current = null;
    let draft = null;
    let selectionId = null;
    let activePanel = false;
    let open = false;
    let visible = !document.hidden;
    let previewReady = false;
    let configurationWarning = "";
    let busy = supported;
    let revision = 0;

    function status(text = "", type = "") {
      const element = byId("background-status");
      element.textContent = text;
      element.dataset.type = type;
    }

    function trackPlayback() {
      const playing = visible && !document.hidden && !motionPreference.matches;
      const previewPlays = playing && activePanel && draft?.transparency < 100;
      for (const [container, play] of [
        [preview, previewPlays],
        [main, playing && current?.transparency < 100 && !(previewPlays && preview.querySelector("video"))]
      ]) {
        const video = container.querySelector("video");
        if (!video) continue;
        if (play) {
          if (video.paused) void video.play().catch(() => {});
        } else {
          video.pause();
          if (motionPreference.matches && video.readyState >= 2 && video.currentTime > 0) video.currentTime = 0;
        }
      }
    }

    function updateEffects(container, media) {
      container.style.setProperty("--background-blur", media.blur + "px");
      container.style.setProperty("--background-bleed", media.blur * 2 + "px");
      container.style.setProperty("--background-opacity", String(1 - media.transparency / 100));
    }

    function clearSurface(container) {
      const video = container.querySelector("video");
      if (video) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      container.replaceChildren();
    }

    function renderMedia(container, media) {
      const existing = container.firstElementChild;
      if (media && existing?.dataset.mediaId === media.mediaId) {
        updateEffects(container, media);
        return Promise.resolve(existing);
      }
      clearSurface(container);
      if (!media) return Promise.resolve(null);
      const isVideo = media.type.startsWith("video/");
      const element = document.createElement(isVideo ? "video" : "img");
      element.className = "background-media";
      element.dataset.mediaId = media.mediaId;
      if (isVideo) {
        element.muted = true;
        element.loop = true;
        element.preload = "auto";
        element.playsInline = true;
      } else {
        element.alt = "";
        element.draggable = false;
      }
      updateEffects(container, media);
      container.append(element);
      return new Promise((resolve, reject) => {
        const readyEvent = isVideo ? "loadeddata" : "load";
        const timer = setTimeout(failed, 15_000);
        function finish() {
          clearTimeout(timer);
          element.removeEventListener(readyEvent, ready);
          element.removeEventListener("error", failed);
        }
        function failed() {
          finish();
          if (element.isConnected) clearSurface(container);
          reject(new Error("无法读取此媒体。请换一张图片或一个视频。"));
        }
        function ready() {
          finish();
          resolve(element);
        }
        element.addEventListener(readyEvent, ready);
        element.addEventListener("error", failed);
        element.src = media.url;
      });
    }

    function displayControls() {
      const values = draft || { blur: 12, transparency: 35 };
      chooseButton.disabled = !supported || busy;
      blur.disabled = transparency.disabled = busy || !draft || !previewReady;
      applyButton.disabled = busy || !draft || !previewReady;
      restoreButton.disabled = busy || (!current && !configurationWarning);
      blur.value = values.blur;
      transparency.value = values.transparency;
      byId("background-blur-value").value = values.blur + " px";
      byId("background-transparency-value").value = values.transparency + "%";
      byId("background-file-name").textContent = draft?.name || "当前使用主题背景";
    }

    async function release(token) {
      if (!token) return;
      try {
        await desktop.releaseBackgroundPreview(token);
      } catch {
        // The main process also expires unused previews.
      }
    }

    async function displayPreview(media) {
      draft = media && { ...media };
      previewReady = false;
      displayControls();
      const item = await renderMedia(preview, draft);
      if (item && item.parentNode === preview) previewReady = true;
      displayControls();
      trackPlayback();
    }

    async function displayActive(media) {
      current = media;
      if (!media) document.body.classList.remove("has-app-background");
      try {
        const item = await renderMedia(main, media);
        if (current !== media) return false;
        document.body.classList.toggle("has-app-background", Boolean(item));
      } catch (error) {
        if (current !== media) return false;
        document.body.classList.remove("has-app-background");
        status(error.message, "error");
        return false;
      }
      trackPlayback();
      return true;
    }

    function valueOrThrow(result) {
      if (!result?.ok) throw new Error(result?.message || "背景设置无法读取，请重试。");
      return result;
    }

    async function chooseMedia() {
      const request = revision;
      let incomingToken = null;
      busy = true;
      status("正在选择媒体…");
      displayControls();
      try {
        const result = valueOrThrow(await desktop.chooseBackground());
        incomingToken = result.selectionId;
        if (request !== revision) return;
        if (result.canceled) {
          status();
          return;
        }
        selectionId = incomingToken;
        status("正在载入预览…");
        await displayPreview(result.media);
        if (request === revision) status();
      } catch (error) {
        if (request !== revision) return;
        selectionId = null;
        void displayPreview(current).catch(() => {});
        status(error.message, "error");
      } finally {
        if (incomingToken && selectionId !== incomingToken) void release(incomingToken);
        busy = false;
        displayControls();
      }
    }

    async function saveBackground(restore = false) {
      const token = selectionId;
      busy = true;
      displayControls();
      status(restore ? "正在恢复主题背景…" : "正在应用背景…");
      try {
        const result = restore ? await desktop.restoreBackground() : await desktop.applyBackground({
          ...(token ? { selectionId: token } : { mediaId: draft.mediaId }),
          blur: draft.blur, transparency: draft.transparency
        });
        const { media } = valueOrThrow(result);
        selectionId = null;
        configurationWarning = "";
        if (!await displayActive(media)) {
          status("设置已保存，但主窗口无法显示此媒体。请重新选择或恢复默认。", "error");
          return;
        }
        if (activePanel) await displayPreview(media);
        status(restore ? "已恢复主题背景。" : "背景已应用。", "success");
        notify?.(restore ? "已恢复主题背景" : "背景已应用", "success");
      } catch (error) {
        if (token) {
          selectionId = null;
          if (activePanel) void displayPreview(current).catch(() => {});
        }
        status(error.message, "error");
      } finally {
        busy = false;
        displayControls();
      }
    }

    function adjust() {
      if (!draft || !previewReady) return;
      draft = { ...draft, blur: Number(blur.value), transparency: Number(transparency.value) };
      updateEffects(preview, draft);
      displayControls();
      trackPlayback();
    }

    function setPanelState(settingsOpen, appearanceSelected) {
      const active = settingsOpen && appearanceSelected;
      if (!settingsOpen && open) {
        revision++;
        const token = selectionId;
        selectionId = null;
        draft = null;
        previewReady = false;
        clearSurface(preview);
        void release(token);
      }
      if (active && !activePanel && !draft && current) {
        void displayPreview(current).catch(error => status(error.message, "error"));
      }
      open = settingsOpen;
      activePanel = active;
      trackPlayback();
      displayControls();
    }

    function init() {
      if (!supported) return;
      desktop.onBackgroundVisibility?.(value => { visible = value === true; trackPlayback(); });
      void desktop.getBackground().then(valueOrThrow).then(async result => {
        if (typeof result.visible === "boolean") visible = result.visible;
        configurationWarning = result.warning || "";
        if (configurationWarning) status(configurationWarning, "error");
        await displayActive(result.media);
        if (activePanel && !draft) await displayPreview(current);
      }).catch(error => status(error.message, "error")).finally(() => {
        busy = false;
        displayControls();
      });
    }

    chooseButton.addEventListener("click", () => { void chooseMedia(); });
    applyButton.addEventListener("click", () => { void saveBackground(); });
    restoreButton.addEventListener("click", () => { void saveBackground(true); });
    blur.addEventListener("input", adjust);
    transparency.addEventListener("input", adjust);
    document.addEventListener("visibilitychange", trackPlayback);
    motionPreference.addEventListener("change", trackPlayback);
    displayControls();
    return { init, setPanelState };
  }

  root.BackgroundController = { create };
})(globalThis);
