// Minimal Matroska reader: track metadata, same-length audio track selection
// and text subtitle extraction. Runs locally on decrypted bytes only.
const ID = {
  EBML: 0x1a45dfa3,
  DocType: 0x4282,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  Language: 0x22b59c,
  LanguageBCP47: 0x22b59d,
  Name: 0x536e,
  FlagDefault: 0x88,
  FlagForced: 0x55aa,
  ContentEncodings: 0x6d80,
  ContentEncoding: 0x6240,
  ContentCompression: 0x5034,
  ContentCompAlgo: 0x4254,
  ContentCompSettings: 0x4255,
  ContentEncryption: 0x5035,
  Cluster: 0x1f43b675,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  Timestamp: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  BlockDuration: 0x9b,
};
// Track types Chromium/FFmpeg ignore. Patched in place to hide audio tracks.
const HIDDEN = 0x20;
export const isMatroska = (type) => type === "video/x-matroska";

function vint(b, p, keepMarker) {
  const first = b[p];
  if (first === undefined) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || p + len > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> len),
    unknown = value === 0xff >> len;
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[p + i];
    if (b[p + i] !== 0xff) unknown = false;
  }
  return { value: !keepMarker && unknown ? -1 : value, len };
}
function header(b, p) {
  const id = vint(b, p, true);
  if (!id) return null;
  const size = vint(b, p + id.len, false);
  if (!size) return null;
  return { id: id.value, size: size.value, data: p + id.len + size.len };
}
function* children(b, start, end) {
  let p = start;
  while (p < end) {
    const h = header(b, p);
    if (!h || h.size < 0 || h.data + h.size > end) return;
    yield h;
    p = h.data + h.size;
  }
}
const uint = (b, h) => {
  let n = 0;
  for (let i = 0; i < h.size; i++) n = n * 256 + b[h.data + i];
  return n;
};
const text = (b, h) =>
  new TextDecoder()
    .decode(b.subarray(h.data, h.data + h.size))
    .replace(/\0+$/, "");

const CODECS = [
  [/^V_MPEG4\/ISO\/AVC/, "H.264", (p) => avc(p)],
  [
    /^V_MPEGH\/ISO\/HEVC/,
    "HEVC (H.265)",
    () => [
      'video/mp4; codecs="hvc1.1.6.L120.90"',
      'video/mp4; codecs="hev1.1.6.L120.90"',
    ],
  ],
  [/^V_VP8/, "VP8", () => ['video/webm; codecs="vp8"']],
  [/^V_VP9/, "VP9", () => ['video/webm; codecs="vp9"']],
  [/^V_AV1/, "AV1", () => ['video/mp4; codecs="av01.0.08M.08"']],
  [
    /^V_MPEG4\/ISO\//,
    "MPEG-4 Part 2 (Xvid/DivX)",
    () => ['video/mp4; codecs="mp4v.20.9"'],
  ],
  [/^V_MPEG[12]/, "MPEG-2", () => ['video/mpeg; codecs="mp2v"']],
  [/^V_THEORA/, "Theora", () => ['video/ogg; codecs="theora"']],
  [/^A_AAC/, "AAC", () => ['audio/mp4; codecs="mp4a.40.2"']],
  [/^A_OPUS/, "Opus", () => ['audio/webm; codecs="opus"']],
  [/^A_VORBIS/, "Vorbis", () => ['audio/webm; codecs="vorbis"']],
  [/^A_FLAC/, "FLAC", () => ["audio/flac", 'audio/mp4; codecs="flac"']],
  [/^A_MPEG\/L3/, "MP3", () => ["audio/mpeg"]],
  [/^A_MPEG\/L2/, "MP2", () => ['audio/mpeg; codecs="mp2"']],
  [
    /^A_EAC3/,
    "Dolby Digital Plus (E-AC-3)",
    () => ['audio/mp4; codecs="ec-3"'],
  ],
  [/^A_AC3/, "Dolby Digital (AC-3)", () => ['audio/mp4; codecs="ac-3"']],
  [/^A_DTS/, "DTS", () => ['audio/mp4; codecs="dtsc"']],
  [/^A_TRUEHD/, "Dolby TrueHD", () => ['audio/mp4; codecs="mlpa"']],
  [/^A_PCM/, "PCM", () => ['audio/wav; codecs="1"']],
  [/^A_ALAC/, "ALAC", () => ['audio/mp4; codecs="alac"']],
  [/^S_TEXT\/UTF8/, "SRT"],
  [/^S_TEXT\/(ASS|SSA)/, "ASS/SSA"],
  [/^(S_TEXT\/WEBVTT|D_WEBVTT)/, "WebVTT"],
  [/^S_HDMV\/PGS/, "PGS (image)"],
  [/^S_VOBSUB/, "VobSub (image)"],
  [/^S_DVBSUB/, "DVB (image)"],
];
function avc(p) {
  const hex = (n) => n.toString(16).padStart(2, "0");
  const fallback = 'video/mp4; codecs="avc1.640028"';
  return p?.length > 3 && p[0] === 1
    ? ['video/mp4; codecs="avc1.' + hex(p[1]) + hex(p[2]) + hex(p[3]) + '"']
    : [fallback];
}
export const textCodec = (codec) =>
  /^(S_TEXT\/(UTF8|ASS|SSA|WEBVTT)|D_WEBVTT)/.test(codec);
export function describe(codec) {
  return CODECS.find(([re]) => re.test(codec))?.[1] || codec;
}
// Per-device decode check. Each viewer runs this for itself.
export function supported(track) {
  if (track.type === "subtitle") return textCodec(track.codec);
  const entry = CODECS.find(([re]) => re.test(track.codec));
  if (!entry?.[2]) return false;
  const probe = document.createElement("video");
  return entry[2](track.private).some((t) => probe.canPlayType(t) !== "");
}

function parseTracks(b, start, end, base) {
  const tracks = [];
  for (const e of children(b, start, end)) {
    if (e.id !== ID.TrackEntry) continue;
    const t = { lang: "und", name: "", default: true, forced: false };
    for (const f of children(b, e.data, e.data + e.size)) {
      if (f.id === ID.TrackNumber) t.number = uint(b, f);
      else if (f.id === ID.TrackType) {
        const n = uint(b, f);
        t.type =
          n === 1
            ? "video"
            : n === 2
              ? "audio"
              : n === 17
                ? "subtitle"
                : "other";
        if (f.size === 1) t.patch = base + f.data;
      } else if (f.id === ID.CodecID) t.codec = text(b, f);
      else if (f.id === ID.CodecPrivate && f.size <= 4096)
        t.private = b.slice(f.data, f.data + f.size);
      else if (f.id === ID.Language && t.lang === "und") t.lang = text(b, f);
      else if (f.id === ID.LanguageBCP47) t.lang = text(b, f);
      else if (f.id === ID.Name) t.name = text(b, f);
      else if (f.id === ID.FlagDefault) t.default = !!uint(b, f);
      else if (f.id === ID.FlagForced) t.forced = !!uint(b, f);
      else if (f.id === ID.ContentEncodings)
        for (const enc of children(b, f.data, f.data + f.size))
          for (const c of children(b, enc.data, enc.data + enc.size)) {
            if (c.id === ID.ContentEncryption) t.encrypted = true;
            if (c.id !== ID.ContentCompression) continue;
            t.compression = { algo: 0 };
            for (const s of children(b, c.data, c.data + c.size))
              if (s.id === ID.ContentCompAlgo) t.compression.algo = uint(b, s);
              else if (s.id === ID.ContentCompSettings)
                t.compression.settings = b.slice(s.data, s.data + s.size);
          }
    }
    if (Number.isSafeInteger(t.number) && t.type && t.codec) tracks.push(t);
  }
  return tracks;
}

// read(start, end) resolves to the plaintext Uint8Array for that range.
export async function probe(read, size) {
  const head = await read(0, Math.min(size, 262144));
  const ebml = header(head, 0);
  if (!ebml || ebml.id !== ID.EBML) throw Error("Not a Matroska file.");
  let doc = "";
  for (const e of children(head, ebml.data, ebml.data + ebml.size))
    if (e.id === ID.DocType) doc = text(head, e);
  if (!["matroska", "webm"].includes(doc)) throw Error("Not a Matroska file.");
  const seg = header(head, ebml.data + ebml.size);
  if (!seg || seg.id !== ID.Segment) throw Error("Damaged Matroska header.");
  const out = { scale: 1e6, segment: seg.data, tracks: null, cluster: null };
  let tracksAt = null;
  for (let p = seg.data; p < head.length;) {
    const h = header(head, p);
    if (!h) break;
    if (h.id === ID.Cluster) {
      out.cluster = p;
      break;
    }
    if (h.id === ID.Cues) out.cuesAt = p;
    const end = h.data + h.size;
    if (h.size < 0) break;
    if (end <= head.length) {
      if (h.id === ID.Info)
        for (const f of children(head, h.data, end))
          if (f.id === ID.TimestampScale) out.scale = uint(head, f);
      if (h.id === ID.Tracks) out.tracks = parseTracks(head, h.data, end, 0);
      if (h.id === ID.SeekHead)
        for (const s of children(head, h.data, end)) {
          let sid, pos;
          for (const f of children(head, s.data, s.data + s.size))
            if (f.id === ID.SeekID) sid = uint(head, f);
            else if (f.id === ID.SeekPosition) pos = uint(head, f);
          if (sid === ID.Tracks) tracksAt = seg.data + pos;
          if (sid === ID.Cues) out.cuesAt = seg.data + pos;
          if (sid === ID.Cluster && out.cluster === null)
            out.cluster = seg.data + pos;
        }
    } else if (h.id === ID.Tracks) {
      tracksAt = p;
      break;
    }
    p = end;
  }
  if (!out.tracks && tracksAt !== null && tracksAt < size) {
    const top = await read(tracksAt, Math.min(size, tracksAt + 16));
    const h = header(top, 0);
    if (h?.id === ID.Tracks && h.size > 0 && h.size < 1048576) {
      const body = await read(tracksAt, tracksAt + (h.data + h.size));
      out.tracks = parseTracks(body, h.data, h.data + h.size, tracksAt);
    }
  }
  if (!out.tracks?.length) throw Error("No tracks found in this MKV.");
  return out;
}

// Only the host reads the seek table. Never send the whole index in a room message.
export async function seekTable(read, size, info) {
  const pos = info.cuesAt,
    video = info.tracks.find((t) => t.type === "video");
  if (!video || !Number.isSafeInteger(pos) || pos < info.segment || pos >= size)
    return [];
  const cues = header(await read(pos, Math.min(pos + 16, size)), 0);
  if (
    cues?.id !== ID.Cues ||
    cues.size <= 0 ||
    cues.size > 8388608 ||
    pos + cues.data + cues.size > size
  )
    return [];
  const data = await read(pos + cues.data, pos + cues.data + cues.size),
    points = [];
  for (const point of children(data, 0, data.length)) {
    if (point.id !== ID.CuePoint) continue;
    let time, offset;
    for (const f of children(data, point.data, point.data + point.size)) {
      if (f.id === ID.CueTime && f.size <= 8)
        time = (uint(data, f) * info.scale) / 1e9;
      if (f.id !== ID.CueTrackPositions) continue;
      let track, cluster;
      for (const field of children(data, f.data, f.data + f.size)) {
        if (field.size > 8) continue;
        if (field.id === ID.CueTrack) track = uint(data, field);
        if (field.id === ID.CueClusterPosition)
          cluster = info.segment + uint(data, field);
      }
      if (track === video.number) offset = cluster;
    }
    if (
      !Number.isFinite(time) ||
      !Number.isSafeInteger(offset) ||
      offset >= size
    )
      continue;
    const last = points.at(-1);
    if (last && (time < last.time || offset < last.offset)) return [];
    if (last?.offset !== offset) points.push({ time, offset });
    if (points.length > 150000) return [];
  }
  return points;
}
export function windowBytes(points, size, time, seconds) {
  if (!points?.length) return null;
  let start = points[0].offset,
    end = size;
  for (const point of points) {
    if (point.time <= time) start = point.offset;
    if (point.time > time + seconds) {
      end = point.offset;
      break;
    }
  }
  return { start, end };
}

// Plain metadata for the room message. Guests validate it again.
export function summary(info) {
  return {
    scale: info.scale,
    cluster: info.cluster,
    tracks: info.tracks.map((t) => ({
      number: t.number,
      type: t.type,
      codec: t.codec.slice(0, 40),
      lang: String(t.lang).slice(0, 20),
      name: String(t.name).slice(0, 80),
      default: t.default,
      forced: t.forced,
      ...(t.patch !== undefined && { patch: t.patch }),
      ...(t.private && t.type === "video" && t.private.length <= 64
        ? { private: Array.from(t.private) }
        : {}),
    })),
  };
}
export function validSummary(s, size) {
  const ok = (n) => Number.isSafeInteger(n) && n >= 0 && n < size;
  if (!s || !Array.isArray(s.tracks) || s.tracks.length > 64) return null;
  const tracks = s.tracks.filter(
    (t) =>
      t &&
      Number.isSafeInteger(t.number) &&
      ["video", "audio", "subtitle", "other"].includes(t.type) &&
      typeof t.codec === "string" &&
      t.codec.length <= 40 &&
      (t.patch === undefined || ok(t.patch)),
  );
  return {
    scale: Number.isSafeInteger(s.scale) && s.scale > 0 ? s.scale : 1e6,
    cluster: ok(s.cluster) ? s.cluster : null,
    tracks: tracks.map((t) => ({
      number: t.number,
      type: t.type,
      codec: t.codec,
      lang: String(t.lang ?? "und").slice(0, 20),
      name: String(t.name ?? "").slice(0, 80),
      default: t.default !== false,
      forced: t.forced === true,
      patch: t.patch,
      private: Array.isArray(t.private)
        ? Uint8Array.from(t.private.slice(0, 64))
        : undefined,
    })),
  };
}

export function label(t, i) {
  const lang = t.lang && t.lang !== "und" ? t.lang.toUpperCase() : "";
  return (
    ([t.name, lang].filter(Boolean).join(" · ") ||
      (t.type === "audio" ? "Audio " : "Subtitles ") + (i + 1)) +
    " (" +
    describe(t.codec) +
    ")"
  );
}
// Default audio: the flagged default if this device decodes it, otherwise
// the first decodable track, so AC-3 + AAC files still have sound.
export function defaultAudio(tracks) {
  const audio = tracks.filter((t) => t.type === "audio");
  const ok = audio.filter(supported);
  return (ok.find((t) => t.default) || ok[0] || audio[0])?.number ?? null;
}
// Byte patches that leave only the chosen audio track visible to the demuxer.
export function patches(info, audio) {
  return info.tracks
    .filter(
      (t) => t.type === "audio" && t.number !== audio && t.patch !== undefined,
    )
    .map((t) => t.patch);
}
export function applyPatches(bytes, offset, list) {
  for (const p of list)
    if (p >= offset && p < offset + bytes.length) bytes[p - offset] = HIDDEN;
  return bytes;
}
export function problems(info) {
  const video = info.tracks.filter((t) => t.type === "video"),
    audio = info.tracks.filter((t) => t.type === "audio"),
    issues = [];
  if (video.length && !video.some(supported))
    issues.push(describe(video[0].codec) + " video");
  if (audio.length && !audio.some(supported))
    issues.push(
      [...new Set(audio.map((t) => describe(t.codec)))].join(" / ") + " audio",
    );
  if (!issues.length) return "";
  return (
    "This device can't decode the " +
    issues.join(" or the ") +
    " in this MKV" +
    (video.length && !video.some(supported)
      ? audio.some(supported)
        ? ", so only sound will play."
        : "."
      : ", so it will play without sound.") +
    " Convert it to H.264 with AAC audio for full compatibility."
  );
}

async function inflate(data, comp) {
  if (!comp) return data;
  if (comp.algo === 3)
    return new Uint8Array([...(comp.settings || []), ...data]);
  if (comp.algo === 0) {
    const stream = new Blob([data])
      .stream()
      .pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw Error("Unsupported subtitle compression.");
}
function cueText(raw, codec) {
  let t = raw;
  if (/ASS|SSA/.test(codec)) {
    const parts = t.split(",");
    t = parts.length > 8 ? parts.slice(8).join(",") : t;
    t = t
      .replace(/\{[^}]*\}/g, "")
      .replace(/\\[Nn]/g, "\n")
      .replace(/\\h/g, " ");
  }
  t = t
    .replace(/\r/g, "")
    .replace(/<(?!\/?[ibu]>)[^>]*>/gi, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/&lt;(\/?[ibu])&gt;/gi, "<$1>")
    .trim();
  return t.slice(0, 1000);
}
// Scan clusters for text subtitle blocks. Video and audio payloads are skipped
// by element size. Returns Map<trackNumber, [{s, e, t}]>.
export async function extractSubtitles(read, size, info, tracks, cancelled) {
  const wanted = new Map(tracks.map((t) => [t.number, t])),
    out = new Map(tracks.map((t) => [t.number, []])),
    sec = (n) => (n * info.scale) / 1e9,
    win = 4194304;
  let buf = new Uint8Array(0),
    bufStart = 0,
    cluster = 0,
    p = info.cluster ?? info.segment;
  async function ensure(at, len) {
    if (at >= bufStart && at + len <= bufStart + buf.length) return true;
    if (cancelled()) throw Error("cancelled");
    buf = await read(at, Math.min(size, at + Math.max(len, win)));
    bufStart = at;
    return buf.length >= Math.min(len, size - at);
  }
  async function block(at, end, duration) {
    const b = buf,
      o = at - bufStart,
      track = vint(b, o, false);
    if (!track || !wanted.has(track.value)) return;
    const rel = new DataView(
      b.buffer,
      b.byteOffset + o + track.len,
      2,
    ).getInt16(0);
    const t = wanted.get(track.value);
    const data = await inflate(
      b.slice(o + track.len + 3, end - bufStart),
      t.compression,
    );
    const s = sec(cluster + rel);
    const body = cueText(new TextDecoder().decode(data), t.codec);
    if (body)
      out.get(track.value).push({
        s,
        e: duration !== null ? s + sec(duration) : s + 4,
        t: body,
      });
  }
  while (p !== null && p < size) {
    if (!(await ensure(p, 12))) break;
    const h = header(buf, p - bufStart);
    if (!h) break;
    const data = bufStart + h.data;
    if (h.id === ID.Cluster || h.id === ID.Segment) {
      p = data;
      continue;
    }
    if (h.size < 0) break;
    const end = data + h.size;
    if (h.id === ID.Timestamp) {
      await ensure(p, end - p);
      cluster = uint(buf, header(buf, p - bufStart));
    } else if (h.id === ID.SimpleBlock) {
      await ensure(data, Math.min(h.size, 8));
      const track = vint(buf, data - bufStart, false);
      if (track && wanted.has(track.value)) {
        await ensure(p, end - p);
        await block(data, end, null);
      }
    } else if (h.id === ID.BlockGroup && h.size < 4194304) {
      await ensure(data, Math.min(h.size, 16));
      const first = header(buf, data - bufStart);
      const track = first && vint(buf, first.data, false);
      if (first?.id === ID.Block && track && wanted.has(track.value)) {
        await ensure(p, end - p);
        const g = header(buf, p - bufStart);
        let blockAt = null,
          blockEnd = null,
          duration = null;
        for (const f of children(buf, g.data, g.data + g.size)) {
          if (f.id === ID.Block) {
            blockAt = bufStart + f.data;
            blockEnd = blockAt + f.size;
          } else if (f.id === ID.BlockDuration) duration = uint(buf, f);
        }
        if (blockAt !== null) await block(blockAt, blockEnd, duration);
      }
    }
    p = end;
  }
  for (const cues of out.values()) {
    cues.sort((a, b) => a.s - b.s);
    for (let i = 0; i < cues.length; i++)
      if (cues[i].e <= cues[i].s) cues[i].e = cues[i + 1]?.s ?? cues[i].s + 4;
  }
  return out;
}
