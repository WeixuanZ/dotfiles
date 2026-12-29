import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// One definition, Claude Code's. This extension only points pi at those
// files: skills and commands through resources_discover, MCP through
// registerMcpServer, agents as symlinks for pi-subagents, and instructions
// that pi did not already load from CLAUDE.md / AGENTS.md.

type Instruction = { path: string };
type Share = {
  discover: (input: { home: string; cwd: string; env: NodeJS.ProcessEnv; trustProject: boolean }) => {
    skillPaths: string[];
    commands: { name: string; source: string }[];
    agents: { name: string; source: string }[];
    mcpServers: { name: string; config: Record<string, unknown> }[];
    instructions: Instruction[];
    skipped: { kind: string; name: string; reason: string; warn?: boolean }[];
  };
  instructionText: (path: string) => string;
  loadedInstructionPaths: (contextFiles: unknown) => string[];
  syncCommandSymlinks: (dir: string, commands: { name: string; source: string }[]) => void;
  syncAgentSymlinks: (agentsDir: string, agents: { name: string; source: string }[], manifestPath: string) => string[];
};

const extensionDir = dirname(realpathSync(fileURLToPath(import.meta.url)));
const shareUrl = pathToFileURL(join(extensionDir, "../../../../scripts/lib/pi-claude-share.mjs")).href;

async function loadShare(): Promise<Share | null> {
  try {
    return (await import(shareUrl)) as Share;
  } catch {
    return null;
  }
}

function trusted(ctx: { isProjectTrusted?: () => boolean } | undefined): boolean {
  try {
    return ctx?.isProjectTrusted?.() === true;
  } catch {
    return false;
  }
}

export default async function (pi: ExtensionAPI) {
  const share = await loadShare();
  if (!share) {
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.notify("claude-bridge could not find scripts/lib/pi-claude-share.mjs", "error");
    });
    return;
  }

  const ownedMcp = new Map<string, string>();

  const syncFiles = (cwd: string, trustProject: boolean) => {
    const home = homedir();
    const found = share.discover({ home, cwd, env: process.env, trustProject });
    const bridge = join(home, ".pi", "agent", "claude-bridge");
    const commands = join(bridge, "commands");
    share.syncCommandSymlinks(commands, found.commands);
    share.syncAgentSymlinks(
      join(home, ".pi", "agent", "agents"),
      found.agents,
      join(bridge, "agent-manifest.json"),
    );
    return { found, commands };
  };

  const syncMcp = (found: ReturnType<typeof share.discover>) => {
    const next = new Map(found.mcpServers.map((server) => [server.name, JSON.stringify(server.config)]));
    for (const name of [...ownedMcp.keys()]) {
      if (next.has(name)) continue;
      try {
        pi.unregisterMcpServer(name);
      } catch {
        // The server was already replaced or was not ours.
      }
      ownedMcp.delete(name);
    }
    for (const [name, signature] of next) {
      if (ownedMcp.get(name) === signature) continue;
      if (ownedMcp.has(name)) {
        try {
          pi.unregisterMcpServer(name);
        } catch {
          // Registering the same name again replaces the previous config.
        }
      }
      const server = found.mcpServers.find((item) => item.name === name);
      if (!server) continue;
      try {
        pi.registerMcpServer(server.name, server.config as never);
        ownedMcp.set(name, signature);
      } catch {
        ownedMcp.delete(name);
      }
    }
    return found.skipped
      .filter((item) => item.kind === "mcp" && item.warn)
      .map((item) => `${item.name} (${item.reason})`);
  };

  let current: { skillPaths: string[]; promptPaths: string[]; instructions: Instruction[] } | null = null;
  const remember = (cwd: string, trustProject: boolean) => {
    const { found, commands } = syncFiles(cwd, trustProject);
    current = {
      skillPaths: found.skillPaths,
      promptPaths: found.commands.length ? [commands] : [],
      instructions: found.instructions,
    };
    return found;
  };

  try {
    remember(process.cwd(), false);
  } catch {
    current = null;
  }

  pi.on("session_start", (_event, ctx) => {
    try {
      const found = remember(ctx.cwd, trusted(ctx));
      const skippedMcp = syncMcp(found);
      if (ctx.hasUI && skippedMcp.length) {
        ctx.ui.notify(`Claude MCP not shared: ${skippedMcp.join("; ")}`, "warning");
      }
    } catch (error) {
      if (ctx.hasUI) ctx.ui.notify(`claude-bridge: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  });

  pi.on("resources_discover", (event, ctx) => {
    try {
      remember(event.cwd ?? ctx.cwd, trusted(ctx));
    } catch {
      return {};
    }
    return {
      skillPaths: current?.skillPaths ?? [],
      promptPaths: current?.promptPaths ?? [],
    };
  });

  pi.on("before_agent_start", (event) => {
    const files = current?.instructions ?? [];
    if (!files.length || !event.systemPromptOptions) return;
    const loaded = new Set(share.loadedInstructionPaths(event.systemPromptOptions.contextFiles).map((path) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    }));
    const blocks: string[] = [];
    for (const file of files) {
      let key = file.path;
      try {
        key = realpathSync(file.path);
      } catch {
        // Compare the path as given.
      }
      if (loaded.has(key)) continue;
      const text = share.instructionText(file.path);
      if (text) blocks.push(text);
    }
    if (!blocks.length) return;
    const options = event.systemPromptOptions as { sections?: Record<string, string> };
    options.sections = { ...options.sections, "claude-instructions": blocks.join("\n\n---\n\n") };
  });
}
