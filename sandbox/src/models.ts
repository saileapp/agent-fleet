import { existsSync, readFileSync } from "node:fs";
import type { Program } from "./workspace.ts";

export type Catalog = Partial<Record<"codex" | "claude" | "gemini", Record<string, string[]>>>;

export function engine(p: Program) {
  if (p.signIn === "claude-member") return "claude";
  if (p.signIn === "gemini-member") return "gemini";
  if (p.signIn) return "codex";
  return /^(ba)?sh$/.test(p.start[0]?.split("/").at(-1) ?? "") ? "shell" : "command";
}

// Read operator-approved IDs only. A task must never supply flags, provider
// addresses or a different credential via the model picker.
export function loadModels(path: string): Catalog {
  if (!existsSync(path)) return {};
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  const invalid = () => { throw Error("Invalid sandbox model catalog"); };
  for (const [kind, models] of Object.entries(catalog)) {
    if (!["codex","claude","gemini"].includes(kind) || typeof models !== "object" || !models || Array.isArray(models))
      throw Error("Invalid sandbox models");
    for (const [id, levels] of Object.entries(models)) {
      if (!/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(id) || !Array.isArray(levels) ||
          (kind === "gemini" && (!id.startsWith("gemini-") || levels.length)) ||
          levels.some(v => typeof v !== "string" || !/^[a-z]{1,20}$/.test(v))) invalid();
    }
  }
  return catalog;
}

export function choices(catalog: Catalog, program: Program) {
  const kind = engine(program);
  return kind === "shell" || kind === "command" ? undefined : catalog[kind];
}

export function validSelection(catalog: Catalog, program: Program, model: unknown, effort: unknown) {
  if (model === "" && effort === "") return true;
  const models = choices(catalog, program);
  return !!models && typeof model === "string" && Object.hasOwn(models, model) &&
    typeof effort === "string" && (!effort || models[model].includes(effort));
}
