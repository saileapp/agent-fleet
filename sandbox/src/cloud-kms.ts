import { createHash, createPublicKey, verify, X509Certificate } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, statfsSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";

type Identity = { cert: string; key: string; publicKey: string };
type Exchange = (identity: Identity, body: string) => Promise<string>;

export function runtimeIdentity() {
  const dir = "/run/user/" + process.getuid?.();
  // Never silently persist the bootstrap credential on a regular filesystem.
  if (statfsSync(dir).type !== 0x01021994) throw Error("Expected a tmpfs runtime directory");
  const fd = openSync(join(dir, "fleet-kms.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 32768)
      throw Error("Invalid workload identity file");
    return JSON.parse(readFileSync(fd, "utf8")) as Identity;
  } finally {
    closeSync(fd);
  }
}

const exchange: Exchange = (identity, body) => new Promise((resolve, reject) => {
  const failed = () => reject(Error("Google workload identity exchange failed"));
  // No pooling across client certificate changes. Neither caller nor
  // credential file can supply a destination for the client certificate.
  const req = request({
    hostname: "sts.mtls.googleapis.com", path: "/v1/token", method: "POST", agent: false,
    key: identity.key, cert: identity.cert, signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
  }, res => {
    if (res.statusCode !== 200) { res.destroy(); failed(); return; }
    let data = "";
    res.setEncoding("utf8");
    res.on("error", failed);
    res.on("data", text => {
      data += text;
      if (data.length > 32768) { res.destroy(); failed(); }
    });
    res.on("end", () => {
      try {
        const token = JSON.parse(data).access_token;
        if (typeof token === "string" && token && !/\s/.test(token)) resolve(token);
        else failed();
      } catch { failed(); }
    });
  });
  req.on("error", failed);
  req.end(body);
});

export function googleSigner(version: string, provider: string, load = runtimeIdentity,
  exchangeToken = exchange, send = fetch) {
  if (!/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/keyRings\/[\w-]+\/cryptoKeys\/[\w-]+\/cryptoKeyVersions\/[1-9]\d*$/.test(version) ||
      !/^projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/.test(provider))
    throw Error("Expected a pinned Cloud KMS key version and X.509 provider");
  return async (payload: string) => {
    const identity = load();
    const publicKey = createPublicKey(identity.publicKey);
    const leaf = new X509Certificate(identity.cert);
    if (publicKey.asymmetricKeyType !== "rsa" || Date.parse(leaf.validTo) <= Date.now())
      throw Error("Check signing key type and renew workload identity");
    const token = await exchangeToken(identity, JSON.stringify({
      audience: "//iam.googleapis.com/" + provider,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: "https://www.googleapis.com/auth/cloud-platform",
      subject_token_type: "urn:ietf:params:oauth:token-type:mtls",
      subject_token: JSON.stringify([leaf.raw.toString("base64")]),
    }));
    const digest = createHash("sha256").update(payload).digest("base64");
    const response = await send("https://cloudkms.googleapis.com/v1/" + version + ":asymmetricSign", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ digest: { sha256: digest } }),
    });
    if (!response.ok) throw Error("Google Cloud KMS signing failed");
    const result = await response.json() as { name: string; signature: string };
    const signature = Buffer.from(result.signature, "base64");
    if (result.name !== version || !verify("RSA-SHA256", Buffer.from(payload), publicKey, signature))
      throw Error("Cloud KMS signature does not match the GitHub App key");
    return signature;
  };
}
