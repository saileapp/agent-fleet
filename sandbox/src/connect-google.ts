// Operator-only enrollment. Nothing is cloned and no terminal traffic
// passes through the broker. The user signs in inside a fresh sandbox.
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Daytona } from "@daytona/sdk";
import { DaytonaProvider } from "./daytona.ts";
import { googleLogins } from "./google-login.ts";
import { finishEnrollment, loginCommand, prepareEnrollment } from "./google-enrollment.ts";
import type { Grant } from "./server.ts";

process.umask(0o077);
let stage = "checking the private configuration";
async function main() {
  const socket = process.env.AF_SANDBOX_SOCKET ?? "";
  const dir = dirname(socket);
  const check = (path: string, directory = false) => {
    const info = lstatSync(path);
    if ((directory ? !info.isDirectory() : !info.isFile()) || info.uid !== process.getuid?.() || (info.mode & 0o077))
      throw Error();
  };
  if (!isAbsolute(socket) || process.env.DAYTONA_V2_API_URL || process.env.DAYTONA_API_URL) throw Error();
  check(dir,true);
  check(join(dir,"members.json"));
  check(join(dir,"checkpoint.key"));
  const grants: Grant[] = JSON.parse(readFileSync(join(dir,"members.json"),"utf8"));
  const grant = grants.length === 1 && !process.argv[3] ? grants[0] :
    grants.find(g => g.tenant === process.argv[3] && g.member === process.argv[4]);
  if (!grant || !Object.values(grant.programs).some(p => p.signIn === "gemini-member")) throw Error();
  const owner = JSON.stringify([grant.tenant,grant.member]);
  const key = readFileSync(join(dir,"checkpoint.key"));
  if (key.length !== 32) throw Error();
  const accounts = googleLogins(join(dir,"google.sqlite"),key);
  try {
    const action = process.argv[2];
    if (action === "status") {
      console.log(accounts.connection(owner) ? "Google login saved" : "No Google login saved");
      return;
    }
    if (action === "disconnect") {
      accounts.disconnect(owner);
      console.log("Removed the saved Google login. Revoke access in your Google account to invalidate active copies.");
      return;
    }
    const image = process.env.AF_SANDBOX_IMAGE;
    if (action !== "connect" || !process.stdin.isTTY || !image || image === "default" || !process.env.DAYTONA_API_KEY)
      throw Error();
    const terminal = createInterface({input:process.stdin, output:process.stdout});
    const client = new Daytona({apiKey:process.env.DAYTONA_API_KEY,events:{enabled:false}});
    const provider = new DaytonaProvider(client.v2, image);
    try {
      console.log("This opens a temporary Daytona machine for up to 10 minutes. Compute charges apply.");
      if (accounts.connection(owner)) console.log("Replacing the login requires starting new Gemini sessions.");
      if ((await terminal.question("Continue? [y/N] ")).trim().toLowerCase() !== "y") return;
      const lease = {provider:provider.name, ticket:randomUUID(), unprivileged:true, expires:Date.now()+600000};
      try {
        stage = "creating the temporary Daytona machine";
        const machine = await provider.create(lease);
        stage = "preparing the image user and login command";
        await prepareEnrollment(machine);
        console.log("Open the terminal for fleet-" + lease.ticket + " in your private Daytona dashboard.");
        console.log("Run this in that terminal and enter any authorization code only in agy.");
        console.log(loginCommand);
        console.log("When you see Login file ready, enter the model here. Type cancel to discard this sandbox.");
        const deadline = Math.min(Date.now()+480000,machine.expires-30000);
        stage = "waiting for the model selection before the login deadline";
        const saved = await finishEnrollment(machine, async () => {
          const left = deadline - Date.now();
          if (left <= 0) throw Error();
          return terminal.question("Gemini model (as listed): ",{signal:AbortSignal.timeout(left)});
        }, (model,bytes) => { accounts.connect(owner,model,bytes); },
        message => console.log(message + " Retry here before the sandbox expires, or type cancel."));
        if (saved) console.log("Google login saved. Start a new Gemini session in Fleet.");
        else console.log("Google enrollment cancelled.");
      } finally {
        try { await provider.destroy(lease); console.log("Temporary login sandbox deleted."); }
        catch { console.error("Could not confirm deletion. Check fleet-" + lease.ticket + " in Daytona."); process.exitCode=1; }
      }
    } finally { terminal.close(); await client.close(); }
  } finally { accounts.close(); }
}

main().catch(() => {
  console.error("Google enrollment failed while " + stage + ".");
  process.exitCode=1;
});
