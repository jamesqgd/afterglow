import { enter, reconnectWindow } from "./room.js";
import { storageMenu } from "./storage-menu.js";
import { landscape } from "./landscape.js";
import { parseTvLink, sendCodeToTv, normalizeTvCode, deriveTv } from "./tvpair.js";
import { identify, watchHistory } from "./history.js";
import { bufferingGuard } from "./buffering.js";
import { prebuffer, bufferedAhead } from "./prebuffer.js";
import { calls } from "./call.js";
import { social } from "./social.js";
import { attachments } from "./files.js";
import {
  add,
  random,
  stream,
  setVault,
  discard,
  selectedFile,
  setPatches,
} from "./storage.js";
import * as mkv from "./mkv.js";
import * as converter from "./convert.js";
import { checkpoint, forget, restore } from "./recovery.js";
const $ = (id) => document.getElementById(id),
  v = $("movie"),
  dlg = $("dialog");
const icons = () => lucide.createIcons();
$("androidDownload").hidden = !!window.Android;
function icon(id, name) {
  $(id).innerHTML = '<i data-lucide="' + name + '"></i>';
  icons();
}
let toastTimer;
function notify(text) {
  const el = document.querySelector("output");
  (dlg.open ? dlg : document.fullscreenElement || document.body).append(el);
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4000);
}
dlg.onclose = () => {
  $("fields").replaceChildren();
  $("fields").onsubmit = null;
};
function modal(title, html, submit) {
  $("heading").textContent = title;
  $("fields").innerHTML = html;
  $("fields").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.submitter;
    if (btn) btn.disabled = true;
    $("close").disabled = true;
    dlg.oncancel = (e) => e.preventDefault();
    try {
      await submit();
      dlg.close();
    } catch (err) {
      if (
        !$("connectionProgress")?.textContent &&
        !$("convertStatus")?.textContent
      )
        notify(err.message);
    } finally {
      if (btn) btn.disabled = false;
      $("close").disabled = false;
      dlg.oncancel = null;
    }
  };
  dlg.showModal();
  icons();
}
$("close").onclick = () => dlg.close();
let room,
  people = [],
  name = localStorage.nick || "You",
  allowed = true,
  tab = "chat",
  media,
  waiting = false,
  starting = false;
const library = ["Twilight Ridge", "Northern Lights", "Ember Valley"].map(
  (name, sample) => ({ sample, name }),
);
const call = calls(() => room, notify, icon);
let hostCode = "";
let returnWait = null;
let converting = null;
let credentials = null,
  recovering = null,
  missingMovie = null,
  recent = [];
let unplayableSent = null,
  asked = new Set();
let pendingState,
  audioChoice = null,
  subtitleChoice = null,
  loadingTimer,
  scrubbing = false;
const journal = watchHistory(
  v,
  () => media,
  () => room,
  duration,
  displayName,
  modal,
  notify,
  choose,
  library,
  (m, time) => {
    if (room && !room.create) return;
    if (m.url && !library.includes(m)) {
      const duplicate = library.findIndex((item) => item.match === m.match);
      if (duplicate !== -1) discard(library.splice(duplicate, 1)[0]);
      library.unshift(m);
    }
    select(m, { id: m.id || m.sample, time, playing: false });
    room?.send({ type: "media", ...snapshot() });
  },
);
const guard = bufferingGuard(
  v,
  () => room,
  () => people,
  () => media.id || media.sample,
  notify,
  sync,
  () => pre.start(),
);
const pre = prebuffer(
  v,
  () => room,
  () => media,
  () => people,
  sync,
  guard,
  notify,
);
function buffering() {
  clearTimeout(loadingTimer);
  loadingTimer = setTimeout(() => {
    if (!v.paused && (v.seeking || v.readyState < 3))
      $("loading").hidden = false;
  }, 400);
}
function loaded() {
  clearTimeout(loadingTimer);
  $("loading").hidden = true;
}
v.onwaiting = v.onseeking = buffering;
v.onplaying = loaded;
v.onerror = () => {
  loaded();
  // The browser said it could play this MKV and could not: ask for an MP4 anyway.
  // Only when the video codec is decodable here: an MP4 would not rescue an HEVC file.
  if (media?.id && media.type === "video/x-matroska" && !media.converted && !(media.mkv && mkv.problems(media.mkv))) {
    if (media.url) setTimeout(() => convertToMp4(media, null), 400);
    else reportUnplayable(media);
  }
  if (media?.id)
    notify(
      (media.mkv && mkv.problems(media.mkv)) ||
        (media.url
          ? mkv.isMatroska(media.type)
            ? "This device cannot play this MKV. Try H.264 video with AAC audio."
            : "This device cannot play the file. Try H.264 MP4."
          : "Playback interrupted. Ask the host to reopen the video."),
    );
};
const ready = stream(
  () => media,
  (m, i) => room.read(m, i),
  notify,
).catch(() => false);
// Setting currentTime while an earlier seek is still pending makes Chromium
// abandon it. If that seek was reading the MKV index, its demuxer then seeks
// by reading forward from the buffer edge for the rest of the session, which
// over a network leaves a guest stuck far behind the host. Hold the newest
// user target until the pending seek completes. Host corrections are not
// queued as fixed times: the latest host state is re-evaluated afterwards.
let queuedSeek = null,
  resync = null,
  seekGuard;
const position = () => queuedSeek ?? v.currentTime;
function seekTo(t) {
  clearTimeout(seekGuard);
  if (!v.seeking) {
    queuedSeek = null;
    v.currentTime = t;
    return;
  }
  queuedSeek = t;
  // A seek that never completes must not block every later one.
  seekGuard = setTimeout(applyQueuedSeek, 12000);
}
function applyQueuedSeek() {
  clearTimeout(seekGuard);
  if (queuedSeek === null) {
    const r = resync;
    resync = null;
    if (r) apply(r.s, r.force);
    return;
  }
  // A user's seek supersedes any pending host correction; it syncs itself.
  resync = null;
  const t = queuedSeek;
  queuedSeek = null;
  if (Math.abs(v.currentTime - t) > 0.08) v.currentTime = t;
  progress();
}
v.addEventListener("seeked", applyQueuedSeek);
v.addEventListener("emptied", () => {
  clearTimeout(seekGuard);
  queuedSeek = resync = null;
});
function state() {
  return {
    ...pre.state(),
    ...(room?.create && converting?.room === room
      ? { converting: converting.percent }
      : {}),
    playing: !v.paused,
    held: guard.held(),
    at: performance.now(),
    time: position(),
    id: media.id || media.sample,
  };
}
function control() {
  if (!allowed) {
    notify("Only viewers with playback access can do that.");
    return false;
  }
  return true;
}
function sync() {
  if (room && allowed) room.send({ type: "sync", ...state() });
}
let rateTimer;
async function apply(s, force = false) {
  if (!s || s.id !== state().id) return;
  if (room && !room.create) {
    const label = $("preparing");
    label.hidden =
      !Number.isInteger(s.converting) || s.converting < 0 || s.converting > 100;
    if (!label.hidden)
      label.textContent =
        "Host converting audio · " +
        s.converting +
        "% · New video hasn’t started streaming yet";
  }
  pre.watch(s);
  guard.watch(s);
  if (!v.readyState) {
    pendingState = s;
    return;
  }
  const elapsed =
    s.playing &&
    room &&
    !room.create &&
    room.clockReady() &&
    Number.isFinite(s.at)
      ? Math.max(0, Math.min(3, (room.hostTime() - s.at) / 1000))
      : 0;
  const target = Math.min(s.time + elapsed, v.duration || Infinity);
  // Avoid repeatedly abandoning an in-flight seek on a slow stream.
  const catchingUp =
    s.playing && !force && !v.paused && (v.seeking || v.readyState < 3);
  const drift = target - position();
  // Seeking even a fraction of a second can restart an MKV range request.
  // Correct small clock errors gradually, only within playable data.
  const smooth =
    !force &&
    s.playing &&
    !catchingUp &&
    Math.abs(drift) <= 0.85 &&
    bufferedAhead(v) > 1.5;
  const rate =
    smooth && Math.abs(drift) > 0.07
      ? 1 + Math.max(-0.06, Math.min(0.06, drift / 2.5))
      : 1;
  if (v.playbackRate !== rate) v.playbackRate = rate;
  clearTimeout(rateTimer);
  if (rate !== 1)
    rateTimer = setTimeout(() => {
      v.playbackRate = 1;
    }, 2500);
  if (
    (force && Math.abs(drift) > 0.08) ||
    (!smooth && !catchingUp && Math.abs(drift) > (s.playing ? 0.24 : 0.08))
  ) {
    if (v.seeking) {
      // Re-check this state once the pending seek lands, with fresh timing.
      resync = { s, force };
      clearTimeout(seekGuard);
      seekGuard = setTimeout(applyQueuedSeek, 12000);
    } else if (queuedSeek === null) v.currentTime = target;
  }
  // Retry on every host heartbeat so a guest never stays paused while the
  // room plays. If autoplay is blocked, keep sync by playing muted.
  if (s.playing && v.paused && !starting) {
    starting = true;
    try {
      await v.play();
      waiting = false;
    } catch (error) {
      if (error.name !== "AbortError" && !v.muted) {
        v.muted = true;
        try {
          await v.play();
          waiting = false;
          notify("Playing muted to stay in sync. Tap the speaker to unmute.");
          return;
        } catch {}
      }
      if (error.name === "AbortError") return;
      if (!waiting) notify("Press play to enable synced playback.");
      waiting = true;
    } finally {
      starting = false;
    }
  } else if (!s.playing) {
    waiting = false;
    v.pause();
  }
}
async function toggle() {
  if (!waiting && !control()) return;
  clearReturnWait();
  if (pre.waiting()) return notify("The host is pre-buffering the room.");
  guard.manual();
  if (v.paused) {
    // The host may need a pre-buffer round. Starting here as well would
    // immediately pause the guest again when the host acknowledges it.
    if (room && !room.create && !waiting) {
      room.send({ type: "sync", ...state(), playing: true });
      return;
    }
    if (pre.start()) return;
    try {
      await v.play();
    } catch {
      return notify("Cannot play this video. Try H.264 MP4.");
    }
  } else v.pause();
  waiting = false;
  sync();
}
for (const id of ["big", "play"]) $(id).onclick = toggle;
let lastTouch = -Infinity;
v.addEventListener(
  "touchstart",
  () => {
    lastTouch = performance.now();
  },
  { passive: true },
);
v.onclick = (event) => {
  if (
    !v.paused &&
    (event.pointerType === "touch" ||
      event.sourceCapabilities?.firesTouchEvents ||
      performance.now() - lastTouch < 800)
  )
    return reveal();
  toggle();
};
v.onplay = v.onpause = () => {
  if (v.paused) v.playbackRate = 1;
  if (v.paused) loaded();
  else reveal();
  $("big").hidden = !v.paused;
  icon("play", v.paused ? "play" : "pause");
  $("play").title = v.paused ? "Play" : "Pause";
};
function duration(t) {
  const pad = (n) => String(Math.floor(n)).padStart(2, "0");
  return (
    (t >= 3600
      ? Math.floor(t / 3600) + ":" + pad((t / 60) % 60)
      : Math.floor(t / 60)) +
    ":" +
    pad(t % 60)
  );
}
function skip(seconds) {
  if (!control() || !Number.isFinite(v.duration)) return;
  seekTo(Math.max(0, Math.min(position() + seconds, v.duration)));
  sync();
  reveal();
}
$("back").onclick = () => skip(-10);
$("forward").onclick = () => skip(10);
function progress() {
  if (scrubbing) return;
  let t = position(),
    d = v.duration || 0;
  $("time").textContent = duration(t) + " / " + duration(d);
  $("timeline").max = d;
  $("timeline").value = t;
  $("timeline").style.setProperty("--p", (100 * t) / (d || 1) + "%");
  let end = t + bufferedAhead(v);
  $("timeline").style.setProperty("--buffer", (100 * end) / (d || 1) + "%");
  $("timeline").setAttribute("aria-valuetext", $("time").textContent);
}
v.onprogress = v.ontimeupdate = v.ondurationchange = progress;
$("timeline").onpointerdown = () => {
  scrubbing = allowed;
};
function finishScrub() {
  if (!scrubbing) return;
  scrubbing = false;
  if (control()) {
    seekTo(+$("timeline").value);
    sync();
  }
  progress();
}
document.addEventListener("pointerup", finishScrub);
$("timeline").onchange = finishScrub;
document.addEventListener("pointercancel", () => {
  scrubbing = false;
  progress();
});
$("timeline").oninput = (e) => {
  if (scrubbing) {
    $("time").textContent =
      duration(+e.target.value) + " / " + duration(v.duration);
    e.target.style.setProperty(
      "--p",
      (100 * e.target.value) / v.duration + "%",
    );
    return;
  }
  if (control()) {
    seekTo(+e.target.value);
    sync();
  } else progress();
};
$("volume").oninput = (e) => {
  v.volume = +e.target.value;
  v.muted = false;
};
$("sound").onclick = () => (v.muted = !v.muted);
v.onvolumechange = () => {
  localStorage.volume = v.volume;
  $("sound").title = v.muted ? "Unmute (M)" : "Mute (M)";
  const n = v.muted ? 0 : v.volume;
  $("volume").value = n;
  $("volume").style.setProperty("--p", 100 * n + "%");
  icon("sound", n ? "volume-2" : "volume-x");
};
if (
  localStorage.volume &&
  +localStorage.volume >= 0 &&
  +localStorage.volume <= 1
)
  v.volume = +localStorage.volume;
let idle;
const viewing = landscape(v, icon, reveal);
function reveal() {
  clearTimeout(idle);
  $("stage").classList.remove("idle");
  idle = setTimeout(() => {
    if (
      !v.paused &&
      !scrubbing &&
      !$("controls").querySelector(":focus-visible")
    )
      $("stage").classList.add("idle");
  }, 3000);
}
$("stage").onpointermove = $("stage").onfocusin = reveal;
$("stage").addEventListener(
  "click",
  (e) => {
    if (e.pointerType === "touch" && $("stage").classList.contains("idle")) {
      e.stopPropagation();
      reveal();
    }
  },
  true,
);
v.addEventListener("pause", () => $("stage").classList.remove("idle"));
document.onkeydown = (e) => {
  if (
    dlg.open ||
    $("healthPanel").open ||
    $("storagePanel").open ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    e.target.closest("input,textarea,[contenteditable]")
  )
    return;
  const actions = {
    ArrowLeft: () => skip(-10),
    ArrowRight: () => skip(10),
    KeyM: () => $("sound").click(),
    KeyF: () => $("full").click(),
    KeyK: toggle,
    Space: toggle,
  };
  if (e.code === "Space" && e.target.closest("button")) return;
  if (actions[e.code]) {
    e.preventDefault();
    actions[e.code]();
  }
};
function render() {
  $("library").replaceChildren();
  for (const m of library) {
    const btn = document.createElement("button"),
      active =
        m === media ||
        (m.id && m.id === media.id) ||
        (m.sample != null && m.sample === media.sample);
    btn.className = "card" + (active ? " current" : "");
    btn.innerHTML =
      '<div class="thumb">' +
      (m.id ? '<i data-lucide="film"></i>' : "<span>0:30</span>") +
      (active ? "<mark>Now playing</mark>" : "") +
      "</div><label></label>";
    btn.lastChild.textContent = displayName(m);
    btn.title = m.name;
    if (m.id) {
      const preview = document.createElement("video");
      preview.muted = true;
      preview.playsInline = true;
      preview.preload = "metadata";
      preview.src = m.url + "#t=3";
      preview.onloadedmetadata = () => {
        const badge = document.createElement("span");
        badge.textContent = duration(preview.duration);
        btn.firstChild.append(badge);
      };
      btn.firstChild.prepend(preview);
    }
    if (!m.id)
      btn.firstChild.style.backgroundImage = "url(scene" + m.sample + ".png)";
    btn.onclick = () => {
      if (room && !room.create) return notify("The host selects videos.");
      journal.select(m);
    };
    $("library").append(btn);
  }
  const plus = document.createElement("button");
  plus.className = "card";
  plus.innerHTML =
    '<div class="thumb add"><i data-lucide="plus"></i>Add video</div><label>&nbsp;</label>';
  plus.onclick = choose;
  $("library").append(plus);
  icons();
}
function displayName(m) {
  return m.id
    ? m.name
        .replace(/\.(mp4|webm|mkv)$/i, "")
        .replace(/_/g, " ")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
    : m.name;
}
// MKV: probe tracks locally, pick a decodable audio track, extract text subtitles.
const readFile = (file) => (start, end) =>
  file
    .slice(start, end)
    .arrayBuffer()
    .then((b) => new Uint8Array(b));
async function localSource(m, file) {
  m.url = URL.createObjectURL(
    file.type === m.type ? file : file.slice(0, file.size, m.type),
  );
  if (!mkv.isMatroska(m.type)) return;
  try {
    m.local = await mkv.probe(readFile(file), file.size);
    m.mkv = mkv.summary(m.local);
    m.seekTable = await mkv
      .seekTable(readFile(file), file.size, m.local)
      .catch(() => []);
  } catch {
    // Unreadable header: still try native playback.
    m.mkv = null;
  }
}
// Dolby-only movies can be converted to AAC locally so every viewer hears them.
// ask: a callback that says whether the import is still current, or null for
// silent restores, which only reuse an existing converted copy.
async function prepareMovie(file, match, ask) {
  const m = add(file);
  m.match = match;
  await localSource(m, file);
  const labels = await converter.dolbyOnly(m, file).catch(() => null);
  // Browsers that cannot play Matroska get an MP4 copy, with or without Dolby audio.
  const remux = converter.needsRemux(m);
  if (!labels && !remux) return m;
  let copy = await converter.cached(match);
  const reused = !!copy;
  if (!copy && ask) {
    if (!ask()) return discard(m);
    copy = await askConversion(m, file, labels, remux);
  }
  if (!copy) return m;
  return wrapCopy(m, file, match, copy, labels, reused);
}
// A File wrapper around the OPFS copy references it without reading it.
async function wrapCopy(m, file, match, copy, labels, reused) {
  const mp4 = copy.name.endsWith(".mp4");
  const converted = new File([copy], m.name.replace(/\.\w+$/, "") + (mp4 ? ".mp4" : ".mkv"), {
      type: mp4 ? "video/mp4" : "video/x-matroska",
    }),
    c = add(converted);
  c.remuxed = mp4 && !labels;
  c.converted = match;
  c.copyName = copy.name;
  c.reused = reused;
  c.name = m.name;
  c.match = match;
  c.source = file;
  discard(m);
  await localSource(c, converted);
  const subs = m.mkv?.tracks.filter((t) => t.type === "subtitle") || [];
  if (c.mkv && subs.length) {
    c.mkv = { ...c.mkv, tracks: [...c.mkv.tracks, ...subs] };
    c.local = {
      ...m.local,
      tracks: m.local.tracks.filter((t) => t.type === "subtitle"),
    };
    c.subtitleSource = file;
  }
  return c;
}
// A guest tells the host, once per movie, that this browser cannot play it.
function reportUnplayable(m) {
  if (unplayableSent === m.id) return;
  unplayableSent = m.id;
  room?.send({ type: "cannotplay", id: m.id, to: "host" });
}
// A guest's browser cannot play the MKV the host shared. Offer the host an MP4
// for the whole room, made from the original file and keeping the position.
function offerMp4(msg) {
  const m = media;
  if (!m?.id || msg.id !== m.id) return;
  return convertToMp4(m, people.find((p) => p.id === msg.from)?.name || "A viewer");
}
// who: the guest asking, or null when this browser itself failed to play the file.
async function convertToMp4(m, who) {
  if (!m?.id || m.type !== "video/x-matroska" || !m.url) return;
  if (asked.has(m.id) || dlg.open || converting) return;
  asked.add(m.id);
  const original = m.source || selectedFile(m.id);
  if (!original || !m.match) return;
  const probe = add(original);
  probe.match = m.match;
  try {
    await localSource(probe, original);
    const labels = await converter.dolbyOnly(probe, original).catch(() => null);
    let copy = await converter.cached(m.match, "mp4");
    const reused = !!copy;
    if (!copy) copy = await askConversion(probe, original, labels, true, { who, ext: "mp4" });
    if (!copy) return discard(probe);
    if (media !== m) return discard(probe); // the host moved on meanwhile
    const time = v.currentTime;
    const c = await wrapCopy(probe, original, m.match, copy, labels, reused);
    const old = library.findIndex((x) => x.match === c.match);
    const previous = old !== -1 ? library.splice(old, 1)[0] : null;
    library.unshift(c);
    select(c, { id: c.id, time, playing: false });
    if (previous) discard(previous); // after select: the player no longer uses its file
    room?.send({ type: "media", ...snapshot() });
  } catch {
    discard(probe);
  }
}
// Exact failure details the host can copy and send. No file name or keys.
function showConversionReport(text) {
  $("conversionReport")?.remove();
  if (!text) return;
  const box = document.createElement("details");
  box.id = "conversionReport";
  const summary = document.createElement("summary"),
    pre = document.createElement("pre"),
    copy = document.createElement("button");
  summary.textContent = "Error details";
  pre.textContent = text;
  copy.type = "button";
  copy.textContent = "Copy details";
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      notify("Error details copied.");
    } catch {
      getSelection().selectAllChildren(pre);
      notify("Select and copy the details shown.");
    }
  };
  box.append(summary, pre, copy);
  $("convertStatus").after(box);
}
const esc = (t) =>
  String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// who: a guest whose browser cannot play MKV asked the host for an MP4 (opts.who is their name).
function askConversion(m, file, labels, remux = false, opts = {}) {
  return new Promise((resolve) => {
    let result = null;
    dlg.addEventListener("close", () => resolve(result), { once: true });
    const gb = (file.size / 1073741824).toFixed(1);
    // Dolby audio takes priority in the wording. A plain container change says so.
    const noun = labels ? "audio" : "movie";
    const skipLabel = labels ? "Play original" : "Not now";
    modal(
      labels ? "Convert Dolby audio?" : "Convert to MP4?",
      (labels
        ? "<p>This movie's audio is " +
          labels.join(" and ") +
          ". Most browsers, including Chrome, can't play it, so viewers would hear nothing.</p>" +
          (remux ? "<p>" + (opts.who ? esc(opts.who) + "'s browser" : "This browser") + " also can't play MKV files, so the movie becomes an MP4.</p>" : "")
        : "<p>" + (opts.who ? esc(opts.who) + "'s browser" : "This browser") + " can't play MKV files. Convert the movie to MP4 so it plays " + (opts.who ? "" : "here and ") + "for everyone in the room.</p>") +
        "<p>" +
        (labels ? "Convert it on this device? " : "The video is copied without re-encoding where possible. ") +
        (labels ? "Video is copied unchanged and nothing is uploaded. " : "Nothing is uploaded. Subtitles and extra audio tracks aren't kept. ") +
        "The converted copy (about " +
        gb +
        " GB) stays in this browser's storage so it opens instantly next time.</p>" +
        '<progress id="convertProgress" max="1" value="0" hidden></progress><small id="convertStatus"></small>' +
        '<button class="primary">' + (labels ? "Convert audio" : "Convert to MP4") + '</button><button type="button" id="skipConvert">' + skipLabel + "</button>",
      async () => {
        $("conversionReport")?.remove();
        $("convertProgress").hidden = false;
        $("convertStatus").textContent =
          "Preparing the " + noun + " on this device. Sharing starts after conversion.";
        converting = { room, percent: 0 };
        $("skipConvert").textContent = "Cancel";
        const started = performance.now();
        try {
          result = await converter.convert(
            file,
            m.match,
            new Set(library.map((x) => x.converted).filter(Boolean)),
            (p) => {
              $("convertProgress").value = p;
              converting.percent = Math.min(99, Math.round(p * 100));
              const spent = (performance.now() - started) / 1000,
                left = p > 0.02 ? (spent / p) * (1 - p) : null;
              $("convertStatus").textContent =
                "Converting " + noun + " · " +
                converting.percent +
                "% · " +
                (left !== null
                  ? "about " + duration(Math.max(1, left)) + " left"
                  : "estimating time") +
                ". Sharing starts after conversion.";
            },
            { ext: opts.ext },
          );
          $("convertStatus").textContent = "";
        } catch (error) {
          const message =
            error.name === "QuotaExceededError"
              ? "There isn’t enough space for the converted copy."
              : /audio parameters/i.test(error.message)
                ? "This audio changed to an unsupported format."
                : error.message;
          if ($("convertStatus")) {
            $("convertStatus").textContent =
              message +
              " The original is unchanged. Retry or play the original.";
            $("fields").querySelector(".primary").textContent =
              "Retry conversion";
            showConversionReport(error.diagnostics);
          }
          throw error;
        } finally {
          converting = null;
          if ($("skipConvert")) $("skipConvert").textContent = skipLabel;
          if ($("convertProgress")) $("convertProgress").hidden = true;
        }
      },
    );
    $("skipConvert").onclick = () => {
      if ($("skipConvert").textContent === "Cancel") converter.cancel();
      else dlg.close();
    };
  });
}
function source(m) {
  if (!m.id) return "scene" + m.sample + ".mp4";
  const list = m.mkv ? mkv.patches(m.mkv, audioChoice) : [];
  if (m.url) {
    if (!list.length) return m.url;
    // Lazy Blob: the original file plus one-byte track-type patches.
    const file = selectedFile(m.id),
      parts = [];
    let last = 0;
    for (const p of [...list].sort((a, b) => a - b)) {
      parts.push(file.slice(last, p), new Uint8Array([0x20]));
      last = p + 1;
    }
    parts.push(file.slice(last));
    if (m.patchedUrl) URL.revokeObjectURL(m.patchedUrl);
    m.patchedUrl = URL.createObjectURL(new Blob(parts, { type: m.type }));
    return m.patchedUrl;
  }
  setPatches(m.id, list);
  return "stream/" + m.id + (list.length ? "?audio=" + audioChoice : "");
}
const subtitleTrack = v.addTextTrack("subtitles", "Subtitles");
subtitleTrack.mode = "disabled";
// Cues render in our own overlay so they clear the controls at any size.
subtitleTrack.oncuechange = () => {
  const lines = [...(subtitleTrack.activeCues || [])].map((cue) => {
    const p = document.createElement("span");
    p.append(cue.getCueAsHTML());
    return p;
  });
  $("captions").replaceChildren(...lines);
};
new ResizeObserver(() => {
  const stage = $("stage").getBoundingClientRect(),
    bar = $("timeline").getBoundingClientRect();
  if (bar.height)
    $("captions").style.setProperty(
      "--above",
      Math.max(0, stage.bottom - bar.top + 10) + "px",
    );
}).observe($("stage"));
function showSubtitles(cues, append = false) {
  if (!append)
    for (const cue of [...(subtitleTrack.cues || [])])
      subtitleTrack.removeCue(cue);
  for (const c of cues || []) {
    const cue = new VTTCue(c.s, c.e, c.t);
    subtitleTrack.addCue(cue);
  }
  subtitleTrack.mode = subtitleChoice === null ? "disabled" : "hidden";
  if (subtitleChoice === null) $("captions").replaceChildren();
}
function renderTracks() {
  const tracks = media?.mkv?.tracks || [],
    audio = tracks.filter((t) => t.type === "audio"),
    subs = tracks.filter((t) => t.type === "subtitle");
  $("tracks").hidden = audio.length < 2 && !subs.length;
  if ($("tracks").hidden) $("trackMenu").hidden = true;
  const option = (value, text, disabled) => {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = text;
    o.disabled = !!disabled;
    return o;
  };
  $("audioSelect").replaceChildren(
    ...audio.map((t, i) =>
      option(
        t.number,
        mkv.label(t, i) + (mkv.supported(t) ? "" : " · unsupported here"),
        !mkv.supported(t),
      ),
    ),
  );
  $("audioSelect").value = String(audioChoice);
  $("audioSelect").parentElement.hidden = audio.length < 2;
  $("subtitleSelect").replaceChildren(
    option("", "Off"),
    ...subs.map((t, i) =>
      option(
        t.number,
        mkv.label(t, i) + (mkv.textCodec(t.codec) ? "" : " · not supported"),
        !mkv.textCodec(t.codec),
      ),
    ),
  );
  $("subtitleSelect").value =
    subtitleChoice === null ? "" : String(subtitleChoice);
  $("subtitleSelect").parentElement.hidden = !subs.length;
}
$("tracks").onclick = (e) => {
  e.stopPropagation();
  $("trackMenu").hidden = !$("trackMenu").hidden;
};
$("trackMenu").onclick = (e) => e.stopPropagation();
$("audioSelect").onchange = () => {
  const n = Number($("audioSelect").value);
  if (!media?.mkv || n === audioChoice) return;
  audioChoice = n;
  // Each viewer chooses audio for themself, so only this player reloads.
  const s = {
    id: state().id,
    time: v.currentTime,
    playing: !v.paused,
    at: room && !room.create && room.clockReady() ? room.hostTime() : NaN,
  };
  pendingState = s;
  v.src = source(media);
};
$("subtitleSelect").onchange = async () => {
  const value = $("subtitleSelect").value,
    m = media;
  subtitleChoice = value === "" ? null : Number(value);
  showSubtitles(null);
  if (subtitleChoice === null || !m?.mkv) return;
  if (m.url) {
    notify("Loading subtitles…");
    try {
      const all = await hostSubtitles(m);
      if (media === m && subtitleChoice === Number(value))
        showSubtitles(all.get(subtitleChoice));
    } catch {
      notify("Couldn't read subtitles from this MKV.");
    }
  } else {
    notify("Loading subtitles from host…");
    room?.send({ type: "subtitles", id: m.id, track: subtitleChoice });
  }
};
function hostSubtitles(m) {
  if (!m.subtitles) {
    const file = m.subtitleSource || selectedFile(m.id),
      tracks = m.local.tracks.filter(
        (t) => t.type === "subtitle" && mkv.textCodec(t.codec) && !t.encrypted,
      );
    m.subtitles = mkv
      .extractSubtitles(
        readFile(file),
        file.size,
        m.local,
        tracks,
        () => !selectedFile(m.id),
      )
      .catch((e) => {
        m.subtitles = null;
        throw e;
      });
  }
  return m.subtitles;
}
// Host → one guest, over the room's encrypted channel, in small batches.
async function shareSubtitles(msg) {
  const m = media;
  if (!m?.url || !m.local || msg.id !== m.id || typeof msg.from !== "string")
    return;
  try {
    const cues = (await hostSubtitles(m)).get(msg.track);
    if (!cues || media !== m) return;
    for (let i = 0; i === 0 || i < cues.length; i += 200)
      room.send({
        type: "cues",
        id: m.id,
        track: msg.track,
        first: i === 0,
        cues: cues.slice(i, i + 200),
        to: msg.from,
      });
  } catch {}
}
function receiveCues(msg) {
  if (
    msg.id !== media?.id ||
    msg.track !== subtitleChoice ||
    !Array.isArray(msg.cues) ||
    msg.cues.length > 200 ||
    (subtitleTrack.cues?.length || 0) > 50000
  )
    return;
  showSubtitles(
    msg.cues.filter(
      (c) =>
        Number.isFinite(c?.s) &&
        Number.isFinite(c.e) &&
        c.e >= c.s &&
        typeof c.t === "string" &&
        c.t.length <= 1000,
    ),
    !msg.first,
  );
}
function select(m, s) {
  clearReturnWait();
  v.playbackRate = 1;
  $("preparing").hidden = true;
  $("viewerBuffer").hidden = true;
  pre.reset();
  viewing.reset();
  missingMovie = null;
  $("reselect").hidden = true;
  guard.reset();
  v.preload = "metadata";
  scrubbing = false;
  loaded();
  v.pause();
  waiting = false;
  media = m;
  converter.protectCopy(m.copyName);
  if (s) {
    guard.watch(s);
    pre.watch(s);
  }
  $("title").textContent = displayName(m);
  $("subtitle").textContent = m.id
    ? (m.url ? "This device" : "Shared by host") +
      " · " +
      (m.size / 1048576).toFixed(1) +
      " MiB" +
      (m.converted
        ? m.remuxed
          ? m.url && m.reused
            ? " · Saved MP4 copy"
            : " · Converted to MP4"
          : m.url && m.reused
            ? " · Saved AAC copy"
            : " · Audio converted to AAC"
        : "")
    : "Afterglow original";
  v.poster = m.id ? "" : "scene" + m.sample + ".png";
  audioChoice = m.mkv ? mkv.defaultAudio(m.mkv.tracks) : null;
  subtitleChoice = null;
  showSubtitles(null);
  renderTracks();
  // A guest that cannot play it asks the host (once per movie) to share an MP4 instead.
  if (!m.url && m.id && m.type === "video/x-matroska" && !converter.containerPlayable(m)) reportUnplayable(m);
  // Firefox and Safari cannot play Matroska at all. Say so plainly, with the way out.
  const issue =
    m.type === "video/x-matroska" && !converter.containerPlayable(m)
      ? m.url
        ? "This browser can't play MKV files. Add the movie again and choose Convert to MP4, or use Chrome or Edge."
        : "This browser can't play MKV files. Ask the host to add it as an MP4, or watch in Chrome or Edge."
      : m.mkv && mkv.problems(m.mkv);
  if (issue) setTimeout(() => media === m && notify(issue), 300);
  v.src = source(m);
  pendingState = s || {
    id: m.id || m.sample,
    time: 0,
    playing: false,
  };
  v.onloadedmetadata = () => {
    apply(pendingState, true);
    if (room?.create) sync();
  };
  render();
}
function snapshot() {
  if (missingMovie)
    return { media: { sample: 0 }, state: { id: 0, time: 0, playing: false } };
  const {
    url,
    patchedUrl,
    local,
    subtitles,
    source,
    subtitleSource,
    copyName,
    seekTable,
    ...data
  } = media;
  return {
    media: data,
    state:
      !v.readyState && pendingState
        ? { ...pendingState, at: performance.now() }
        : state(),
  };
}
function choose(expected) {
  if (room && !room.create) return notify("The host adds videos.");
  const input = document.createElement("input");
  input.type = "file";
  // A video-only accept filter can launch the Android gallery instead of Files.
  input.onchange = () =>
    importMovie(input.files[0], typeof expected === "string" ? expected : null);
  input.click();
}
async function importMovie(file, expected) {
  if (!file) return;
  if (room && !room.create) return notify("The host adds videos.");
  try {
    const before = room;
    const match = await identify(file);
    if (before !== room || dlg.open) return;
    if (expected && expected !== match)
      return notify(
        "That file doesn’t match this history entry. Choose the original movie.",
      );
    const m = await prepareMovie(file, match, () => before === room);
    if (!m) return;
    if (before !== room || dlg.open) return discard(m);
    if (missingMovie?.media.match === match) {
      const { state: s } = missingMovie;
      library.unshift(m);
      select(m, { ...s, id: m.id, playing: false });
      room?.send({ type: "media", ...snapshot() });
      return;
    }
    journal.select(m);
    if (dlg.open)
      dlg.addEventListener(
        "close",
        () => {
          if (!library.includes(m)) discard(m);
        },
        { once: true },
      );
  } catch (e) {
    notify(e.message);
  }
}
document.ondragover = (e) => {
  if (e.dataTransfer.types.includes("Files")) {
    e.preventDefault();
    $("stage").classList.add("drop");
  }
};
document.ondragleave = (e) => {
  if (!e.relatedTarget) $("stage").classList.remove("drop");
};
document.ondrop = (e) => {
  e.preventDefault();
  $("stage").classList.remove("drop");
  if (!dlg.open) importMovie(e.dataTransfer.files[0]);
};
$("upload").onclick = choose;
const extras = social(
  () => room,
  notify,
  sendChat,
  () => setup(true),
);
const files = attachments(
  () => room,
  () => people,
  notify,
  modal,
  chat,
  () => setup(true),
);
function empty() {
  recent = [];
  files.clear();
  extras.clear();
  $("overlay").replaceChildren();
  $("feed").innerHTML =
    '<div class="empty"><i data-lucide="messages-square"></i><em>' +
    (room ? "Start the conversation" : "Better together") +
    "</em><small>" +
    (room
      ? "Send a message to everyone in the room."
      : "Create or join a room to watch, chat, and video call with friends.") +
    '</small><button id="invite">' +
    (room ? "View people" : "Create room") +
    ' <i data-lucide="arrow-right"></i></button></div>';
  $("invite").onclick = () => (room ? show("people") : setup(true));
  icons();
}
function show(next) {
  tab = next;
  extras.show(tab === "chat");
  for (const t of ["chat", "people"])
    $(t + "Tab").classList.toggle("active", t === tab);
  $("feed").hidden = $("compose").hidden = tab !== "chat";
  $("members").hidden = tab === "chat";
  if (tab === "chat") {
    if ($("chatTab").classList.contains("new"))
      $("feed").scrollTop = $("feed").scrollHeight;
    $("chatTab").classList.remove("new");
  }
}
$("chatTab").onclick = () => show("chat");
$("peopleTab").onclick = () => show("people");
function roster(list) {
  people = list;
  pre.people();
  files.people(list);
  call.people(list);
  $("count").textContent = list.length;
  $("members").replaceChildren();
  for (const p of list) {
    const line = document.createElement("div");
    line.className = "row";
    line.innerHTML =
      '<span class="avatar"></span><span></span><b></b><small></small>';
    line.firstChild.textContent = p.name[0].toUpperCase();
    line.children[1].textContent = p.name + (p.id === room?.me ? " (you)" : "");
    if (p.id === "host") line.lastChild.textContent = "Host";
    else if (room?.create) {
      line.lastChild.innerHTML =
        '<label><input type="checkbox"> Control</label>';
      const check = line.querySelector("input");
      check.checked = p.control;
      check.onchange = () => {
        room.grant(p.id, check.checked);
        notify(
          p.name +
            (check.checked
              ? " can now control playback."
              : " can no longer control playback."),
        );
      };
    } else line.lastChild.textContent = p.control ? "Control" : "Viewer";
    $("members").append(line);
  }
  if (room?.create) {
    const copy = document.createElement("button");
    copy.textContent = "Copy room code";
    copy.style.marginTop = "16px";
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(hostCode);
        notify("Room code copied. Share privately.");
      } catch {
        modal(
          "Your room code",
          '<input readonly id="copyPass"><button>Done</button>',
          () => {},
        );
        $("copyPass").value = hostCode;
        $("copyPass").select();
      }
    };
    $("members").append(copy);
    const link = document.createElement("button");
    link.textContent = "Copy invite link";
    link.onclick = () => shareInvite(hostCode);
    $("members").append(link);
  }
  if (room && credentials?.pass) {
    const cast = document.createElement("button");
    cast.textContent = "Cast to a TV";
    cast.onclick = openCast;
    $("members").append(cast);
  }
  if (room) files.settings($("members"));
  if (room?.create) {
    const inspect = document.createElement("button");
    inspect.textContent = "Room buffer";
    inspect.onclick = pre.show;
    $("members").append(inspect);
  }
  guard.setting($("members"));
  [...$("members").querySelectorAll(".row")].forEach(
    (el, i) => (el.dataset.member = list[i].id),
  );
  guard.people(list);
  const next =
    !room || room.create || !!list.find((p) => p.id === room.me)?.control;
  if (room && !room.create && next !== allowed)
    notify(
      next
        ? "You can now control playback."
        : "Your playback access was removed.",
    );
  allowed = next;
  checkReturnWait();
}
function overlaySetting() {
  const hidden = localStorage.overlay === "off";
  $("overlay").hidden = hidden;
  $("overlay").replaceChildren();
  icon("toggleChat", hidden ? "message-circle-off" : "message-circle");
  $("toggleChat").title = hidden
    ? "Show messages over video"
    : "Hide messages over video";
  $("toggleChat").setAttribute("aria-pressed", String(!hidden));
}
$("toggleChat").onclick = () => {
  localStorage.overlay = $("overlay").hidden ? "on" : "off";
  overlaySetting();
  notify($("overlay").hidden ? "Chat overlay hidden" : "Chat overlay on");
};
overlaySetting();
function chat({ from, text, id, gif, attachment }, restoredLabel) {
  if (typeof text !== "string" || text.length > 500) return;
  $("feed").querySelector(".empty")?.remove();
  const p = document.createElement("p"),
    span = document.createElement("span");
  span.textContent =
    restoredLabel ||
    (from === "host" ? "Host · " : "") +
      (people.find((p) => p.id === from)?.name || "Guest");
  if (!attachment) {
    recent.push({ from, text, id, gif, label: span.textContent });
    if (recent.length > 100) recent.shift();
  }
  p.append(span, document.createTextNode(text));
  $("feed").append(p);
  $("feed").scrollTop = $("feed").scrollHeight;
  if (!restoredLabel && !$("overlay").hidden) {
    const line = p.cloneNode(true);
    $("overlay").append(line);
    if ($("overlay").children.length > 3) $("overlay").firstChild.remove();
    setTimeout(() => line.remove(), 5000);
  }
  if (attachment) files.card(p, from, id, attachment);
  extras.decorate(p, id, gif);
  if (tab !== "chat") $("chatTab").classList.add("new");
}
function sendChat(text, gif) {
  if (!room) return setup(true);
  const msg = { type: "chat", text, id: crypto.randomUUID(), gif };
  room.send(msg);
  chat({ ...msg, from: room.me });
}
$("compose").onsubmit = (e) => {
  e.preventDefault();
  if (!room) return setup(true);
  const text = $("message").value.trim();
  if (!text) return;
  sendChat(text);
  extras.close();
  $("message").value = "";
};
function receive(msg) {
  if (msg.type === "health") pre.receive(msg);
  if (msg.type === "cannotplay" && room?.create) offerMp4(msg);
  if (msg.type === "subtitles" && room?.create) shareSubtitles(msg);
  if (msg.type === "cues" && room && !room.create) receiveCues(msg);
  if (msg.type === "buffer") guard.status(msg);
  if (msg.type === "file") files.receive(msg);
  if (msg.type === "chat") chat(msg);
  if (msg.type === "reaction" || msg.type === "burst") extras.receive(msg);
  if (msg.type === "media") {
    journal.save();
    const m = msg.media;
    if (
      m.id &&
      /^[a-f0-9-]{36}$/.test(m.id) &&
      ["video/mp4", "video/webm", "video/x-matroska"].includes(m.type) &&
      Number.isSafeInteger(m.size) &&
      m.size > 0
    )
      select(
        {
          id: m.id,
          name: String(m.name),
          type: m.type,
          size: m.size,
          converted: !!m.converted,
          remuxed: m.remuxed === true,
          mkv: mkv.isMatroska(m.type) ? mkv.validSummary(m.mkv, m.size) : null,
          match:
            typeof m.match === "string" && /^[a-f0-9]{64}$/.test(m.match)
              ? m.match
              : null,
        },
        msg.state,
      );
    else if ([0, 1, 2].includes(m.sample))
      select(
        library.find((x) => x.sample === m.sample),
        msg.state,
      );
  }
  if (
    msg.type === "sync" &&
    msg.id === state().id &&
    typeof msg.playing === "boolean" &&
    Number.isFinite(msg.time) &&
    msg.time >= 0
  ) {
    if (room.create) {
      if (pre.active() || returnWait) {
        sync();
        return;
      }
      if (
        msg.playing &&
        v.paused &&
        pre.enabled() &&
        people.length > 1 &&
        !v.error
      ) {
        if (v.readyState && Math.abs(v.currentTime - msg.time) > 0.08)
          seekTo(msg.time);
        pre.start();
        return;
      }
      guard.manual();
      room.send({
        type: "sync",
        id: msg.id,
        time: msg.time,
        playing: msg.playing,
        ...pre.state(),
        held: false,
        from: "host",
        at: performance.now(),
      });
    }
    apply(msg, room.create);
  }
  if (msg.type === "call" && msg.on && !$("call").hidden)
    notify("Video call started. Tap Video call to join.");
  if (msg.type === "signal" || msg.type === "call")
    call.signal(msg).catch(() => notify("Unable to connect call."));
}
function reset(reason) {
  clearReturnWait();
  v.playbackRate = 1;
  $("preparing").hidden = true;
  $("viewerBuffer").hidden = true;
  pre.reset();
  viewing.reset();
  if (dlg.open) dlg.close();
  recovering = null;
  credentials = null;
  forget();
  $("reconnect").hidden = true;
  $("reselect").hidden = true;
  missingMovie = null;
  journal.save();
  guard.reset();
  const guest = (room && !room.create) || !!(media.id && !media.url);
  $("message").value = "";
  hostCode = "";
  call.leave();
  room?.close(true);
  room = null;
  setVault(null);
  window.Android?.active(false);
  if (guest) select(library.find((m) => m.sample === 0));
  else v.pause();
  update();
  if (reason) notify(reason);
}
function update() {
  $("join").textContent = room
    ? room.create
      ? "End room"
      : "Leave room"
    : "Join room";
  $("create").innerHTML = room
    ? '<i data-lucide="users"></i>People'
    : '<i data-lucide="plus"></i>Create room';
  $("profile").textContent = name[0].toUpperCase();
  $("status").innerHTML =
    '<i data-lucide="lock-keyhole"></i>' +
    (room ? "End-to-end encrypted" : "Private preview");
  empty();
  show("chat");
  roster([{ id: room?.me || "host", name }]);
  icons();
}
function setup(create) {
  if (window.Android && !Android.canNotify()) {
    Android.askNotify();
    return notify("Enable room notifications, then try again.");
  }
  modal(
    create ? "Create room" : "Join room",
    '<label>Display name<input id="nick" maxlength="22" required></label><label>Secret room code<input id="pass" type="password" maxlength="180" autocomplete="off" required placeholder="Enter a shared passphrase"></label>' +
      (create
        ? '<button type="button" id="generate">Generate a code</button><small>Use 16+ characters with three of uppercase, lowercase, digits and symbols, or 24+ characters with four words. Share privately.</small><label><input style="width:auto" type="checkbox" id="defaultControl"> Allow new guests to control playback</label>'
        : "") +
      (create
        ? '<label>Attachment limit (MiB)<input id="initialLimit" type="number" min="0" max="100" required><small>1–100 per file. Set 0 to disable attachments.</small></label>'
        : "") +
      (create && media.url
        ? '<label style="overflow-wrap:anywhere"><input style="width:auto" type="checkbox" id="shareSelected"> Share <span id="sharedName"></span> with this room</label>'
        : "") +
      '<label><input style="width:auto" type="checkbox" id="reveal"> Show code</label><button class="primary">' +
      (create ? "Create room" : "Join room") +
      '</button><small id="connectionProgress" role="status" hidden></small>',
    async () => {
      const pass = $("pass").value.trim(),
        nick = $("nick").value.trim();
      $("connectionProgress").textContent = "";
      if (!nick) throw Error("Enter a display name.");
      if (!(
        (pass.length >= 16 &&
          [/[a-z]/, /[A-Z]/, /\d/, /[^a-zA-Z0-9\s]/].filter((r) => r.test(pass))
            .length >= 3 &&
          new Set(pass).size >= 8) ||
        (pass.length >= 24 &&
          new Set(pass.toLowerCase().split(/\s+/)).size >= 4)
      ))
        throw Error(
          "Choose a stronger code. Use 16+ characters and three character types, or four distinct words totaling 24+ characters.",
        );
      const allow = create && $("defaultControl").checked;
      const limit = create ? $("initialLimit").valueAsNumber : 0;
      if (!create && (await ready) === false)
        throw Error("Use HTTPS and enable service workers for streaming.");
      const changed = create && allow !== (localStorage.control === "true");
      const status = $("connectionProgress");
      const progress = (text) => {
        status.hidden = false;
        status.textContent = text;
        status.scrollIntoView({ block: "nearest" });
      };
      const r = await enter(
        pass,
        create,
        nick,
        { ...callbacks(), progress },
        allow,
        limit,
      ).catch((error) => {
        progress(error.message);
        throw error;
      });
      journal.save();
      if (create && media.url && !$("shareSelected")?.checked)
        select(library.find((m) => m.sample === 0));
      $("message").value = "";
      hostCode = create ? pass : "";
      credentials = { pass, create, nick, allow };
      room = r;
      if (create) localStorage.attachmentLimit = String(limit);
      setVault(r.derive);
      name = localStorage.nick = nick;
      if (create) localStorage.control = String(allow);
      $("pass").value = "";
      window.Android?.active(true);
      update();
      checkpoint(capture());
      setTimeout(
        () =>
          notify(
            changed
              ? "Room created · Playback default saved"
              : create
                ? "Room created. Share your code privately."
                : "Joined room",
          ),
        100,
      );
    },
  );
  if ($("sharedName")) $("sharedName").textContent = media.name;
  $("nick").value = name === "You" ? (create ? "Host" : "Guest") : name;
  $("reveal").onchange = () =>
    ($("pass").type = $("reveal").checked ? "text" : "password");
  if (create) {
    $("defaultControl").checked = localStorage.control === "true";
    $("initialLimit").value = localStorage.attachmentLimit ?? "25";
    $("generate").onclick = () => {
      $("pass").value =
        Array.from(
          random(20),
          (v) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[v % 32],
        ).join("") + "-a2";
      $("pass").type = "text";
      $("reveal").checked = true;
      $("pass").select();
    };
  }
}
$("join").onclick = () => (room ? reset() : setup(false));
$("create").onclick = () => (room ? show("people") : setup(true));
$("call").onclick = () => (room ? call.start() : setup(true));
$("profile").onclick = () => {
  if (room) return show("people");
  modal(
    "Your profile",
    '<label>Display name<input id="nick" maxlength="22" required></label><button class="primary">Save</button>',
    () => {
      name = localStorage.nick = $("nick").value.trim() || "You";
      update();
    },
  );
  $("nick").value = name;
};
setInterval(() => {
  if (room?.create) sync();
}, 2500);
window.closeRoom = () => reset();
select(library[0]);
update();
window.stopCall = call.leave;
storageMenu(library, journal, () => ({
  messages: recent.length,
  attachments: files.count(),
  active: !!room || !!recovering,
  inUse: (filename) => media.copyName === filename || !!recovering,
  removed(filename) {
    for (const m of [...library]) {
      if (m.copyName !== filename) continue;
      library.splice(library.indexOf(m), 1);
      discard(m);
    }
    render();
  },
  resetSettings(keys) {
    if (keys.includes("overlay")) overlaySetting();
    if (keys.includes("bursts")) extras.refresh();
    if (keys.includes("autoLandscape")) $("autoLandscape").checked = true;
    if (keys.includes("bufferGoal")) pre.resetGoal();
    if (keys.includes("autoBuffer") && $("autoBuffer")) {
      $("autoBuffer").checked = false;
      guard.manual();
    }
    if (keys.includes("nick") && !room) {
      name = "You";
      $("profile").textContent = "Y";
    }
  },
}));

function callbacks() {
  return {
    people: roster,
    receive,
    snapshot,
    notify,
    ended: () => reset("The host ended the room."),
    error: lost,
  };
}
function capture() {
  if (recovering) return recovering;
  if (!room || !credentials) return null;
  return {
    ...credentials,
    limit: room.limit,
    identity: room.recovery(),
    expires: Date.now() + 60000,
    messages: recent.map((m) => ({ ...m, votes: extras.votes(m.id) })),
    movie: room.create ? missingMovie || snapshot() : null,
    file:
      room.create && media.url ? media.source || selectedFile(media.id) : null,
  };
}
function clearReturnWait() {
  if (!returnWait) return;
  clearTimeout(returnWait.timeout);
  returnWait = null;
  $("networkHold").hidden = true;
}
function checkReturnWait() {
  if (!returnWait || !room?.create) return;
  const wait = returnWait;
  const missing = wait.ids.filter((id) => !people.some((p) => p.id === id));
  $("networkHold").hidden = false;
  $("networkHold").textContent = missing.length
    ? "Waiting for " + missing.length + " to rejoin · Keep paused"
    : "Reconnected · Keep paused";
  if (missing.length) return;
  // Let the host send the media snapshot before requesting a new buffer check.
  setTimeout(() => {
    if (
      wait !== returnWait ||
      !room?.create ||
      wait.ids.some((id) => !people.some((p) => p.id === id))
    )
      return;
    clearReturnWait();
    if (v.paused && !pre.active() && !v.error && !missingMovie) toggle();
  }, 350);
}
$("networkHold").onclick = () => {
  clearReturnWait();
  notify("Playback will stay paused.");
};
function networkChanged() {
  if (room && !recovering) lost("Network changed.");
}
window.afterglowNetworkChanged = networkChanged;
window.addEventListener("offline", networkChanged);
if (!window.Android && navigator.connection?.type) {
  let network = navigator.connection.type;
  navigator.connection.addEventListener("change", () => {
    const next = navigator.connection.type;
    if (next === network) return;
    network = next;
    networkChanged();
  });
}
function lost(reason) {
  if (!room || recovering) return;
  const saved = capture();
  if (!saved?.identity.instance) return reset(reason);
  saved.expires = Date.now() + reconnectWindow;
  if (room.create && (returnWait || !v.paused || pre.active() || guard.held()))
    saved.waitFor =
      returnWait?.ids ??
      people.filter((p) => p.id !== room.me).map((p) => p.id);
  clearReturnWait();
  if (document.fullscreenElement === $("stage"))
    document.exitFullscreen().catch(() => {});
  pre.reset();
  journal.save();
  call.leave();
  room.close();
  room = null;
  guard.reset();
  setVault(null);
  files.clear();
  v.pause();
  reconnect(saved, false);
}
function busy(text) {
  $("reconnect").hidden = false;
  $("reconnectLabel").textContent = text;
}
$("cancelRecovery").onclick = () => reset("Reconnection cancelled.");
$("reselect").onclick = () => choose(missingMovie?.media.match);
async function restoreMovie(saved) {
  if (!saved.create) return;
  const { media: m, state: s } = saved.movie;
  if (!m.id) {
    select(
      library.find((x) => x.sample === m.sample),
      s,
    );
    return;
  }
  try {
    if (!saved.file || (await identify(saved.file)) !== m.match) throw Error();
    if (saved !== recovering) return;
    const movie = await prepareMovie(saved.file, m.match, null);
    if (saved !== recovering) return discard(movie);
    library.unshift(movie);
    select(movie, { ...s, id: movie.id });
  } catch {
    if (saved !== recovering) return;
    missingMovie = saved.movie;
    $("reselect").textContent =
      "Reselect " + displayName(m) + " · " + duration(s.time);
    $("reselect").hidden = false;
  }
}
async function reconnect(saved, reload) {
  recovering = saved;
  busy(saved?.create ? "Restoring your room…" : "Reconnecting to the host…");
  if (!saved || !saved.identity?.instance || saved.expires <= Date.now())
    return reset("Room recovery expired. Please enter the code again.");
  if (reload) {
    await ready;
    if (recovering !== saved) return;
    if (saved.create) await restoreMovie(saved);
  }
  let attempt = 0;
  while (recovering === saved && Date.now() < saved.expires) {
    if (navigator.onLine === false) {
      busy("Offline · Waiting for a connection…");
      await new Promise((resolve) => setTimeout(resolve, 750));
      continue;
    }
    if (attempt++ || !reload)
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(3000, 450 * attempt)),
      );
    if (recovering !== saved) return;
    if (Date.now() >= saved.expires) break;
    busy(
      (saved.create ? "Restoring room" : "Reconnecting to host") +
        " · Attempt " +
        attempt,
    );
    const { pass, create, nick, allow, identity, limit } = saved;
    try {
      const r = await enter(
        pass,
        create,
        nick,
        callbacks(),
        allow,
        limit,
        identity,
      );
      if (recovering !== saved) {
        r.close();
        return;
      }
      recovering = null;
      credentials = { pass, create, nick, allow };
      name = nick;
      hostCode = create ? pass : "";
      room = r;
      setVault(r.derive);
      $("reconnect").hidden = true;
      window.Android?.active(true);
      update();
      if (!reload && create && saved.waitFor && !missingMovie) {
        returnWait = {
          ids: saved.waitFor,
          timeout: setTimeout(
            () => {
              clearReturnWait();
              notify("Still paused. Press Play when everyone is back.");
            },
            Math.max(1000, saved.expires - Date.now()),
          ),
        };
        checkReturnWait();
      }
      viewing.auto();
      for (const m of saved.messages || []) {
        chat(m, m.label);
        for (const [from, emoji] of m.votes)
          extras.receive({ type: "reaction", id: m.id, from, emoji });
      }
      checkpoint(capture());
      notify(
        missingMovie
          ? "Room restored. Reselect your movie to continue."
          : "Room reconnected.",
      );
      return;
    } catch {
      if (recovering === saved)
        busy(
          create
            ? "Restoring your room…"
            : "Waiting for the host to reconnect…",
        );
    }
  }
  if (recovering === saved)
    reset("Couldn’t reconnect. Check the network and rejoin the room.");
}
setInterval(() => checkpoint(capture()), 8000);
window.addEventListener("pagehide", () => {
  checkpoint(capture(), true);
  room?.close();
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted && room) reset("Room disconnected. Rejoin with the code.");
});
const handoff = restore();
if (handoff) {
  busy("Restoring your room…");
  handoff.then((saved) => {
    if (!$("reconnect").hidden) reconnect(saved, true);
  });
}
// Invite links carry the room code in the URL fragment, which browsers never
// send to a server. Read it once, then remove it from the address bar.
const SITE = "https://jamesqgd.github.io/afterglow/";
function inviteLink(code) {
  // The Android app's own origin is not reachable from other devices.
  const base =
    location.hostname === "appassets.androidplatform.net"
      ? SITE
      : location.origin + location.pathname + location.search;
  return base + "#join=" + encodeURIComponent(code);
}
async function shareInvite(code) {
  const url = inviteLink(code);
  // Touch devices get the share sheet when the browser offers one.
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    try {
      await navigator.share({ title: "Join my Afterglow room", url });
      return;
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    notify("Invite link copied. Anyone with it can join, so share it privately.");
  } catch {
    modal(
      "Invite link",
      '<input readonly id="inviteLink"><small>Anyone with this link can join. Share it privately.</small><button>Done</button>',
      () => {},
    );
    $("inviteLink").value = url;
    $("inviteLink").select();
  }
}
function takeInvite() {
  const match = /^#join=(.+)$/.exec(location.hash);
  if (!match) return null;
  history.replaceState(null, "", location.pathname + location.search);
  try {
    return decodeURIComponent(match[1]).slice(0, 180) || null;
  } catch {
    return null;
  }
}
function openInvite(code) {
  if (!code) return;
  if (room || recovering)
    return notify("Leave the current room before joining from an invite.");
  if (dlg.open) dlg.close();
  setup(false);
  if (!$("pass")) return;
  $("pass").value = code;
  ($("nick").value ? $("fields").querySelector(".primary") : $("nick")).focus();
  notify("Invite opened. Check your display name, then join.");
}
// A TV stick shows a QR code for <site>/#tv=<id>.<key>. The page sends it the
// room code sealed with that key. See tvpair.js.
function takeTv() {
  const link = parseTvLink(location.hash);
  if (link) history.replaceState(null, "", location.pathname + location.search);
  return link;
}
function openTv(link) {
  if (!link) return;
  if (dlg.open) dlg.close();
  modal(
    "Cast to this TV",
    "<p>Enter the room code to show on the TV. It goes to the TV encrypted, and you don’t type it on the TV.</p>" +
      '<label>Room code<input id="tvCode" type="password" maxlength="180" autocomplete="off" required></label>' +
      '<label><input style="width:auto" type="checkbox" id="tvReveal"> Show code</label>' +
      '<button class="primary">Send to TV</button><small id="tvStatus" role="status"></small>',
    async () => {
      const code = $("tvCode").value.trim();
      if (!code) throw Error("Enter the room code.");
      $("tvStatus").textContent = "Contacting the TV…";
      try {
        await sendCodeToTv(link, code, (text) => ($("tvStatus").textContent = text));
      } catch (e) {
        $("tvStatus").textContent = e.message;
        throw e;
      }
      notify("The TV joined the room.");
    },
  );
  if (room?.create) $("tvCode").value = hostCode;
  $("tvReveal").onchange = () => ($("tvCode").type = $("tvReveal").checked ? "text" : "password");
  $("tvCode").focus();
}
// From inside a room, in this same tab: the person types the code the TV shows,
// and this page sends the room's own code to the TV. A second tab would leave the
// room in the background, where phones throttle it and the TV could not join.
function openCast() {
  const pass = credentials?.pass;
  if (!room || !pass) return;
  modal(
    "Cast to a TV",
    "<p>Enter the code shown on your TV. This room’s code goes to the TV encrypted, and you don’t type it there.</p>" +
      '<label>Code on the TV<input id="tvShown" maxlength="14" autocapitalize="characters" autocomplete="off" spellcheck="false" required placeholder="ABCDE-FGHJK"></label>' +
      '<button class="primary">Send to TV</button><small id="tvStatus" role="status"></small>',
    async () => {
      const code = normalizeTvCode($("tvShown").value);
      if (!code) {
        $("tvStatus").textContent = "The code has 10 letters and numbers, shown on the TV.";
        throw Error("Check the code on the TV.");
      }
      $("tvStatus").textContent = "Contacting the TV…";
      try {
        const link = await deriveTv(code);
        await sendCodeToTv({ ...link, byCode: true }, pass, (text) => ($("tvStatus").textContent = text));
      } catch (e) {
        $("tvStatus").textContent = e.message;
        throw e;
      }
      notify("The TV joined the room.");
    },
  );
  $("tvShown").focus();
}
const tvLinkAtStart = takeTv();
if (tvLinkAtStart) openTv(tvLinkAtStart);
const invite = tvLinkAtStart ? null : takeInvite();
if (invite && !handoff) openInvite(invite);
addEventListener("hashchange", () => {
  const link = takeTv();
  if (link) openTv(link);
  else openInvite(takeInvite());
});
