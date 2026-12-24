import { storedCopies, deleteCopy } from "./convert.js";
import { storageKey } from "./history.js";
import { bufferBytes } from "./storage.js";

const $ = (id) => document.getElementById(id);
const labels = {
  nick: "Display name",
  volume: "Volume",
  overlay: "Chat overlay",
  bursts: "Floating reactions",
  control: "Guest controls by default",
  attachmentLimit: "Chat file limit",
  autoBuffer: "Pause for buffering",
  prePlay: "Pre-buffer before play",
  bufferGoal: "Buffer target",
  watchHistory: "Watch history",
  autoLandscape: "Auto landscape",
};
function size(n) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return (
    n.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " " + units[i]
  );
}
function setting(key, value) {
  switch (key) {
    case "nick":
      return value;
    case "volume":
      return Math.round(Number(value) * 100) + "%";
    case "attachmentLimit":
      return value + " MiB";
    case "bufferGoal":
      return value + " seconds";
    default:
      return ["true", "on"].includes(value) ? "On" : "Off";
  }
}
function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function line(left, right) {
  const row = element("div");
  row.className = "diskLine";
  row.append(element("span", left), element("span", right));
  return row;
}
function position(seconds) {
  return (
    Math.floor(seconds / 60) +
    ":" +
    String(Math.floor(seconds % 60)).padStart(2, "0")
  );
}
export function storageMenu(library, journal, session) {
  const panel = $("storagePanel");
  const confirm = $("diskConfirm"),
    result = $("diskResult");
  let timer,
    scan = 0;
  function action(label, title, warning, run, verb = "Delete") {
    const button = element("button", label);
    button.className = "diskAction";
    button.onclick = () => {
      $("diskQuestion").textContent = title;
      $("diskWarning").textContent = warning;
      const proceed = $("diskProceed");
      proceed.textContent = verb;
      proceed.onclick = async () => {
        proceed.disabled = $("diskCancel").disabled = true;
        confirm.oncancel = (e) => e.preventDefault();
        proceed.textContent = "Working…";
        let message;
        try {
          message = await run();
        } catch {
          message =
            "Couldn’t finish. Review the remaining items and try again.";
        } finally {
          proceed.disabled = $("diskCancel").disabled = false;
          confirm.oncancel = null;
          confirm.close();
        }
        await refresh();
        result.textContent = message;
        result.scrollIntoView({ block: "nearest" });
      };
      confirm.showModal();
    };
    return button;
  }
  $("diskCancel").onclick = () => confirm.close();
  confirm.onclose = () => {
    $("diskProceed").onclick = null;
    $("diskQuestion").textContent = $("diskWarning").textContent = "";
  };
  function item(row, button) {
    const box = element("div");
    box.className = "diskEntry";
    if (button.tagName === "BUTTON")
      button.setAttribute(
        "aria-label",
        button.textContent + " " + row.firstChild.textContent,
      );
    box.append(row, button);
    return box;
  }
  function copyAction(list, name) {
    const total = size(list.reduce((sum, x) => sum + x.size, 0));
    return action(
      name ? "Delete" : "Delete unused copies",
      name
        ? "Delete converted copy?"
        : "Delete " + list.length + " unused copies?",
      (name ? name + " · " : "") +
        total +
        " will be removed from this device and the video library. Original files and watch history stay. Playing the original may require converting it again.",
      async () => {
        let count = 0,
          freed = 0;
        for (const copy of list) {
          try {
            const filename = await deleteCopy(copy, session().inUse);
            session().removed(filename);
            count++;
            freed += copy.size;
          } catch {
            /* A changed or locked copy is left untouched. */
          }
        }
        return (
          "Deleted " +
          count +
          " of " +
          list.length +
          " · " +
          size(freed) +
          " removed." +
          (count < list.length
            ? " Some files changed or are in use. Close other tabs and retry."
            : "")
        );
      },
    );
  }
  function historyAction(h) {
    return action(
      h ? "Delete" : "Clear history",
      h ? "Delete watch entry?" : "Clear all watch history?",
      (h
        ? h.name + " will be removed. "
        : "All saved titles and playback positions will be removed. ") +
        "Videos and converted copies stay on this device.",
      () => {
        if (!journal.remove(h?.match)) throw Error();
        return h ? "Watch entry deleted." : "Watch history cleared.";
      },
      h ? "Delete" : "Clear history",
    );
  }
  function resetAction(entries, key) {
    const enablesHistory = entries.some(
      ([k, v]) => k === "watchHistory" && v === "off",
    );
    return action(
      key ? "Reset" : "Reset preferences",
      key
        ? "Reset " + labels[key].toLowerCase() + "?"
        : "Reset saved preferences?",
      "Removes " +
        (key ? "this saved setting" : "all saved Afterglow settings") +
        " on this device." +
        (entries.some(([k]) => k === "volume" || k === "nick")
          ? " Current volume and room identity stay until reload."
          : "") +
        (enablesHistory ? " This turns watch history back on." : ""),
      () => {
        const keys = entries.map(([k]) => k);
        for (const k of keys) localStorage.removeItem(k);
        session().resetSettings(keys);
        return key ? labels[key] + " reset." : "Saved preferences reset.";
      },
      "Reset",
    );
  }
  function live() {
    const { active, messages, attachments } = session();
    const n = library.filter((m) => m.url).length;
    $("liveStorage").replaceChildren(
      line("Encrypted video cache", size(bufferBytes())),
      line("Local files open", String(n)),
    );
    if (active)
      $("liveStorage").append(
        line("Recent messages", String(messages)),
        line("Attachment cards", String(attachments)),
      );
  }
  async function refresh() {
    const generation = ++scan;
    const expanded = new Set(
      [...$("diskItems").querySelectorAll("details[open]")].map(
        (d) => d.dataset.title,
      ),
    );
    result.textContent = "";
    $("diskSize").textContent = "Checking…";
    $("diskNote").textContent = "";
    $("diskBar").replaceChildren();
    $("originUsage").textContent = "";
    live();
    const [copies, estimate] = await Promise.all([
      storedCopies().catch(() => null),
      Promise.resolve()
        .then(() => navigator.storage.estimate())
        .catch(() => null),
    ]);
    if (generation !== scan || !panel.open) return;
    const history = journal.read();
    const inUse = (c) => session().inUse(c.key + (c.part ? ".part" : "." + (c.ext === "mp4" ? "mp4" : "mkv")));
    const unused = (copies || []).filter((c) => !inUse(c));
    const bytes = (key, val) =>
      val === null ? 0 : 2 * (key.length + val.length);
    const prefs = Object.keys(labels)
      .map((k) => [k, localStorage.getItem(k)])
      .filter(([, v]) => v !== null);
    const categories = [
      {
        title: "Converted videos",
        bulk: unused.length > 1 ? copyAction(unused) : null,
        color: "#ff805f",
        amount: copies?.reduce((sum, c) => sum + c.size, 0),
        note:
          copies === null
            ? "This browser couldn’t report converted files."
            : copies.length
              ? "Converted copies contain the full video without room encryption." +
                (unused.length < copies.length
                  ? " Switch movies to delete the current copy."
                  : "")
              : "No converted copies. Selecting a video alone doesn’t save a copy.",
        rows: (copies || []).map((c) => {
          const name =
            library.find((m) => m.match === c.key)?.name ||
            history.find((h) => h.match === c.key)?.name ||
            "Movie " + c.key.slice(0, 8);
          return item(
            line(
              name +
                " · " +
                new Date(c.lastModified).toLocaleDateString() +
                (c.part ? " · .part" : c.ext === "mp4" ? " · MP4" : " · MKV"),
              size(c.size),
            ),
            inUse(c) ? element("small", "In use") : copyAction([c], name),
          );
        }),
      },
      {
        title: "Watch history",
        bulk:
          localStorage.getItem(storageKey) !== null ? historyAction() : null,
        color: "#a89afa",
        amount: bytes(storageKey, localStorage.getItem(storageKey)),
        note: history.length
          ? history.length +
            " of 50 entries · Titles, file identifiers, roles, dates and playback positions."
          : "No saved watch history.",
        rows: history.map((h) =>
          item(
            line(
              h.name +
                " · " +
                h.role +
                " · " +
                new Date(h.date).toLocaleDateString(),
              h.finished
                ? "Finished"
                : position(h.time) + " / " + position(h.total),
            ),
            historyAction(h),
          ),
        ),
      },
      {
        title: "Preferences",
        bulk: prefs.length ? resetAction(prefs) : null,
        color: "#72d4b4",
        amount: prefs.reduce((s, [k, v]) => s + bytes(k, v), 0),
        note: prefs.length
          ? "Saved settings for this browser or app."
          : "No saved preferences.",
        rows: prefs.map(([k, v]) =>
          item(line(labels[k], setting(k, v)), resetAction([[k, v]], k)),
        ),
      },
    ];
    const total = categories.reduce((sum, c) => sum + (c.amount || 0), 0);
    $("diskSize").textContent =
      (copies === null ? "Known data · " : "") + size(total);
    $("diskNote").textContent =
      "Choose a category to manage saved data. History and preference sizes are estimates. Browser cache excluded.";
    $("diskItems").replaceChildren();
    for (const c of categories) {
      const detail = element("details"),
        head = element("summary");
      detail.dataset.title = c.title;
      detail.open = expanded.has(c.title);
      detail.style.setProperty("--key", c.color);
      head.append(
        element("span", c.title),
        element(
          "span",
          c.amount === undefined ? "Unavailable" : size(c.amount),
        ),
      );
      detail.append(head, element("small", c.note));
      const actions = element("div");
      actions.className = "diskActions";
      if (c.bulk) actions.append(c.bulk);
      if (c.title === "Watch history" && history.length) {
        const button = element("button", "History settings");
        button.onclick = () => {
          panel.close();
          $("history").click();
        };
        actions.append(button);
      }
      detail.append(actions, ...c.rows);
      $("diskItems").append(detail);
      if (c.amount) {
        const segment = element("div");
        segment.style.background = c.color;
        segment.style.flexGrow = String(c.amount / total);
        $("diskBar").append(segment);
      }
    }
    $("originUsage").textContent =
      Number.isFinite(estimate?.usage) && Number.isFinite(estimate.quota)
        ? "Browser estimate for " +
          location.host +
          " · " +
          size(estimate.usage) +
          " used of " +
          size(estimate.quota) +
          " allowed. This can include other apps on the same host and exclude local settings."
        : "This browser doesn’t report a storage quota.";
  }
  $("storageMenu").onclick = () => {
    panel.showModal();
    panel.scrollTop = 0;
    refresh();
    clearInterval(timer);
    timer = setInterval(live, 1000);
  };
  $("closeStorage").onclick = () => panel.close();
  $("rescan").onclick = refresh;
  panel.onclose = () => {
    clearInterval(timer);
    scan++;
    $("diskItems").replaceChildren();
  };
}
