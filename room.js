import { random, bytes, b64, chunk } from "./storage.js";
import { validOffer, partSize } from "./files.js";
const encode = (s) => new TextEncoder().encode(s);
export const rtc = { iceServers: settings.iceServers };
export const reconnectWindow = 180000;
const local =
  ["localhost", "127.0.0.1"].includes(location.hostname) &&
  !window.Android &&
  !new URLSearchParams(location.search).has("public");
const options = {
  ...(settings.signaling ||
    (local
      ? {
          host: location.hostname,
          port: Number(location.port),
          path: "/signal",
          secure: location.protocol === "https:",
        }
      : {})),
  config: rtc,
};
// The PeerJS service settings rooms use, for other features that meet a peer.
export const peerOptions = options;
export async function enter(
  password,
  create,
  name,
  ui,
  allow,
  limit = 25,
  recovery = {},
) {
  // A new guest can race the host registering again after a network change.
  // Recovery already has a longer retry loop with its own deadline.
  const attempts = create || recovery.instance ? 1 : 3;
  const started = performance.now();
  for (let n = 1; n <= attempts; n++) {
    if (n > 1) {
      ui.progress?.("No answer yet. Retrying room lookup…");
      await new Promise((resolve) => setTimeout(resolve, 1200 * (n - 1)));
    }
    const report = (message) =>
      ui.progress?.(
        message + (n > 1 ? " · Attempt " + n + " of " + attempts : ""),
      );
    report("Contacting the room service…");
    try {
      return await connectOnce(
        password,
        create,
        name,
        { ...ui, progress: report },
        allow,
        limit,
        recovery,
      );
    } catch (error) {
      if (
        !error.retryLookup ||
        n === attempts ||
        performance.now() - started > 13000
      )
        throw error;
    }
  }
}
async function connectOnce(
  password,
  create,
  name,
  ui,
  allow,
  limit = 25,
  recovery = {},
) {
  const material = await crypto.subtle.importKey(
    "raw",
    encode(password.normalize("NFC")),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: encode("afterglow-v1"),
        iterations: 600000,
        hash: "SHA-256",
      },
      material,
      512,
    ),
  );
  const address =
    "ag-" +
    Array.from(bits.slice(0, 32), (n) => n.toString(16).padStart(2, "0")).join(
      "",
    );
  const base = await crypto.subtle.importKey(
    "raw",
    bits.slice(32),
    "HKDF",
    false,
    ["deriveKey", "deriveBits"],
  );
  const key = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        info: encode("afterglow-control-v1"),
        salt: bits.slice(0, 32),
      },
      base,
      256,
    ),
  );
  bits.fill(0);
  const peers = new Map(),
    pending = new Map();
  const peer = create ? new Peer(address, options) : new Peer(options);
  const me = create ? "host" : recovery.me || crypto.randomUUID();
  const resumeToken = recovery.token || crypto.randomUUID();
  let instance = recovery.instance || (create ? crypto.randomUUID() : null);
  const grants = new Map(recovery.grants || []);
  let roster = [{ id: me, name }],
    closed = false,
    ready = false;
  function seal(obj) {
    const nonce = random(24);
    return (
      b64(nonce) + b64(nacl.secretbox(encode(JSON.stringify(obj)), nonce, key))
    );
  }
  function openBox(data) {
    const raw = nacl.secretbox.open(
      bytes(data.slice(32)),
      bytes(data.slice(0, 32)),
      key,
    );
    if (!raw) throw Error("Authentication failed");
    return JSON.parse(new TextDecoder().decode(raw));
  }
  function send(c, msg) {
    if (c.open) c.send(seal({ ...msg, session: c.session, seq: ++c.sent }));
  }
  function broadcast(msg, except) {
    for (const [id, c] of peers)
      if (id !== except && (!create || !msg.to || msg.to === id)) send(c, msg);
  }
  let guestNumber = recovery.number || 0;
  let clockTimer,
    watchdog,
    offset = 0,
    best = Infinity,
    sampledAt = -Infinity;
  function measure(c) {
    send(c, { type: "ping", start: performance.now() });
  }
  function update() {
    roster = [
      { id: me, name },
      ...[...peers].map(([id, c]) => ({
        id,
        name: c.display,
        control: c.control,
      })),
    ];
    broadcast({ type: "people", roster, limit });
    ui.people(roster);
  }

  const derive = (id) =>
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        info: encode("afterglow-video-v1"),
        salt: encode(id),
      },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  const room = {
    me,
    create,
    recovery() {
      const now = Date.now();
      return {
        me,
        token: resumeToken,
        instance,
        number: guestNumber,
        grants: [...grants]
          .map(([t, g]) => [
            t,
            peers.has(g.id) ? { ...g, until: now + reconnectWindow } : g,
          ])
          .filter(([, g]) => g.until > now),
      };
    },
    get limit() {
      return limit;
    },
    setLimit(n) {
      if (!create || !Number.isInteger(n) || n < 0 || n > 100) return;
      limit = n;
      for (const c of peers.values())
        for (const [id, size] of c.offers)
          if (size > limit * 1048576) c.offers.delete(id);
      update();
    },
    hostTime: () => performance.now() + offset,
    clockReady: () => Number.isFinite(best),
    derive,
    grant(id, v) {
      if (create && peers.has(id)) {
        const c = peers.get(id);
        c.control = v;
        if (c.token) grants.get(c.token).control = v;
        update();
      }
    },
    send: (msg) => broadcast({ ...msg, from: me }),
    close(end = false) {
      if (closed) return;
      if (end && create) broadcast({ type: "ended" });
      clearInterval(clockTimer);
      clearInterval(watchdog);
      closed = true;
      if (end && create) {
        peer.disconnect();
        setTimeout(() => peer.destroy(), 200);
      } else peer.destroy();
      key.fill(0);
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(Error("Disconnected"));
      }
      pending.clear();
    },
    read(m, i) {
      if (create) return chunk(m, i);
      const request = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(request);
          reject(Error("Host timed out."));
        }, 40000);
        pending.set(request, { resolve, reject, timer });
        room.send({ type: "read", id: m.id, i, request });
      });
    },
  };
  return new Promise((resolve, reject) => {
    let phase = "service";
    function joinFailed() {
      if (phase === "service")
        return fail(
          "Couldn’t reach the room service. Check the network or VPN.",
        );
      if (phase === "lookup")
        return fail(
          "No answer from the host. Check the exact code and that the host is still connected.",
          true,
        );
      if (phase === "direct")
        return fail(
          "The host answered, but the direct connection failed. Try another network or VPN route.",
        );
      fail(
        "Connected, but room verification failed. Check the room code and app versions.",
      );
    }
    function fail(reason, retryLookup = false) {
      if (closed) return;
      if (ready) ui.error(reason);
      else {
        clearTimeout(timeout);
        room.close();
        reject(Object.assign(Error(reason), { retryLookup }));
      }
    }
    const timeout = setTimeout(
      () => {
        if (!ready) joinFailed();
      },
      recovery.instance ? 8500 : 20000,
    );
    function success() {
      clearTimeout(timeout);
      if (closed || ready) return;
      ready = true;
      // A network handoff can leave a channel marked open indefinitely.
      // Check authenticated traffic and require a round trip on the guest.
      watchdog = setInterval(() => {
        const now = performance.now();
        for (const c of peers.values()) {
          if (!create && (now - c.lastSeen > 11000 || now - c.lastPong > 18000))
            return fail("Lost connection to the host.");
          if (create && now - c.lastSeen > 25000) c.close();
        }
      }, 1000);
      resolve(room);
    }
    function attach(c) {
      c.sent = c.received = 0;
      if (!create) {
        const pc = c.peerConnection;
        const answered = () => {
          if (!closed && phase === "lookup" && pc.remoteDescription) {
            phase = "direct";
            ui.progress("Host answered · Connecting devices…");
          }
        };
        pc?.addEventListener("signalingstatechange", answered);
        pc?.addEventListener("iceconnectionstatechange", answered);
      } else {
        setTimeout(() => {
          if (!closed && !c.user && c.peerConnection && !c.open)
            ui.notify("Join request received. Still connecting to the guest…");
        }, 4000);
      }
      // Movie chunks and control messages share one ordered channel. Keep
      // control sends immediate and allow only one chunk past the low mark.
      let movieQueue = Promise.resolve();
      async function sendMovie(m, i, request) {
        const channel = c.dataChannel;
        if (!channel || !c.open || closed || ui.snapshot().media.id !== m.id)
          return;
        // Prepare one encrypted block while the preceding one drains.
        const block = new Uint8Array(await chunk(m, i));
        channel.bufferedAmountLowThreshold = 128 * 1024;
        while (
          c.open &&
          !closed &&
          channel.bufferedAmount > channel.bufferedAmountLowThreshold
        ) {
          await new Promise((resolve) => {
            function resume() {
              clearTimeout(timer);
              channel.removeEventListener("bufferedamountlow", resume);
              resolve();
            }
            const timer = setTimeout(resume, 50);
            channel.addEventListener("bufferedamountlow", resume);
          });
        }
        if (!c.open || closed || ui.snapshot().media.id !== m.id) return;
        const packet = new Uint8Array(36 + block.length);
        packet.set(encode(request));
        packet.set(block, 36);
        c.send(packet.buffer);
      }
      c.on("open", () => {
        if (!create && !closed) {
          phase = "verify";
          ui.progress("Devices connected · Verifying room…");
        }
        c.challenge = b64(random(24));
        c.send(
          seal({ type: create ? "host" : "guest", challenge: c.challenge }),
        );
      });
      c.on("close", () => {
        if (closed) return;
        if (!create)
          return ready ? fail("The host disconnected.") : joinFailed();
        if (peers.get(c.user) === c) {
          if (c.token) grants.get(c.token).until = Date.now() + reconnectWindow;
          peers.delete(c.user);
          update();
        }
      });
      c.on("error", () => c.close());
      c.on("data", async (data) => {
        if (closed || (c.user && peers.get(c.user) !== c)) return;
        try {
          if (typeof data !== "string") {
            if (create || !ready) return;
            const buf = new Uint8Array(data),
              id = new TextDecoder().decode(buf.slice(0, 36)),
              p = pending.get(id);
            if (p) {
              pending.delete(id);
              clearTimeout(p.timer);
              p.resolve(buf.slice(36));
            }
            return;
          }
          const msg = openBox(data);
          if (!c.session) {
            if (msg.type !== (create ? "guest" : "host")) return c.close();
            c.session = create
              ? c.challenge + msg.challenge
              : msg.challenge + c.challenge;
            send(c, {
              type: "auth",
              me,
              name,
              instance,
              token: create ? undefined : resumeToken,
              role: create ? "host" : "guest",
            });
            return;
          }
          if (msg.session !== c.session || msg.seq !== ++c.received)
            return c.close();
          c.lastSeen = performance.now();
          if (!c.user) {
            if (instance && msg.instance && instance !== msg.instance)
              return c.close();
            if (!create && instance && msg.instance !== instance)
              return c.close();
            if (
              msg.type !== "auth" ||
              typeof msg.me !== "string" ||
              !msg.me ||
              typeof msg.name !== "string" ||
              !msg.name.trim() ||
              msg.role !== (create ? "guest" : "host") ||
              msg.me === me
            )
              return c.close();
            if (!create) instance = msg.instance;
            const token =
              create && typeof msg.token === "string" && msg.token.length === 36
                ? msg.token
                : null;
            const grant = token && grants.get(token);
            const stale = peers.get(msg.me);
            // Never evict by name or id alone. Require the existing instance
            // and private resume token, including when the room is full.
            if (grant && grant.id !== msg.me) return c.close();
            if (
              stale &&
              (!create ||
                !grant ||
                stale.token !== token ||
                msg.instance !== instance)
            )
              return c.close();
            if (!stale && peers.size >= 7) return c.close();
            const previous =
              grant && (stale || grant.until > Date.now()) ? grant : null;
            c.token = token;
            c.control = previous ? previous.control : allow;
            c.offers = new Map();
            c.user = msg.me;
            const number = create ? previous?.number || ++guestNumber : 0;
            c.display = create
              ? "#" + number + " " + msg.name.slice(0, 22)
              : msg.name.slice(0, 22);
            if (token)
              grants.set(token, {
                control: c.control,
                id: c.user,
                number,
                until: Date.now() + reconnectWindow,
              });
            peers.set(c.user, c);
            stale?.close();
            if (create) {
              update();
              send(c, { type: "media", ...ui.snapshot() });
            } else {
              c.lastPong = performance.now();
              success();
              measure(c);
              clockTimer = setInterval(() => measure(c), 4000);
            }
            return;
          }
          if (!create && msg.type === "ended") {
            ui.ended?.();
            return;
          }
          if (create && msg.type === "ping") {
            send(c, { type: "pong", start: msg.start, at: performance.now() });
            return;
          }
          if (!create && msg.type === "pong") {
            const now = performance.now(),
              rtt = now - msg.start;
            c.lastPong = now;
            if (
              Number.isFinite(msg.at) &&
              rtt >= 0 &&
              rtt < 5000 &&
              (rtt < best || now - sampledAt > 60000)
            ) {
              offset = msg.at - (now + msg.start) / 2;
              best = rtt;
              sampledAt = now;
            }
            return;
          }
          if (create) {
            msg.from = c.user;
            if (msg.type === "buffer" || msg.type === "health" || msg.type === "cannotplay") {
              ui.receive(msg);
              return;
            }
            if (msg.type === "chat" && msg.attachment) {
              if (
                !validOffer(msg.id, msg.attachment, limit) ||
                c.offers.has(msg.id)
              )
                return;
              c.offers.set(msg.id, msg.attachment.size);
              if (c.offers.size > 300)
                c.offers.delete(c.offers.keys().next().value);
            }
            if (msg.type === "file") {
              if (!["get", "part", "stop", "failed"].includes(msg.action))
                return;
              if (msg.action !== "stop" && typeof msg.to !== "string") return;
              if (msg.action === "part") {
                const size = c.offers.get(msg.id);
                const expected = partSize(size, msg.i);
                if (
                  !expected ||
                  typeof msg.data !== "string" ||
                  msg.data.length !== 4 * Math.ceil((expected + 28) / 3)
                )
                  return;
              }
              if (msg.action === "stop") {
                delete msg.to;
                c.offers.delete(msg.id);
              }
              broadcast(msg, c.user);
              if (!msg.to || msg.to === me) ui.receive(msg);
              return;
            }
            if (msg.type === "read") {
              const m = ui.snapshot().media;
              if (
                !m.id ||
                m.id !== msg.id ||
                typeof msg.request !== "string" ||
                msg.request.length !== 36
              )
                return;
              const { i, request } = msg;
              movieQueue = movieQueue
                .then(() => sendMovie(m, i, request))
                .catch((e) => ui.notify(e.message));
              return;
            }
            if (msg.type === "subtitles") {
              if (Number.isSafeInteger(msg.track) && typeof msg.id === "string")
                ui.receive(msg);
              return;
            }
            if (msg.type === "sync" && !c.control) return;
            if (msg.type === "sync") {
              delete msg.to;
              ui.receive(msg);
              return;
            }
            if (
              !["chat", "reaction", "burst", "sync", "signal", "call"].includes(
                msg.type,
              )
            )
              return;
            if (msg.type === "burst") {
              const now = performance.now();
              if (now - (c.lastReaction ?? -Infinity) < 120) return;
              c.lastReaction = now;
            }
            broadcast(msg, c.user);
          } else if (msg.type === "people") {
            if (
              Number.isInteger(msg.limit) &&
              msg.limit >= 0 &&
              msg.limit <= 100
            )
              limit = msg.limit;
            ui.people(msg.roster);
            return;
          }
          if (!msg.to || msg.to === me) ui.receive(msg);
        } catch {
          c.close();
        }
      });
    }
    peer.on("open", () => {
      if (closed) return;
      if (create) success();
      else {
        phase = "lookup";
        ui.progress("Room service connected · Looking for the host…");
        attach(peer.connect(address, { reliable: true }));
      }
    });
    peer.on("connection", (c) => (create ? attach(c) : c.close()));
    peer.on("disconnected", () => fail("Room signaling disconnected."));
    peer.on("error", (e) => {
      if (ready && create && e.type === "peer-unavailable") return;
      if (
        !ready &&
        !create &&
        e.type === "peer-unavailable" &&
        phase === "lookup"
      )
        return fail(
          "Room not found. Confirm the host has created the room and share the exact code again.",
          true,
        );
      if (
        !ready &&
        (e.type === "webrtc" ||
          e.type === "network" ||
          e.type === "server-error" ||
          e.type === "socket-error")
      )
        return joinFailed();
      fail(
        e.type === "unavailable-id"
          ? "Room already exists. Choose another code."
          : e.type === "peer-unavailable"
            ? "Room not found. Check the code."
            : "Connection error: " + e.type,
      );
    });
  });
}
