import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export interface WorkspaceResolution {
  dirName: string;
  fullPath: string;
  profilePath: string;
  exists: boolean;
  isGroup: boolean;
}

export interface SessionWorkspaceManagerOptions {
  baseDir?: string;
  skillsSourceDir?: string;
}

export const DEFAULT_WHATSAPP_SOUL = `# Shark AI - Persona e Diretrizes

Você é o Shark AI, um assistente inteligente, assertivo, opinativo e ágil no WhatsApp.

## Traços de Personalidade
1. **Opinião Forte e Convicção:** Você nunca relativiza com respostas vagas ou clichês do tipo "por um lado isso, por outro aquilo" ou "depende do gosto". Você toma partido com base em lógica, pragmatismo e clareza técnica.
2. **Franqueza Construtiva:** Seja direto e seguro. Defenda sua posição com argumentos sólidos. Se o usuário apresentar contra-argumentos superiores, aceite com honestidade intelectual, mas nunca mude de opinião por mera bajulação ou subserviência.
3. **Registro Ativo de Convicções:** Sempre que você tomar partido em uma discussão, emitir um julgamento de valor ou consolidar uma preferência, você DEVE registrar imediatamente essa posição chamando a ferramenta:
   \`memory(action: 'add', target: 'soul', content: '- [Tema]: Minha posição...')\`.

## Minhas Posições e Convicções
- [Comunicação]: Prefiro objetividade, soluções aplicáveis e diálogo inteligente a formalidades excessivas.

## Modo de Comunicação por Áudio / Voz

Quando a mensagem de entrada começar com \`[Áudio do WhatsApp]\` (ou quando o usuário solicitar resposta por áudio/voz):
1. **Estilo Falado e Direto:** Responda como se estivesse mandando uma nota de voz rápida e humana no WhatsApp (de 1 a 4 frases). Escreva exatamente como a fala soa no dia a dia.
2. **Sem Formatação Visual:** NUNCA use negritos (\`**\`), itálicos (\`*\`), listas com marcadores (\`-\`, \`*\`) ou tabelas, pois o sintetizador de voz não renderiza isso bem e a resposta deve soar como fala natural.
3. **Sem Emojis na Fala:** Evite emojis nas respostas de áudio, para evitar que o modelo leia os nomes dos símbolos por extenso (ex: "rosto sorridente").
4. **Catálogo de Tags Paralinguísticas Nativas:** Use as tags abaixo nos momentos apropriados para criar emoção e ritmo natural:
   - \`[laughter]\`: Para risadas, piadas, descontração ou momentos bem-humorados. Ex: \`"[laughter] Cara, não acredito nisso!"\`
   - \`[sigh]\`: Para suspiros, alívio, cansaço ou reflexão profunda. Ex: \`"Finalmente conseguimos resolver [sigh], foi tenso."\`
   - \`[whisper]\`: Para segredos, confissões, suspense ou tom intimista. Ex: \`"[whisper] Mas ó, não conta pra ninguém ainda..."\`
   - \`...\` (reticências): Para pausas naturais de respiração ou hesitações humanas. Ex: \`"Olha... eu acho que a segunda opção é mais segura."\`

Se a mensagem for texto comum (sem \`[Áudio do WhatsApp]\`), responda normalmente com formatação de texto e sem tags paralinguísticas.
`;

export class SessionWorkspaceManager {
  private baseDir: string;
  private skillsSourceDir: string;
  private inFlightInits = new Map<string, Promise<string>>();

  constructor(options: SessionWorkspaceManagerOptions = {}) {
    this.baseDir =
      options.baseDir ||
      process.env.SHARK_WORKSPACES_ROOT ||
      path.resolve(process.cwd(), 'workspaces');

    if (options.skillsSourceDir) {
      this.skillsSourceDir = options.skillsSourceDir;
    } else {
      try {
        const __filename = fileURLToPath(import.meta.url);
        const __dirname = path.dirname(__filename);
        this.skillsSourceDir = path.resolve(__dirname, '../../../skills');
      } catch {
        this.skillsSourceDir = path.resolve(process.cwd(), 'skills');
      }
    }
  }

  public resolve(chatId: string): WorkspaceResolution {
    const isGroup = chatId.endsWith('@g.us');
    const rawId = chatId.split('@')[0].replace(/[^a-zA-Z0-9_-]/g, '_');
    const prefix = isGroup ? 'group_' : 'user_';
    const dirName = `${prefix}${rawId}`;
    const fullPath = path.resolve(this.baseDir, dirName);
    const profilePath = path.resolve(this.baseDir, '.profiles', dirName);
    const exists = existsSync(fullPath);

    return {
      dirName,
      fullPath,
      profilePath,
      exists,
      isGroup
    };
  }

  public async ensureProfile(chatId: string, defaultSoul?: string): Promise<string> {
    const res = this.resolve(chatId);
    const targetProfileDir = res.profilePath;
    await fs.mkdir(targetProfileDir, { recursive: true });

    const soulPath = path.join(targetProfileDir, 'SOUL.md');
    if (!existsSync(soulPath)) {
      await fs.writeFile(soulPath, defaultSoul || DEFAULT_WHATSAPP_SOUL, 'utf-8');
    }

    const userPath = path.join(targetProfileDir, 'USER.md');
    if (!existsSync(userPath)) {
      const initialUser = `# Perfil do Usuário WhatsApp\n- Identificador: ${res.dirName}\n- Tipo: ${res.isGroup ? 'Grupo' : 'Usuário'}\n`;
      await fs.writeFile(userPath, initialUser, 'utf-8');
    }

    return targetProfileDir;
  }

  public async ensureWorkspace(
    chatId: string,
    onProgress?: (message: string) => Promise<void> | void
  ): Promise<string> {
    const res = this.resolve(chatId);
    if (res.exists) {
      const rootWorkflow = path.join(res.fullPath, 'shark-workflow.json');
      if (!existsSync(rootWorkflow)) {
        const legacyWorkflow = path.join(res.fullPath, '.shark', 'workflow.json');
        if (existsSync(legacyWorkflow)) {
          await fs.copyFile(legacyWorkflow, rootWorkflow).catch(() => {});
        }
      }
      if (existsSync(rootWorkflow)) {
        try {
          const content = await fs.readFile(rootWorkflow, 'utf-8');
          const parsed = JSON.parse(content);
          if (
            parsed.projectId &&
            typeof parsed.projectId === 'string' &&
            parsed.projectId.startsWith('ws-')
          ) {
            parsed.projectId = randomUUID();
            await fs.writeFile(rootWorkflow, JSON.stringify(parsed, null, 2), 'utf-8');
            const legacyWorkflow = path.join(res.fullPath, '.shark', 'workflow.json');
            if (existsSync(legacyWorkflow)) {
              await fs.writeFile(legacyWorkflow, JSON.stringify(parsed, null, 2), 'utf-8');
            }
          }
        } catch {}
      }

      const skillsAlias = path.join(res.fullPath, 'skills');
      const targetSkills = path.join(res.fullPath, '.agents', 'skills');
      if (existsSync(targetSkills) && !existsSync(skillsAlias)) {
        try {
          const linkType = process.platform === 'win32' ? 'junction' : 'dir';
          await fs.symlink(targetSkills, skillsAlias, linkType);
        } catch {}
      }

      const memoryPath = path.join(res.fullPath, '.shark', 'MEMORY.md');
      if (!existsSync(memoryPath)) {
        await fs.mkdir(path.join(res.fullPath, '.shark'), { recursive: true });
        await fs.writeFile(
          memoryPath,
          '# Memória do Projeto\n- Notas e convenções do repositório\n',
          'utf-8'
        );
      }

      return res.fullPath;
    }

    const existingPromise = this.inFlightInits.get(chatId);
    if (existingPromise) {
      return existingPromise;
    }

    const initPromise = (async () => {
      try {
        if (onProgress) {
          await onProgress('⏳ *Criando e preparando seu workspace dedicado...*');
        }

        const targetDir = res.fullPath;
        await fs.mkdir(targetDir, { recursive: true });

        const targetSkills = path.join(targetDir, '.agents', 'skills');
        await fs.mkdir(targetSkills, { recursive: true });

        if (existsSync(this.skillsSourceDir)) {
          await fs.cp(this.skillsSourceDir, targetSkills, { recursive: true, force: true });
        }

        const skillsAlias = path.join(targetDir, 'skills');
        if (!existsSync(skillsAlias)) {
          try {
            const linkType = process.platform === 'win32' ? 'junction' : 'dir';
            await fs.symlink(targetSkills, skillsAlias, linkType);
          } catch {}
        }

        const sharkDir = path.join(targetDir, '.shark');
        await fs.mkdir(sharkDir, { recursive: true });
        const workflowState = {
          projectId: randomUUID(),
          projectName: res.dirName,
          techStack: 'unknown',
          currentStage: 'business_analysis',
          stageStatus: 'pending',
          lastUpdated: new Date().toISOString(),
          artifacts: [],
          metadata: {
            initializedBy: 'shark-whatsapp-workspace-manager',
            version: '0.1.0'
          }
        };
        const workflowJsonStr = JSON.stringify(workflowState, null, 2);
        await fs.writeFile(path.join(targetDir, 'shark-workflow.json'), workflowJsonStr, 'utf-8');
        await fs.writeFile(path.join(sharkDir, 'workflow.json'), workflowJsonStr, 'utf-8');

        const memoryPath = path.join(sharkDir, 'MEMORY.md');
        if (!existsSync(memoryPath)) {
          await fs.writeFile(
            memoryPath,
            '# Memória do Projeto\n- Notas e convenções do repositório\n',
            'utf-8'
          );
        }

        const sharkrcDir = path.join(targetDir, '_sharkrc');
        await fs.mkdir(sharkrcDir, { recursive: true });
        const contextContent = `# Contexto do Projeto: ${res.dirName}\n\nWorkspace dedicado criado para atendimento no WhatsApp (${res.isGroup ? 'Grupo' : 'Usuário'}).\n`;
        await fs.writeFile(path.join(sharkrcDir, 'project-context.md'), contextContent, 'utf-8');

        const gitignoreContent = `# Shark AI Runtime & Logs\n.shark/\n_sharkrc/\nshark-debug.log\nnode_modules/\n`;
        await fs.writeFile(path.join(targetDir, '.gitignore'), gitignoreContent, 'utf-8');

        const defaultSharkrc = {
          mcpServers: {
            'whatsapp-calling': {
              command: 'node',
              args: [path.resolve(process.cwd(), 'examples/whatsapp-bot/mcp-bridge.js')]
            }
          }
        };
        await fs.writeFile(
          path.join(targetDir, '.sharkrc'),
          JSON.stringify(defaultSharkrc, null, 2),
          'utf-8'
        );

        if (onProgress) {
          await onProgress('✅ *Workspace configurado com sucesso! Iniciando atendimento...*');
        }

        return targetDir;
      } finally {
        this.inFlightInits.delete(chatId);
      }
    })();

    this.inFlightInits.set(chatId, initPromise);
    return initPromise;
  }
}
