// Runs as the image user for one task. The loopback endpoint speaks
// Codex's native refresh protocol. Its only upstream is the private
// provider channel. No credential is printed or accepted from argv.
export const relay = String.raw`
const http = require("node:http");
const lines = require("node:readline").createInterface({input:process.stdin});
let handle, pending;
const server = http.createServer(async (req,res) => {
  const reject = () => { res.writeHead(403); res.end(); };
  if (req.method !== "POST" || req.url !== "/refresh" ||
      req.headers.host !== "127.0.0.1:" + server.address().port || req.headers.origin) return reject();
  let text = "";
  try {
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 4096) return reject();
    }
    const body = JSON.parse(text);
    if (body.grant_type !== "refresh_token" || body.refresh_token !== handle) return reject();
  } catch { return reject(); }
  if (!pending) {
    const timer = setTimeout(() => process.exit(1), 40000);
    pending = { ...Promise.withResolvers(), timer };
    process.stdout.write("refresh\n");
  }
  const answer = await pending.promise;
  res.writeHead(answer.access_token ? 200 : 503, {"content-type":"application/json","cache-control":"no-store"});
  res.end(JSON.stringify(answer));
});
server.maxConnections = 16;
server.requestTimeout = 10000;
lines.on("close", () => process.exit(0));
lines.on("line", line => {
  if (!handle) {
    handle = line;
    server.listen(0,"127.0.0.1",()=>process.stdout.write(server.address().port + "\n"));
  } else if (pending) {
    clearTimeout(pending.timer);
    try { pending.resolve(JSON.parse(line)); } catch { process.exit(1); }
    pending = undefined;
  }
});
`;
