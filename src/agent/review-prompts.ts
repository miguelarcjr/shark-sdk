export const MEMORY_TOOL_SCHEMA = `
### Tool: memory
Persists durable facts, project conventions, and user preferences.
Parameters:
- \`action\` (string, required): "read" | "add" | "replace"
  *(Note: "remove" is blocked in background review mode).*
- \`target\` (string, required): "memory" | "user"
- \`content\` (string, required for "add" and "replace"): The text to append or replace with.
- \`old_str\` (string, required for "replace"): The exact existing substring in memory to be replaced.
`.trim();

export const SKILL_TOOL_SCHEMAS = `
### Tool: skill_manage
Creates or edits procedural skills (multi-step workflows).
Parameters:
- \`action\` (string, required): "create" | "edit" | "patch" | "write_file" | "remove_file"
- \`name\` (string, required): Lowercase, hyphen-delimited skill name.
- \`content\` (string, optional): Full Markdown text for the skill or subfile.
- \`file_path\` (string, optional): Relative path inside the skill directory.
- \`old_string\` (string, optional): Target substring to find when action="patch".
- \`new_string\` (string, optional): Replacement substring when action="patch".
- \`scope\` (string, optional): "local" | "global"

### Tool: skill_view
Reads an existing skill or subfile before modifying it.
Parameters:
- \`name\` (string, required): Name of the skill to view.
- \`file_path\` (string, optional): Subfile to inspect.

### Tool: skills_list
Lists available skills in the project.
Parameters:
- \`query\` (string, optional): Filter term to search for relevant skills.
`.trim();

export const COMMON_REVIEW_TOOLS = `
### Tool: read_file
Reads any project file (for inspecting configs, package.json, code context).
Parameters:
- \`path\` (string, required): Relative path of the file to inspect.
*(Note: Do NOT use read_file on MEMORY.md or USER.md; use the 'memory' tool instead).*

### Tool: complete_task
Concludes the background review cycle and presents a final summary.
Parameters:
- \`summary\` (string, required): Concise summary of what was reviewed, updated, or why no updates were needed.
`.trim();

export interface ReviewPromptOptions {
  reviewMemory: boolean;
  reviewSkills: boolean;
  refineFocus?: string;
}

export function buildReviewSystemPrompt(options: ReviewPromptOptions): string {
  const parts: string[] = [
    `You write durable memory entries and procedural skills by inspecting recent conversation history.`
  ];

  if (options.reviewMemory) {
    parts.push(`
## Memory Guidance
- Save developer preferences, communication style, or stack choices to USER.md (target: 'user').
- Save project conventions, test runners, port numbers, build steps, directory structures, and environment quirks to MEMORY.md (target: 'memory').
- NEVER call 'read_file' or 'create_file' on MEMORY.md or USER.md; always use the 'memory' tool action (action: 'add' | 'replace').
- Do NOT attempt to delete existing memories in background mode (Delete Gate active).

${MEMORY_TOOL_SCHEMA}`);
  }

  if (options.reviewSkills) {
    parts.push(`
## Skills Guidance
- Skills are STRICTLY for multi-step executable workflows, operational procedures, and how-to guides.
- Mandatory rule: You MUST invoke \`skill_view(name)\` to read existing skill contents before executing \`skill_manage\` patches or edits.

${SKILL_TOOL_SCHEMAS}`);
  }

  parts.push(`
${COMMON_REVIEW_TOOLS}

## Completion Rule
When all necessary updates are complete (or if no updates are needed), call 'complete_task' with a concise summary to finish the review cycle.`);

  if (options.refineFocus && options.refineFocus.trim() !== '') {
    parts.push(`
## User Refinement Focus (Highest Priority)
The user explicitly requested the following focus for this review cycle:
"${options.refineFocus.trim()}"
Prioritize capturing facts or skills related to this instruction.`);
  }

  return parts.join('\n\n').trim();
}

