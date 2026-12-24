// In-browser Dolby Digital (AC-3 / E-AC-3) to AAC conversion with Mediabunny.
// Runs entirely on this device: the converted copy is written to the
// origin-private file system and is never uploaded. Video is copied as is.

const DOLBY = ["ac3", "eac3"],
  SAFE = ["aac", "opus", "mp3", "vorbis", "flac"],
  DIR = "converted",
  KEEP = 2;
let lib = null,
  job = null,
  encoderBackend = "unknown";

function load() {
  lib ??= (async () => {
    const mb = await import("./mediabunny.js");
    (await import("./mbac3.js")).registerAc3Decoder();
    const settings = {
      numberOfChannels: 2,
      sampleRate: 48000,
      bitrate: 192000,
    };
    encoderBackend = "native WebCodecs AAC";
    if (!(await mb.canEncodeAudio("aac", settings))) {
      (await import("./mbaac.js")).registerAacEncoder();
      encoderBackend = "WebAssembly AAC";
    }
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
const LABEL = {
  ac3: "Dolby Digital (AC-3)",
  eac3: "Dolby Digital Plus (E-AC-3)",
};

// Firefox and Safari cannot play the Matroska container, whatever is inside it.
// Test the capability, not the browser name. Those browsers get an MP4 copy
// (video copied without re-encoding where possible); Chromium keeps MKV.
// Asking about "video/x-matroska" alone is not enough: Firefox can answer "maybe"
// because it plays Matroska holding WebM codecs, and then fail on H.264 inside it.
// So ask about the codecs the file really has. The player's error handler in
// app.js is the final safety net if a browser still gets this wrong.
const can = (type) => document.createElement("video").canPlayType(type) !== "";
export function containerPlayable(m) {
  if (!can("video/x-matroska")) return false;
  const video = m?.mkv?.tracks?.find((t) => t.type === "video");
  // Unknown video codec (header unreadable) is treated as H.264, the common case.
  if (!video || /AVC/.test(video.codec)) return can('video/x-matroska; codecs="avc1.640028"');
  // Other codecs: whether the browser can decode them is a separate question that
  // mkv.problems() answers; a "no" there is not a container problem.
  return true;
}
export const needsRemux = (m) => m.type === "video/x-matroska" && !containerPlayable(m);
export const outputExt = () => (containerPlayable() ? "mkv" : "mp4");

// Labels of the Dolby codecs when the movie has Dolby audio and no audio track
// that browsers generally decode; otherwise null.
export async function dolbyOnly(m, file) {
  if (!window.WritableStream || !navigator.storage?.getDirectory) return null;
  let codecs;
  if (m.mkv)
    codecs = m.mkv.tracks
      .filter((t) => t.type === "audio")
      .map((t) => mkvCodec(t.codec));
  else if (m.type === "video/mp4") {
    try {
      const mb = await import("./mediabunny.js");
      const input = new mb.Input({
        source: new mb.BlobSource(file),
        formats: mb.ALL_FORMATS,
      });
      codecs = (await input.getAudioTracks()).map((t) => t.codec);
      input.dispose?.();
    } catch {
      return null;
    }
  } else return null;
  if (
    !codecs.some((c) => DOLBY.includes(c)) ||
    codecs.some((c) => SAFE.includes(c))
  )
    return null;
  return [
    ...new Set(codecs.filter((c) => DOLBY.includes(c)).map((c) => LABEL[c])),
  ];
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
    const match = /^([a-f0-9]{64})\.(mkv|mp4|part)$/.exec(name);
    if (handle.kind !== "file" || !match) continue;
    const { size, lastModified } = await handle.getFile();
    copies.push({
      key: match[1],
      ext: match[2],
      part: match[2] === "part",
      size,
      lastModified,
    });
  }
  return copies.sort((a, b) => b.lastModified - a.lastModified);
}
// Other tabs can play the same copy. Hold a shared lock while selected.
const lockName = (name) => "afterglow/converted/" + name;
let releaseCopy;
export function protectCopy(name) {
  releaseCopy?.();
  releaseCopy = null;
  if (!name || !navigator.locks) return;
  const selected = new Promise((resolve) => {
    releaseCopy = resolve;
  });
  navigator.locks
    .request(lockName(name), { mode: "shared" }, () => selected)
    .catch(() => {});
}
async function exclusive(name, remove) {
  if (!navigator.locks) return remove();
  return navigator.locks.request(
    lockName(name),
    { ifAvailable: true },
    (lock) => {
      if (!lock) throw Error("Copy in use");
      return remove();
    },
  );
}
// Only remove the specific OPFS entry shown at confirmation time.
export async function deleteCopy(copy, inUse) {
  if (!/^[a-f0-9]{64}$/.test(copy.key)) throw Error("Invalid copy");
  const name = copy.key + (copy.part ? ".part" : "." + (copy.ext === "mp4" ? "mp4" : "mkv"));
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(DIR);
  return exclusive(name, async () => {
    const file = await (await dir.getFileHandle(name)).getFile();
    if (
      inUse(name) ||
      file.size !== copy.size ||
      file.lastModified !== copy.lastModified
    )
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
    if (handle.kind !== "file" || !/^[a-f0-9]{64}\.(mkv|mp4|part)$/.test(name))
      continue;
    const key = name.replace(/\.(mkv|mp4|part)$/, "");
    if (inUse.has(key)) continue;
    if (name.endsWith(".part"))
      await exclusive(name, () => dir.removeEntry(name)).catch(() => {});
    else done.push({ name, time: (await handle.getFile()).lastModified });
  }
  done.sort((a, b) => b.time - a.time);
  for (const { name } of done.slice(KEEP - 1))
    await exclusive(name, () => dir.removeEntry(name)).catch(() => {});
}
export async function cached(key, ext = outputExt()) {
  try {
    const dir = await folder();
    return await (await dir.getFileHandle(key + "." + ext)).getFile();
  } catch {
    return null;
  }
}
export function cancel() {
  return job?.cancel();
}
// Broadcast Dolby tracks can change layout mid-stream. Mediabunny 1.66
// checks the input format before its resampler or process hook runs.
// Adapt only this conversion's decoded audio sources, before add().
function stableAudio(mb, source, trace) {
  const add = source.add.bind(source);
  let fraction = 0,
    last = "";
  source.add = async (sample) => {
    const {
      numberOfChannels: channels,
      sampleRate,
      numberOfFrames: frames,
      timestamp,
    } = sample;
    // Record decoded format changes only (no audio data) for diagnostics.
    const format = channels + " ch at " + sampleRate + " Hz";
    if (format !== last && trace.changes.length < 40)
      trace.changes.push(timestamp.toFixed(2) + " s: " + format);
    last = format;
    trace.samples++;
    if (channels === 2 && sampleRate === 48000) return add(sample);
    if (!frames) return;
    const pcm = new Float32Array(frames * channels);
    sample.copyTo(pcm, { planeIndex: 0, format: "f32" });
    // FFmpeg channel order. Preserve centre dialogue on both sides, omit
    // the low-frequency effects channel and fold in rear/side channels.
    const mix = new Float32Array(frames * 2);
    for (let i = 0; i < frames; i++) {
      const offset = i * channels;
      let left = pcm[offset],
        right = channels === 1 ? left : pcm[offset + 1];
      if (channels === 4) {
        left += Math.SQRT1_2 * pcm[offset + 2];
        right += Math.SQRT1_2 * pcm[offset + 3];
      } else if (channels >= 3) {
        const center = Math.SQRT1_2 * pcm[offset + 2];
        left += center;
        right += center;
        if (channels >= 5) {
          const rear = offset + (channels === 5 ? 3 : 4);
          left += Math.SQRT1_2 * pcm[rear];
          right += Math.SQRT1_2 * pcm[rear + 1];
        }
        if (channels === 7) {
          left += pcm[offset + 6] / 2;
          right += pcm[offset + 6] / 2;
        } else if (channels >= 8) {
          left += pcm[offset + 6] / 2;
          right += pcm[offset + 7] / 2;
        }
      }
      mix[2 * i] = Math.max(-1, Math.min(1, left));
      mix[2 * i + 1] = Math.max(-1, Math.min(1, right));
    }
    // Carry fractional output frames across packets to avoid cumulative drift.
    const exact = (frames * 48000) / sampleRate + fraction;
    const count = Math.round(exact);
    fraction = exact - count;
    if (!count) return;
    const data = count === frames ? mix : new Float32Array(count * 2);
    if (data !== mix) {
      for (let i = 0; i < count; i++) {
        const pos = (i * frames) / count,
          base = Math.floor(pos),
          next = Math.min(base + 1, frames - 1);
        for (let c = 0; c < 2; c++) {
          const a = mix[2 * base + c];
          data[2 * i + c] = a + (mix[2 * next + c] - a) * (pos - base);
        }
      }
    }
    const normalized = new mb.AudioSample({
      data,
      format: "f32",
      numberOfChannels: 2,
      sampleRate: 48000,
      timestamp,
    });
    try {
      await add(normalized);
    } finally {
      normalized.close();
    }
  };
}
// Plain-text report for a failed conversion. Contains no file name, key,
// room data or media: only build, client, formats and the error itself.
function report(error, d) {
  const here = new URL(import.meta.url);
  const client = window.Android
    ? "Android app"
    : (navigator.userAgentData?.brands || [])
        .map((b) => b.brand + " " + b.version)
        .filter((b) => !/Not.A.Brand/i.test(b))
        .join(", ") || navigator.userAgent.replace(/\(.*?\)/g, "").trim();
  const strip = (s) => String(s || "").split(here.origin).join("");
  return [
    "Afterglow conversion report",
    "convert.js " + (here.searchParams.get("v") || "unversioned"),
    "Client: " + client + " · " + (navigator.userAgentData?.platform || navigator.platform),
    "Encoder: " + d.encoder,
    "Progress: " + Math.round(d.progress * 100) + "% at " + d.inputTime.toFixed(1) + " s",
    ...d.tracks.map(
      (t) =>
        "Audio " +
        t.track +
        ": " +
        t.route +
        (t.changes
          ? " · " + t.samples + " samples · " + (t.changes.join(" → ") || "no audio yet")
          : ""),
    ),
    "Error: " + (error.name || "Error") + ": " + error.message,
    ...strip(error.stack)
      .split("\n")
      .slice(1, 9)
      .map((l) => "  " + l.trim()),
  ].join("\n");
}
// key: a stable id for this source (its history hint). Reuses a finished copy.
// opts.ext: "mp4" or "mkv" to override this browser's default (a Chrome host
// converting for a guest whose browser cannot play Matroska).
export async function convert(file, key, inUse, onProgress, opts = {}) {
  return exclusive(key + ".part", () =>
    writeCopy(file, key, inUse, onProgress, opts.ext || outputExt()),
  );
}
async function writeCopy(file, key, inUse, onProgress, ext) {
  const dir = await folder(),
    name = key + "." + ext;
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch {}
  const mb = await load();
  const { quota = Infinity, usage = 0 } =
    (await navigator.storage.estimate?.()) || {};
  const need = file.size * 1.05 + 64 * 1048576;
  if (quota - usage < need)
    throw Error(
      "Not enough free browser storage to convert this movie. About " +
        (need / 1073741824).toFixed(1) +
        " GB is needed.",
    );
  const part = await dir.getFileHandle(key + ".part", { create: true });
  let writable, input, output;
  const diagnostics = {
    progress: 0,
    inputTime: 0,
    encoder: encoderBackend,
    tracks: [],
  };
  try {
    writable = await part.createWritable();
    input = new mb.Input({
      source: new mb.BlobSource(file),
      formats: mb.ALL_FORMATS,
    });
    output = new mb.Output({
      // A real fast-start MP4 (index at the front) without holding the movie in memory.
      format: ext === "mp4" ? new mb.Mp4OutputFormat({ fastStart: "reserve" }) : new mb.MkvOutputFormat(),
      target: new mb.StreamTarget(writable, { chunked: true }),
    });
    const conversion = await mb.Conversion.init({
      input,
      output,
      video: {},
      audio: (track) =>
        DOLBY.includes(track.codec)
          ? {
              codec: "aac",
              numberOfChannels: 2,
              sampleRate: 48000,
              bitrate: 192000,
            }
          : {},
      showWarnings: false,
    });
    if (!conversion.isValid)
      throw Error(
        "This movie can't be converted here: " +
          conversion.discardedTracks
            .map(
              (d) =>
                d.track.type +
                " " +
                (d.track.codec || "unknown") +
                " (" +
                d.reason +
                ")",
            )
            .join(", "),
      );
    if (!conversion.utilizedTracks.some((t) => t.type === "audio"))
      throw Error("No convertible audio track was found.");
    let audioIndex = 0;
    for (const { source } of output.tracks) {
      if (source instanceof mb.AudioSampleSource) {
        const trace = {
          track: ++audioIndex,
          route: "decode, normalize, AAC",
          changes: [],
          samples: 0,
        };
        diagnostics.tracks.push(trace);
        stableAudio(mb, source, trace);
      } else if (source instanceof mb.AudioSource)
        diagnostics.tracks.push({ track: ++audioIndex, route: "copied" });
    }
    conversion.onProgress = (p, t) => {
      diagnostics.progress = p;
      diagnostics.inputTime = t;
      onProgress(p, t);
    };
    job = conversion;
    await conversion.execute();
    if (part.move) await part.move(name);
    const copy = await part.getFile();
    // A failed attempt must not evict a previously playable conversion.
    await prune(dir, new Set([...inUse, key])).catch(() => {});
    return copy;
  } catch (e) {
    // Mediabunny holds the stream's writer after a failure: cancelling the
    // output releases it, so the partial file can actually be removed.
    await output?.cancel().catch(() => {});
    await writable?.abort?.().catch(() => {});
    await dir.removeEntry(key + ".part").catch(() => {});
    if (e.name === "ConversionCanceledError") throw Error("Conversion cancelled.");
    try {
      e.diagnostics = report(e, diagnostics);
    } catch {}
    throw e;
  } finally {
    job = null;
    input?.dispose?.();
  }
}
