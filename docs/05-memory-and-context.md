# 5. Memória Híbrida (SQLite FTS5 + Markdown), Compactação de Contexto e Skills

O `shark-sdk/memory` implementa uma arquitetura de memória persistente em duas camadas (**File-System-as-Memory + Índice SQLite FTS5 com ranking BM25**), acompanhada de compressão automática de janela de contexto (`ContextCompressor`), revisão contínua (`ForkReviewAgent`) e carregamento progressivo de conhecimento (`SkillManager`).

---

## 1. Arquitetura de Memória em Duas Camadas

### Camada 1: Arquivos Markdown Auditáveis (`MemoryStore`)
Os fatos de longo prazo, preferências do usuário e a identidade ("alma") do agente são gravados em arquivos Markdown legíveis por humanos:

- **`SOUL.md`**: Define a identidade central, tom de voz, limites e postura técnica do agente.
- **`USER.md`**: Armazena informações sobre o usuário (nome, cargo, stack preferida, convenções de código).
- **`MEMORY.md`**: Armazena aprendizados do projeto, decisões arquiteturais e fatos descobertos durante as sessões.

```typescript
import { MemoryStore } from 'shark-sdk/memory';

const memoryStore = new MemoryStore({
  localDir: process.cwd(),
  globalDir: '~/.shark'
});

// Ler ou atualizar memórias programaticamente:
await memoryStore.updateFile('memory', 'add', 'Usamos tsup para gerar bundles ESM + DTS.');
const currentMemory = await memoryStore.readFile('memory');
```

### Camada 2: Motor Relacional + Busca Full-Text (`StateDB` em `.shark/state.db`)
Todo o histórico conversacional é persistido em um banco **SQLite nativo (`node:sqlite`)** configurado com **WAL (Write-Ahead Logging)** e indexado em tabela virtual **FTS5 com ranking BM25**:

```typescript
import { StateDB } from 'shark-sdk/memory';

const db = new StateDB('.shark/state.db');

// Busca textual ultrarrápida em conversas passadas:
const hits = db.search('autenticação oauth2', { limit: 5 });
for (const hit of hits) {
  console.log(`[${hit.timestamp}] (${hit.sessionId}) ${hit.role}: ${hit.content}`);
}
```

---

## 2. Compressão de Contexto com Tail Protection (`ContextCompressor`)

Em conversas longas ou loops ReAct com dezenas de leituras de arquivos, o histórico pode se aproximar do orçamento de tokens (`maxTokensBudget`, padrão `120.000` tokens).

O `SharkAgent` monitora continuamente a contagem de tokens via `gpt-tokenizer` e aciona o `ContextCompressor` automaticamente (ou manualmente via comando `/compact`):

1. **Tail Protection**: Preserva intactas as últimas `tailSize` mensagens da conversa para manter o contexto imediato de raciocínio e código.
2. **Sumarização Assistida pelo Provider**: Consolida o bloco antigo do histórico em um resumo estruturado denso contendo decisões, arquivos modificados e pendências.

---

## 3. Learning Loop Autônomo (`ForkReviewAgent`)

Quando você configura `learningLoop: { enabled: true }` no `SharkAgent` (ou executa o comando `/refine`), o **`ForkReviewAgent`** roda em segundo plano sem bloquear o usuário para:
- Extrair fatos duráveis e preferências da conversa e salvá-los em `MEMORY.md` / `USER.md`;
- Sintetizar procedimentos recorrentes bem-sucedidos em novas skills (`SKILL.md`).

---

## 4. Sistema de Skills (`SkillManager` — Progressive Disclosure)

Para evitar poluir o prompt de sistema com dezenas de manuais extensos, o `shark-sdk` suporta o padrão `SKILL.md`:

- No início do turno, o `SkillManager` lista no System Prompt apenas os metadados compactos (`name` e `description` do YAML frontmatter) das skills instaladas.
- Quando a tarefa do usuário exige uma habilidade específica, o agente chama a ferramenta `read_skill` para carregar as instruções completas sob demanda.

---

## 5. Checkpointing de Arquivos (`WorkspaceCheckpointer`)

Exportado por `shark-sdk` e `shark-sdk/memory`, o `WorkspaceCheckpointer` garante que toda operação de escrita (`create_file`, `modify_file`, `delete_file`) realizada pelo agente seja reversível no disco.

```typescript
import { WorkspaceCheckpointer } from 'shark-sdk/memory';

const checkpointer = new WorkspaceCheckpointer(process.cwd());

// Ao usar o SharkAgent, o snapshot é automático a cada turno!
// Para reverter manualmente 1 turno da sessão 'default':
const rewindResult = checkpointer.rewindTurns('default', 1);
console.log('Arquivos restaurados:', rewindResult.restoredFiles);
console.log('Arquivos criados que foram removidos:', rewindResult.deletedFiles);
```
