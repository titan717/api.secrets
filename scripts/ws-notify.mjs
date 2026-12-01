// usage: node scripts/ws-notify.mjs http://localhost:8080 <token> [timeoutSeconds]
const [base, token, timeout = "10"] = process.argv.slice(2);
if (!base || !token) {
  console.error("usage: ws-notify.mjs <baseUrl> <token> [timeoutSeconds]");
  process.exit(2);
}
const ws = new WebSocket(base.replace(/^http/i, "ws") + "/v1/ws?token=" + encodeURIComponent(token));
const timer = setTimeout(() => {
  console.error("timeout waiting for notification");
  process.exit(1);
}, Number(timeout) * 1000);
ws.addEventListener("message", (ev) => {
  let f;
  try {
    f = JSON.parse(String(ev.data));
  } catch {
    return;
  }
  if (f.t === "notification") {
    console.log("notification", f.notification.kind, f.notification.id);
    clearTimeout(timer);
    ws.close();
    process.exit(0);
  }
  if (f.t === "error") {
    console.error("ws error:", f.message);
    clearTimeout(timer);
    process.exit(1);
  }
});
ws.addEventListener("error", (e) => {
  console.error("ws connection error", e?.message ?? "");
  clearTimeout(timer);
  process.exit(1);
});
