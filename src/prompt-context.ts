import { MEMORY_POLICY_PROMPT, MEMORY_POLICY_PROMPT_COMPACT } from "./constants.js";
import type { MemoryConfig } from "./types.js";
import type { MemoryStore } from "./store/memory-store.js";
import type { StandingInstructions } from "./store/standing-instructions.js";

type MemoryPolicyConfig = Pick<MemoryConfig, "memoryPolicyStyle" | "memoryPolicyCustomText" | "skillsEnabled">;

function withoutSkillGuidance(prompt: string): string {
  return prompt
    .split("\n\n")
    .filter((section) => !section.startsWith("Procedural skills:\n") && !section.startsWith("Use the skill_manage tool"))
    .map((section) => section.split("\n").filter((line) => !line.startsWith("- skill_manage:")).join("\n"))
    .join("\n\n");
}

function builtInPolicyPrompt(prompt: string, skillsEnabled?: boolean): string {
  return skillsEnabled === false ? withoutSkillGuidance(prompt) : prompt;
}

export function resolveMemoryPolicyPrompt(config: MemoryPolicyConfig): string {
  const style = config.memoryPolicyStyle ?? "full";

  switch (style) {
    case "compact":
      return builtInPolicyPrompt(MEMORY_POLICY_PROMPT_COMPACT, config.skillsEnabled);
    case "custom":
      return config.memoryPolicyCustomText && config.memoryPolicyCustomText.trim().length > 0
        ? config.memoryPolicyCustomText
        : builtInPolicyPrompt(MEMORY_POLICY_PROMPT_COMPACT, config.skillsEnabled);
    case "none":
      return "";
    case "full":
    default:
      return builtInPolicyPrompt(MEMORY_POLICY_PROMPT, config.skillsEnabled);
  }
}

/**
 * Standing instructions are appended in *every* mode, including policy-only
 * and policy style "none". That is the whole point of the store: a rule the
 * user pinned must not depend on the model choosing to run memory_search
 * before the action it forbids (#121). They go last so they read as the
 * operative directive rather than as recalled context.
 */
export async function buildPromptContext(
  config: Pick<MemoryConfig, "memoryMode" | "memoryPolicyStyle" | "memoryPolicyCustomText" | "skillsEnabled">,
  store: MemoryStore,
  projectStore: MemoryStore | null,
  projectName: string,
  standing: StandingInstructions | null = null,
): Promise<string> {
  const standingBlock = standing?.formatForSystemPrompt() ?? "";

  if (config.memoryMode === "policy-only") {
    return [resolveMemoryPolicyPrompt(config), standingBlock].filter(Boolean).join("\n\n");
  }

  const memoryBlock = store.formatForSystemPrompt();
  const projectBlock = projectStore ? projectStore.formatProjectBlock(projectName) : "";

  const parts: string[] = [];
  if (memoryBlock) parts.push(memoryBlock);
  if (projectBlock) parts.push(projectBlock);
  if (standingBlock) parts.push(standingBlock);

  return parts.join("\n\n");
}
