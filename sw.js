self.oninstall = () => self.skipWaiting();
self.onactivate = (e) => e.waitUntil(self.clients.claim());
// Tab handoff only. Never write room secrets or the File to persistent storage.
const handoffs = new Map();
self.addEventListener("message", (e) => {
  const { kind, ticket, value } = e.data || {};
  if (typeof ticket !== "string" || ticket.length !== 36) return;
  const cached = handoffs.get(ticket);
  if (kind === "checkpoint") {
    if (cached) clearTimeout(cached.timer);
    const timer = setTimeout(() => handoffs.delete(ticket), 60000);
    handoffs.set(ticket, { value, timer, until: Date.now() + 60000 });
  } else if (kind === "restore" || kind === "forget") {
    if (cached) clearTimeout(cached.timer);
    handoffs.delete(ticket);
    if (kind === "restore")
      e.ports[0]?.postMessage(cached?.until > Date.now() ? cached.value : null);
  }
});
function ask(client, id, i) {
  return new Promise((resolve, reject) => {
    const c = new MessageChannel(),
      timer = setTimeout(() => reject(Error("Timeout")), 55000);
    c.port1.onmessage = (e) => {
      clearTimeout(timer);
      c.port1.close();
      e.data ? resolve(e.data) : reject(Error("Stream unavailable"));
    };
    client.postMessage({ id, i }, [c.port2]);
  });
}
self.onfetch = (e) => {
  const url = new URL(e.request.url);
  if (!url.pathname.includes("/stream/")) return;
  e.respondWith(
    (async () => {
      const client = await self.clients.get(e.clientId),
        id = url.pathname.split("/").pop();
      if (!client) return new Response(null, { status: 404 });
      const { size, type, step } = await ask(client, id, -1);
      const range = e.request.headers
        .get("Range")
        ?.match(/^bytes=(\d+)-(\d*)$/);
      let pos = Number(range?.[1] || 0),
        end = Math.min(size - 1, Number(range?.[2] || size - 1));
      if (pos > end) return new Response(null, { status: 416 });
      const headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": type,
        "Content-Length": String(end - pos + 1),
        "Cache-Control": "no-store",
      };
      if (range)
        headers["Content-Range"] = "bytes " + pos + "-" + end + "/" + size;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            let i = Math.floor(pos / step),
              data = await ask(client, id, i);
            const part = data.slice(
              pos % step,
              Math.min(step, end - i * step + 1),
            );
            if (!part.length) throw Error("Missing chunk");
            controller.enqueue(part);
            pos += part.length;
            if (pos > end) controller.close();
          },
        }),
        { status: range ? 206 : 200, headers },
      );
    })(),
  );
};
