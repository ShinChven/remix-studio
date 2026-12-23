import { PrismaClient } from '@prisma/client';

/**
 * Persistence for the standalone assistant chat runtime.
 *
 * Kept separate from generation-queue repositories so chat state does not
 * share tables, indexes, or lifecycle with queued jobs.
 */

export type AssistantMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export type AssistantMessageStatus =
  | 'completed'
  | 'error'
  | 'awaiting_confirmation'
  /** An assistant message whose `ask_user` call is waiting on the user's answers. */
  | 'awaiting_input'
  | 'cancelled'
  | 'truncated';

export type AssistantStopReason =
  | 'end_turn'
  | 'tool_use'
  | 'max_tokens'
  | 'error';

export interface AssistantToolCall {
  id: string;
  name: string;
  arguments: unknown;
  thoughtSignature?: string;
  openAIReasoning?: { id: string; encryptedContent: string }[];
  kimiReasoningContent?: string;
  kimiRawArguments?: string;
}

export interface AssistantConversationRecord {
  id: string;
  userId: string;
  title: string;
  providerId: string | null;
  modelConfigId: string | null;
  approvedTools: string[];
  autoMode: boolean;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

export interface AssistantMessageRecord {
  id: string;
  conversationId: string;
  agentId: string | null;
  role: AssistantMessageRole;
  content: string;
  toolCalls: AssistantToolCall[] | null;
  toolCallId: string | null;
  toolName: string | null;
  toolArgsJson: unknown | null;
  toolResultJson: unknown | null;
  status: AssistantMessageStatus | null;
  stopReason: AssistantStopReason | null;
  inputTokens: number | null;
  outputTokens: number | null;
  errorText: string | null;
  createdAt: number;
}

export type AssistantResourceEntityType = 'library' | 'project' | 'campaign' | 'post';

/** A workspace entity a conversation has touched, listed in the assistant sidebar. */
export interface AssistantConversationResourceRecord {
  id: string;
  conversationId: string;
  entityType: AssistantResourceEntityType;
  entityId: string;
  name: string | null;
  subType: string | null;
  href: string;
  summary: string | null;
  toolName: string | null;
  toolTitle: string | null;
  mentionCount: number;
  lastMentionedAt: number;
  createdAt: number;
}

export interface RecordConversationResourceInput {
  conversationId: string;
  entityType: AssistantResourceEntityType;
  entityId: string;
  name?: string | null;
  subType?: string | null;
  href: string;
  summary?: string | null;
  toolName?: string | null;
  toolTitle?: string | null;
}

export type AssistantPendingConfirmationStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired';

export interface AssistantPendingConfirmationRecord {
  id: string;
  conversationId: string;
  agentId: string | null;
  agentName?: string | null;
  messageId: string;
  toolCallId: string;
  toolName: string;
  toolArgsJson: unknown;
  summary: string | null;
  status: AssistantPendingConfirmationStatus;
  expiresAt: number;
  createdAt: number;
}

export type AssistantMultiAgentRunStatus =
  | 'running'
  | 'awaiting_confirmation'
  | 'completed'
  | 'stopped'
  | 'failed';

export type AssistantAgentStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'awaiting_confirmation'
  | 'completed'
  | 'failed'
  | 'stopped';

export type AssistantMultiAgentToolScope = 'read' | 'propose' | 'write';

export interface AssistantAgentRecord {
  id: string;
  multiAgentRunId: string;
  name: string;
  role: string;
  brief: string;
  providerId: string | null;
  modelConfigId: string | null;
  toolScope: AssistantMultiAgentToolScope;
  status: AssistantAgentStatus;
  summary: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantMultiAgentBlackboardEntryRecord {
  id: string;
  multiAgentRunId: string;
  conversationId: string;
  key: string;
  title: string | null;
  content: string;
  dataJson: unknown | null;
  authorAgentId: string | null;
  authorName: string;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantMultiAgentRunRecord {
  id: string;
  conversationId: string;
  goal: string;
  status: AssistantMultiAgentRunStatus;
  createdAt: number;
  completedAt: number | null;
  agents: AssistantAgentRecord[];
  blackboardEntries: AssistantMultiAgentBlackboardEntryRecord[];
}

export interface AssistantMultiAgentPresetWorker {
  name: string;
  role: string;
  brief: string;
  toolScope: AssistantMultiAgentToolScope;
  providerId?: string | null;
  modelConfigId?: string | null;
}

export interface AssistantMultiAgentPreset {
  id: string;
  name: string;
  description: string;
  goalTemplate: string;
  workers: AssistantMultiAgentPresetWorker[];
}

export interface CreateConversationInput {
  userId: string;
  title?: string;
  providerId?: string | null;
  modelConfigId?: string | null;
  autoMode?: boolean;
}

export interface UpdateConversationInput {
  title?: string;
  providerId?: string | null;
  modelConfigId?: string | null;
  archived?: boolean;
}

export interface AppendMessageInput {
  conversationId: string;
  agentId?: string | null;
  role: AssistantMessageRole;
  content?: string;
  toolCalls?: AssistantToolCall[];
  toolCallId?: string;
  toolName?: string;
  toolArgsJson?: unknown;
  toolResultJson?: unknown;
  status?: AssistantMessageStatus;
  stopReason?: AssistantStopReason;
  inputTokens?: number;
  outputTokens?: number;
  errorText?: string;
}

export interface CreatePendingConfirmationInput {
  conversationId: string;
  agentId?: string | null;
  messageId: string;
  toolCallId: string;
  toolName: string;
  toolArgsJson: unknown;
  summary?: string;
  expiresAt: Date;
}

export interface ListConversationsOptions {
  limit?: number;
  cursor?: string;
  includeArchived?: boolean;
}

export interface SearchConversationsOptions {
  query?: string;
  page?: number;
  pageSize?: number;
  includeArchived?: boolean;
}

export interface SearchConversationsResult {
  items: AssistantConversationRecord[];
  total: number;
  page: number;
  pages: number;
}

function toDateMs(value: Date | number | null | undefined): number {
  if (value == null) return 0;
  return value instanceof Date ? value.getTime() : value;
}

function toConversation(record: any): AssistantConversationRecord {
  return {
    id: record.id,
    userId: record.userId,
    title: record.title,
    providerId: record.providerId ?? null,
    modelConfigId: record.modelConfigId ?? null,
    approvedTools: Array.isArray(record.approvedTools) ? record.approvedTools : [],
    autoMode: record.autoMode === true,
    createdAt: toDateMs(record.createdAt),
    updatedAt: toDateMs(record.updatedAt),
    archivedAt: record.archivedAt ? toDateMs(record.archivedAt) : null,
  };
}

function toMessage(record: any): AssistantMessageRecord {
  return {
    id: record.id,
    conversationId: record.conversationId,
    agentId: record.agentId ?? null,
    role: record.role as AssistantMessageRole,
    content: record.content ?? '',
    toolCalls: Array.isArray(record.toolCalls) ? (record.toolCalls as AssistantToolCall[]) : null,
    toolCallId: record.toolCallId ?? null,
    toolName: record.toolName ?? null,
    toolArgsJson: record.toolArgsJson ?? null,
    toolResultJson: record.toolResultJson ?? null,
    status: (record.status ?? null) as AssistantMessageStatus | null,
    stopReason: (record.stopReason ?? null) as AssistantStopReason | null,
    inputTokens: record.inputTokens ?? null,
    outputTokens: record.outputTokens ?? null,
    errorText: record.errorText ?? null,
    createdAt: toDateMs(record.createdAt),
  };
}

function toPendingConfirmation(record: any): AssistantPendingConfirmationRecord {
  return {
    id: record.id,
    conversationId: record.conversationId,
    agentId: record.agentId ?? null,
    agentName: record.agent?.name ?? null,
    messageId: record.messageId,
    toolCallId: record.toolCallId,
    toolName: record.toolName,
    toolArgsJson: record.toolArgsJson,
    summary: record.summary ?? null,
    status: record.status as AssistantPendingConfirmationStatus,
    expiresAt: toDateMs(record.expiresAt),
    createdAt: toDateMs(record.createdAt),
  };
}

function toAgent(record: any): AssistantAgentRecord {
  return {
    id: record.id,
    multiAgentRunId: record.multiAgentRunId,
    name: record.name,
    role: record.role,
    brief: record.brief,
    providerId: record.providerId ?? null,
    modelConfigId: record.modelConfigId ?? null,
    toolScope: (record.toolScope ?? 'read') as AssistantMultiAgentToolScope,
    status: (record.status ?? 'queued') as AssistantAgentStatus,
    summary: record.summary ?? null,
    inputTokens: record.inputTokens ?? 0,
    outputTokens: record.outputTokens ?? 0,
    createdAt: toDateMs(record.createdAt),
    updatedAt: toDateMs(record.updatedAt),
  };
}

function toBlackboardEntry(record: any): AssistantMultiAgentBlackboardEntryRecord {
  return {
    id: record.id,
    multiAgentRunId: record.multiAgentRunId,
    conversationId: record.conversationId,
    key: record.key,
    title: record.title ?? null,
    content: record.content ?? '',
    dataJson: record.dataJson ?? null,
    authorAgentId: record.authorAgentId ?? null,
    authorName: record.authorName ?? 'Coordinator',
    createdAt: toDateMs(record.createdAt),
    updatedAt: toDateMs(record.updatedAt),
  };
}

function toMultiAgentRun(record: any): AssistantMultiAgentRunRecord {
  return {
    id: record.id,
    conversationId: record.conversationId,
    goal: record.goal,
    status: (record.status ?? 'running') as AssistantMultiAgentRunStatus,
    createdAt: toDateMs(record.createdAt),
    completedAt: record.completedAt ? toDateMs(record.completedAt) : null,
    agents: Array.isArray(record.agents) ? record.agents.map(toAgent) : [],
    blackboardEntries: Array.isArray(record.blackboardEntries)
      ? record.blackboardEntries.map(toBlackboardEntry)
      : [],
  };
}

function toConversationResource(record: any): AssistantConversationResourceRecord {
  return {
    id: record.id,
    conversationId: record.conversationId,
    entityType: record.entityType as AssistantResourceEntityType,
    entityId: record.entityId,
    name: record.name ?? null,
    subType: record.subType ?? null,
    href: record.href,
    summary: record.summary ?? null,
    toolName: record.toolName ?? null,
    toolTitle: record.toolTitle ?? null,
    mentionCount: record.mentionCount ?? 1,
    lastMentionedAt: toDateMs(record.lastMentionedAt),
    createdAt: toDateMs(record.createdAt),
  };
}

/** Per-user chat preferences. An empty `enabledProviderIds` means every chat provider. */
export interface AssistantSettingsRecord {
  enabledProviderIds: string[];
  lastProviderId: string | null;
  lastModelId: string | null;
  multiAgentEnabled: boolean;
  multiAgentWorkerProviderId: string | null;
  multiAgentWorkerModelId: string | null;
  multiAgentPresets: AssistantMultiAgentPreset[];
  webSearchEnabled: boolean;
  autoModeEnabled: boolean;
  /** Tools the in-app assistant is not offered. */
  disabledTools: string[];
  /** What the user wants the assistant to follow in every chat. */
  customInstructions: string;
  /** Whether saved memories are sent to the assistant and it can save new ones. */
  memoryEnabled: boolean;
}

/** One lasting fact about the user that the assistant carries across chats. */
export interface AssistantMemoryRecord {
  id: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

/** Every memory is in the system prompt, so their number is bounded. */
export const MAX_ASSISTANT_MEMORIES = 100;

export class AssistantMemoryLimitError extends Error {
  constructor() {
    super(`You can keep up to ${MAX_ASSISTANT_MEMORIES} memories.`);
    this.name = 'AssistantMemoryLimitError';
  }
}

function toMemory(row: { id: string; content: string; createdAt: Date; updatedAt: Date }): AssistantMemoryRecord {
  return { id: row.id, content: row.content, createdAt: row.createdAt.getTime(), updatedAt: row.updatedAt.getTime() };
}

export type AssistantSettingsPatch = Partial<AssistantSettingsRecord>;

/** A preset prompt inserted from the composer. */
export interface AssistantSkillRecord {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantSkillPage {
  items: AssistantSkillRecord[];
  total: number;
  page: number;
  pages: number;
}

function toSkill(row: { id: string; title: string; content: string; createdAt: Date; updatedAt: Date }): AssistantSkillRecord {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

function toSettings(row: any): AssistantSettingsRecord {
  return {
    enabledProviderIds: row?.enabledProviderIds ?? [],
    lastProviderId: row?.lastProviderId ?? null,
    lastModelId: row?.lastModelId ?? null,
    multiAgentEnabled: Boolean(row?.multiAgentEnabled),
    multiAgentWorkerProviderId: row?.multiAgentWorkerProviderId ?? null,
    multiAgentWorkerModelId: row?.multiAgentWorkerModelId ?? null,
    multiAgentPresets: Array.isArray(row?.multiAgentPresetsJson) ? (row.multiAgentPresetsJson as AssistantMultiAgentPreset[]) : [],
    webSearchEnabled: Boolean(row?.webSearchEnabled),
    autoModeEnabled: Boolean(row?.autoModeEnabled),
    disabledTools: Array.isArray(row?.disabledTools) ? row.disabledTools : [],
    customInstructions: row?.customInstructions ?? '',
    memoryEnabled: row?.memoryEnabled ?? true,
  };
}

export class AssistantRepository {
  constructor(private prisma: PrismaClient) {}

  // ─── Settings ───

  async getSettings(userId: string): Promise<AssistantSettingsRecord> {
    const row = await this.prisma.assistantSetting.findUnique({ where: { userId } });
    return toSettings(row);
  }

  async updateSettings(userId: string, patch: AssistantSettingsPatch): Promise<AssistantSettingsRecord> {
    const data: Record<string, unknown> = {};
    if (patch.enabledProviderIds !== undefined) data.enabledProviderIds = [...new Set(patch.enabledProviderIds)];
    if (patch.lastProviderId !== undefined) data.lastProviderId = patch.lastProviderId;
    if (patch.lastModelId !== undefined) data.lastModelId = patch.lastModelId;
    if (patch.multiAgentEnabled !== undefined) data.multiAgentEnabled = patch.multiAgentEnabled;
    if (patch.multiAgentWorkerProviderId !== undefined) data.multiAgentWorkerProviderId = patch.multiAgentWorkerProviderId;
    if (patch.multiAgentWorkerModelId !== undefined) data.multiAgentWorkerModelId = patch.multiAgentWorkerModelId;
    if (patch.multiAgentPresets !== undefined) data.multiAgentPresetsJson = patch.multiAgentPresets;
    if (patch.webSearchEnabled !== undefined) data.webSearchEnabled = patch.webSearchEnabled;
    if (patch.autoModeEnabled !== undefined) data.autoModeEnabled = patch.autoModeEnabled;
    if (patch.disabledTools !== undefined) data.disabledTools = [...new Set(patch.disabledTools)];
    if (patch.customInstructions !== undefined) data.customInstructions = patch.customInstructions.trim();
    if (patch.memoryEnabled !== undefined) data.memoryEnabled = patch.memoryEnabled;
    const row = await this.prisma.assistantSetting.upsert({
      where: { userId },
      create: { userId, ...data },
      update: data,
    });
    return toSettings(row);
  }

  // ─── Memories ───

  /** Oldest first, so saving one only adds to the end of the system prompt. */
  async listMemories(userId: string): Promise<AssistantMemoryRecord[]> {
    const rows = await this.prisma.assistantMemory.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_ASSISTANT_MEMORIES,
    });
    return rows.map(toMemory);
  }

  /** Throws `AssistantMemoryLimitError` when the user already has the most they can keep. */
  async createMemory(userId: string, content: string): Promise<AssistantMemoryRecord> {
    const count = await this.prisma.assistantMemory.count({ where: { userId } });
    if (count >= MAX_ASSISTANT_MEMORIES) throw new AssistantMemoryLimitError();
    return toMemory(await this.prisma.assistantMemory.create({ data: { userId, content } }));
  }

  /** Returns null when the memory does not exist or belongs to someone else. */
  async updateMemory(userId: string, id: string, content: string): Promise<AssistantMemoryRecord | null> {
    const result = await this.prisma.assistantMemory.updateMany({ where: { id, userId }, data: { content } });
    if (result.count === 0) return null;
    const row = await this.prisma.assistantMemory.findUnique({ where: { id } });
    return row ? toMemory(row) : null;
  }

  async deleteMemory(userId: string, id: string): Promise<boolean> {
    const result = await this.prisma.assistantMemory.deleteMany({ where: { id, userId } });
    return result.count > 0;
  }

  // ─── Skills ───

  /** Newest first. `q` matches title or content; an out-of-range page is clamped to the last one. */
  async listSkills(userId: string, page = 1, limit = 25, q?: string): Promise<AssistantSkillPage> {
    const take = Math.min(Math.max(limit, 1), 100);
    const query = q?.trim();
    const where = {
      userId,
      ...(query
        ? {
            OR: [
              { title: { contains: query, mode: 'insensitive' as const } },
              { content: { contains: query, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const total = await this.prisma.assistantSkill.count({ where });
    const pages = Math.max(1, Math.ceil(total / take));
    const currentPage = Math.min(Math.max(page, 1), pages);
    const rows = await this.prisma.assistantSkill.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (currentPage - 1) * take,
      take,
    });
    return { items: rows.map(toSkill), total, page: currentPage, pages };
  }

  async createSkill(userId: string, input: { id?: string; title: string; content: string }): Promise<AssistantSkillRecord> {
    const row = await this.prisma.assistantSkill.create({
      data: { ...(input.id ? { id: input.id } : {}), userId, title: input.title, content: input.content },
    });
    return toSkill(row);
  }

  /** Returns null when the skill does not exist or belongs to someone else. */
  async updateSkill(userId: string, id: string, patch: { title?: string; content?: string }): Promise<AssistantSkillRecord | null> {
    const result = await this.prisma.assistantSkill.updateMany({ where: { id, userId }, data: patch });
    if (result.count === 0) return null;
    const row = await this.prisma.assistantSkill.findUnique({ where: { id } });
    return row ? toSkill(row) : null;
  }

  async deleteSkill(userId: string, id: string): Promise<boolean> {
    const result = await this.prisma.assistantSkill.deleteMany({ where: { id, userId } });
    return result.count > 0;
  }

  // ─── Conversations ───

  async listConversations(userId: string, options: ListConversationsOptions = {}): Promise<AssistantConversationRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const records = await this.prisma.assistantConversation.findMany({
      where: {
        userId,
        ...(options.includeArchived ? {} : { archivedAt: null }),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
    });
    return records.map(toConversation);
  }

  /**
   * Offset-paginated search across conversation titles and message content.
   * Returns conversations the user owns, optionally filtered by a substring
   * query that matches either the title or any message content.
   */
  async searchConversations(
    userId: string,
    options: SearchConversationsOptions = {},
  ): Promise<SearchConversationsResult> {
    const page = Math.max(options.page ?? 1, 1);
    const pageSize = Math.min(Math.max(options.pageSize ?? 20, 1), 100);
    const query = (options.query ?? '').trim();

    const baseWhere: any = {
      userId,
      ...(options.includeArchived ? {} : { archivedAt: null }),
    };

    const where = query
      ? {
          ...baseWhere,
          OR: [
            { title: { contains: query, mode: 'insensitive' as const } },
            {
              messages: {
                some: { content: { contains: query, mode: 'insensitive' as const } },
              },
            },
          ],
        }
      : baseWhere;

    const [total, records] = await Promise.all([
      this.prisma.assistantConversation.count({ where }),
      this.prisma.assistantConversation.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

    return {
      items: records.map(toConversation),
      total,
      page,
      pages: Math.max(Math.ceil(total / pageSize), 1),
    };
  }

  async getConversation(userId: string, conversationId: string): Promise<AssistantConversationRecord | null> {
    const record = await this.prisma.assistantConversation.findFirst({
      where: { id: conversationId, userId },
    });
    return record ? toConversation(record) : null;
  }

  async createConversation(input: CreateConversationInput): Promise<AssistantConversationRecord> {
    const record = await this.prisma.assistantConversation.create({
      data: {
        userId: input.userId,
        title: input.title ?? 'New chat',
        providerId: input.providerId ?? null,
        modelConfigId: input.modelConfigId ?? null,
        autoMode: input.autoMode === true,
      },
    });
    return toConversation(record);
  }

  async updateConversation(
    userId: string,
    conversationId: string,
    updates: UpdateConversationInput,
  ): Promise<AssistantConversationRecord> {
    const data: any = {};
    if (updates.title !== undefined) data.title = updates.title;
    if (updates.providerId !== undefined) data.providerId = updates.providerId;
    if (updates.modelConfigId !== undefined) data.modelConfigId = updates.modelConfigId;
    if (updates.archived !== undefined) {
      data.archivedAt = updates.archived ? new Date() : null;
    }

    const result = await this.prisma.assistantConversation.updateMany({
      where: { id: conversationId, userId },
      data,
    });
    if (result.count === 0) {
      throw new Error('Conversation not found');
    }
    const record = await this.prisma.assistantConversation.findUniqueOrThrow({
      where: { id: conversationId },
    });
    return toConversation(record);
  }

  /** Bump updatedAt so the conversation surfaces at the top of the list. */
  async touchConversation(conversationId: string): Promise<void> {
    await this.prisma.assistantConversation.update({
      where: { id: conversationId },
      data: { updatedAt: new Date() },
    });
  }

  async deleteConversation(userId: string, conversationId: string): Promise<void> {
    const result = await this.prisma.assistantConversation.deleteMany({
      where: { id: conversationId, userId },
    });
    if (result.count === 0) {
      throw new Error('Conversation not found');
    }
  }

  /** Returns the tool names this conversation has pre-approved for auto-execution. */
  async getApprovedTools(userId: string, conversationId: string): Promise<string[]> {
    const record = await this.prisma.assistantConversation.findFirst({
      where: { id: conversationId, userId },
      select: { approvedTools: true },
    });
    if (!record) throw new Error('Conversation not found');
    return Array.isArray(record.approvedTools) ? record.approvedTools : [];
  }

  /** Replace the approved-tools list for a conversation. Caller must dedupe. */
  async setApprovedTools(userId: string, conversationId: string, tools: string[]): Promise<string[]> {
    const result = await this.prisma.assistantConversation.updateMany({
      where: { id: conversationId, userId },
      data: { approvedTools: tools },
    });
    if (result.count === 0) {
      throw new Error('Conversation not found');
    }
    return tools;
  }

  /** Whether auto mode is on for this conversation. */
  async getAutoMode(userId: string, conversationId: string): Promise<boolean> {
    const record = await this.prisma.assistantConversation.findFirst({
      where: { id: conversationId, userId },
      select: { autoMode: true },
    });
    if (!record) throw new Error('Conversation not found');
    return record.autoMode === true;
  }

  /** Turn auto mode on or off for this conversation. */
  async setAutoMode(userId: string, conversationId: string, enabled: boolean): Promise<boolean> {
    const result = await this.prisma.assistantConversation.updateMany({
      where: { id: conversationId, userId },
      data: { autoMode: enabled },
    });
    if (result.count === 0) {
      throw new Error('Conversation not found');
    }
    return enabled;
  }

  /** Append a tool name to the approved list if not already present. */
  async addApprovedTool(conversationId: string, toolName: string): Promise<void> {
    const record = await this.prisma.assistantConversation.findUnique({
      where: { id: conversationId },
      select: { approvedTools: true },
    });
    if (!record) return;
    const current = Array.isArray(record.approvedTools) ? record.approvedTools : [];
    if (current.includes(toolName)) return;
    await this.prisma.assistantConversation.update({
      where: { id: conversationId },
      data: { approvedTools: [...current, toolName] },
    });
  }

  // ─── Messages ───

  async deleteMessagesFrom(conversationId: string, messageId: string): Promise<void> {
    const msg = await this.prisma.assistantMessage.findUnique({
      where: { id: messageId },
    });
    if (!msg || msg.conversationId !== conversationId) {
      throw new Error('Message not found');
    }

    await this.prisma.assistantMessage.deleteMany({
      where: {
        conversationId,
        createdAt: { gte: msg.createdAt },
      },
    });

    await this.prisma.assistantPendingConfirmation.deleteMany({
      where: {
        conversationId,
        createdAt: { gte: msg.createdAt },
      },
    });
  }

  async listMessages(
    conversationId: string,
    options: { limit?: number; agentId?: string | null } = {},
  ): Promise<AssistantMessageRecord[]> {
    const take = options.limit ? Math.min(Math.max(options.limit, 1), 500) : undefined;
    // Default to Coordinator messages (agentId: null) unless a specific worker id is requested.
    const agentId = options.agentId === undefined ? null : options.agentId;
    const records = await this.prisma.assistantMessage.findMany({
      where: { conversationId, agentId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      ...(take ? { take } : {}),
    });
    return records.map(toMessage);
  }

  async findToolMessageByCallId(
    conversationId: string,
    toolCallId: string,
  ): Promise<AssistantMessageRecord | null> {
    const record = await this.prisma.assistantMessage.findFirst({
      where: { conversationId, role: 'tool', toolCallId },
    });
    return record ? toMessage(record) : null;
  }

  async appendMessage(input: AppendMessageInput): Promise<AssistantMessageRecord> {
    const record = await this.prisma.assistantMessage.create({
      data: {
        conversationId: input.conversationId,
        agentId: input.agentId ?? null,
        role: input.role,
        content: input.content ?? '',
        toolCalls: (input.toolCalls ?? undefined) as any,
        toolCallId: input.toolCallId ?? null,
        toolName: input.toolName ?? null,
        toolArgsJson: (input.toolArgsJson ?? undefined) as any,
        toolResultJson: (input.toolResultJson ?? undefined) as any,
        status: input.status ?? null,
        stopReason: input.stopReason ?? null,
        inputTokens: input.inputTokens ?? null,
        outputTokens: input.outputTokens ?? null,
        errorText: input.errorText ?? null,
      },
    });
    return toMessage(record);
  }

  async updateMessageStatus(messageId: string, status: AssistantMessageStatus): Promise<void> {
    await this.prisma.assistantMessage.update({
      where: { id: messageId },
      data: { status },
    });
  }

  // ─── Pending confirmations ───

  async createPendingConfirmation(input: CreatePendingConfirmationInput): Promise<AssistantPendingConfirmationRecord> {
    const record = await this.prisma.assistantPendingConfirmation.create({
      data: {
        conversationId: input.conversationId,
        agentId: input.agentId ?? null,
        messageId: input.messageId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        toolArgsJson: input.toolArgsJson as any,
        summary: input.summary ?? null,
        expiresAt: input.expiresAt,
      },
      include: { agent: { select: { name: true } } },
    });
    return toPendingConfirmation(record);
  }

  async getPendingConfirmation(id: string): Promise<AssistantPendingConfirmationRecord | null> {
    const record = await this.prisma.assistantPendingConfirmation.findUnique({
      where: { id },
      include: { agent: { select: { name: true } } },
    });
    return record ? toPendingConfirmation(record) : null;
  }

  /**
   * The confirmation a conversation is currently waiting on, if any. Used to
   * restore the confirm/cancel card after a reload — the prompt lives in the
   * database, so it outlives the request that produced it. Expired rows are
   * never returned; `resumeAfterConfirmation` retires them on decision.
   */
  async findActivePendingConfirmation(
    conversationId: string,
    now: Date = new Date(),
  ): Promise<AssistantPendingConfirmationRecord | null> {
    const record = await this.prisma.assistantPendingConfirmation.findFirst({
      where: { conversationId, agentId: null, status: 'pending', expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
      include: { agent: { select: { name: true } } },
    });
    return record ? toPendingConfirmation(record) : null;
  }

  /** All active pending confirmations across the Coordinator and every worker. */
  async listActivePendingConfirmations(
    conversationId: string,
    now: Date = new Date(),
  ): Promise<AssistantPendingConfirmationRecord[]> {
    const records = await this.prisma.assistantPendingConfirmation.findMany({
      where: { conversationId, status: 'pending', expiresAt: { gt: now } },
      orderBy: { createdAt: 'asc' },
      include: { agent: { select: { name: true } } },
    });
    return records.map(toPendingConfirmation);
  }

  async findPendingConfirmationForCall(
    conversationId: string,
    toolCallId: string,
  ): Promise<AssistantPendingConfirmationRecord | null> {
    const record = await this.prisma.assistantPendingConfirmation.findFirst({
      where: { conversationId, toolCallId, status: 'pending' },
    });
    return record ? toPendingConfirmation(record) : null;
  }

  /**
   * Move a confirmation out of `pending` only if it is still pending, so two
   * requests deciding the same confirmation cannot both act on it. Returns
   * whether this caller won.
   */
  async claimPendingConfirmation(
    id: string,
    status: Exclude<AssistantPendingConfirmationStatus, 'pending'>,
  ): Promise<boolean> {
    const result = await this.prisma.assistantPendingConfirmation.updateMany({
      where: { id, status: 'pending' },
      data: { status },
    });
    return result.count === 1;
  }

  /** The Coordinator's still-pending confirmations, expired or not. */
  async listPendingCoordinatorConfirmations(conversationId: string): Promise<AssistantPendingConfirmationRecord[]> {
    const records = await this.prisma.assistantPendingConfirmation.findMany({
      where: { conversationId, agentId: null, status: 'pending' },
      orderBy: { createdAt: 'asc' },
    });
    return records.map(toPendingConfirmation);
  }

  async updatePendingConfirmationStatus(
    id: string,
    status: AssistantPendingConfirmationStatus,
  ): Promise<void> {
    await this.prisma.assistantPendingConfirmation.update({
      where: { id },
      data: { status },
    });
  }

  /** Mark all pending confirmations past their expiry as expired. Returns the
   *  number of rows updated. Callers can run this opportunistically. */
  async expireStaleConfirmations(now: Date = new Date()): Promise<number> {
    const result = await this.prisma.assistantPendingConfirmation.updateMany({
      where: { status: 'pending', expiresAt: { lt: now } },
      data: { status: 'expired' },
    });
    return result.count;
  }

  // ─── Conversation resources ───

  /**
   * Upsert the entity a tool call touched. Re-mentioning an entity bumps it to
   * the top of the sidebar rather than creating a duplicate row.
   */
  async recordConversationResource(
    input: RecordConversationResourceInput,
  ): Promise<AssistantConversationResourceRecord> {
    const record = await this.prisma.assistantConversationResource.upsert({
      where: {
        conversationId_entityType_entityId: {
          conversationId: input.conversationId,
          entityType: input.entityType,
          entityId: input.entityId,
        },
      },
      create: {
        conversationId: input.conversationId,
        entityType: input.entityType,
        entityId: input.entityId,
        name: input.name ?? null,
        subType: input.subType ?? null,
        href: input.href,
        summary: input.summary ?? null,
        toolName: input.toolName ?? null,
        toolTitle: input.toolTitle ?? null,
      },
      update: {
        // A later mention may carry a better name/summary; keep the old value
        // when the new call did not resolve one.
        name: input.name ?? undefined,
        subType: input.subType ?? undefined,
        href: input.href,
        summary: input.summary ?? undefined,
        // The row shows why it is listed, so the newest mention wins.
        toolName: input.toolName ?? undefined,
        toolTitle: input.toolTitle ?? undefined,
        mentionCount: { increment: 1 },
        lastMentionedAt: new Date(),
      },
    });
    return toConversationResource(record);
  }

  /** Most recently mentioned first. */
  async listConversationResources(
    conversationId: string,
    limit = 50,
  ): Promise<AssistantConversationResourceRecord[]> {
    const records = await this.prisma.assistantConversationResource.findMany({
      where: { conversationId },
      orderBy: { lastMentionedAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
    });
    return records.map(toConversationResource);
  }

  async deleteConversationResource(conversationId: string, resourceId: string): Promise<void> {
    const result = await this.prisma.assistantConversationResource.deleteMany({
      where: { id: resourceId, conversationId },
    });
    if (result.count === 0) {
      throw new Error('Resource not found');
    }
  }

  // ─── Multi-agent runs, agents & blackboard ───

  async createMultiAgentRun(input: { conversationId: string; goal: string }): Promise<AssistantMultiAgentRunRecord> {
    const record = await this.prisma.assistantMultiAgentRun.create({
      data: {
        conversationId: input.conversationId,
        goal: input.goal,
        status: 'running',
      },
      include: {
        agents: { orderBy: { createdAt: 'asc' } },
        blackboardEntries: { orderBy: { updatedAt: 'desc' } },
      },
    });
    return toMultiAgentRun(record);
  }

  async updateMultiAgentRun(
    multiAgentRunId: string,
    updates: { status?: AssistantMultiAgentRunStatus; completedAt?: Date | null },
  ): Promise<AssistantMultiAgentRunRecord> {
    const data: Record<string, unknown> = {};
    if (updates.status !== undefined) data.status = updates.status;
    if (updates.completedAt !== undefined) data.completedAt = updates.completedAt;
    const record = await this.prisma.assistantMultiAgentRun.update({
      where: { id: multiAgentRunId },
      data,
      include: {
        agents: { orderBy: { createdAt: 'asc' } },
        blackboardEntries: { orderBy: { updatedAt: 'desc' } },
      },
    });
    return toMultiAgentRun(record);
  }

  async listMultiAgentRuns(conversationId: string, limit = 20): Promise<AssistantMultiAgentRunRecord[]> {
    const records = await this.prisma.assistantMultiAgentRun.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 50),
      include: {
        agents: { orderBy: { createdAt: 'asc' } },
        blackboardEntries: { orderBy: { updatedAt: 'desc' } },
      },
    });
    return records.map(toMultiAgentRun);
  }

  async getMultiAgentRun(multiAgentRunId: string): Promise<AssistantMultiAgentRunRecord | null> {
    const record = await this.prisma.assistantMultiAgentRun.findUnique({
      where: { id: multiAgentRunId },
      include: {
        agents: { orderBy: { createdAt: 'asc' } },
        blackboardEntries: { orderBy: { updatedAt: 'desc' } },
      },
    });
    return record ? toMultiAgentRun(record) : null;
  }

  async createAgent(input: {
    multiAgentRunId: string;
    name: string;
    role: string;
    brief: string;
    providerId?: string | null;
    modelConfigId?: string | null;
    toolScope?: AssistantMultiAgentToolScope;
    status?: AssistantAgentStatus;
  }): Promise<AssistantAgentRecord> {
    const record = await this.prisma.assistantAgent.create({
      data: {
        multiAgentRunId: input.multiAgentRunId,
        name: input.name,
        role: input.role,
        brief: input.brief,
        providerId: input.providerId ?? null,
        modelConfigId: input.modelConfigId ?? null,
        toolScope: input.toolScope ?? 'read',
        status: input.status ?? 'queued',
      },
    });
    return toAgent(record);
  }

  async updateAgent(
    agentId: string,
    updates: {
      status?: AssistantAgentStatus;
      summary?: string | null;
      inputTokens?: number;
      outputTokens?: number;
    },
  ): Promise<AssistantAgentRecord> {
    const data: Record<string, unknown> = {};
    if (updates.status !== undefined) data.status = updates.status;
    if (updates.summary !== undefined) data.summary = updates.summary;
    if (updates.inputTokens !== undefined) data.inputTokens = updates.inputTokens;
    if (updates.outputTokens !== undefined) data.outputTokens = updates.outputTokens;
    const record = await this.prisma.assistantAgent.update({
      where: { id: agentId },
      data,
    });
    return toAgent(record);
  }

  async addAgentTokens(agentId: string, inputTokens: number, outputTokens: number): Promise<void> {
    await this.prisma.assistantAgent.update({
      where: { id: agentId },
      data: {
        inputTokens: { increment: Math.max(0, inputTokens) },
        outputTokens: { increment: Math.max(0, outputTokens) },
      },
    });
  }

  async getAgent(agentId: string): Promise<(AssistantAgentRecord & { conversationId: string }) | null> {
    const record = await this.prisma.assistantAgent.findUnique({
      where: { id: agentId },
      include: { multiAgentRun: { select: { conversationId: true } } },
    });
    if (!record) return null;
    return {
      ...toAgent(record),
      conversationId: record.multiAgentRun.conversationId,
    };
  }

  async upsertBlackboardEntry(input: {
    multiAgentRunId: string;
    conversationId: string;
    key: string;
    title?: string | null;
    content: string;
    dataJson?: unknown;
    authorAgentId?: string | null;
    authorName: string;
  }): Promise<AssistantMultiAgentBlackboardEntryRecord> {
    const record = await this.prisma.assistantMultiAgentBlackboardEntry.upsert({
      where: {
        multiAgentRunId_key: {
          multiAgentRunId: input.multiAgentRunId,
          key: input.key,
        },
      },
      create: {
        multiAgentRunId: input.multiAgentRunId,
        conversationId: input.conversationId,
        key: input.key,
        title: input.title ?? null,
        content: input.content,
        dataJson: (input.dataJson ?? undefined) as any,
        authorAgentId: input.authorAgentId ?? null,
        authorName: input.authorName,
      },
      update: {
        title: input.title ?? undefined,
        content: input.content,
        dataJson: (input.dataJson ?? undefined) as any,
        authorAgentId: input.authorAgentId ?? null,
        authorName: input.authorName,
      },
    });
    return toBlackboardEntry(record);
  }

  async listBlackboardEntries(
    conversationId: string,
    multiAgentRunId?: string,
  ): Promise<AssistantMultiAgentBlackboardEntryRecord[]> {
    const records = await this.prisma.assistantMultiAgentBlackboardEntry.findMany({
      where: {
        conversationId,
        ...(multiAgentRunId ? { multiAgentRunId } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    return records.map(toBlackboardEntry);
  }

  async deleteBlackboardEntry(conversationId: string, entryId: string): Promise<void> {
    const result = await this.prisma.assistantMultiAgentBlackboardEntry.deleteMany({
      where: { id: entryId, conversationId },
    });
    if (result.count === 0) {
      throw new Error('Blackboard entry not found');
    }
  }
}
