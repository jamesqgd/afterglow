// In-browser Dolby Digital (AC-3 / E-AC-3) to AAC conversion with Mediabunny.
// Runs entirely on this device: the converted copy is written to the
// origin-private file system and is never uploaded. Video is copied as is.


const DOLBY = ["ac3", "eac3"],
  SAFE = ["aac", "opus", "mp3", "vorbis", "flac"],
  DIR = "converted",
  KEEP = 2;
let lib = null,
  job = null;

function load() {
  lib ??= (async () => {
    const mb = await import("./mediabunny.js");
    (await import("./mbac3.js")).registerAc3Decoder();
    const settings = { numberOfChannels: 2, sampleRate: 48000, bitrate: 192000 };
    if (!(await mb.canEncodeAudio("aac", settings)))
      (await import("./mbaac.js")).registerAacEncoder();
    return mb;
  })().catch((e) => {
    lib = null;
    throw e;
  });
  return lib;
}
const mkvCodec = (c) =>
  /^A_EAC3/.test(c)
    ? "eac3"
    : /^A_AC3/.test(c)
      ? "ac3"
      : /^A_AAC/.test(c)
        ? "aac"
        : /^A_OPUS/.test(c)
          ? "opus"
          : /^A_VORBIS/.test(c)
            ? "vorbis"
            : /^A_FLAC/.test(c)
              ? "flac"
              : /^A_MPEG\/L3/.test(c)
                ? "mp3"
                : c;
const LABEL = { ac3: "Dolby Digital (AC-3)", eac3: "Dolby Digital Plus (E-AC-3)" };

// Labels of the Dolby codecs when the movie has Dolby audio and no audio track
// that browsers generally decode; otherwise null.
export async function dolbyOnly(m, file) {
  if (!window.WritableStream || !navigator.storage?.getDirectory) return null;
  let codecs;
  if (m.mkv) codecs = m.mkv.tracks.filter((t) => t.type === "audio").map((t) => mkvCodec(t.codec));
  else if (m.type === "video/mp4") {
    try {
      const mb = await import("./mediabunny.js");
      const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
      codecs = (await input.getAudioTracks()).map((t) => t.codec);
      input.dispose?.();
    } catch {
      return null;
    }
  } else return null;
  if (!codecs.some((c) => DOLBY.includes(c)) || codecs.some((c) => SAFE.includes(c)))
    return null;
  return [...new Set(codecs.filter((c) => DOLBY.includes(c)).map((c) => LABEL[c]))];
}

export async function storedCopies() {
  const root = await navigator.storage.getDirectory();
  let dir;
  try {
    dir = await root.getDirectoryHandle(DIR);
  } catch (e) {
    if (e.name === "NotFoundError") return [];
    throw e;
  }
  const copies = [];
  for await (const [name, handle] of dir.entries()) {
    const match = /^([a-f0-9]{64})\.(mkv|part)$/.exec(name);
    if (handle.kind !== "file" || !match) continue;
    const { size, lastModified } = await handle.getFile();
    copies.push({ key: match[1], part: match[2] === "part", size, lastModified });
  }
  return copies.sort((a, b) => b.lastModified - a.lastModified);
}
// Other tabs can play the same copy. Hold a shared lock while selected.
const lockName = name => "afterglow/converted/" + name;
let releaseCopy;
export function protectCopy(name) {
  releaseCopy?.();
  releaseCopy = null;
  if (!name || !navigator.locks) return;
  const selected = new Promise(resolve => { releaseCopy = resolve; });
  navigator.locks.request(lockName(name), {mode:"shared"}, () => selected).catch(() => {});
}
async function exclusive(name, remove) {
  if (!navigator.locks) return remove();
  return navigator.locks.request(lockName(name), {ifAvailable:true}, lock => {
    if (!lock) throw Error("Copy in use");
    return remove();
  });
}
// Only remove the specific OPFS entry shown at confirmation time.
export async function deleteCopy(copy, inUse) {
  if (!/^[a-f0-9]{64}$/.test(copy.key)) throw Error("Invalid copy");
  const name = copy.key + (copy.part ? ".part" : ".mkv");
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(DIR);
  return exclusive(name, async () => {
    const file = await (await dir.getFileHandle(name)).getFile();
    if (inUse(name) || file.size !== copy.size || file.lastModified !== copy.lastModified)
      throw Error("Copy in use or changed");
    await dir.removeEntry(name);
    return name;
  });
}
async function folder() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR, { create: true });
}
// Remove unfinished and old copies, keeping the ones in use.
async function prune(dir, inUse) {
  const done = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== "file" || !/^[a-f0-9]{64}\.(mkv|part)$/.test(name)) continue;
    const key = name.replace(/\.(mkv|part)$/, "");
    if (inUse.has(key)) continue;
    if (name.endsWith(".part")) await exclusive(name, () => dir.removeEntry(name)).catch(() => {});
    else done.push({ name, time: (await handle.getFile()).lastModified });
  }
  done.sort((a, b) => b.time - a.time);
  for (const { name } of done.slice(KEEP - 1))
    await exclusive(name, () => dir.removeEntry(name)).catch(() => {});
}
export async function cached(key) {
  try {
    const dir = await folder();
    return await (await dir.getFileHandle(key + ".mkv")).getFile();
  } catch {
    return null;
  }
}
export function cancel() {
  return job?.cancel();
}
// key: a stable id for this source (its history hint). Reuses a finished copy.
export async function convert(file, key, inUse, onProgress) {
  const dir = await folder(),
    name = key + ".mkv";
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch {}
  const mb = await load();
  await prune(dir, inUse);
  const { quota = Infinity, usage = 0 } = (await navigator.storage.estimate?.()) || {};
  const need = file.size * 1.05 + 64 * 1048576;
  if (quota - usage < need)
    throw Error(
      "Not enough free browser storage to convert this movie. About " +
        (need / 1073741824).toFixed(1) +
        " GB is needed.",
    );
  const part = await dir.getFileHandle(key + ".part", { create: true });
  const writable = await part.createWritable();
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  const output = new mb.Output({
    format: new mb.MkvOutputFormat(),
    target: new mb.StreamTarget(writable, { chunked: true }),
  });
  try {
    const conversion = await mb.Conversion.init({
      input,
      output,
      video: {},
      audio: (track) =>
        DOLBY.includes(track.codec)
          ? { codec: "aac", numberOfChannels: 2, sampleRate: 48000, bitrate: 192000 }
          : {},
      showWarnings: false,
    });
    if (!conversion.isValid)
      throw Error(
        "This movie can't be converted here: " +
          conversion.discardedTracks
            .map((d) => d.track.type + " " + (d.track.codec || "unknown") + " (" + d.reason + ")")
            .join(", "),
      );
    if (!conversion.utilizedTracks.some((t) => t.type === "audio"))
      throw Error("No convertible audio track was found.");
    conversion.onProgress = onProgress;
    job = conversion;
    await conversion.execute();
  } catch (e) {
    await writable.abort?.().catch(() => {});
    await dir.removeEntry(key + ".part").catch(() => {});
    throw e.name === "ConversionCanceledError" ? Error("Conversion cancelled.") : e;
  } finally {
    job = null;
    input.dispose?.();
  }
  if (part.move) {
    await part.move(name);
    return (await dir.getFileHandle(name)).getFile();
  }
  return part.getFile();
}
