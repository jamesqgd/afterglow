const $ = (id) => document.getElementById(id);
export function bufferingGuard(
  v,
  current,
  roster,
  mediaId,
  notify,
  sendState,
  refill,
) {
  const stalled = new Set();
  let held = false,
    started = null,
    recovered = null,
    reported = false,
    desired = false,
    remoteHold = false;
  const banner = document.createElement("div"),
    label = document.createElement("span"),
    keep = document.createElement("button");
  banner.id = "hold";
  banner.hidden = true;
  keep.textContent = "Keep paused";
  banner.append(label, keep);
  $("stage").append(banner);
  const names = () =>
    roster()
      .filter((p) => stalled.has(p.id))
      .map((p) => p.name)
      .join(", ");
  function draw() {
    banner.hidden = !held;
    label.textContent = "Waiting for " + names();
    for (const row of $("members").querySelectorAll("[data-member]"))
      row.classList.toggle("stalled", stalled.has(row.dataset.member));
  }
  function manual() {
    if (!held) return;
    held = false;
    draw();
    if (current()?.create) sendState();
  }
  keep.onclick = () => {
    manual();
    notify("Playback will stay paused.");
  };
  function check() {
    const r = current();
    if (!r?.create) return;
    if (
      !held &&
      stalled.size &&
      !v.paused &&
      localStorage.autoBuffer === "true"
    ) {
      held = true;
      v.pause();
      sendState();
    } else if (held && !stalled.size) {
      held = false;
      if (v.paused && !v.ended && !refill()) {
        v.play()
          .then(() => {
            if (current() === r) sendState();
          })
          .catch(() => notify("Press play to resume."));
      }
    }
    draw();
  }
  function status({ from, id, on }) {
    if (
      !current()?.create ||
      id !== mediaId() ||
      typeof on !== "boolean" ||
      stalled.has(from) === on
    )
      return;
    const person = roster().find((p) => p.id === from);
    if (!person) return;
    if (on) stalled.add(from);
    else stalled.delete(from);
    notify(person.name + (on ? " is buffering…" : " is ready again."));
    check();
  }
  function people(list) {
    for (const id of stalled)
      if (!list.some((p) => p.id === id)) stalled.delete(id);
    check();
  }
  function reset() {
    held = remoteHold = desired = reported = false;
    started = recovered = null;
    stalled.clear();
    draw();
  }
  function report(on) {
    if (on === reported) return;
    reported = on;
    current()?.send({ type: "buffer", id: mediaId(), on, to: "host" });
  }
  function observe() {
    const r = current();
    if (!r || r.create) return;
    const now = performance.now();
    if (!desired && !remoteHold && !reported) {
      started = recovered = null;
      report(false);
      return;
    }
    const stuck = v.seeking || v.readyState < 3 || !!v.error;
    if (stuck) {
      started ??= now;
      recovered = null;
      if (now - started >= 2000) report(true);
    } else {
      started = null;
      recovered ??= now;
      if (now - recovered >= 750) report(false);
    }
  }
  setInterval(observe, 250);
  function setting(parent) {
    if (!current()?.create) return;
    const opt = document.createElement("label");
    opt.className = "bufferOpt";
    opt.innerHTML =
      '<input type="checkbox" id="autoBuffer"> Pause for buffering<small>Wait after a 2-second stall. Resume when everyone is ready.</small>';
    const field = opt.firstChild;
    field.checked = localStorage.autoBuffer === "true";
    field.onchange = () => {
      localStorage.autoBuffer = String(field.checked);
      if (!field.checked) manual();
      else check();
      notify(
        field.checked ? "Pause for buffering on" : "Pause for buffering off",
      );
    };
    parent.append(opt);
  }
  return {
    manual,
    status,
    people,
    reset,
    setting,
    held: () => held,
    watch(s) {
      if (current()?.create) return;
      desired = s.playing;
      remoteHold = !!s.held && !s.playing;
      if (remoteHold) v.preload = "auto";
      observe();
    },
  };
}
