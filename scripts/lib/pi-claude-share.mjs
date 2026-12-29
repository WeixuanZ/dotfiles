#!/usr/bin/env node
// Claude Code is the only copy of skills, commands, agents, MCP, and
// instructions. pi reads those files at startup; nothing here is a second
// definition. Project files are included only when `trustProject` is set,
// which the pi extension sets from ctx.isProjectTrusted().

import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_INSTRUCTION_CHARS = 64_000;
const MAX_WALK_DEPTH = 6;

export function discover({ home, cwd, env = {}, trustProject = false }) {
  const claudeDir = claudeConfigDir(home, env);
  const root = gitRoot(cwd);
  const projectDirs = trustProject ? (root ? ancestors(cwd, root) : [resolve(cwd)]) : [];
  const userSettings = readJson(join(claudeDir, "settings.json"));
  const userLocal = readJson(join(claudeDir, "settings.local.json"));
  const projectSettings = projectDirs.flatMap((dir) => [
    readJson(join(dir, ".claude", "settings.json")),
    readJson(join(dir, ".claude", "settings.local.json")),
  ]);
  const pluginFlags = mergePluginFlags([userSettings, userLocal, ...projectSettings]);
  const claudeJson = readJson(join(home, ".claude.json")) ?? {};
  const skipped = [];

  const skillPaths = dedupePaths([
    ...projectDirs.map((dir) => join(dir, ".claude", "skills")),
    join(claudeDir, "skills"),
    ...pluginInstalls(claudeDir, pluginFlags, trustProject).map((plugin) => join(plugin.path, "skills")),
  ].filter(isDir));

  const commands = [];
  const addCommand = (name, source) => {
    if (!name) return;
    const existing = commands.findIndex((command) => command.name === name);
    if (existing >= 0) commands[existing] = { name, source };
    else commands.push({ name, source });
  };
  const addCommands = (dir, prefix) => {
    if (!isDir(dir)) return;
    for (const file of walkMd(dir)) {
      const base = commandName(file.rel);
      if (!base) continue;
      const name = prefix ? commandName(`${prefix}--${base}`) : base;
      addCommand(name, file.full);
    }
  };
  addCommands(join(claudeDir, "commands"));
  for (const plugin of pluginInstalls(claudeDir, pluginFlags, trustProject)) {
    addCommands(join(plugin.path, "commands"), plugin.prefix);
  }
  // Closest project directory wins over a parent and over the user command.
  for (const dir of [...projectDirs].reverse()) addCommands(join(dir, ".claude", "commands"));

  const agents = [];
  const addAgent = (name, source) => {
    if (!name) return;
    const existing = agents.findIndex((agent) => agent.name === name);
    if (existing >= 0) agents[existing] = { name, source };
    else agents.push({ name, source });
  };
  const addAgents = (dir, prefix) => {
    if (!isDir(dir)) return;
    for (const file of walkMd(dir)) {
      const base = commandName(file.rel);
      if (!base) continue;
      const name = prefix ? commandName(`${prefix}--${base}`) : base;
      addAgent(name, file.full);
    }
  };
  addAgents(join(claudeDir, "agents"));
  for (const plugin of pluginInstalls(claudeDir, pluginFlags, trustProject)) {
    addAgents(join(plugin.path, "agents"), plugin.prefix);
  }
  for (const dir of [...projectDirs].reverse()) addAgents(join(dir, ".claude", "agents"));

  const piNames = piMcpKeys(home, trustProject ? (root ?? resolve(cwd)) : null);
  const servers = new Map();
  const addServer = (rawName, entry, source) => {
    const cleaned = cleanServer(entry);
    if (cleaned.skip) {
      skipped.push({ kind: "mcp", name: String(rawName), reason: cleaned.skip, source, warn: cleaned.warn === true });
      return;
    }
    const name = mcpName(rawName);
    if (!name) {
      skipped.push({ kind: "mcp", name: String(rawName), reason: "invalid server name", source });
      return;
    }
    const key = mcpKey(name);
    if (piNames.has(key)) {
      skipped.push({ kind: "mcp", name, reason: "already defined in pi mcp.json", source });
      return;
    }
    servers.set(key, { name, config: cleaned.config });
  };

  addMcpObject(claudeJson.mcpServers, "user", addServer);
  addMcpObject(readJson(join(claudeDir, "mcp.json"))?.mcpServers, "user", addServer);
  addMcpObject(userSettings?.mcpServers, "user", addServer);

  if (trustProject) {
    const projectKey = matchingProject(claudeJson.projects, root ? [root, resolve(cwd)] : [resolve(cwd)]);
    if (projectKey) addMcpObject(claudeJson.projects[projectKey].mcpServers, "local", addServer);
    const approved = new Set(projectKey ? stringList(claudeJson.projects[projectKey].enabledMcpjsonServers) : []);
    const projectMcpPath = join(root ?? resolve(cwd), ".mcp.json");
    const projectMcp = readJson(projectMcpPath);
    if (projectMcp?.mcpServers && typeof projectMcp.mcpServers === "object") {
      for (const [name, entry] of Object.entries(projectMcp.mcpServers)) {
        if (!approved.has(name)) {
          skipped.push({
            kind: "mcp",
            name,
            reason: "project server is not in enabledMcpjsonServers",
            source: projectMcpPath,
          });
          continue;
        }
        addServer(name, entry, projectMcpPath);
      }
    }
    for (const plugin of pluginInstalls(claudeDir, pluginFlags, true)) {
      const fromFile = readJson(join(plugin.path, ".mcp.json"))?.mcpServers;
      const fromManifest = readJson(join(plugin.path, "plugin.json"))?.mcpServers
        ?? readJson(join(plugin.path, ".claude-plugin", "plugin.json"))?.mcpServers;
      addMcpObject(fromFile, plugin.path, (rawName, entry, source) => {
        addServer(`${plugin.prefix}--${rawName}`, entry, source);
      });
      addMcpObject(fromManifest, plugin.path, (rawName, entry, source) => {
        addServer(`${plugin.prefix}--${rawName}`, entry, source);
      });
    }
  }

  const instructions = [];
  const addInstruction = (path) => {
    if (!isFile(path)) return;
    instructions.push({ path });
  };
  addInstruction(join(claudeDir, "CLAUDE.md"));
  for (const dir of [...projectDirs].reverse()) {
    addInstruction(join(dir, ".claude", "CLAUDE.md"));
    addInstruction(join(dir, ".claude", "CLAUDE.local.md"));
    const rules = join(dir, ".claude", "rules");
    if (isDir(rules)) {
      for (const file of walkMd(rules)) addInstruction(file.full);
    }
  }

  return {
    skillPaths,
    commands,
    agents,
    mcpServers: [...servers.values()],
    instructions,
    skipped,
  };
}

export function instructionText(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "";
  }
  text = text.trim();
  if (!text) return "";
  if (text.length > MAX_INSTRUCTION_CHARS) {
    text = `${text.slice(0, MAX_INSTRUCTION_CHARS)}\n\n[truncated]`;
  }
  return `Source: ${path}\n\n${text}`;
}

export function loadedInstructionPaths(contextFiles) {
  const paths = [];
  for (const file of contextFiles ?? []) {
    if (typeof file === "string") paths.push(file);
    else if (file && typeof file === "object") {
      const path = file.path || file.filePath || file.filename;
      if (typeof path === "string") paths.push(path);
    }
  }
  return paths;
}

export function syncCommandSymlinks(dir, commands) {
  mkdirSync(dir, { recursive: true });
  const want = new Map(commands.map((command) => [`${command.name}.md`, command.source]));
  for (const name of readdirSync(dir)) {
    if (!want.has(name)) removePath(join(dir, name));
  }
  for (const [name, source] of want) linkExact(join(dir, name), source);
}

export function syncAgentSymlinks(agentsDir, agents, manifestPath) {
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(dirname(manifestPath), { recursive: true });
  let previous = [];
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (Array.isArray(parsed)) previous = parsed.filter((name) => typeof name === "string");
  } catch {
    previous = [];
  }
  const want = new Map(agents.map((agent) => [`${agent.name}.md`, agent.source]));
  for (const name of previous) {
    if (want.has(name)) continue;
    const dest = join(agentsDir, name);
    try {
      if (lstatSync(dest).isSymbolicLink()) unlinkSync(dest);
    } catch {
      // Already gone.
    }
  }
  const written = [];
  for (const [name, source] of want) {
    const dest = join(agentsDir, name);
    try {
      const stat = lstatSync(dest);
      if (!stat.isSymbolicLink()) continue;
    } catch {
      // Missing, so we can create it.
    }
    linkExact(dest, source);
    written.push(name);
  }
  writeFileSync(manifestPath, `${JSON.stringify(written.sort(), null, 2)}\n`);
  return written;
}

function claudeConfigDir(home, env) {
  const configured = env.CLAUDE_CONFIG_DIR;
  if (typeof configured === "string" && configured.trim()) {
    return resolve(configured.replace(/^~(?=$|\/)/, home));
  }
  return join(home, ".claude");
}

function pluginInstalls(claudeDir, flags, trustProject) {
  const installed = readJson(join(claudeDir, "plugins", "installed_plugins.json"));
  const groups = installed?.plugins;
  if (!groups || typeof groups !== "object") return [];
  const installs = [];
  for (const [id, entries] of Object.entries(groups)) {
    if (flags.get(id) === false) continue;
    const list = Array.isArray(entries) ? entries : [entries];
    const entry = list.filter(Boolean).at(-1);
    const path = entry?.installPath;
    if (typeof path !== "string" || !isDir(path)) continue;
    if (entry.scope === "project" && !trustProject) continue;
    const prefix = commandName(id.split("@")[0]);
    if (!prefix) continue;
    installs.push({ id, path, prefix });
  }
  return installs;
}

function mergePluginFlags(settingsList) {
  const flags = new Map();
  for (const settings of settingsList) {
    const raw = settings?.enabledPlugins;
    if (Array.isArray(raw)) {
      for (const id of raw) if (typeof id === "string") flags.set(id, true);
    } else if (raw && typeof raw === "object") {
      for (const [id, value] of Object.entries(raw)) flags.set(id, value !== false);
    }
  }
  return flags;
}

function addMcpObject(servers, source, add) {
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return;
  for (const [name, entry] of Object.entries(servers)) add(name, entry, source);
}

function matchingProject(projects, candidates) {
  if (!projects || typeof projects !== "object") return null;
  const wanted = new Set(candidates.filter(Boolean).map(norm));
  for (const key of Object.keys(projects)) {
    if (wanted.has(norm(key))) return key;
  }
  return null;
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function piMcpKeys(home, projectDir) {
  const keys = new Set();
  for (const path of [join(home, ".pi", "agent", "mcp.json"), projectDir ? join(projectDir, ".pi", "mcp.json") : null]) {
    if (!path) continue;
    const servers = readJson(path)?.mcpServers;
    if (!servers || typeof servers !== "object") continue;
    for (const name of Object.keys(servers)) {
      const cleaned = mcpName(name);
      if (cleaned) keys.add(mcpKey(cleaned));
    }
  }
  return keys;
}

function cleanServer(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { skip: "not an object" };
  if (entry.enabled === false || entry.disabled === true) return { skip: "disabled" };
  const type = typeof entry.type === "string" ? entry.type : typeof entry.transport === "string" ? entry.transport : "";
  if (type === "sse") return { skip: "sse is not supported by pi", warn: true };
  if (type && type !== "stdio" && type !== "http" && type !== "streamable-http") {
    return { skip: `unsupported type ${type}`, warn: true };
  }
  const config = {};
  if (type) config.type = type;
  if (typeof entry.command === "string" && entry.command.trim()) {
    let command = entry.command.trim();
    let args = Array.isArray(entry.args) ? entry.args.filter((arg) => typeof arg === "string") : null;
    if ((!args || args.length === 0) && /\s/.test(command)) {
      const parts = splitCommand(command);
      command = parts.shift() || command;
      args = parts;
    }
    config.command = command;
    if (args?.length) config.args = args;
  } else if (typeof entry.url === "string" && entry.url.trim()) {
    config.url = entry.url.trim();
    if (!config.type) config.type = "http";
  } else {
    return { skip: "no command or url" };
  }
  const env = stringRecord(entry.env);
  if (env) config.env = env;
  const headers = stringRecord(entry.headers);
  if (headers) config.headers = headers;
  if (typeof entry.cwd === "string" && entry.cwd.trim()) config.cwd = entry.cwd;
  if (typeof entry.description === "string" && entry.description.trim()) config.description = entry.description.trim();
  if (typeof entry.timeout === "number" && Number.isFinite(entry.timeout)) config.timeout = entry.timeout;
  if (isPlainObject(entry.oauth)) config.oauth = entry.oauth;
  if (isPlainObject(entry.auth)) config.auth = entry.auth;
  if (typeof entry.exposure === "string" && ["direct", "codemode", "deferred", "hidden"].includes(entry.exposure)) {
    config.exposure = entry.exposure;
  }
  if (isPlainObject(entry.toolExposure)) config.toolExposure = entry.toolExposure;
  return { config };
}

function stringRecord(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") out[key] = item;
    else if (typeof item === "number" || typeof item === "boolean") out[key] = String(item);
  }
  return Object.keys(out).length ? out : null;
}

function splitCommand(command) {
  const parts = [];
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  for (const match of command.matchAll(pattern)) parts.push(match[1] ?? match[2] ?? match[3]);
  return parts;
}

function commandName(relative) {
  const bare = String(relative).replace(/\\/g, "/").replace(/\.md$/i, "");
  return bare
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .join("--")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function mcpName(raw) {
  return String(raw)
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function mcpKey(name) {
  return name.toLowerCase().replace(/-/g, "_");
}

function walkMd(root) {
  const files = [];
  const seen = new Set();
  const visit = (dir, depth, rel) => {
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      let isDirectory = entry.isDirectory();
      let isAFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stat = statSync(full);
          isDirectory = stat.isDirectory();
          isAFile = stat.isFile();
        } catch {
          continue;
        }
      }
      if (isAFile && entry.name.toLowerCase().endsWith(".md")) files.push({ full, rel: child });
      else if (isDirectory && depth < MAX_WALK_DEPTH) visit(full, depth + 1, child);
    }
  };
  visit(root, 0, "");
  return files;
}

function ancestors(start, stopAt) {
  const stop = norm(stopAt);
  const out = [];
  let dir = resolve(start);
  for (;;) {
    out.push(dir);
    if (norm(dir) === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

function gitRoot(start) {
  let dir = resolve(start);
  for (;;) {
    try {
      if (lstatSync(join(dir, ".git"))) return dir;
    } catch {
      // Keep walking.
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function dedupePaths(paths) {
  const seen = new Set();
  const out = [];
  for (const path of paths) {
    let key = path;
    try {
      key = realpathSync(path);
    } catch {
      // Use the path as given.
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function norm(path) {
  return resolve(path).replace(/\/+$/, "") || "/";
}

function linkExact(dest, source) {
  try {
    if (lstatSync(dest).isSymbolicLink() && readlinkSync(dest) === source) return;
  } catch {
    // Create it below.
  }
  removePath(dest);
  symlinkSync(source, dest);
}

function removePath(path) {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function printSummary(found) {
  const line = (label, items) => {
    console.log(`${label}: ${items.length}`);
    for (const item of items) console.log(`  ${item}`);
  };
  line("skills", found.skillPaths);
  line("commands", found.commands.map((command) => `${command.name} <- ${command.source}`));
  line("agents", found.agents.map((agent) => `${agent.name} <- ${agent.source}`));
  line("mcp", found.mcpServers.map((server) => server.name));
  line("instructions", found.instructions.map((file) => file.path));
  if (found.skipped.length) {
    console.log(`skipped: ${found.skipped.length}`);
    for (const item of found.skipped) console.log(`  ${item.name}: ${item.reason}`);
  }
}

function main() {
  const sync = process.argv.includes("--sync");
  const trustProject = process.argv.includes("--trust");
  const home = homedir();
  const found = discover({ home, cwd: process.cwd(), env: process.env, trustProject });
  if (sync) {
    const bridge = join(home, ".pi", "agent", "claude-bridge");
    syncCommandSymlinks(join(bridge, "commands"), found.commands);
    syncAgentSymlinks(join(home, ".pi", "agent", "agents"), found.agents, join(bridge, "agent-manifest.json"));
  }
  printSummary(found);
  if (!trustProject) {
    console.log("project files load when pi trusts the project");
  }
}

const isDirectRun = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isDirectRun) main();
