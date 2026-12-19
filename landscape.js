// Native Android requests rotation for this Activity only. Where screen lock
// is unavailable, CSS turns the entire player, including its touch controls.
export function landscape(video, icon, reveal) {
  const $ = (id) => document.getElementById(id);
  const native = typeof window.Android?.landscape === "function";
  const mobile =
    native || matchMedia("(pointer: coarse) and (hover: none)").matches;
  const toggle = $("autoLandscape");
  let wide = false,
    declined = false,
    fullscreenRequest = 0;
  $("landscapeSetting").hidden = !mobile;
  toggle.checked = localStorage.autoLandscape !== "off";
  toggle.onchange = () => {
    localStorage.autoLandscape = toggle.checked ? "on" : "off";
    declined = !toggle.checked;
    if (toggle.checked && !video.paused) enter();
  };
  function draw() {
    const full = wide || !!document.fullscreenElement;
    document.documentElement.classList.toggle("cinema", wide);
    $("returnRoom").hidden = !wide;
    $("full").title = full ? "Return to room" : "Fullscreen";
    icon("full", full ? "minimize" : "maximize");
    reveal();
  }
  async function requestScreen() {
    if (
      native ||
      !document.documentElement.requestFullscreen ||
      !navigator.userActivation?.isActive ||
      document.fullscreenElement
    )
      return;
    const id = ++fullscreenRequest;
    try {
      await document.documentElement.requestFullscreen({
        navigationUI: "hide",
      });
      if (id !== fullscreenRequest || !wide) {
        if (document.fullscreenElement === document.documentElement)
          await document.exitFullscreen();
        return;
      }
      await screen.orientation?.lock?.("landscape");
    } catch {
      /* CSS covers denied fullscreen and orientation requests. */
    }
  }
  function enter() {
    if (
      !mobile ||
      wide ||
      document.hidden ||
      $("dialog").open ||
      !$("reconnect").hidden
    )
      return;
    wide = true;
    if (native) Android.landscape(true);
    draw();
    requestScreen();
  }
  function leave(manual = true) {
    if (manual) declined = true;
    if (!wide) return;
    wide = false;
    fullscreenRequest++;
    if (native) Android.landscape(false);
    else {
      try {
        screen.orientation?.unlock?.();
      } catch {}
      if (document.fullscreenElement === document.documentElement)
        document.exitFullscreen().catch(() => {});
    }
    draw();
  }
  function auto() {
    if (
      !mobile ||
      declined ||
      !toggle.checked ||
      video.paused ||
      video.ended ||
      document.activeElement?.matches("input:not([type=range]), textarea") ||
      !$("calls").hidden
    )
      return;
    enter();
  }
  video.addEventListener("playing", auto);
  video.addEventListener("ended", () => {
    leave(false);
    declined = false;
  });
  video.addEventListener("error", () => leave(false));
  $("returnRoom").onclick = () => leave();
  window.exitLandscape = () => leave();
  document.addEventListener("fullscreenchange", () => {
    if (wide && !native && !document.fullscreenElement) leave();
    else draw();
  });
  document.addEventListener("keydown", (e) => {
    if (wide && e.key === "Escape") leave();
  });
  $("full").onclick = () => {
    if (wide) return leave();
    if (document.fullscreenElement) return document.exitFullscreen();
    if (mobile) return enter();
    if ($("stage").requestFullscreen)
      $("stage")
        .requestFullscreen()
        .catch(() => video.webkitEnterFullscreen?.());
    else video.webkitEnterFullscreen?.();
  };
  return {
    reset() {
      leave(false);
      declined = false;
    },
    auto,
  };
}
