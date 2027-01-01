import { GoogleLoginError, tokenFile, validateGoogleModel } from "./google-login.ts";
import type { Machine } from "./provider.ts";

export const loginCommand = "bash /var/tmp/fleet/login";
const home = "/var/tmp/fleet/home";

// The dashboard can open a root terminal even for a non-root image.
// Re-enter as the same user that reads the credential and runs the agent.
export async function prepareEnrollment(machine: Machine) {
  const result = await machine.run({argv:["sh","-ec",
    'test "$(id -u)" -gt 0; umask 077; mkdir -p "$1"; command -v agy >/dev/null; id -un',
    "prepare", home], seconds:15});
  const user = result.output.trim();
  if (result.exit !== 0 || !/^[a-z_][a-z0-9_-]*$/i.test(user)) throw Error("Invalid image user");
  const script = [
    'set -eu',
    'cd /tmp',
    'if [ "$(id -u)" = 0 ]; then exec /usr/sbin/runuser -u ' + user + ' -- bash "$0"; fi',
    'test "$(id -un)" = ' + user + ' || { echo "Use the image user or root in this sandbox."; exit 1; }',
    'umask 077',
    'unset GEMINI_HOME GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_APPLICATION_CREDENTIALS XDG_CONFIG_HOME',
    'export HOME=' + home,
    'if [ -t 0 ]; then SSH_TTY=$(tty); export SSH_TTY; fi',
    'file=' + tokenFile,
    'if [ ! -s "$file" ]; then',
    '  echo "Sign in to Google inside agy, then use /quit to return here."',
    '  agy || true',
    'fi',
    'if [ ! -s "$file" ] || [ ! -r "$file" ] || [ -L "$file" ]; then',
    '  echo "No readable login file yet. Run this command again in the same terminal."',
    '  exit 1',
    'fi',
    'chmod 600 "$file"',
    'agy models',
    'echo "Login file ready. Return to your Mac and enter the Gemini model name only."',
  ].join("\n");
  await machine.put("/var/tmp/fleet/login", Buffer.from(script));
}

export async function readEnrollment(machine: Machine, model: string) {
  validateGoogleModel(model);
  const status = await machine.run({argv:["sh", "-ec",
    'if [ -L "$1" ]; then exit 11; fi; if [ ! -s "$1" ]; then exit 12; fi; test -r "$1" || exit 13',
    "check",tokenFile],seconds:10});
  if (status.exit === 12) throw new GoogleLoginError("Login file missing or empty. Run the login command in this Daytona terminal first.");
  if (status.exit !== 0) throw new GoogleLoginError("Login file is not readable by the image user. Run the login command in the same sandbox.");
  try { return await machine.get(tokenFile,65536); }
  catch { throw new GoogleLoginError("Daytona could not transfer the login file. Check the sandbox connection and retry."); }
}

// Retry in the original short-lived sandbox. Never print provider errors,
// token bytes, login URLs or the entered text.
export async function finishEnrollment(
  machine: Machine,
  prompt: () => Promise<string>,
  save: (model: string, bytes: Uint8Array) => void,
  report: (message: string) => void,
) {
  for (;;) {
    const model = (await prompt()).trim();
    if (model === "cancel") return false;
    let stage = "Daytona could not check the login file.";
    try {
      const bytes = await readEnrollment(machine,model);
      stage = "Fleet could not save the encrypted Google login. Check the account store.";
      save(model,bytes);
      return true;
    } catch (error) {
      report(error instanceof GoogleLoginError ? error.message : stage);
    }
  }
}
