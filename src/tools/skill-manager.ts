import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import { defineTool, type ToolDefinition } from './tool-registry.js';

export interface SkillMetadata {
  name: string;
  description: string;
  isPinned?: boolean;
}

export interface SkillUsageMetadata {
  created_by: 'user' | 'agent';
  created_at: string;
  last_used_at: string;
  use_count: number;
  version?: number;
}

export interface SkillManageParams {
  action: 'create' | 'edit' | 'patch' | 'write_file' | 'remove_file' | 'delete';
  name: string;
  content?: string;
  file_path?: string;
  old_string?: string;
  new_string?: string;
  scope?: 'local' | 'global';
}

export interface PendingSkillChange {
  id: string;
  timestamp: string;
  params: SkillManageParams;
  summary: string;
}

export interface SkillManageResult {
  status: 'success' | 'pending' | 'error';
  message: string;
  pendingId?: string;
}

export interface SkillManagerOptions {
  projectRoot?: string;
  globalSkillsDir?: string;
  pinnedSkills?: string[];
  writeApproval?: boolean;
}

export class SkillManager {
  private activeSkills: Set<string> = new Set();
  private skillPrompts: Map<string, string> = new Map();
  private projectRoot: string;
  private globalSkillsDir: string;
  private pinnedSkills: string[];
  private writeApproval: boolean;

  constructor(options: SkillManagerOptions = {}) {
    this.projectRoot = options.projectRoot || process.cwd();
    this.globalSkillsDir = options.globalSkillsDir || path.join(os.homedir(), '.shark', 'skills');
    this.pinnedSkills = options.pinnedSkills || [];
    this.writeApproval = options.writeApproval ?? false;
  }

  parseSkillFrontmatter(content: string): Partial<SkillMetadata> {
    const match = content.match(/^---[\r\n]+([\s\S]*?)[\r\n]+---/);
    if (!match) return {};
    const yamlBlock = match[1];
    const result: Partial<SkillMetadata> = {};

    const nameMatch = yamlBlock.match(/(?:^|\n)name:\s*["']?([^"'\r\n]+)["']?/);
    if (nameMatch) {
      result.name = nameMatch[1].trim();
    }

    const descMatch = yamlBlock.match(/(?:^|\n)description:\s*(?:["']([\s\S]*?)["']|([^\r\n]+))/);
    if (descMatch) {
      result.description = (descMatch[1] || descMatch[2] || '').trim();
    }

    return result;
  }

  async loadSkillFromFile(filePath: string): Promise<string> {
    const content = await fs.readFile(filePath, 'utf-8');
    return content.replace(/^---[\s\S]*?---\s*/, '');
  }

  interpolateTemplateVariables(content: string, skillDir: string, sessionId?: string): string {
    const normalizedSkillDir = skillDir.replace(/\\/g, '/');
    const activeSessionId = sessionId || 'default-session';
    return content
      .replace(/\$\{SHARK_SKILL_DIR\}/g, normalizedSkillDir)
      .replace(/\$\{HERMES_SKILL_DIR\}/g, normalizedSkillDir)
      .replace(/\$\{SHARK_SESSION_ID\}/g, activeSessionId)
      .replace(/\$\{HERMES_SESSION_ID\}/g, activeSessionId);
  }

  private async resolveSkillDir(skillName: string): Promise<{ skillDir: string; isLocal: boolean }> {
    const candidatePaths = [
      path.join(this.projectRoot, '.agents', 'skills', skillName),
      path.join(this.projectRoot, '.agent', 'skills', skillName),
      path.join(this.projectRoot, 'skills', skillName)
    ];

    for (const localPath of candidatePaths) {
      try {
        await fs.access(localPath);
        return { skillDir: localPath, isLocal: true };
      } catch {}
    }

    const globalPath = path.join(this.globalSkillsDir, skillName);
    try {
      await fs.access(globalPath);
      return { skillDir: globalPath, isLocal: false };
    } catch {
      throw new Error(`Skill '${skillName}' not found globally or locally.`);
    }
  }

  private async updateUsageMetadata(skillDir: string, createdBy: 'user' | 'agent' = 'user'): Promise<void> {
    const usagePath = path.join(skillDir, '.usage.json');
    const now = new Date().toISOString();
    let usage: SkillUsageMetadata = {
      created_by: createdBy,
      created_at: now,
      last_used_at: now,
      use_count: 0
    };

    try {
      const raw = await fs.readFile(usagePath, 'utf-8');
      usage = JSON.parse(raw);
      usage.last_used_at = now;
      usage.use_count = (usage.use_count || 0) + 1;
    } catch {
      usage.use_count = 1;
    }

    try {
      await fs.writeFile(usagePath, JSON.stringify(usage, null, 2), 'utf-8');
    } catch {}
  }

  async viewSkill(name: string, filePath?: string, sessionId?: string): Promise<string> {
    const { skillDir } = await this.resolveSkillDir(name);
    const relPath = filePath || 'SKILL.md';
    const targetPath = path.resolve(skillDir, relPath);

    if (!targetPath.startsWith(path.resolve(skillDir))) {
      throw new Error(`Access denied: path '${relPath}' escapes skill directory.`);
    }

    const rawContent = await fs.readFile(targetPath, 'utf-8');
    let processedContent = rawContent;
    if (relPath === 'SKILL.md' || relPath.endsWith('/SKILL.md')) {
      processedContent = rawContent.replace(/^---[\s\S]*?---\s*/, '');
    }

    const interpolated = this.interpolateTemplateVariables(processedContent, skillDir, sessionId);
    await this.updateUsageMetadata(skillDir);
    return interpolated;
  }

  async listSkills(query?: string): Promise<string> {
    const skillsMetadata = await this.getAvailableSkillsMetadata();
    let filtered = skillsMetadata;
    if (query && query.trim()) {
      const q = query.toLowerCase().trim();
      filtered = skillsMetadata.filter(s =>
        s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
      );
    }

    if (filtered.length === 0) {
      return 'No skills found.';
    }

    return filtered
      .map(s => {
        const shortDesc = s.description.length > 60 ? s.description.slice(0, 57) + '...' : s.description;
        const descPart = shortDesc ? `: ${shortDesc}` : '';
        const pinnedPart = s.isPinned ? ' [pinned]' : '';
        return `- **${s.name}**${descPart}${pinnedPart}`;
      })
      .join('\n');
  }

  async manageSkill(params: SkillManageParams): Promise<SkillManageResult> {
    if (!params.name || !/^[a-zA-Z0-9_-]+$/.test(params.name)) {
      return { status: 'error', message: `Invalid skill name '${params.name}'. Must be alphanumeric with dashes or underscores.` };
    }

    const targetScope = params.scope || 'local';
    const baseDir = targetScope === 'global'
      ? this.globalSkillsDir
      : path.join(this.projectRoot, '.agents', 'skills');

    const skillDir = path.join(baseDir, params.name);

    if (this.pinnedSkills.includes(params.name) && params.action === 'delete') {
      return {
        status: 'error',
        message: `Skill '${params.name}' is pinned and protected against deletion.`
      };
    }

    if (this.writeApproval) {
      const pendingId = `chg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const pendingDir = path.join(this.projectRoot, '.shark', 'pending', 'skills', pendingId);
      await fs.mkdir(pendingDir, { recursive: true });

      const pendingChange: PendingSkillChange = {
        id: pendingId,
        timestamp: new Date().toISOString(),
        params,
        summary: `Modify skill '${params.name}' (${params.action})`
      };

      await fs.writeFile(path.join(pendingDir, 'request.json'), JSON.stringify(pendingChange, null, 2), 'utf-8');

      return {
        status: 'pending',
        pendingId,
        message: `Skill modification for '${params.name}' staged with ID '${pendingId}'.`
      };
    }

    return this.executeSkillChange(params, baseDir, skillDir);
  }

  private async executeSkillChange(
    params: SkillManageParams,
    baseDir: string,
    skillDir: string
  ): Promise<SkillManageResult> {
    try {
      switch (params.action) {
        case 'create': {
          await fs.mkdir(skillDir, { recursive: true });
          const skillMdPath = path.join(skillDir, 'SKILL.md');
          await fs.writeFile(skillMdPath, params.content || '', 'utf-8');
          await this.updateUsageMetadata(skillDir, 'agent');
          return { status: 'success', message: `Skill '${params.name}' created successfully.` };
        }

        case 'edit': {
          await fs.mkdir(skillDir, { recursive: true });
          const skillMdPath = path.join(skillDir, 'SKILL.md');
          await fs.writeFile(skillMdPath, params.content || '', 'utf-8');
          await this.updateUsageMetadata(skillDir);
          return { status: 'success', message: `Skill '${params.name}' updated successfully.` };
        }

        case 'patch': {
          const skillMdPath = path.join(skillDir, 'SKILL.md');
          let content = '';
          try {
            content = await fs.readFile(skillMdPath, 'utf-8');
          } catch {
            return { status: 'error', message: `SKILL.md not found in '${skillDir}'.` };
          }

          if (!params.old_string || !content.includes(params.old_string)) {
            return { status: 'error', message: `old_string not found in SKILL.md of '${params.name}'.` };
          }

          const patched = content.replace(params.old_string, params.new_string || '');
          await fs.writeFile(skillMdPath, patched, 'utf-8');
          await this.updateUsageMetadata(skillDir);
          return { status: 'success', message: `Skill '${params.name}' patched successfully.` };
        }

        case 'write_file': {
          if (!params.file_path) {
            return { status: 'error', message: 'file_path is required for write_file action.' };
          }
          const targetPath = path.resolve(skillDir, params.file_path);
          if (!targetPath.startsWith(path.resolve(skillDir))) {
            return { status: 'error', message: `Access denied: '${params.file_path}' escapes skill directory.` };
          }

          await fs.mkdir(path.dirname(targetPath), { recursive: true });
          await fs.writeFile(targetPath, params.content || '', 'utf-8');
          await this.updateUsageMetadata(skillDir);
          return { status: 'success', message: `File '${params.file_path}' in skill '${params.name}' saved successfully.` };
        }

        case 'remove_file': {
          if (!params.file_path) {
            return { status: 'error', message: 'file_path is required for remove_file action.' };
          }
          const targetPath = path.resolve(skillDir, params.file_path);
          if (!targetPath.startsWith(path.resolve(skillDir))) {
            return { status: 'error', message: `Access denied: '${params.file_path}' escapes skill directory.` };
          }

          await fs.unlink(targetPath);
          return { status: 'success', message: `File '${params.file_path}' removed from skill '${params.name}'.` };
        }

        case 'delete': {
          await fs.access(skillDir);
          const archiveDir = path.join(baseDir, '.archive');
          await fs.mkdir(archiveDir, { recursive: true });
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const archiveTarget = path.join(archiveDir, `${params.name}_${timestamp}`);
          await fs.rename(skillDir, archiveTarget);
          return { status: 'success', message: `Skill '${params.name}' archived to .archive/${params.name}_${timestamp}.` };
        }

        default:
          return { status: 'error', message: `Unknown skill action '${(params as any).action}'.` };
      }
    } catch (error: any) {
      return { status: 'error', message: `Failed to execute skill action '${params.action}': ${error.message}` };
    }
  }

  async getAvailableSkillsMetadata(): Promise<SkillMetadata[]> {
    const localCandidates = [
      path.join(this.projectRoot, '.agents', 'skills'),
      path.join(this.projectRoot, '.agent', 'skills'),
      path.join(this.projectRoot, 'skills')
    ];

    const skillsMap = new Map<string, SkillMetadata>();

    const scanDir = async (dir: string) => {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            const skillMdPath = path.join(dir, entry.name, 'SKILL.md');
            try {
              const content = await fs.readFile(skillMdPath, 'utf-8');
              const parsed = this.parseSkillFrontmatter(content);
              const name = parsed.name || entry.name;
              const description = parsed.description || '';
              const isPinned = this.pinnedSkills.includes(name) || this.pinnedSkills.includes(entry.name);
              skillsMap.set(entry.name, isPinned ? { name, description, isPinned: true } : { name, description });
            } catch {}
          }
        }
      } catch {}
    };

    await scanDir(this.globalSkillsDir);
    for (const localDir of localCandidates) {
      await scanDir(localDir);
    }

    return Array.from(skillsMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  formatSkillsIndex(skills: SkillMetadata[]): string {
    if (!skills || skills.length === 0) return '';
    return skills
      .map(s => {
        const shortDesc = s.description.length > 60 ? s.description.slice(0, 57) + '...' : s.description;
        const descPart = shortDesc ? `: ${shortDesc}` : '';
        const pinnedPart = s.isPinned ? ' [pinned]' : '';
        return `- **${s.name}**${descPart}${pinnedPart}`;
      })
      .join('\n');
  }

  async getSkillsIndexPrompt(): Promise<string> {
    const skills = await this.getAvailableSkillsMetadata();
    const formatted = this.formatSkillsIndex(skills);
    if (!formatted) return '';
    return `<skills_index>\n${formatted}\n</skills_index>`;
  }

  reset() {
    this.activeSkills.clear();
    this.skillPrompts.clear();
  }
}

export function createSkillTools(manager: SkillManager = new SkillManager()): ToolDefinition<any>[] {
  const skillsListTool = defineTool({
    name: 'skills_list',
    description: 'Lista as skills procedurais disponíveis no projeto ou globalmente',
    schema: z.object({
      query: z.string().optional()
    }),
    execute: async ({ query }) => {
      const list = await manager.listSkills(query);
      return `[Action skills_list Success]:\n${list}`;
    }
  });

  const skillViewTool = defineTool({
    name: 'skill_view',
    description: 'Carrega as instruções detalhadas de uma skill (SKILL.md ou subarquivo) sob demanda',
    schema: z.object({
      name: z.string().min(1),
      file_path: z.string().optional()
    }),
    execute: async ({ name, file_path }, ctx) => {
      const content = await manager.viewSkill(name, file_path, ctx.sessionId);
      return `[Action skill_view("${name}") Success]:\n${content}`;
    }
  });

  const skillManageTool = defineTool({
    name: 'skill_manage',
    description: 'Cria, edita, aplica patch ou arquiva skills procedurais',
    schema: z.object({
      action: z.enum(['create', 'edit', 'patch', 'write_file', 'remove_file', 'delete']),
      name: z.string().min(1),
      content: z.string().optional(),
      file_path: z.string().optional(),
      old_string: z.string().optional(),
      new_string: z.string().optional(),
      scope: z.enum(['local', 'global']).optional()
    }),
    execute: async (args) => {
      const res = await manager.manageSkill(args);
      if (res.status === 'success') {
        return `[Action skill_manage("${args.action}", "${args.name}") Success]: ${res.message}`;
      }
      if (res.status === 'pending') {
        return `[Action skill_manage("${args.action}", "${args.name}") Pending Approval]: ${res.message}`;
      }
      throw new Error(res.message);
    }
  });

  return [skillsListTool, skillViewTool, skillManageTool];
}

