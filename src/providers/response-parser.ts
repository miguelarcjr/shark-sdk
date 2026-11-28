import { jsonrepair } from 'jsonrepair';
import type { AgentAction, AgentResponse } from './provider.interface.js';
import { ActionValidator } from './action-validator.js';

export interface CanonicalAssistantResponse {
  thought: string;
  action: {
    type: string;
    args: Record<string, any>;
  };
  summary: string;
}

export function toCanonicalAssistantMessage(rawOrParsed: any): string {
  let obj = rawOrParsed;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return obj;
    }
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return obj;
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return typeof rawOrParsed === 'string' ? rawOrParsed : JSON.stringify(rawOrParsed);
  }

  const type = obj.action?.type || (Array.isArray(obj.actions) && obj.actions[0]?.type) || 'talk_with_user';
  const rawArgs = obj.action?.args && typeof obj.action.args === 'object'
    ? { ...obj.action.args }
    : (obj.action && typeof obj.action === 'object' ? { ...obj.action } : {});

  delete (rawArgs as any).type;
  delete (rawArgs as any).isSynthetic;

  if (obj.action?.path !== undefined && rawArgs.path === undefined) {
    rawArgs.path = obj.action.path;
  }

  if (type === 'talk_with_user' && rawArgs.path === '') {
    delete (rawArgs as any).path;
  }

  if (obj.action?.content !== undefined && rawArgs.content === undefined) {
    rawArgs.content = obj.action.content;
  }

  const canonical: CanonicalAssistantResponse = {
    thought: obj.thought || '',
    action: {
      type,
      args: rawArgs
    },
    summary: obj.summary || obj.message || ''
  };

  return JSON.stringify(canonical);
}

export function extractFirstJson(str: string): any {
  try {
    return JSON.parse(str);
  } catch (e) {
    const isValidStructure = (val: any) => {
      return val && typeof val === 'object' && !Array.isArray(val) &&
        ('action' in val || 'actions' in val || 'summary' in val || 'type' in val);
    };

    try {
      const repaired = JSON.parse(jsonrepair(str));
      if (isValidStructure(repaired)) {
        return repaired;
      }
    } catch {}

    const firstOpen = str.indexOf('{');
    if (firstOpen === -1) throw e;

    try {
      const repaired = JSON.parse(jsonrepair(str.substring(firstOpen)));
      if (isValidStructure(repaired)) {
        return repaired;
      }
    } catch {}

    let balance = 0;
    let inString = false;
    let escape = false;

    for (let i = firstOpen; i < str.length; i++) {
      const char = str[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (char === '\\') {
        escape = true;
        continue;
      }
      if (char === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (char === '{') balance++;
        else if (char === '}') {
          balance--;
          if (balance === 0) {
            const potentialJson = str.substring(firstOpen, i + 1);
            try {
              return JSON.parse(potentialJson);
            } catch {
              try {
                return JSON.parse(jsonrepair(potentialJson));
              } catch {
                throw e;
              }
            }
          }
        }
      }
    }
    throw e;
  }
}

export function parseAgentResponse(rawResponse: unknown, bridgeToolsManager?: any): AgentResponse {
  let parsedObj: any = {};
  let conversation_id: string | undefined;

  if (typeof rawResponse === 'string') {
    try {
      parsedObj = extractFirstJson(rawResponse);
    } catch (e) {
      const errMsg = (e as Error).message;
      const cleanRaw = rawResponse.trim();

      if (cleanRaw === '') {
        const systemMsg = `[SYSTEM ERROR]: O modelo retornou uma resposta vazia. Por favor, tente novamente e forneça uma ação JSON válida.`;
        const act: AgentAction = { type: 'talk_with_user', content: systemMsg, args: { content: systemMsg }, isSynthetic: true };
        return { action: act, actions: [act], message: systemMsg, isError: true, errorMessage: systemMsg };
      }

      const looksLikeJson = cleanRaw.startsWith('{') || cleanRaw.startsWith('[');
      if (!looksLikeJson) {
        const act: AgentAction = { type: 'talk_with_user', content: rawResponse, args: { content: rawResponse }, isSynthetic: true };
        return { action: act, actions: [act], message: rawResponse };
      }

      const isTruncated = errMsg.includes('Unterminated string') || errMsg.includes('Unexpected end of JSON input');
      const charCount = rawResponse.length;
      const safeLimit = Math.floor(charCount * 0.9);
      const systemMsg = isTruncated
        ? `[SYSTEM ERROR]: Sua resposta anterior foi cortada/truncada antes do final devido ao limite máximo de tokens de saída após atingir ${charCount} caracteres (${errMsg}). Envie uma nova resposta JSON menor que ${safeLimit} caracteres.`
        : `[SYSTEM ERROR]: Falha ao parsear o JSON de resposta: ${errMsg}.`;
      const act: AgentAction = { type: 'talk_with_user', content: systemMsg, args: { content: systemMsg }, isSynthetic: true };
      return { action: act, actions: [act], message: systemMsg, isError: true, errorMessage: systemMsg };
    }
  } else if (typeof rawResponse === 'object' && rawResponse !== null) {
    const anyResp = rawResponse as any;
    conversation_id = anyResp.conversation_id;
    const stringContent = anyResp.content || anyResp.message;
    if (stringContent && typeof stringContent === 'string' && !anyResp.action && !anyResp.actions) {
      try {
        const parsedInside = extractFirstJson(stringContent);
        if (typeof parsedInside === 'object' && parsedInside !== null) {
          parsedObj = parsedInside;
        } else {
          parsedObj = rawResponse;
        }
      } catch {
        parsedObj = rawResponse;
      }
    } else {
      parsedObj = rawResponse;
    }
  }

  const validation = ActionValidator.validate(parsedObj, bridgeToolsManager);
  if (!validation.isValid && validation.errorMessage) {
    const errAct: AgentAction = {
      type: 'talk_with_user',
      content: validation.errorMessage,
      args: { content: validation.errorMessage },
      isSynthetic: true
    };
    return {
      thought: parsedObj?.thought || '',
      action: errAct,
      actions: [errAct],
      summary: 'Action validation failed (Self-Teaching Error)',
      isError: true,
      errorMessage: validation.errorMessage
    };
  }

  let normalizedAction: any = parsedObj.action;
  let normalizedActions: any[] = parsedObj.actions;

  if (!normalizedAction && Array.isArray(normalizedActions) && normalizedActions.length > 0) {
    normalizedAction = normalizedActions[0];
  } else if (normalizedAction && (!normalizedActions || normalizedActions.length === 0)) {
    normalizedActions = [normalizedAction];
  }

  const normalizeActionObject = (act: any): AgentAction => {
    if (!act || typeof act !== 'object') return act;
    const clone: any = { ...act };
    if (typeof clone.type === 'string') {
      clone.type = clone.type.trim();
    }
    if (clone.args && typeof clone.args === 'object') {
      for (const [k, v] of Object.entries(clone.args)) {
        if (k !== 'type' && clone[k] === undefined && v !== null && v !== undefined) {
          clone[k] = v;
        }
      }
    } else {
      const argsObj: Record<string, any> = {};
      for (const [k, v] of Object.entries(clone)) {
        if (k !== 'type' && k !== 'args' && k !== 'isSynthetic' && v !== null && v !== undefined) {
          argsObj[k] = v;
        }
      }
      clone.args = argsObj;
    }
    if (typeof clone.content === 'object' && clone.content !== null) {
      clone.content = JSON.stringify(clone.content);
    }
    return clone;
  };

  if (normalizedAction) {
    normalizedAction = normalizeActionObject(normalizedAction);
  }
  if (Array.isArray(normalizedActions)) {
    normalizedActions = normalizedActions.map(a => normalizeActionObject(a));
  } else {
    normalizedActions = normalizedAction ? [normalizedAction] : [];
  }

  if (!normalizedAction || typeof normalizedAction.type !== 'string' || !normalizedAction.type) {
    const content = parsedObj?.message || parsedObj?.summary || JSON.stringify(parsedObj);
    const act: AgentAction = {
      type: 'talk_with_user',
      content: String(content),
      args: { content: String(content) },
      isSynthetic: true
    };
    return {
      thought: parsedObj?.thought || '',
      action: act,
      actions: [act],
      summary: parsedObj?.summary || '',
      conversation_id,
      message: String(content)
    };
  }

  return {
    thought: parsedObj.thought || '',
    action: normalizedAction,
    actions: normalizedActions,
    summary: parsedObj.summary || '',
    conversation_id,
    message: parsedObj.summary || 'Agent Action',
    isError: false
  };
}

