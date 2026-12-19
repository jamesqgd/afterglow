import { applyPatches } from "./mkv.js";
export const step = 1048576 - 28;
export function selectedFile(id) {
  return files.get(id);
}
// Per-movie byte patches (audio track selection) applied after decryption.
const patched = new Map();
export function setPatches(id, list) {
  if (list?.length) patched.set(id, list);
  else patched.delete(id);
}
const files = new Map(),
  cache = new Map(),
  received = new Map();

export const random = (n) => crypto.getRandomValues(new Uint8Array(n));
export const b64 = (a) => btoa(String.fromCharCode(...a));
export const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
let derive;
export function setVault(fn) {
  derive = fn;
  cache.clear();
  received.clear();
  resetStream();
}
const key = (m) => derive(m.id);
const params = (i) => {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, i);
  return { name: "AES-GCM", iv };
};
const MKV = ["video/x-matroska", "video/matroska", "video/mkv"];
export function add(file) {
  const generic =
    !file?.type || /^application\/(octet-stream|x-matroska)$/.test(file.type);
  let type = generic
    ? /\.mp4$/i.test(file?.name)
      ? "video/mp4"
      : /\.webm$/i.test(file?.name)
        ? "video/webm"
        : ""
    : file.type;
  if (MKV.includes(type) || (generic && /\.mkv$/i.test(file?.name)))
    type = "video/x-matroska";
  if (
    !file?.size ||
    !["video/mp4", "video/webm", "video/x-matroska"].includes(type)
  )
    throw Error("Choose a nonempty MP4, WebM or MKV.");
  const m = {
    name: file.name,
    size: file.size,
    type,
    id: crypto.randomUUID(),
  };
  files.set(m.id, file);
  return m;
}
export function discard(m) {
  files.delete(m.id);
  for (const slot of cache.keys())
    if (slot.startsWith(m.id + "/")) cache.delete(slot);
  patched.delete(m.id);
  URL.revokeObjectURL(m.url);
  if (m.patchedUrl) URL.revokeObjectURL(m.patchedUrl);
}
export function chunk(m, i) {
  if (!Number.isSafeInteger(i) || i < 0 || i * step >= m.size)
    throw Error("Invalid range");
  let id = m.id + "/" + i;
  if (!cache.has(id)) {
    if (cache.size >= 8) cache.delete(cache.keys().next().value);
    cache.set(
      id,
      load(m, i).catch((err) => {
        cache.delete(id);
        throw err;
      }),
    );
    const request = cache.get(id);
    request.then(
      (packet) => packetSizes.set(request, packet.byteLength),
      () => {},
    );
  }
  return cache.get(id);
}
async function load(m, i) {
  const start = i * step,
    end = Math.min(m.size, start + step);
  if (files.has(m.id)) {
    const plain = await files.get(m.id).slice(start, end).arrayBuffer();
    if (plain.byteLength !== end - start) throw Error("Local file changed.");
    const iv = random(12),
      cipher = await crypto.subtle.encrypt(
        { ...params(i), iv, additionalData: params(i).iv },
        await key(m),
        plain,
      );
    const packet = new Uint8Array(cipher.byteLength + 12);
    packet.set(iv);
    packet.set(new Uint8Array(cipher), 12);
    return packet.buffer;
  }
  throw Error("Local file unavailable.");
}
// Read-ahead window, in chunks of about 1 MiB of ciphertext each.
const AHEAD = 8;
const pinned = new Map();
// Only count completed packets. The same request can be pinned and cached.
const packetSizes = new WeakMap();
export function bufferBytes() {
  const packets = new Set([
    ...cache.values(),
    ...received.values(),
    ...pinned.values(),
  ]);
  let bytes = 0;
  for (const packet of packets) bytes += packetSizes.get(packet) || 0;
  return bytes;
}
let job;
export function cancelWarm(keep = false) {
  job = null;
  if (!keep) pinned.clear();
}
export async function prime(m, span, read, progress) {
  cancelWarm();
  if (
    !m.id ||
    !span ||
    !Number.isSafeInteger(span.start) ||
    !Number.isSafeInteger(span.end) ||
    span.start < 0 ||
    span.end <= span.start ||
    span.end > m.size
  )
    return;
  const first = Math.floor(span.start / step),
    last = Math.floor((span.end - 1) / step);
  if (last - first >= 32) {
    progress(0, 0, "large");
    return;
  }
  const token = (job = {}),
    total = last - first + 1;
  let cursor = first,
    done = 0;
  progress(0, total);
  async function worker() {
    while (job === token && cursor <= last) {
      const i = cursor++,
        slot = fetchSlot(m, i, read);
      const request = received.get(slot);
      pinned.set(slot, request);
      const block = await request;
      if (job !== token) return;
      // Authenticate before reporting progress. Only the ciphertext remains cached.
      await decrypt(m, i, block);
      if (job === token) progress(++done, total);
    }
  }
  try {
    await Promise.all([worker(), worker(), worker()]);
  } catch {
    if (job === token) {
      for (const [slot, req] of pinned)
        if (received.get(slot) === req) received.delete(slot);
      cancelWarm();
      progress(0, total, "failed");
    }
  }
}
async function decrypt(m, i, block) {
  const packet = new Uint8Array(block);
  return crypto.subtle.decrypt(
    { ...params(i), iv: packet.slice(0, 12), additionalData: params(i).iv },
    await key(m),
    packet.slice(12),
  );
}
let warming = false,
  generation = 0,
  traffic = [];
export function resetStream() {
  cancelWarm();
  generation++;
  warming = false;
  traffic = [];
  lastRead = { id: null, i: -1 };
  streak = 0;
}
export function warmStream(on) {
  warming = on;
}
export function recentMbps() {
  const since = performance.now() - 4000;
  traffic = traffic.filter((sample) => sample.at >= since);
  return (traffic.reduce((n, s) => n + s.bytes, 0) * 8) / 4000000;
}
let lastRead = { id: null, i: -1 },
  streak = 0;
function fetchSlot(m, i, read) {
  const slot = m.id + "/" + i;
  if (!received.has(slot) && pinned.has(slot)) {
    if (received.size >= AHEAD + 6)
      received.delete(received.keys().next().value);
    received.set(slot, pinned.get(slot));
  }
  if (received.has(slot)) {
    // Refresh recency so in-flight read-ahead isn't evicted first.
    const request = received.get(slot);
    received.delete(slot);
    received.set(slot, request);
    return slot;
  }
  while (received.size >= AHEAD + 6)
    received.delete(received.keys().next().value);
  const epoch = generation;
  const request = read(m, i).then((packet) => {
    packetSizes.set(request, packet.byteLength);
    if (generation === epoch)
      traffic.push({ at: performance.now(), bytes: packet.byteLength });
    return packet;
  });
  received.set(slot, request);
  request.catch(() => {
    if (received.get(slot) === request) received.delete(slot);
  });
  return slot;
}
export async function stream(current, read, notify) {
  if (!navigator.serviceWorker)
    throw Error("Streaming requires HTTPS or localhost.");
  navigator.serviceWorker.onmessage = async (e) => {
    const { id, i } = e.data,
      m = current(),
      port = e.ports[0];
    if (!m || m.id !== id) return port.postMessage(null);
    if (i === -1) return port.postMessage({ step, size: m.size, type: m.type });
    try {
      // Browser metadata probes and seeks can request the same range concurrently.
      // Keep only ciphertext, and discard the cache on room changes.
      const slot = fetchSlot(m, i, read);
      // Sequential reads keep a window of chunks in flight so the data channel
      // stays busy instead of idling for a round trip per chunk.
      if (i === lastRead.i + 1 && lastRead.id === id) streak++;
      else if (lastRead.id !== id || i < lastRead.i || i > lastRead.i + AHEAD)
        streak = 0;
      lastRead = { id, i };
      const ahead = streak >= 1 ? AHEAD : warming ? 3 : 1;
      for (let n = 1; n <= ahead && (i + n) * step < m.size; n++)
        fetchSlot(m, i + n, read);
      const request = received.get(slot);
      const data = await request;
      if (current() !== m) return port.postMessage(null);
      const plain = await decrypt(m, i, data).catch((error) => {
        pinned.delete(slot);
        if (received.get(slot) === request) received.delete(slot);
        throw error;
      });
      const view = new Uint8Array(plain);
      if (patched.has(id)) applyPatches(view, i * step, patched.get(id));
      port.postMessage(view, [plain]);
    } catch (err) {
      port.postMessage(null);
      if (current() === m) notify(err.message);
    }
  };
  await navigator.serviceWorker.register("sw.js");
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller)
    await new Promise((resolve) =>
      navigator.serviceWorker.addEventListener("controllerchange", resolve, {
        once: true,
      }),
    );
}
