// The secret and optional local File stay in the service worker's memory.
// Only a single-use lookup ticket is placed in this tab on navigation.
const slot = "afterglow.reload";
const worker = () => navigator.serviceWorker?.controller;
let ticket = crypto.randomUUID();
export function checkpoint(value, leaving = false) {
  if (!value || !worker()) return;
  try {
    if (leaving) sessionStorage.setItem(slot, ticket);
    worker().postMessage({ kind: "checkpoint", ticket, value });
  } catch {
    try {
      worker().postMessage({
        kind: "checkpoint",
        ticket,
        value: { ...value, file: null },
      });
    } catch {}
  }
}
export function forget() {
  worker()?.postMessage({ kind: "forget", ticket });
  sessionStorage.removeItem(slot);
  ticket = crypto.randomUUID();
}
export function restore() {
  const previous = sessionStorage.getItem(slot);
  sessionStorage.removeItem(slot);
  if (
    !previous ||
    performance.getEntriesByType("navigation")[0]?.type !== "reload"
  )
    return;
  return new Promise((resolve) => {
    if (!worker()) return resolve(null);
    const c = new MessageChannel();
    const timer = setTimeout(() => {
      c.port1.close();
      resolve(null);
    }, 3000);
    c.port1.onmessage = (e) => {
      clearTimeout(timer);
      c.port1.close();
      resolve(e.data);
    };
    worker().postMessage({ kind: "restore", ticket: previous }, [c.port2]);
  });
}
