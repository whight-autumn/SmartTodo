const { createReadStream } = require("node:fs");
const { Readable } = require("node:stream");

const PREFIX = "smarttodo-background://media/";
const ROUTE = /^smarttodo-background:\/\/media\/([a-f0-9-]{36})$/;

function createBackgroundProtocolHandler(store) {
  return async request => {
    const match = ROUTE.exec(request.url);
    if (!match) return new Response(null, { status: 404 });
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });
    let media;
    try {
      media = await store.resolveMedia(match[1]);
    } catch {
      return new Response(null, { status: 404 });
    }
    if (!media) return new Response(null, { status: 404 });

    const headers = new Headers({
      "Content-Type": media.type, "Accept-Ranges": "bytes",
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"
    });
    let start = 0;
    let end = media.size - 1;
    let status = 200;
    const range = request.headers.get("range");
    if (range) {
      const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
      const suffix = parts?.[1] === "" ? Number(parts[2]) : null;
      if (parts) {
        start = suffix === null ? Number(parts[1]) : Math.max(0, media.size - suffix);
        if (parts[1] && parts[2]) end = Math.min(end, Number(parts[2]));
      }
      if (!parts || suffix === 0 || !Number.isSafeInteger(start) || start > end) {
        headers.set("Content-Range", "bytes */" + media.size);
        return new Response(null, { status: 416, headers });
      }
      status = 206;
      headers.set("Content-Range", "bytes " + start + "-" + end + "/" + media.size);
    }
    headers.set("Content-Length", String(end - start + 1));
    let body = null;
    if (request.method === "GET") {
      const stream = createReadStream(media.path, { start, end });
      try {
        await new Promise((resolve, reject) => {
          stream.once("open", resolve);
          stream.once("error", reject);
        });
      } catch {
        return new Response(null, { status: 404 });
      }
      body = Readable.toWeb(stream);
    }
    return new Response(body, { status, headers });
  };
}

module.exports = { PREFIX, createBackgroundProtocolHandler };
