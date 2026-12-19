const $ = (id) => document.getElementById(id);
export const storageKey = "afterglow.history.v1";
// Read a bounded sample even for multi-gigabyte files. The digest is a
// matching hint, not a file-integrity guarantee or an encryption key.
export async function identify(file) {
  const sample = 65536;
  const start = Math.max(0, Math.floor((file.size - sample) / 2));
  const data = new Blob([
    String(file.size),
    file.slice(0, sample),
    file.slice(start, start + sample),
    file.slice(-sample),
  ]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await data.arrayBuffer(),
  );
  return Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
export function watchHistory(
  v,
  current,
  room,
  format,
  title,
  modal,
  notify,
  choose,
  library,
  load,
) {
  let last = "",
    warned = false,
    ignored = null;
  const enabled = () => localStorage.watchHistory !== "off";
  function read() {
    try {
      const items = JSON.parse(localStorage.getItem(storageKey) || "[]");
      return items.filter(
        (m) =>
          typeof m.name === "string" &&
          /^[a-f0-9]{64}$/.test(m.match) &&
          Number.isFinite(m.time) &&
          Number.isFinite(m.total) &&
          Number.isFinite(m.date),
      );
    } catch {
      return [];
    }
  }
  function write(items) {
    try {
      if (items.length)
        localStorage.setItem(storageKey, JSON.stringify(items.slice(0, 50)));
      else localStorage.removeItem(storageKey);
      return true;
    } catch {
      if (!warned) notify("Watch history could not be saved on this device.");
      warned = true;
      return false;
    }
  }
  function save() {
    const m = current();
    if (
      !m?.match ||
      !enabled() ||
      ignored === m ||
      v.error ||
      !v.readyState ||
      !Number.isFinite(v.duration) ||
      !v.duration ||
      v.currentTime < 1
    )
      return;
    const time = v.currentTime,
      total = v.duration,
      finished = v.ended || time >= total - 0.5;
    const stamp = m.id + "-" + time + "-" + finished;
    if (last === stamp) return;
    last = stamp;
    const item = {
      name: title(m),
      match: m.match,
      time,
      total,
      finished,
      date: Date.now(),
      role: room() ? (room().create ? "Host" : "Guest") : "Solo",
    };
    write([item, ...read().filter((h) => h.match !== m.match)]);
  }
  function remove(match) {
    const ok = write(match ? read().filter((h) => h.match !== match) : []);
    if (ok && (!match || current()?.match === match)) ignored = current();
    return ok;
  }
  function select(m) {
    if (room() && !room().create) return notify("The host selects videos.");
    save();
    const old = enabled() && m.match && read().find((h) => h.match === m.match);
    const open = (t) => {
      save();
      if (old && !t) remove(m.match);
      load(m, t);
      ignored = null;
      last = "";
    };
    if (!old) return open(0);
    const restartOnly = old.finished || old.time >= old.total - 0.5;
    modal(
      restartOnly ? "Watch again?" : "Resume playback?",
      '<div class="historyTitle"></div><small id="previous"></small><progress id="savedProgress"></progress>' +
        (restartOnly
          ? ""
          : '<button class="primary" id="resumeMovie"></button>') +
        '<button id="restartMovie" type="button">Start from beginning</button>',
      () => open(old.time),
    );
    $("fields").querySelector(".historyTitle").textContent = title(m);
    $("previous").textContent =
      (restartOnly
        ? "Finished"
        : format(old.time) + " of " + format(old.total)) +
      " · " +
      new Date(old.date).toLocaleString() +
      " · " +
      old.role;
    $("savedProgress").max = old.total;
    $("savedProgress").value = old.time;
    if (!restartOnly)
      $("resumeMovie").textContent = "Resume at " + format(old.time);
    $("restartMovie").onclick = () => {
      $("dialog").close();
      open(0);
    };
  }
  function history() {
    save();
    modal(
      "Watch history",
      '<label><input id="remember" type="checkbox"> Remember progress on this device</label><small>Hosts and guests save timestamps here. Reopen a local file to resume. Joining a room follows the host.</small><div id="past"></div><button type="button" id="clearPast">Clear history</button>',
      () => {},
    );
    $("remember").checked = enabled();
    $("remember").onchange = (e) => {
      localStorage.watchHistory = e.target.checked ? "on" : "off";
      notify(e.target.checked ? "Watch history on" : "Watch history paused");
    };
    function draw() {
      const past = $("past"),
        rows = read();
      past.replaceChildren();
      $("clearPast").hidden = !rows.length;
      if (!rows.length) past.textContent = "No movies saved yet.";
      for (const h of rows) {
        const item = document.createElement("div");
        item.className = "historyItem";
        item.innerHTML =
          '<div class="historyTitle"></div><small></small><progress></progress><div class="row"><button type="button"></button><button type="button">Remove</button></div>';
        const [name, meta, bar, actions] = item.children;
        name.textContent = h.name;
        meta.textContent =
          (h.finished ? "Finished · " : "") +
          format(h.time) +
          " / " +
          format(h.total) +
          " · " +
          h.role +
          " · " +
          new Date(h.date).toLocaleString();
        bar.max = h.total;
        bar.value = h.time;
        const local = library.find((m) => m.match === h.match);
        actions.firstChild.textContent = local ? "Open movie" : "Choose file";
        actions.firstChild.hidden = !!room() && !room().create;
        actions.firstChild.onclick = () => {
          $("dialog").addEventListener(
            "close",
            () => {
              if (local) select(local);
            },
            { once: true },
          );
          $("dialog").close();
          if (!local) choose(h.match);
        };
        actions.lastChild.onclick = () => {
          remove(h.match);
          draw();
        };
        past.append(item);
      }
    }
    draw();
    $("clearPast").onclick = () => {
      if ($("clearPast").textContent === "Clear history") {
        $("clearPast").textContent = "Confirm removal of all history";
        return;
      }
      remove();
      draw();
    };
  }
  $("history").onclick = history;
  for (const event of ["pause", "ended", "seeked"])
    v.addEventListener(event, save);
  window.addEventListener("pagehide", save);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) save();
  });
  window.saveWatchProgress = save;
  setInterval(save, 4000);
  return { save, select, read, remove };
}
