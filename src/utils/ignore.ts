import { normalizeVaultPath } from "./path";

// Compile once per scan. A complete ** segment consumes zero or more directories.
// Single * never crosses a slash. A matched directory also excludes its descendants
// when checking individual remote paths without a directory traversal.
function compileRule(input: string): RegExp {
  let rule = input.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
  const rooted = input.startsWith("/") || input.startsWith("./") || rule.includes("/");
  rule = rule.replace(/\/+$/, "");
  const segments = rule.split("/").filter(Boolean);
  // "cache/**" can prune the directory itself without opening it.
  while (segments.length > 1 && segments[segments.length - 1] === "**") segments.pop();
  const basenameGlob = !rooted && rule.includes("*");
  let expression = basenameGlob ? "^(?:[^/]+/)*" : "^";
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === "**" && i < segments.length - 1) {
      expression += "(?:[^/]+/)*";
    } else if (segment === "**") {
      expression += ".*";
    } else {
      for (const character of segment.replace(/\*+/g, "*")) {
        expression += character === "*" ? "[^/]*" : character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
      if (i < segments.length - 1) expression += "/";
    }
  }
  return new RegExp(expression + "(?:/|$)");
}

export function defaultIgnoreSummary(selfPluginId: string, configDir = ".obsidian"): string {
  return `同步笔记和附件，以及 ${configDir} 下的 plugins、themes、snippets 和 appearance.json。` +
    `忽略工作区布局、其他配置、.git、.trash、.DS_Store 和 Thumbs.db。${selfPluginId} 的 data.json、local-manifest.json 和 *.tmp 也会跳过。`;
}

export function createIgnoreMatcher(selfPluginId: string, customIgnores = "", configDir = ".obsidian", pluginDir?: string) {
  const ownId = normalizeVaultPath(selfPluginId).toLowerCase();
  if (!ownId || ownId.includes("/")) throw new Error("Invalid plugin ID");
  const config = normalizeVaultPath(configDir).toLowerCase();
  if (!config) throw new Error("Invalid vault configuration directory");
  const configDirs = [...new Set([config, ".obsidian"])];
  const privateDirs = configDirs.map(dir => dir + "/plugins/" + ownId + "/");
  if (pluginDir) privateDirs.push(normalizeVaultPath(pluginDir).toLowerCase() + "/");
  const rules = customIgnores.split(/\r?\n/).map(rule => rule.trim()).filter(Boolean).map(compileRule);

  return (input: string, isFolder = false): boolean => {
    // Ignore matching is lexical so an excluded subtree can contain non-portable names.
    // The scanner validates each included child before issuing adapter operations.
    const path = input.replace(/\\/g, "/").split("/").filter(part => part && part !== ".").join("/");
    if (!path) return false;
    const lower = path.toLowerCase();
    if (lower === ".trash" || lower.startsWith(".trash/") ||
        lower.split("/").some(part => part === ".git" || part === ".ds_store" || part === "thumbs.db")) {
      return true;
    }
    for (const prefix of privateDirs) {
      if (lower.startsWith(prefix)) {
        const name = lower.slice(prefix.length).split("/")[0];
        if (name === "data.json" || name === "local-manifest.json" || name.endsWith(".tmp")) return true;
      }
    }
    for (const dir of configDirs) {
      if (lower === dir && !isFolder) return true;
      if (!lower.startsWith(dir + "/")) continue;
      const [group, id] = lower.slice(dir.length + 1).split("/");
      if (group === "appearance.json") {
        if (id !== undefined || isFolder) return true;
      } else if (group === "plugins" || group === "themes" || group === "snippets") {
        if (id === undefined && !isFolder) return true;
      } else {
        return true;
      }
    }
    return rules.some(rule => rule.test(path));
  };
}
