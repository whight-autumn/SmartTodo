const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { createWriteStream } = require("node:fs");

const MEDIA_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FORMAT = {
  ".jpg": { type: "image/jpeg", signature: "ffd8ff" },
  ".jpeg": { type: "image/jpeg", signature: "ffd8ff" },
  ".png": { type: "image/png", signature: "89504e470d0a1a0a" },
  ".webp": { type: "image/webp", signature: "52494646", secondary: "57454250", offset: 8 },
  ".mp4": { type: "video/mp4", signature: "66747970", offset: 4 },
  ".webm": { type: "video/webm", signature: "1a45dfa3" }
};
const TYPES = new Set(Object.values(FORMAT).map(format => format.type));
const bytesLimit = type => (type.startsWith("image/") ? 25 : 150) * 1024 * 1024;

function validateEffects({ blur, transparency }) {
  if (!Number.isInteger(blur) || blur < 0 || blur > 24 ||
      !Number.isInteger(transparency) || transparency < 0 || transparency > 100) {
    throw new Error("背景参数无效");
  }
  return { blur, transparency };
}

function sameFile(first, second) {
  return first.dev === second.dev && first.ino === second.ino &&
    first.size === second.size && first.mtimeMs === second.mtimeMs;
}

function fileMatches(header, format) {
  const { signature, offset = 0, secondary } = format;
  const first = Buffer.from(signature, "hex");
  return header.subarray(offset, offset + first.length).equals(first) &&
    (!secondary || header.subarray(8, 12).equals(Buffer.from(secondary, "hex")));
}

function createBackgroundStore({ runtimePath }) {
  const root = path.join(runtimePath, "appearance-media");
  const preferences = path.join(root, "current.json");
  const staged = new Map();
  const deferred = new Set();
  let active;
  let warning = "";
  let queue = Promise.resolve();
  let pauses = 0;

  function run(operation, writes = false) {
    if (writes && pauses) return Promise.reject(new Error("正在迁移运行数据，请稍后重试"));
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  async function requireDirectory(directory, create = false) {
    if (create) {
      try { await fs.mkdir(directory); } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("背景目录不可用");
  }

  async function ensureRoot(create = false) {
    await requireDirectory(runtimePath);
    await requireDirectory(root, create);
  }

  const mediaPath = id => path.join(root, id + ".media");

  async function drop(file) {
    if (pauses) {
      deferred.add(file);
      return;
    }
    try {
      await ensureRoot();
      const stat = await fs.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink()) await fs.unlink(file);
      deferred.delete(file);
    } catch (error) {
      if (error.code !== "ENOENT") deferred.add(file);
      else deferred.delete(file);
    }
  }

  async function readActive() {
    if (active !== undefined) return active;
    try {
      await ensureRoot();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      active = null;
      return active;
    }
    try {
      const stat = await fs.lstat(preferences);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) throw new Error("背景配置不可读");
      const raw = await fs.readFile(preferences, "utf8");
      try {
        const record = JSON.parse(raw);
        if (record.version !== 1) throw new Error("背景配置版本无效");
        if (record.media === null) active = null;
        else {
          const { mediaId, name, type } = record.media;
          if (typeof mediaId !== "string" || !MEDIA_ID.test(mediaId) ||
              typeof name !== "string" || name.length > 255 || !TYPES.has(type)) {
            throw new Error("背景配置无效");
          }
          active = { mediaId, name, type, ...validateEffects(record.media) };
        }
      } catch {
        active = null;
        warning = "原背景配置已损坏。请重新选择媒体或恢复默认背景。";
        return active;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      active = null;
    }
    // A restarted app has no retained preview capabilities.
    for (const entry of await fs.readdir(root)) {
      const match = /^([a-f0-9-]+)\.(media|part|json\.tmp)$/.exec(entry);
      if (match && MEDIA_ID.test(match[1]) && (match[1] !== active?.mediaId || match[2] !== "media")) {
        await drop(path.join(root, entry));
      }
    }
    return active;
  }

  async function publish(media) {
    await ensureRoot(true);
    const temporary = path.join(root, randomUUID() + ".json.tmp");
    const handle = await fs.open(temporary, "wx");
    try {
      try {
        await handle.writeFile(JSON.stringify({ version: 1, media }), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, preferences);
    } catch (error) {
      await drop(temporary);
      throw error;
    }
    const previous = active;
    active = media;
    warning = "";
    if (previous && previous.mediaId !== media?.mediaId) await drop(mediaPath(previous.mediaId));
    for (const file of [...deferred]) {
      if (file !== mediaPath(media?.mediaId)) await drop(file);
    }
    return media;
  }

  async function resolveRecord(mediaId) {
    if (typeof mediaId !== "string" || !MEDIA_ID.test(mediaId)) return null;
    await readActive();
    const record = active?.mediaId === mediaId ? active : staged.get(mediaId);
    if (!record) return null;
    await ensureRoot();
    const file = mediaPath(mediaId);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size > bytesLimit(record.type)) return null;
      return { path: file, type: record.type, size: stat.size };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }

  function stage(sourcePath) {
    return run(async () => {
      await readActive();
      await ensureRoot(true);
      const ext = path.extname(sourcePath).toLowerCase();
      const format = Object.hasOwn(FORMAT, ext) ? FORMAT[ext] : null;
      if (!format) throw new Error("选择的媒体格式不受支持");
      const before = await fs.lstat(sourcePath);
      if (!before.isFile() || before.isSymbolicLink() || !before.size || before.size > bytesLimit(format.type)) {
        throw new Error("媒体不是普通文件、为空或超过大小限制");
      }

      const mediaId = randomUUID();
      const temporary = path.join(root, mediaId + ".part");
      const source = await fs.open(sourcePath, "r");
      try {
        const opened = await source.stat();
        if (!sameFile(before, opened)) throw new Error("媒体文件已变化，请重新选择");
        const header = Buffer.alloc(16);
        await source.read(header, 0, header.length, 0);
        if (!fileMatches(header, format)) throw new Error("媒体内容与所选格式不符");
        await pipeline(source.createReadStream({ autoClose: false, start: 0, end: opened.size - 1 }),
          createWriteStream(temporary, { flags: "wx" }));
        const after = await source.stat();
        const copy = await fs.stat(temporary);
        if (!sameFile(opened, after) || !sameFile(after, await fs.lstat(sourcePath)) || copy.size !== opened.size) {
          throw new Error("媒体文件已变化，请重新选择");
        }
        const copyHandle = await fs.open(temporary, "r+");
        try { await copyHandle.sync(); } finally { await copyHandle.close(); }
        await ensureRoot();
        await fs.rename(temporary, mediaPath(mediaId));
        const record = { mediaId, name: path.basename(sourcePath), type: format.type, blur: 12, transparency: 35 };
        staged.set(mediaId, record);
        return record;
      } catch (error) {
        await drop(temporary);
        throw error;
      } finally {
        await source.close();
      }
    }, true);
  }

  return {
    read: () => run(readActive),
    getWarning: () => warning,
    stage,
    apply({ mediaId, blur, transparency }) {
      return run(async () => {
        const effects = validateEffects({ blur, transparency });
        if (!await resolveRecord(mediaId)) throw new Error("背景媒体不可读，请重新选择");
        const record = active?.mediaId === mediaId ? active : staged.get(mediaId);
        const saved = await publish({ ...record, ...effects });
        staged.delete(mediaId);
        return saved;
      }, true);
    },
    release(mediaId) {
      return run(async () => {
        if (staged.delete(mediaId)) await drop(mediaPath(mediaId));
      });
    },
    restore: () => run(async () => { await readActive(); return publish(null); }, true),
    resolveMedia: id => run(() => resolveRecord(id)),
    flush: () => queue,
    async suspendWrites() {
      pauses++;
      await queue;
      let resumed = false;
      return () => {
        if (resumed) return;
        resumed = true;
        pauses--;
      };
    }
  };
}

module.exports = { createBackgroundStore };
