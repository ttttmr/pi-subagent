import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { AGENT_PROFILE_NAME_MAX, AGENT_THINKING_LEVELS } from "./types.ts";

/**
 * Profiles are read from Pi's own resource directories (`agents/` under the
 * standard `.pi` and `.agents` roots), using plain markdown with frontmatter.
 * Only name, model, thinking and prompt are adapted: every other field is ignored.
 */
export interface AgentProfile {
  name: string;
  description?: string;
  /** Raw value as written; only `provider/id` values are usable at create time. */
  model?: string;
  thinking?: string;
  prompt?: string;
  path: string;
}

/** `agent_profiles` exposes metadata only; it never returns the prompt body. */
export interface AgentProfileSummary {
  name: string;
  description?: string;
  model?: string;
  thinking?: string;
}

export interface AgentProfileCatalog {
  list(): AgentProfileSummary[];
  resolve(name: string): AgentProfile | undefined;
}

/** Higher-priority roots come first, mirroring Pi's skill discovery layout. */
export function agentProfileRoots(projectCwd: string, agentDir: string = getAgentDir(), home: string = homedir()): string[] {
  return [
    join(projectCwd, CONFIG_DIR_NAME, "agents"),
    ...ancestorDirs(projectCwd).map((dir) => join(dir, ".agents", "agents")),
    join(agentDir, "agents"),
    join(home, ".agents", "agents"),
  ];
}

/** cwd upward through the git root (or the filesystem root when not in a repo). */
function ancestorDirs(start: string): string[] {
  const dirs: string[] = [];
  let current = resolve(start);
  for (;;) {
    dirs.push(current);
    if (existsSync(join(current, ".git"))) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

function collectFiles(dir: string, depth = 0): string[] {
  if (depth > 6 || !existsSync(dir)) return [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(path, depth + 1));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(path);
  }
  return files;
}

function readText(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

export function discoverAgentProfiles(roots: readonly string[]): AgentProfile[] {
  const byName = new Map<string, AgentProfile>();
  for (const root of roots) {
    for (const path of collectFiles(root)) {
      const text = readText(path);
      if (text === undefined) continue;
      const profile = profileFromMarkdown(path, text);
      if (!profile || byName.has(profile.name)) continue;
      byName.set(profile.name, profile);
    }
  }
  return [...byName.values()];
}

export function createAgentProfileCatalog(projectCwd: string, agentDir?: string, home?: string): AgentProfileCatalog {
  return {
    list: () => discoverAgentProfiles(agentProfileRoots(projectCwd, agentDir, home)).map(({ name, description, model, thinking }) => ({
      name,
      ...(description ? { description } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    })),
    resolve: (name) => discoverAgentProfiles(agentProfileRoots(projectCwd, agentDir, home)).find((profile) => profile.name === name),
  };
}

function validName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value.trim()) <= AGENT_PROFILE_NAME_MAX;
}
function optionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function profileFromMarkdown(path: string, content: string): AgentProfile | undefined {
  const { frontmatter, body } = parseAgentMarkdown(content);
  if (!validName(frontmatter.name)) return undefined;
  const thinking = optionalText(frontmatter.thinking);
  return {
    name: frontmatter.name.trim(), path,
    description: optionalText(frontmatter.description),
    model: optionalText(frontmatter.model),
    ...(thinking && AGENT_THINKING_LEVELS.includes(thinking) ? { thinking } : {}),
    prompt: optionalText(body),
  };
}

/** Flat `key: value` frontmatter; nested structures and block scalars are ignored. */
export function parseAgentMarkdown(content: string): { frontmatter: Record<string, string>; body: string } {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---")) return { frontmatter: {}, body: normalized.trim() };
  const end = normalized.indexOf("\n---", 3);
  if (end < 0) return { frontmatter: {}, body: normalized.trim() };
  const block = normalized.slice(normalized.indexOf("\n") + 1, end);
  const frontmatter: Record<string, string> = {};
  for (const line of block.split("\n")) {
    if (/^\s/.test(line)) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    if (frontmatter[key] !== undefined) continue;
    const value = stripYamlScalar(match[2]!);
    if (value) frontmatter[key] = value;
  }
  return { frontmatter, body: normalized.slice(end + 4).trim() };
}

function stripYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === ">" || trimmed === "|" || trimmed === "") return "";
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return unescapeBasic(trimmed.slice(1, -1));
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
  return trimmed.replace(/\s+#.*$/, "");
}

function unescapeBasic(text: string): string {
  return text.replace(/\\(u[0-9a-fA-F]{4}|n|r|t|"|\\|\/)/g, (_match, escape: string) => {
    const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\", "/": "/" };
    if (escape.startsWith("u")) return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    return simple[escape] ?? escape;
  });
}
