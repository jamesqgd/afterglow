import { b64, bytes, random } from "./storage.js";
const unit = 1048576,
  blockSize = 24576;
const $ = (id) => document.getElementById(id);
export function partSize(size, i) {
  if (
    !Number.isSafeInteger(size) ||
    !Number.isSafeInteger(i) ||
    i < 0 ||
    i * blockSize >= size
  )
    return 0;
  return Math.min(blockSize, size - i * blockSize);
}
export function validOffer(id, m, limit) {
  return (
    typeof id === "string" &&
    /^[a-f0-9-]{36}$/.test(id) &&
    typeof m?.name === "string" &&
    m.name.length <= 255 &&
    Number.isSafeInteger(m.size) &&
    m.size > 0 &&
    m.size <= limit * unit
  );
}
const safe = (s) =>
  s
    .replace(/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/^\.+/, "_")
    .trim() || "file";
const size = (n) =>
  n >= unit
    ? (n / unit).toFixed(2) + " MiB"
    : n >= 1024
      ? (n / 1024).toFixed(1) + " KiB"
      : n + " bytes";
function params(i, iv) {
  return {
    name: "AES-GCM",
    iv,
    additionalData: new TextEncoder().encode("attachment:" + i),
  };
}
export function attachments(current, people, notify, modal, chat, setup) {
  const cards = new Map();
  let active, previous, save;
  function release() {
    if (save) {
      save = null;
      window.Android?.cancelExport?.();
    }
  }
  function stop(c, label) {
    if (active === c) active = null;
    clearTimeout(c.timer);
    c.run = null;
    c.file = null;
    c.key = null;
    c.done = true;
    c.btn.disabled = true;
    c.btn.textContent = label;
    c.bar.hidden = true;
  }
  function clear() {
    $("attach").title = "Attach a file";
    release();
    for (const c of cards.values()) stop(c, "Closed");
    cards.clear();
    previous = undefined;
  }
  function sync(list) {
    const r = current();
    if (!r) return;
    const label = r.limit ? r.limit + " MiB per file" : "Attachments off";
    $("attach").title = label;
    if (previous !== undefined && previous !== r.limit)
      notify("Attachment setting · " + label);
    previous = r.limit;
    for (const c of cards.values()) {
      if (c.done) continue;
      if (c.size > r.limit * unit) stop(c, "Limit changed");
      else if (!list.some((p) => p.id === c.from)) stop(c, "Sender left");
    }
  }
  function settings(parent) {
    const r = current(),
      form = document.createElement("form");
    form.className = "filePolicy";
    if (r.create) {
      form.innerHTML =
        '<label>File limit (MiB)<input type="number" min="0" max="100" required aria-label="File limit in MiB"></label><button>Apply</button><small>1–100 per file. Set 0 to turn sharing off. Lowering stops larger transfers.</small>';
      const field = form.querySelector("input");
      field.value = r.limit;
      form.onsubmit = (e) => {
        e.preventDefault();
        const n = field.valueAsNumber;
        localStorage.attachmentLimit = String(n);
        r.setLimit(n);
      };
    } else
      form.textContent = r.limit
        ? "Attachments up to " + r.limit + " MiB"
        : "Attachments disabled by host";
    parent.append(form);
  }
  $("attach").onclick = () => {
    const r = current();
    if (!r) return setup();
    if (!r.limit) return notify("The host has disabled attachments.");
    const input = document.createElement("input");
    input.type = "file";
    input.onchange = () => {
      const file = input.files[0];
      if (!file || current() !== r) return;
      const id = crypto.randomUUID(),
        attachment = { name: safe(file.name).slice(0, 255), size: file.size };
      if (!validOffer(id, attachment, r.limit))
        return notify("Choose a nonempty file up to " + r.limit + " MiB.");
      modal(
        "Share a file",
        '<strong id="fileName"></strong><small id="fileInfo"></small><button class="primary">Share with room</button>',
        () => {
          if (current() !== r || !validOffer(id, attachment, r.limit))
            throw Error("Room or file limit changed.");
          const msg = { type: "chat", id, text: "Shared a file", attachment };
          chat({ ...msg, from: r.me });
          cards.get(id).file = file;
          r.send(msg);
        },
      );
      $("fileName").textContent = attachment.name;
      $("fileInfo").textContent =
        size(file.size) +
        " · Room members can save a copy while you’re connected. No automatic downloads.";
    };
    input.click();
  };
  function card(p, from, id, m) {
    const r = current();
    if (!r || cards.has(id) || !validOffer(id, m, r.limit)) return;
    const el = document.createElement("span");
    el.className = "attachment";
    el.innerHTML =
      "<b></b><small></small><progress hidden></progress><button></button>";
    const [title, info, bar, btn] = el.children;
    title.textContent = safe(m.name);
    info.textContent = size(m.size);
    bar.max = m.size;
    const own = from === r.me;
    const c = {
      from,
      id,
      size: m.size,
      name: title.textContent,
      bar,
      btn,
      info,
      key: null,
      own,
    };
    cards.set(id, c);
    p.append(el);
    if (cards.size > 300) {
      const first = cards.keys().next().value;
      stop(cards.get(first), "Expired");
      cards.delete(first);
    }
    btn.textContent = own ? "Stop sharing" : "Download";
    btn.onclick = () => {
      if (own) {
        r.send({ type: "file", action: "stop", id });
        stop(c, "Sharing stopped");
        return;
      }
      if (c.run) return cancel(c, "Cancelled");
      if (active || save)
        return notify("Finish or cancel the current transfer first.");
      start(c);
    };
  }
  function cancel(c, label) {
    clearTimeout(c.timer);
    active = null;
    c.run = null;
    c.bar.hidden = true;
    c.btn.textContent = "Retry";
    c.info.textContent = label + " · " + size(c.size);
  }
  function start(c) {
    active = c;
    c.btn.textContent = "Cancel";
    c.bar.hidden = false;
    c.bar.value = 0;
    c.run = {
      id: crypto.randomUUID(),
      next: 0,
      parts: [],
      count: 0,
      pending: new Set(),
    };
    pump(c);
  }
  function pump(c) {
    const run = c.run,
      r = current();
    clearTimeout(c.timer);
    c.timer = setTimeout(() => cancel(c, "Timed out"), 30000);
    while (run.pending.size < 4 && run.next * blockSize < c.size) {
      const i = run.next++;
      run.pending.add(i);
      r.send({
        type: "file",
        action: "get",
        to: c.from,
        id: c.id,
        req: run.id,
        i,
      });
    }
  }
  async function finish(c) {
    const blob = new Blob(c.run.parts, { type: "application/octet-stream" });
    clearTimeout(c.timer);
    c.run = null;
    active = null;
    c.bar.hidden = true;
    c.info.textContent = size(c.size) + " · Received";
    c.btn.textContent = "Download again";
    if (window.Android) {
      save = { id: c.id, blob };
      Android.chooseExport(c.id, c.name);
      return;
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = c.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  window.exportAttachment = async (id, ready) => {
    const job = save;
    if (!job || id !== job.id) return;
    try {
      if (!ready) return notify("Save cancelled.");
      for (let pos = 0; pos < job.blob.size; pos += blockSize) {
        const packet = new Uint8Array(
          await job.blob.slice(pos, pos + blockSize).arrayBuffer(),
        );
        if (save !== job) return;
        if (!Android.writeExport(id, b64(packet))) throw Error();
      }
      if (!Android.finishExport(id)) throw Error();
      notify("File saved.");
    } catch {
      notify("Could not save the file.");
    } finally {
      if (save === job) release();
    }
  };
  async function receive(msg) {
    const r = current(),
      { id, i, action, from, req } = msg,
      c = cards.get(id);
    if (!r || !c || c.done) return;
    if (action === "stop" && from === c.from) return stop(c, "Sharing stopped");
    const length = partSize(c.size, i);
    if (!length || typeof req !== "string" || req.length !== 36) return;
    const run = c.run;
    try {
      if (
        action === "get" &&
        c.own &&
        c.file &&
        people().some((p) => p.id === from)
      ) {
        c.busy ??= new Map();
        if ((c.busy.get(from) || 0) >= 8) return;
        c.busy.set(from, (c.busy.get(from) || 0) + 1);
        try {
          const part = await c.file
            .slice(i * blockSize, i * blockSize + length)
            .arrayBuffer();
          if (part.byteLength !== length) throw Error();
          const iv = random(12),
            data = new Uint8Array(length + 28);
          const key = await (c.key ??= r.derive("file:" + id));
          data.set(iv);
          data.set(
            new Uint8Array(
              await crypto.subtle.encrypt(params(i, iv), key, part),
            ),
            12,
          );
          if (current() === r && !c.done)
            r.send({
              type: "file",
              action: "part",
              id,
              i,
              req,
              to: from,
              data: b64(data),
            });
        } finally {
          c.busy.set(from, c.busy.get(from) - 1);
        }
        return;
      }
      if (!run || req !== run.id || from !== c.from || !run.pending.has(i))
        return;
      if (action === "failed") return cancel(c, "Sender unavailable");
      if (action !== "part" || run.parts[i]) return;
      run.parts[i] = true;
      const data = bytes(msg.data);
      if (data.length !== length + 28) throw Error();
      const key = await (c.key ??= r.derive("file:" + id));
      const plain = await crypto.subtle.decrypt(
        params(i, data.slice(0, 12)),
        key,
        data.slice(12),
      );
      if (c.run !== run) return;
      run.parts[i] = plain;
      run.pending.delete(i);
      run.count += length;
      c.bar.value = run.count;
      c.info.textContent =
        Math.floor((100 * run.count) / c.size) + "% · " + size(c.size);
      if (run.count === c.size) await finish(c);
      else pump(c);
    } catch {
      if (current() !== r) return;
      if (c.own)
        r.send({ type: "file", action: "failed", to: from, id, i, req });
      else if (run && run === c.run) cancel(c, "Transfer failed");
    }
  }
  return {
    card,
    clear,
    receive,
    settings,
    people: sync,
    count: () => cards.size,
  };
}
