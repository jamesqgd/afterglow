import { rtc } from "./room.js";
const $ = (id) => document.getElementById(id);
export function calls(current, notify, icon) {
  let stream,
    generation = 0;
  const sessions = new Map();
  function tile(id, media, muted = false) {
    let video = document.createElement("video");
    video.id = "tile-" + id;
    video.playsInline = true;
    video.autoplay = true;
    video.muted = muted;
    video.srcObject = media;
    $("tiles").append(video);
  }
  function remove(id) {
    sessions.get(id)?.close();
    sessions.delete(id);
    $("tile-" + id)?.remove();
  }
  function leave() {
    generation++;
    if (!stream) return;
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
    for (const id of sessions.keys()) remove(id);
    $("tiles").replaceChildren();
    $("calls").hidden = true;
    $("call").hidden = false;
    current()?.send({ type: "call", on: false });
  }
  function switchTrack(kind, id, enabled = true) {
    const t = stream.getTracks().find((t) => t.kind === kind);
    t.enabled = enabled;
    icon(
      id,
      kind === "audio"
        ? enabled
          ? "mic"
          : "mic-off"
        : enabled
          ? "video"
          : "video-off",
    );
    $(id).title = (enabled ? "Disable " : "Enable ") + kind;
    $(id).onclick = () => switchTrack(kind, id, !t.enabled);
  }
  async function start() {
    if (!current()) return notify("Create or join a room first.");
    const attempt = ++generation;
    try {
      const r = current();
      const media = await navigator.mediaDevices.getUserMedia({
        video: { width: 480, height: 360 },
        audio: { echoCancellation: true },
      });
      if (attempt !== generation || current() !== r || stream) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = media;
      tile("self", stream, true);
      $("calls").hidden = false;
      $("call").hidden = true;
      switchTrack("audio", "mic");
      switchTrack("video", "cam");
      r.send({ type: "call", on: true });
    } catch {
      if (attempt === generation)
        notify("Allow camera and microphone access to join a call.");
    }
  }
  $("hang").onclick = leave;
  async function signal({ from, type, on, sdp }) {
    if (!stream) return;
    if (type === "call" && !on) return remove(from);
    const r = current();
    if (sdp?.type === "answer")
      return sessions.get(from)?.setRemoteDescription(sdp);
    if (type === "call" && sessions.has(from)) return;
    if (
      sdp &&
      sessions.get(from)?.signalingState === "have-local-offer" &&
      r.me < from
    )
      return;
    remove(from);
    const pc = new RTCPeerConnection(rtc);
    sessions.set(from, pc);
    pc.ontrack = (e) => {
      if (!$("tile-" + from)) tile(from, e.streams[0]);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed")
        notify("Call connection failed. This network may require TURN.");
    };
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    if (sdp) await pc.setRemoteDescription(sdp);
    await pc.setLocalDescription();
    if (pc.iceGatheringState !== "complete")
      await new Promise((resolve) => {
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") resolve();
        };
        setTimeout(resolve, 4500);
      });
    if (sessions.get(from) === pc)
      r.send({ type: "signal", to: from, sdp: pc.localDescription });
  }
  return {
    start,
    leave,
    signal,
    people: (list) => {
      for (const id of sessions.keys())
        if (!list.some((p) => p.id === id)) remove(id);
    },
  };
}
