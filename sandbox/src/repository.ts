import { randomUUID } from "node:crypto";
import type { Lease, Machine } from "./provider.ts";

export interface Repository {
  name: string;
  installation: number;
  access?: "read" | "write";
  size?: Lease["size"];
}
export type Authorize = (repo: Repository) => Promise<{ token: string; revoke(): Promise<void> }>;

export function repositoryId(repo: Repository) {
  if (!repo || typeof repo.name !== "string" ||
      !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repo.name) ||
      /\/(?:\.|\.\.)$|\.git$/i.test(repo.name) ||
      !Number.isSafeInteger(repo.installation) || repo.installation < 1 ||
      (repo.size !== undefined && repo.size !== "full-stack") ||
      (repo.access !== undefined && repo.access !== "read" && repo.access !== "write")) {
    throw Error("Invalid repository grant");
  }
  return JSON.stringify([repo.installation, repo.name, repo.access ?? "read"]);
}

export type Signer = (payload: string) => Promise<Buffer>;

export async function appJWT(app: string, sign: Signer) {
  if (!/^[1-9]\d*$/.test(app)) throw Error("Invalid GitHub App ID");
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: now - 60, exp: now + 300, iss: app });
  return payload + "." + (await sign(payload)).toString("base64url");
}

export function githubApp(app: string, sign: Signer, request = fetch): Authorize {
  const api = (path: string, method: string, credential: string, body?: string) =>
    request("https://api.github.com" + path, {
      method, body, redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + credential, Accept: "application/vnd.github+json",
        "Content-Type": "application/json", "User-Agent": "agent-fleet-sandbox" },
    });

  return async repo => {
    repositoryId(repo);
    const jwt = await appJWT(app, sign);
    const contents = repo.access ?? "read";
    const response = await api("/app/installations/" + repo.installation + "/access_tokens", "POST", jwt,
      JSON.stringify({ repositories: [repo.name.split("/")[1]], permissions: { contents } }));
    if (!response.ok) throw Error("GitHub App authorization failed");
    const data = await response.json() as {
      token: string; repositories?: { full_name: string }[]; permissions?: Record<string, string>;
    };
    const token = data.token;
    if (typeof token !== "string" || !token || /\s/.test(token)) throw Error("Invalid installation token");
    const revoke = async () => {
      const r = await api("/installation/token", "DELETE", token);
      if (!r.ok && r.status !== 401) throw Error("GitHub token revocation failed");
    };
    // A name alone is relative to the installation owner. Check the actual
    // owner and permissions before any credential leaves the broker.
    if (data.repositories?.length !== 1 || data.repositories[0]?.full_name?.toLowerCase() !== repo.name.toLowerCase() ||
        data.permissions?.contents !== contents ||
        Object.entries(data.permissions).some(([p, v]) => p !== "contents" && !(p === "metadata" && v === "read"))) {
      await revoke();
      throw Error("GitHub returned an unexpected repository grant");
    }
    return { token, revoke };
  };
}

// This helper narrows where Git sends credentials. The sandbox itself is
// trusted with the installation token. GitHub rulesets must enforce writes.
export const helper = `#!/bin/sh
[ "$1" = get ] || exit 0
protocol= host= path=
while IFS= read -r line && [ -n "$line" ]; do
  case "$line" in
    protocol=*) protocol=\${line#*=} ;;
    host=*) host=\${line#*=} ;;
    path=*) path=\${line#*=} ;;
  esac
done
[ "$protocol" = https ] && [ "$host" = github.com ] || exit 0
[ "$path" = "$FLEET_GIT_REPO.git" ] || [ "$path" = "$FLEET_GIT_REPO" ] || exit 0
printf 'username=x-access-token\\npassword=%s\\n' "$(cat "$0.token")"
`;

export function gitEnv(path: string, name: string) {
  return {
    FLEET_GIT_REPO: name, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.useHttpPath", GIT_CONFIG_VALUE_1: "true",
    GIT_CONFIG_KEY_2: "credential.helper", GIT_CONFIG_VALUE_2: path,
    GIT_CONFIG_KEY_3: "http.followRedirects", GIT_CONFIG_VALUE_3: "false",
  };
}

export async function withRepository<T>(machine: Machine, repo: Repository, authorize: Authorize,
  branch: string | undefined, task: (env: Record<string, string>, scrub: (text: string) => string) => Promise<T>, baseBranch?: string) {
  repositoryId(repo);
  const folder = "/tmp/fleet-git-" + randomUUID();
  const path = folder + "/helper";
  const env = gitEnv(path, repo.name);
  const { token, revoke } = await authorize(repo);
  try {
    if ((await machine.run({ argv: ["mkdir", "-m", "700", folder], seconds: 10 })).exit)
      throw Error("Could not create private credential directory");
    await machine.put(path, Buffer.from(helper));
    await machine.put(path + ".token", Buffer.from(token));
    const result = await machine.run({
      argv: ["sh", "-ec", [
        'umask 077', 'chmod 700 "$1"', 'chmod 600 "$1.token"',
        'if [ -n "$2" ]; then',
        '  git clone --quiet --filter=blob:none --no-single-branch -- "https://github.com/$FLEET_GIT_REPO.git" .',
        '  if [ -n "$3" ]; then',
        '    git check-ref-format "refs/heads/$3"',
        '    git switch --no-track -c "$2" "refs/remotes/origin/$3"',
        '  else git switch --no-track -c "$2"; fi',
        '  git config user.name "Fleet Agent"',
        '  git config user.email "agent@fleet.invalid"',
        'fi',
      ].join("\n"), "checkout", path, branch ?? "", baseBranch ?? ""],
      env: { ...env, HOME: "/var/tmp/fleet/home" }, cwd: "/var/tmp/fleet/work", seconds: 240,
    });
    if (result.exit !== 0) throw Error("Repository setup failed");
    const auth = Buffer.from("x-access-token:" + token).toString("base64");
    return await task(env, text => text.replaceAll(token, "[redacted]").replaceAll(auth, "[redacted]"));
  } finally {
    const [revoked, removed] = await Promise.allSettled([
      revoke(), machine.run({ argv: ["rm", "-rf", "--", folder], seconds: 15 }),
    ]);
    if (revoked.status === "rejected") console.warn("GitHub installation token revocation unconfirmed");
    if (removed.status === "rejected" || removed.value.exit) throw Error("Credential cleanup failed");
  }
}
