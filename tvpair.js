// Sending a room code to a TV stick without a keyboard on the TV.
//
// The TV registers a random one-time peer on the same PeerJS service the rooms
// use and shows a QR code for  <site>/#tv=<peer id>.<key> . The key is 32 random
// bytes in the URL fragment, which browsers never send to any server. Everything
// on the channel is sealed with it (NaCl secretbox, like room messages), so:
//   - the TV proves it is the screen the key came from before the code is sent,
//   - only someone who saw the TV's screen can send it a code,
//   - the code is never typed on the TV and never travels unsealed.
// The same helpers run on the stick (receiver/lib/tvpair.js is a copy).
import { peerOptions } from "./room.js";
import { b64, bytes, random } from "./storage.js";

const enc = (s) => new TextEncoder().encode(s);
const dec = (a) => new TextDecoder().decode(a);
const fromUrl = (s) => bytes(s.replace(/-/g, "+").replace(/_/g, "/") + "=");
const toUrl = (a) => b64(a).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const tvIdPattern = /^agtv-[a-f0-9]{16}$/;
export const newTvKey = () => toUrl(random(32));
export const newTvId = () => "agtv-" + Array.from(random(8), (b) => b.toString(16).padStart(2, "0")).join("");
export const tvLink = (site, id, key) => site.replace(/#.*$/, "") + "#tv=" + id + "." + key;

// A short code the TV also shows, for people who are already in a room on their
// phone: opening the QR link there would put the room in a background tab. The
// peer id and the key are both derived from the code, so a code is all it takes
// (10 characters from 31, about 50 bits; it is one-time and the TV expires it).
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const newTvCode = () => Array.from(random(10), (b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
export const formatTvCode = (c) => c.slice(0, 5) + "-" + c.slice(5);
// Accepts what people type: any case, spaces or dashes. Returns null when it cannot be a code.
export function normalizeTvCode(text) {
  const c = String(text || "").toUpperCase().replace(/[\s-]/g, "");
  return c.length === 10 && [...c].every((ch) => CODE_CHARS.includes(ch)) ? c : null;
}
export async function deriveTv(code) {
  const material = await crypto.subtle.importKey("raw", enc("afterglow-tv:" + code), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: enc("afterglow tv pairing v1"), iterations: 200000 },
      material,
      320,
    ),
  );
  return {
    id: "agtv-" + Array.from(bits.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join(""),
    key: toUrl(bits.slice(8, 40)),
  };
}

// "#tv=agtv-0123456789abcdef.<43 characters>" -> { id, key } or null
export function parseTvLink(hash) {
  const m = /^#tv=(agtv-[a-f0-9]{16})\.([A-Za-z0-9_-]{43})$/.exec(hash || "");
  return m ? { id: m[1], key: m[2] } : null;
}

export function seal(obj, key) {
  const nonce = random(24);
  return b64(nonce) + b64(nacl.secretbox(enc(JSON.stringify(obj)), nonce, fromUrl(key)));
}
// Returns the message, or null for anything that does not authenticate.
export function unseal(text, key) {
  try {
    if (typeof text !== "string" || text.length < 56 || text.length > 4096) return null;
    const raw = nacl.secretbox.open(bytes(text.slice(32)), bytes(text.slice(0, 32)), fromUrl(key));
    return raw ? JSON.parse(dec(raw)) : null;
  } catch {
    return null;
  }
}

// Web side: connect to the TV, check it, send the room code, report progress.
export function sendCodeToTv(link, code, progress = () => {}) {
  return new Promise((resolve, reject) => {
    const peer = new Peer(peerOptions);
    let done = false, timer;
    const arm = (ms, text) => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(Error(text)), ms);
    };
    function finish(error, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { peer.destroy(); } catch {}
      error ? reject(error) : resolve(value);
    }
    arm(25000, "Couldn’t reach the TV. Check that its pairing screen is showing and both have internet.");
    peer.on("error", (e) =>
      finish(Error(e.type === "peer-unavailable"
        ? (link.byCode ? "No TV is showing that code. Check the code on the TV and try again."
                       : "That pairing code has expired. Scan the one on the TV now.")
        : "Couldn’t reach the room service.")));
    peer.on("open", () => {
      progress("Contacting the TV…");
      const c = peer.connect(link.id, { reliable: true });
      c.on("data", (data) => {
        const msg = unseal(data, link.key);
        if (!msg) return finish(Error("That doesn’t look like your TV."));
        if (msg.type === "hello") {
          progress("Connected to " + String(msg.name || "the TV").slice(0, 40) + ". Sending the room code…");
          arm(60000, "The TV didn’t answer.");
          c.send(seal({ type: "code", code }, link.key));
        } else if (msg.type === "joining") {
          progress("The TV is joining the room…");
        } else if (msg.type === "joined") {
          finish(null, msg);
        } else if (msg.type === "failed") {
          finish(Error(String(msg.error || "The TV couldn’t join the room.").slice(0, 160)));
        }
      });
      c.on("close", () => finish(Error("The TV disconnected.")));
    });
  });
}
