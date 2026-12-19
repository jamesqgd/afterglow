import { storedCopies } from "./convert.js";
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
  let timer,
    scan = 0;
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
    $("diskSize").textContent = "Checking…";
    $("diskNote").textContent = "";
    $("diskItems").replaceChildren();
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
    const bytes = (key, val) =>
      val === null ? 0 : 2 * (key.length + val.length);
    const prefs = Object.keys(labels)
      .map((k) => [k, localStorage.getItem(k)])
      .filter(([, v]) => v !== null);
    const categories = [
      {
        title: "Converted videos",
        color: "#ff805f",
        amount: copies?.reduce((sum, c) => sum + c.size, 0),
        note:
          copies === null
            ? "This browser couldn’t report converted files."
            : copies.length
              ? "Dolby conversions include the full video. These local copies are stored without room encryption."
              : "No converted copies. Selecting a video alone doesn’t save a copy.",
        rows: (copies || []).map((c) => {
          const name =
            library.find((m) => m.match === c.key)?.name ||
            history.find((h) => h.match === c.key)?.name ||
            "Movie " + c.key.slice(0, 8);
          return line(
            name +
              " · " +
              new Date(c.lastModified).toLocaleDateString() +
              (c.part ? " · .part" : " · MKV"),
            size(c.size),
          );
        }),
      },
      {
        title: "Watch history",
        color: "#a89afa",
        amount: bytes(storageKey, localStorage.getItem(storageKey)),
        note: history.length
          ? history.length +
            " of 50 entries · Titles, file identifiers, roles, dates and playback positions."
          : "No saved watch history.",
        rows: history.map((h) =>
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
        ),
      },
      {
        title: "Preferences",
        color: "#72d4b4",
        amount: prefs.reduce((s, [k, v]) => s + bytes(k, v), 0),
        note: prefs.length
          ? "Saved settings for this browser or app."
          : "No saved preferences.",
        rows: prefs.map(([k, v]) => line(labels[k], setting(k, v))),
      },
    ];
    const total = categories.reduce((sum, c) => sum + (c.amount || 0), 0);
    $("diskSize").textContent =
      (copies === null ? "Known data · " : "") + size(total);
    $("diskNote").textContent =
      "Includes file sizes and estimates for history and preferences. Excludes the browser cache.";
    for (const c of categories) {
      const detail = element("details"),
        head = element("summary");
      detail.style.setProperty("--key", c.color);
      head.append(
        element("span", c.title),
        element(
          "span",
          c.amount === undefined ? "Unavailable" : size(c.amount),
        ),
      );
      detail.append(head, element("small", c.note), ...c.rows);
      if (c.title === "Watch history" && history.length) {
        const button = element("button", "Manage history");
        button.onclick = () => {
          panel.close();
          $("history").click();
        };
        detail.append(button);
      }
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
