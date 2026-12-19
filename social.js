const $ = (id) => document.getElementById(id);
const groups = {
  Faces:
    "😀 😃 😄 😅 😂 🤣 🥹 🥰 😍 🤩 😘 😇 😏 😎 😬 🙃 🤨 🧐 🤓 😮 🤯 😱 😭 🥲 😴 🤫 🫣 🫠 😈 💀",
  Love: "❤️ 🧡 💛 💚 💙 💜 🩷 🖤 🤍 🤎 💕 💞 💓 💗 💘 💖 💝 💔 ❤️‍🔥 ❤️‍🩹 😻 🫶 😽 🌹 💐",
  Hype: "🔥 👏 🙌 💯 👍 👎 🤝 🤌 🤞 🫡 🤙 🤘 💪 ✌️ 👀 🎉 🎊 🎈 🚀 ✨ ⭐ ⚡ 🏆 🥇 👑",
  Movies:
    "🍿 🎬 🎥 📺 🎞️ 🎭 🥤 🍕 🍟 🍔 🌮 🍫 🍩 🍻 🥂 🕶️ 🦸 🦹 👻 👽 🤖 🦖 🐰 🐈 🐶",
};
const quick = ["❤️", "😂", "😮", "😭", "🔥", "👏"];
function button(text, title, action) {
  const b = document.createElement("button");
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.textContent = text;
  b.onclick = action;
  return b;
}
const validId = (s) => typeof s === "string" && /^[a-zA-Z0-9]{4,64}$/.test(s);
function parseLink(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return;
    const match = /^(www\.)?giphy\.com$/.test(url.hostname)
      ? url.pathname.match(
          /^\/(?:gifs|stickers|embed)\/(?:[^/]*-)?([a-zA-Z0-9]+)\/?$/,
        )
      : /^media\d*\.giphy\.com$/.test(url.hostname)
        ? url.pathname.match(/^\/media\/(?:[^/]+\/)?([a-zA-Z0-9]+)\/[^/]+$/)
        : null;
    if (validId(match?.[1])) return match[1];
  } catch {}
}
function image(id, alt, preview = false) {
  const img = new Image();
  img.referrerPolicy = "no-referrer";
  img.alt = alt;
  img.loading = "lazy";
  img.src =
    "https://media.giphy.com/media/" +
    id +
    "/" +
    (preview ? "200w" : "giphy") +
    ".gif";
  return img;
}
export function social(current, notify, sendChat, setup) {
  const picker = $("picker"),
    input = $("message"),
    messages = new Map();
  let mode,
    abort,
    last = -Infinity,
    key = window.Android ? settings.androidGiphyKey : settings.webGiphyKey;
  function close() {
    abort?.abort();
    picker.hidden = true;
    picker.replaceChildren();
    mode = null;
    $("emojiMenu").setAttribute("aria-expanded", "false");
    $("gifMenu").setAttribute("aria-expanded", "false");
  }
  function open(kind, label) {
    if (mode === kind) {
      close();
      return false;
    }
    close();
    mode = kind;
    picker.hidden = false;
    const top = document.createElement("div");
    top.className = "pickerTitle";
    top.append(label, button("×", "Close menu", close));
    picker.append(top);
    if (kind === "emoji" || kind === "gif")
      $(kind + "Menu").setAttribute("aria-expanded", "true");
    return true;
  }
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest("#picker,#emojiMenu,#gifMenu,.reactBtn")) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
  });
  $("emojiMenu").onclick = () => {
    if (!open("emoji", "Add emoji")) return;
    const tabs = document.createElement("div"),
      grid = document.createElement("div");
    tabs.className = "emojiTabs";
    grid.className = "emojiGrid";
    picker.append(tabs, grid);
    for (const [label, list] of Object.entries(groups)) {
      const tab = button(label, label, () => {
        for (const t of tabs.children)
          t.setAttribute("aria-pressed", String(tab === t));
        grid.replaceChildren(
          ...list.split(" ").map((emoji) =>
            button(emoji, "Insert " + emoji, () => {
              if (
                input.value.length -
                  input.selectionEnd +
                  input.selectionStart +
                  emoji.length >
                500
              )
                return notify("Message is full.");
              input.setRangeText(
                emoji,
                input.selectionStart,
                input.selectionEnd,
                "end",
              );
              close();
              input.focus();
            }),
          ),
        );
      });
      tabs.append(tab);
    }
    tabs.firstChild.click();
  };
  $("gifMenu").onclick = () => {
    if (!current()) return setup();
    if (!open("gif", "Powered by GIPHY")) return;
    const form = document.createElement("form");
    form.innerHTML =
      '<label>GIF link or search<input placeholder="Paste a GIPHY link or search" maxlength="600" autocomplete="off" required></label><button type="submit">Preview</button>';
    const field = form.querySelector("input"),
      submit = form.querySelector("button");
    const note = document.createElement("small"),
      results = document.createElement("div");
    results.className = "gifResults";
    note.textContent =
      "Preview and search contact GIPHY. Tap a result to share its GIF link with the room.";
    picker.append(form, note);
    if (!key) {
      const details = document.createElement("details");
      details.innerHTML =
        '<summary>Enable search with a GIPHY key</summary><input type="password" autocomplete="off" aria-label="GIPHY API key" placeholder="API key for this session">';
      details.querySelector("input").oninput = (e) =>
        (key = e.target.value.trim());
      picker.append(details);
    }
    picker.append(results);
    field.oninput = () =>
      (submit.textContent = field.value.trim().startsWith("https:")
        ? "Preview"
        : "Search");
    function result(id, title) {
      const b = button("", "Send " + title, () => {
        close();
        sendChat("GIF · GIPHY", id);
      });
      const img = image(id, title, true);
      img.onerror = () => {
        b.disabled = true;
        b.textContent = "Unavailable";
      };
      b.append(img);
      results.append(b);
    }
    form.onsubmit = async (e) => {
      e.preventDefault();
      abort?.abort();
      results.replaceChildren();
      const q = field.value.trim(),
        id = parseLink(q);
      if (id) return result(id, "GIF");
      if (!q || q.includes("://")) {
        results.textContent = "Use a full giphy.com GIF page or media link.";
        return;
      }
      if (!key) {
        picker.querySelector("details").open = true;
        results.textContent =
          "Search needs an API key. You can also paste a GIPHY link.";
        return;
      }
      const controller = (abort = new AbortController());
      results.textContent = "Searching…";
      try {
        const url = new URL("https://api.giphy.com/v1/gifs/search");
        url.search = new URLSearchParams({
          api_key: key,
          q: q.slice(0, 50),
          limit: 12,
          rating: "pg-13",
        });
        const res = await fetch(url, {
          credentials: "omit",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
        });
        if (!res.ok) throw Error();
        const data = await res.json();
        if (controller.signal.aborted) return;
        results.replaceChildren();
        for (const item of data.data)
          if (validId(item.id)) result(item.id, item.title || "GIF");
        if (!results.childElementCount)
          results.textContent = "No matches. Try another search.";
      } catch {
        if (!controller.signal.aborted)
          results.textContent =
            "Search unavailable. Check your key or paste a link.";
      }
    };
    field.focus();
  };
  function burst(emoji) {
    if (localStorage.bursts === "off") return;
    const layer = $("bursts"),
      el = document.createElement("span");
    if (layer.childElementCount >= 12) layer.firstChild.remove();
    el.textContent = emoji;
    el.style.right = 4 + Math.random() * 18 + "%";
    layer.append(el);
    setTimeout(() => el.remove(), 2200);
  }
  function receive({ from, type, id, emoji }) {
    if (!quick.includes(emoji) && emoji !== null) return;
    if (type === "burst") {
      if (emoji) burst(emoji);
      return;
    }
    const entry = messages.get(id);
    if (!entry) return;
    const { votes, chips } = entry;
    if (emoji) votes.set(from, emoji);
    else votes.delete(from);
    const bottom =
      $("feed").scrollHeight - $("feed").scrollTop - $("feed").clientHeight <
      36;
    chips.replaceChildren();
    for (const icon of quick) {
      const count = [...votes.values()].filter((v) => v === icon).length;
      if (!count) continue;
      const mine = votes.get(current().me) === icon;
      const chip = button(
        icon + " " + count,
        (mine ? "Remove " : "React with ") + icon,
        () => vote(id, icon),
      );
      chip.setAttribute("aria-pressed", String(mine));
      chips.append(chip);
    }
    if (bottom) $("feed").scrollTop = $("feed").scrollHeight;
  }
  function emit(msg) {
    const r = current();
    if (!r) return;
    if (msg.type === "burst") {
      if (performance.now() - last < 180) return;
      last = performance.now();
    }
    r.send(msg);
    receive({ ...msg, from: r.me });
  }
  function vote(id, emoji) {
    close();
    if (messages.has(id) && current())
      emit({
        type: "reaction",
        id,
        emoji:
          messages.get(id).votes.get(current().me) === emoji ? null : emoji,
      });
  }
  function decorate(p, id, gif) {
    if (typeof id !== "string" || id.length !== 36 || messages.has(id)) return;
    const chips = document.createElement("span");
    chips.className = "chips";
    messages.set(id, { votes: new Map(), chips });
    if (validId(gif)) {
      const load = button(
        "Load GIF from GIPHY",
        "Load external image from GIPHY",
        () => {
          if (load.querySelector("img")) {
            load.textContent = "Load GIF from GIPHY";
            return;
          }
          const img = image(gif, "GIPHY animation");
          img.onerror = () => (load.textContent = "Unavailable · Retry");
          load.replaceChildren(img, "Hide GIF");
        },
      );
      load.className = "gifLoad";
      p.append(load);
    }
    const react = button("♡", "React to message", () => {
      if (!open(id, "React to message")) return;
      const row = document.createElement("div");
      row.className = "reactionRow";
      for (const emoji of quick)
        row.append(button(emoji, "React with " + emoji, () => vote(id, emoji)));
      picker.append(row);
    });
    react.className = "reactBtn";
    p.append(react, chips);
    let tapped = 0;
    p.onpointerup = (e) => {
      if (e.target.closest("button")) return;
      if (tapped && performance.now() - tapped < 350) {
        vote(id, "❤️");
        tapped = 0;
      } else tapped = performance.now();
    };
    if (messages.size > 300) {
      const oldest = messages.keys().next().value;
      messages.get(oldest).chips.parentElement.remove();
      messages.delete(oldest);
    }
    $("feed").scrollTop = $("feed").scrollHeight;
  }
  for (const parent of [$("quick"), $("fullReactions")]) {
    for (const emoji of quick)
      parent.append(
        button(emoji, "Send live " + emoji, () =>
          emit({ type: "burst", emoji }),
        ),
      );
  }
  const mute = button("", "", () => {
    localStorage.bursts = localStorage.bursts === "off" ? "on" : "off";
    refresh();
    $("bursts").replaceChildren();
    notify(mute.title);
  });
  function refresh() {
    const off = localStorage.bursts === "off";
    mute.innerHTML = off
      ? '<i data-lucide="eye-off"></i>'
      : '<i data-lucide="eye"></i>';
    lucide.createIcons();
    mute.title = off ? "Live reactions hidden" : "Live reactions visible";
    mute.setAttribute(
      "aria-label",
      off ? "Show live reactions" : "Hide live reactions",
    );
    mute.setAttribute("aria-pressed", String(!off));
  }
  refresh();
  $("quick").append(mute);
  return {
    refresh,
    close,
    receive,
    decorate,
    votes(id) {
      return [...(messages.get(id)?.votes || [])];
    },
    show(chat) {
      close();
      $("quick").hidden = !current() || !chat;
      $("fullReactions").hidden = !current();
    },
    clear() {
      messages.clear();
      $("bursts").replaceChildren();
      last = -Infinity;
      close();
    },
  };
}
