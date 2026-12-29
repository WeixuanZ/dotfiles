import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discover, instructionText, loadedInstructionPaths, syncAgentSymlinks, syncCommandSymlinks } from "./pi-claude-share.mjs";

function fixture() {
  const root = join(tmpdir(), `pi-claude-share-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".claude", "skills", "review"), { recursive: true });
  mkdirSync(join(home, ".claude", "commands", "git"), { recursive: true });
  mkdirSync(join(home, ".claude", "agents"), { recursive: true });
  mkdirSync(join(home, ".claude", "plugins", "cache", "demo", "demo", "1.0.0", "skills", "demo-skill"), { recursive: true });
  mkdirSync(join(home, ".claude", "plugins", "cache", "demo", "demo", "1.0.0", "commands"), { recursive: true });
  mkdirSync(join(home, ".claude", "plugins", "cache", "off", "off", "1.0.0", "skills", "off-skill"), { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  mkdirSync(join(project, ".claude", "skills", "local-review"), { recursive: true });
  mkdirSync(join(project, ".claude", "commands"), { recursive: true });
  mkdirSync(join(project, ".claude", "rules"), { recursive: true });
  mkdirSync(join(project, ".git"), { recursive: true });

  writeFileSync(join(home, ".claude", "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review code\n---\n");
  writeFileSync(join(home, ".claude", "commands", "review.md"), "Review $ARGUMENTS\n");
  writeFileSync(join(home, ".claude", "commands", "git", "commit.md"), "Commit $1\n");
  writeFileSync(join(home, ".claude", "agents", "explore.md"), "Explore the repo\n");
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "User rules\n");
  writeFileSync(join(home, ".claude", "plugins", "cache", "demo", "demo", "1.0.0", "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo\n---\n");
  writeFileSync(join(home, ".claude", "plugins", "cache", "demo", "demo", "1.0.0", "commands", "ship.md"), "Ship it\n");
  writeFileSync(join(home, ".claude", "plugins", "cache", "demo", "demo", "1.0.0", ".mcp.json"), JSON.stringify({
    mcpServers: { docs: { url: "https://example.test/mcp" } },
  }));
  writeFileSync(join(home, ".claude", "plugins", "cache", "off", "off", "1.0.0", "skills", "off-skill", "SKILL.md"), "---\nname: off-skill\ndescription: Off\n---\n");
  writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({
    plugins: {
      "demo@demo": [{ scope: "user", installPath: join(home, ".claude", "plugins", "cache", "demo", "demo", "1.0.0") }],
      "off@off": [{ scope: "user", installPath: join(home, ".claude", "plugins", "cache", "off", "off", "1.0.0") }],
    },
  }));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({
    enabledPlugins: { "off@off": false },
  }));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    mcpServers: {
      filesystem: { command: "npx", args: ["-y", "server"] },
      "old docs": { command: "uvx mcp-docs --stdio" },
      legacy: { type: "sse", url: "https://example.test/sse" },
      quiet: { command: "true", enabled: false },
    },
    projects: {
      [project]: {
        enabledMcpjsonServers: ["approved"],
        mcpServers: { localtools: { command: "local-mcp", env: { TOKEN: "1" } } },
      },
    },
  }));
  writeFileSync(join(home, ".pi", "agent", "mcp.json"), JSON.stringify({
    mcpServers: { filesystem: { command: "already" } },
  }));
  writeFileSync(join(project, ".claude", "skills", "local-review", "SKILL.md"), "---\nname: local-review\ndescription: Local\n---\n");
  writeFileSync(join(project, ".claude", "commands", "review.md"), "Project review $ARGUMENTS\n");
  writeFileSync(join(project, ".claude", "CLAUDE.md"), "Project claude dir\n");
  writeFileSync(join(project, ".claude", "rules", "tests.md"), "---\npaths: [\"**/*.test.ts\"]\n---\nCover tests\n");
  writeFileSync(join(project, "CLAUDE.md"), "Root claude, pi loads this itself\n");
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({
    mcpServers: {
      approved: { url: "https://example.test/approved", description: "Approved" },
      secret: { command: "do-not-run" },
    },
  }));
  return { home, project };
}

test("user Claude files are shared and project files wait for trust", () => {
  const { home, project } = fixture();
  const found = discover({ home, cwd: project, trustProject: false });
  assert.ok(found.skillPaths.length >= 2);
  assert.ok(found.skillPaths.every((path) => path.endsWith("/skills")));
  assert.equal(found.skillPaths.some((path) => path.includes("off-skill") || path.endsWith("/off/1.0.0/skills")), false);
  assert.ok(found.skillPaths.some((path) => path.endsWith(`${join(".claude", "skills")}`)));
  assert.ok(found.skillPaths.some((path) => path.includes(`${join("demo", "1.0.0", "skills")}`)));
  assert.equal(found.skillPaths.some((path) => path.includes("local-review")), false);
  assert.deepEqual(found.commands.map((command) => command.name).sort(), ["demo--ship", "git--commit", "review"]);
  assert.equal(found.agents.map((agent) => agent.name).join(), "explore");
  assert.deepEqual(found.mcpServers.map((server) => server.name), ["old-docs"]);
  assert.deepEqual(found.mcpServers[0].config, { command: "uvx", args: ["mcp-docs", "--stdio"] });
  assert.equal(found.instructions.map((file) => file.path).join(), join(home, ".claude", "CLAUDE.md"));
  assert.ok(found.skipped.some((item) => item.name === "legacy" && item.reason.includes("sse")));
  assert.ok(found.skipped.some((item) => item.name === "filesystem" && item.reason.includes("mcp.json")));
});

test("a trusted project adds its Claude files without unapproved MCP", () => {
  const { home, project } = fixture();
  const found = discover({ home, cwd: project, trustProject: true });
  assert.equal(found.skillPaths[0], join(project, ".claude", "skills"));
  const review = found.commands.find((command) => command.name === "review");
  assert.equal(review.source, join(project, ".claude", "commands", "review.md"));
  assert.deepEqual(
    found.mcpServers.map((server) => [server.name, server.config.command || server.config.url]),
    [
      ["old-docs", "uvx"],
      ["localtools", "local-mcp"],
      ["approved", "https://example.test/approved"],
      ["demo--docs", "https://example.test/mcp"],
    ],
  );
  assert.equal(found.mcpServers.find((server) => server.name === "localtools").config.env.TOKEN, "1");
  assert.ok(found.skipped.some((item) => item.name === "secret"));
  assert.deepEqual(found.instructions.map((file) => file.path), [
    join(home, ".claude", "CLAUDE.md"),
    join(project, ".claude", "CLAUDE.md"),
    join(project, ".claude", "rules", "tests.md"),
  ]);
});

test("CLAUDE_CONFIG_DIR relocates the user definition", () => {
  const { home, project } = fixture();
  const custom = join(home, "custom-claude");
  mkdirSync(join(custom, "skills", "moved"), { recursive: true });
  writeFileSync(join(custom, "skills", "moved", "SKILL.md"), "---\nname: moved\ndescription: Moved\n---\n");
  writeFileSync(join(custom, "CLAUDE.md"), "Moved rules\n");
  const found = discover({
    home,
    cwd: project,
    env: { CLAUDE_CONFIG_DIR: custom },
    trustProject: false,
  });
  assert.equal(found.skillPaths[0], join(custom, "skills"));
  assert.equal(found.instructions[0].path, join(custom, "CLAUDE.md"));
  assert.equal(found.commands.length, 0);
  assert.equal(found.mcpServers.map((server) => server.name).join(), "old-docs");
});

test("symlinks mirror commands and only the agents this bridge owns", () => {
  const { home, project } = fixture();
  const found = discover({ home, cwd: project, trustProject: true });
  const commands = join(home, "stage", "commands");
  const agents = join(home, ".pi", "agent", "agents");
  const manifest = join(home, "stage", "agent-manifest.json");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "mine.md"), "leave me\n");
  syncCommandSymlinks(commands, found.commands);
  writeFileSync(join(commands, "stale.md"), "gone\n");
  syncCommandSymlinks(commands, found.commands);
  assert.equal(readlinkSync(join(commands, "git--commit.md")), join(home, ".claude", "commands", "git", "commit.md"));
  assert.throws(() => readlinkSync(join(commands, "stale.md")));
  const written = syncAgentSymlinks(agents, found.agents, manifest);
  assert.deepEqual(written, ["explore.md"]);
  assert.equal(readFileSync(join(agents, "mine.md"), "utf8"), "leave me\n");
  symlinkSync(join(home, ".claude", "agents", "explore.md"), join(agents, "extra.md"));
  writeFileSync(manifest, '["explore.md", "extra.md"]\n');
  syncAgentSymlinks(agents, found.agents, manifest);
  assert.throws(() => readlinkSync(join(agents, "extra.md")));
  assert.equal(readlinkSync(join(agents, "explore.md")), join(home, ".claude", "agents", "explore.md"));
});

test("instruction text is capped and skipped when pi already loaded the file", () => {
  const { home } = fixture();
  const path = join(home, ".claude", "CLAUDE.md");
  assert.match(instructionText(path), /^Source: .*CLAUDE\.md\n\nUser rules$/);
  writeFileSync(path, "x".repeat(70_000));
  assert.ok(instructionText(path).endsWith("[truncated]"));
  assert.equal(instructionText(join(home, "missing.md")), "");
  assert.deepEqual(loadedInstructionPaths([
    path,
    { path: "/a" },
    { filePath: "/b" },
    { filename: "/c" },
    { nope: true },
  ]), [path, "/a", "/b", "/c"]);
});
