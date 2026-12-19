import {
  recentMbps,
  resetStream,
  warmStream,
  prime,
  cancelWarm,
} from "./storage.js";
import { windowBytes } from "./mkv.js";
const $ = (id) => document.getElementById(id);
const goals = [5, 10, 20, 30];
const num = (n) => Number.isFinite(n) && n >= 0;
const seconds = (n) =>
  n >= 60
    ? Math.floor(n / 60) + "m " + Math.floor(n % 60) + "s"
    : n.toFixed(1) + "s";

// A seek can leave several disjoint ranges. Only count playable time at the playhead.
export function bufferedAhead(v) {
  const time = v.currentTime;
  for (let i = 0; i < v.buffered.length; i++) {
    if (v.buffered.start(i) <= time + 0.08 && v.buffered.end(i) >= time)
      return Math.max(0, v.buffered.end(i) - time);
  }
  return 0;
}
export function prebuffer(v, current, movie, people, sync, guard, notify) {
  const reports = new Map(),
    trends = new Map(),
    panel = $("healthPanel"),
    status = $("warmStatus");
  let batch = "",
    remote = "",
    remoteTarget = 10,
    deadline = 0,
    anchor = 0,
    lastSent = -Infinity;
  let span = null,
    cache = null;
  const id = () => movie().id ?? movie().sample;
  const target = () => Number($("goal").value);
  const enabled = () =>
    localStorage.prePlay === undefined
      ? movie().type === "video/x-matroska"
      : localStorage.prePlay === "true";
  const limit = () =>
    Number.isFinite(v.duration)
      ? Math.min(target(), Math.max(0, v.duration - v.currentTime))
      : target();
  $("goal").value = String(
    goals.includes(Number(localStorage.bufferGoal))
      ? Number(localStorage.bufferGoal)
      : 10,
  );
  function sample() {
    return {
      time: v.currentTime,
      ahead: bufferedAhead(v),
      rate: recentMbps(),
      cache,
      playable: v.readyState >= 3 && !v.seeking && !v.error,
      error: !!v.error,
      seeking: v.seeking,
      paused: v.paused,
      at: performance.now(),
    };
  }
  function receive(msg) {
    if (
      !current()?.create ||
      msg.id !== id() ||
      msg.batch !== batch ||
      !people().some((p) => p.id === msg.from)
    )
      return;
    if (![msg.time, msg.ahead, msg.rate].every(num)) return;
    const data = msg.cache;
    const verified =
      data &&
      num(data.done) &&
      num(data.total) &&
      data.done <= data.total &&
      data.total <= 32
        ? data
        : null;
    const now = performance.now();
    let samples = trends.get(msg.from) || [];
    const last = samples.at(-1);
    // A jump to another scene or a gap in reports starts a fresh comparison.
    if (
      msg.seeking ||
      msg.error ||
      (last &&
        (now - last.at > 5500 ||
          msg.time < last.time - 0.5 ||
          msg.time - last.time > (now - last.at) / 1000 + 1))
    )
      samples = [];
    if (
      !msg.seeking &&
      !msg.error &&
      (!samples.length || now - last.at >= 400)
    ) {
      samples.push({ at: now, time: msg.time, ahead: msg.ahead });
      while (now - samples[0].at > 10500) samples.shift();
    }
    trends.set(msg.from, samples);
    reports.set(msg.from, {
      time: msg.time,
      ahead: msg.ahead,
      rate: msg.rate,
      cache: verified,
      playable: msg.playable === true,
      error: msg.error === true,
      seeking: msg.seeking === true,
      paused: msg.paused === true,
      at: performance.now(),
    });
  }
  function sendReport() {
    lastSent = performance.now();
    current()?.send({
      type: "health",
      to: "host",
      id: id(),
      batch: remote,
      ...sample(),
    });
  }
  function watch(s) {
    if (current()?.create || !current()) return;
    const next =
      typeof s.batch === "string" && s.batch.length === 36 && !s.playing
        ? s.batch
        : "";
    if (next !== remote) {
      lastSent = -Infinity;
      cache = null;
      if (next) {
        const r = current();
        // Resuming in a playable range needs no new encrypted range fetch.
        // Keep the existing pinned blocks available for subsequent reads.
        const readyHere =
          !v.seeking &&
          v.readyState >= 3 &&
          Math.abs(v.currentTime - s.time) <= 0.08 &&
          bufferedAhead(v) >= s.goal;
        if (!readyHere)
          prime(
            movie(),
            s.span,
            (m, i) => r.read(m, i),
            (done, total, reason) => {
              cache = { done, total, reason };
            },
          );
      } else cancelWarm(s.playing);
    }
    remote = next;
    remoteTarget = goals.includes(s.goal) ? s.goal : 10;
    warmStream(!!remote);
    if (remote || s.preload) v.preload = "auto";
    if (!remote) status.hidden = true;
  }
  function state() {
    return current()?.create
      ? { batch, span: batch ? span : null, goal: target(), preload: enabled() }
      : {};
  }
  function inspect(p, now) {
    const local = p.id === "host",
      s = local ? sample() : reports.get(p.id);
    const need = limit();
    const late = s && now - s.at > 5500;
    const onTime =
      s && (!batch || (s.paused && Math.abs(s.time - anchor) < 0.35));
    const ratio = s?.cache?.total ? s.cache.done / s.cache.total : 0;
    const ready =
      s &&
      !late &&
      !s.error &&
      s.playable &&
      onTime &&
      (s.ahead + 0.08 >= need || ratio === 1);
    const health = !s
      ? "Waiting"
      : late
        ? "No update"
        : s.error
          ? "Playback error"
          : s.seeking
            ? "Seeking"
            : !onTime
              ? "Syncing"
              : ready
                ? s.ahead + 0.08 < need
                  ? "Cached"
                  : "Ready"
                : !s.playable
                  ? "Buffering"
                  : s.ahead < 2
                    ? "Low"
                    : "Filling";
    return {
      p,
      s,
      ready,
      health,
      late,
      progress: ready
        ? 1
        : !s || late || !onTime || s.error
          ? 0
          : Math.min(0.99, Math.max(ratio, s.ahead / Math.max(0.1, need))),
    };
  }
  function draw(rows, count, now) {
    const waiting = !!batch;
    $("healthCount").textContent = count + " of " + rows.length + " ready";
    $("healthNote").textContent = waiting
      ? rows.some((row) => row.s?.error)
        ? "A player reported an error. Check that device before starting."
        : now > deadline - 50000 && rows.some((row) => !row.s || row.late)
          ? "Missing updates. Ask viewers to refresh to the latest version or play now."
          : now > deadline - 45000
            ? "Some browsers limit paused video. Lower the target or play now."
            : "Starts when everyone is ready. Cached means the selected window is verified on the viewer’s device."
      : (movie().converted
          ? movie().reused
            ? "Saved AAC copy ready. "
            : "Audio conversion complete. "
          : "") +
        "Each guest reports playable time and download speed over the last 4 seconds.";
    $("warm").textContent = waiting
      ? "Play now"
      : v.paused
        ? "Buffer & play"
        : "Pause & buffer";
    $("cancelWarm").hidden = !waiting;
    $("warm").disabled = !!v.error || (!v.readyState && !waiting);
    $("healthRows").replaceChildren(
      ...rows.map(({ p, s, ready, health, late, progress }) => {
        const row = document.createElement("div");
        row.className = "healthRow";
        row.dataset.level = ready
          ? "good"
          : late || s?.error || health === "Low"
            ? "bad"
            : "pending";
        row.innerHTML =
          '<div class="row"><span></span><b></b><em></em></div><progress max="1"></progress><small></small>';
        row.querySelector("span").textContent =
          p.name + (p.id === "host" ? " (host)" : "");
        row.querySelector("em").textContent = health;
        const bar = row.querySelector("progress");
        bar.value = progress;
        bar.setAttribute("aria-label", p.name + " buffer");
        const detail = row.querySelector("small");
        detail.textContent = late
          ? "Last update " + Math.floor((now - s.at) / 1000) + "s ago"
          : !s
            ? "Waiting for player data"
            : s.error
              ? "Check this device’s codec support and connection."
              : seconds(s.ahead) +
                " ahead · " +
                Math.round(100 * progress) +
                "%" +
                (p.id === "host"
                  ? " · Local file"
                  : movie().id
                    ? " · " + s.rate.toFixed(1) + " Mbps"
                    : "");
        if (s?.cache && !late && !s.error)
          detail.textContent +=
            s.cache.reason === "large"
              ? " · Use a shorter target for caching"
              : s.cache.reason
                ? " · Cache unavailable"
                : " · " +
                  s.cache.done +
                  "/" +
                  s.cache.total +
                  " chunks verified";
        const first = trends.get(p.id)?.[0];
        if (
          first &&
          s &&
          !late &&
          !s.error &&
          !s.seeking &&
          s.at - first.at >= 2500
        ) {
          const trend = document.createElement("small");
          trend.className = "bufferTrend";
          const elapsed = Math.round((s.at - first.at) / 1000);
          const delta = s.ahead - first.ahead;
          const atEnd =
            Number.isFinite(v.duration) &&
            s.time + s.ahead >= v.duration - 0.15;
          const label = atEnd
            ? "Buffered to end"
            : Math.abs(delta) < 1
              ? "Steady"
              : delta > 0
                ? "Growing"
                : "Shrinking";
          trend.textContent =
            label +
            " · " +
            seconds(first.ahead) +
            " → " +
            seconds(s.ahead) +
            " in " +
            elapsed +
            "s";
          row.append(trend);
        }
        return row;
      }),
    );
  }
  function clear() {
    batch = "";
    remote = "";
    reports.clear();
    warmStream(false);
    status.hidden = true;
    $("big").disabled = false;
  }
  function cancel() {
    if (!batch) return;
    clear();
    v.pause();
    sync();
    tick();
  }
  async function play() {
    const r = current();
    clear();
    panel.close();
    try {
      await v.play();
      if (r === current()) sync();
    } catch {
      if (r === current()) notify("Press Play to resume on this device.");
    }
  }
  function begin() {
    if (!current()?.create || v.error) return false;
    guard.manual();
    v.pause();
    if (v.ended) v.currentTime = 0;
    anchor = v.currentTime;
    const m = movie();
    span = windowBytes(m.seekTable, m.size, anchor, target());
    batch = crypto.randomUUID();
    deadline = performance.now() + 60000;
    reports.clear();
    v.preload = "auto";
    sync();
    tick();
    return true;
  }
  function tick() {
    const r = current();
    if (!r) return;
    const now = performance.now();
    if (!r.create) {
      if (now - lastSent >= (remote ? 400 : 1000)) {
        sendReport();
        const line = $("viewerBuffer");
        line.hidden = !movie().id;
        if (!line.hidden)
          line.textContent = v.error
            ? "Playback error"
            : v.seeking
              ? "Seeking…"
              : seconds(bufferedAhead(v)) +
                " playable · " +
                recentMbps().toFixed(1) +
                " Mbps received";
      }
      status.hidden = !remote;
      status.disabled = true;
      if (remote) {
        const s = sample(),
          need = Number.isFinite(v.duration)
            ? Math.min(remoteTarget, v.duration - s.time)
            : remoteTarget;
        status.textContent = s.error
          ? "Playback error"
          : s.playable &&
              (s.ahead + 0.08 >= need ||
                (cache?.total && cache.done === cache.total))
            ? "Ready · Waiting for room"
            : "Buffering · " + seconds(s.ahead) + " / " + seconds(need);
      }
      return;
    }
    if (batch && Math.abs(v.currentTime - anchor) > 0.35 && v.readyState > 0) {
      begin();
      return;
    }
    const rows = people().map((p) => inspect(p, now)),
      count = rows.filter((r) => r.ready).length;
    $("health").dataset.level = rows.some(
      (row) => row.s?.error || row.late || row.health === "Low",
    )
      ? "bad"
      : count === rows.length
        ? "good"
        : "pending";
    $("health").title =
      "Room buffer · " + count + " of " + rows.length + " ready";
    if (panel.open) draw(rows, count, now);
    status.hidden = !batch;
    status.disabled = false;
    if (!batch) return;
    status.textContent =
      "Buffering · " + count + "/" + rows.length + " ready · View";
    if (now >= deadline || v.error) {
      cancel();
      notify("Still paused. Check Room buffer or choose a shorter target.");
      return;
    }
    if (rows.length && count === rows.length) play();
  }
  function show() {
    if (!current()?.create) return;
    $("prePlay").checked = enabled();
    panel.showModal();
    tick();
  }
  $("health").onclick = status.onclick = show;
  $("hideHealth").onclick = () => panel.close();
  $("goal").onchange = () => {
    localStorage.bufferGoal = $("goal").value;
    if (batch) begin();
    else tick();
  };
  $("prePlay").onchange = () => {
    localStorage.prePlay = String($("prePlay").checked);
    sync();
  };
  $("warm").onclick = () => (batch ? play() : begin());
  $("cancelWarm").onclick = cancel;
  setInterval(tick, 250);
  return {
    watch,
    state,
    receive,
    active: () => !!batch,
    waiting: () => !!remote,
    enabled,
    resetGoal() {
      $("goal").value = "10";
      if (batch) begin();
    },
    start() {
      if (batch) {
        play();
        return true;
      }
      return current()?.create && enabled() && people().length > 1 && begin();
    },
    show,
    reset() {
      clear();
      trends.clear();
      span = null;
      cache = null;
      lastSent = -Infinity;
      resetStream();
      panel.close();
    },
    people() {
      const ids = new Set(people().map((p) => p.id));
      for (const key of reports.keys()) if (!ids.has(key)) reports.delete(key);
      for (const key of trends.keys()) if (!ids.has(key)) trends.delete(key);
      $("health").hidden = !current()?.create;
    },
  };
}
