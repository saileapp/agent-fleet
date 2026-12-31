import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, sign, verify, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { googleSigner } from "../src/cloud-kms.ts";
import { appJWT } from "../src/repository.ts";

const key = "projects/example/locations/global/keyRings/ring/cryptoKeys/agent/cryptoKeyVersions/1";
const provider = "projects/123/locations/global/workloadIdentityPools/fleet/providers/cert";

test("Google signer rejects arbitrary endpoints, unversioned keys and missing identities", async () => {
  assert.throws(() => googleSigner(key + "?other", provider));
  assert.throws(() => googleSigner(key.split("/cryptoKeyVersions")[0], provider));
  assert.throws(() => googleSigner(key, "https://example.invalid/"));
  const signer = googleSigner(key, provider, () => { throw Error("identity absent"); });
  await assert.rejects(appJWT("123", signer), /identity absent/);
});

test("Google signer binds the workload and verifies the pinned KMS result before returning a JWT", async t => {
  const dir = mkdtempSync(join(tmpdir(), "signing-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "client.key");
  const cert = execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-subj", "/CN=fixture", "-days", "1", "-keyout", file], { encoding: "utf8", stdio: "pipe" });
  const signingKey = readFileSync(file);
  const publicKey = createPublicKey(signingKey).export({ type: "spki", format: "pem" });
  const identity = { cert, publicKey, key: "client-only" };
  let response;
  const signer = googleSigner(key, provider, () => identity, async (id, body) => {
    assert.equal(id, identity);
    const input = JSON.parse(body);
    assert.equal(input.audience, "//iam.googleapis.com/" + provider);
    assert.deepEqual(JSON.parse(input.subject_token), [new X509Certificate(cert).raw.toString("base64")]);
    assert.ok(!body.includes(identity.key));
    return "fixture";
  }, async (url, init) => {
    assert.equal(url, "https://cloudkms.googleapis.com/v1/" + key + ":asymmetricSign");
    assert.equal(init.redirect, "error");
    const hash = JSON.parse(init.body).digest.sha256;
    assert.equal(hash, createHash("sha256").update("message").digest("base64"));
    return response();
  });
  const signature = sign("RSA-SHA256", Buffer.from("message"), signingKey);
  response = () => Response.json({ name: key, signature: signature.toString("base64") });
  assert.deepEqual(await signer("message"), signature);
  response = () => Response.json({ name: key + "2", signature: signature.toString("base64") });
  await assert.rejects(signer("message"), /signature/);
  response = () => Response.json({ name: key, signature: "AA==" });
  await assert.rejects(signer("message"), /signature/);
  response = () => new Response("sensitive provider detail", { status: 403 });
  await assert.rejects(signer("message"), { message: "Google Cloud KMS signing failed" });
  const jwt = await appJWT("123", async payload => sign("RSA-SHA256", Buffer.from(payload), signingKey));
  const [head, body, sig] = jwt.split(".");
  assert.equal(JSON.parse(Buffer.from(body, "base64url")).iss, "123");
  assert.ok(verify("RSA-SHA256", Buffer.from(head + "." + body), publicKey, Buffer.from(sig, "base64url")));
});
