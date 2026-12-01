import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

let aiTablesInitialized = false;

export async function ensureAiTables() {
  if (aiTablesInitialized) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "AiChatSession" (
        "id" TEXT PRIMARY KEY,
        "userId" TEXT NOT NULL,
        "title" TEXT NOT NULL DEFAULT 'New Chat',
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "AiChatMessage" (
        "id" TEXT PRIMARY KEY,
        "sessionId" TEXT NOT NULL REFERENCES "AiChatSession"("id") ON DELETE CASCADE,
        "role" TEXT NOT NULL,
        "text" TEXT NOT NULL,
        "modelUsed" TEXT,
        "toolsUsed" JSONB,
        "pendingAction" JSONB,
        "actionStatus" TEXT,
        "actionResult" JSONB,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    try {
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "AiChatSession_userId_updatedAt_idx" ON "AiChatSession"("userId", "updatedAt" DESC)
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "AiChatMessage_sessionId_createdAt_idx" ON "AiChatMessage"("sessionId", "createdAt" ASC)
      `);
    } catch (_) {
      // ignore index creation if already exists
    }

    aiTablesInitialized = true;
  } catch (err) {
    console.error('[Aura AI] Error initializing AI chat tables:', err);
    throw err;
  }
}

export interface StoredAiSession {
  id: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
}

export interface StoredAiMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  text: string;
  modelUsed?: string | null;
  toolsUsed?: string[] | null;
  pendingAction?: any | null;
  actionStatus?: 'pending' | 'completed' | 'cancelled' | null;
  actionResult?: { label: string; route: string } | null;
  createdAt: string;
}

function buildTitleFromPrompt(prompt: string): string {
  const cleaned = String(prompt || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New Chat';
  return cleaned.length > 52 ? `${cleaned.slice(0, 49)}...` : cleaned;
}

export async function listUserSessions(userId: string): Promise<StoredAiSession[]> {
  await ensureAiTables();
  const rows: any[] = await prisma.$queryRawUnsafe(
    `
    SELECT 
      s."id",
      s."userId",
      s."title",
      s."createdAt",
      s."updatedAt",
      COUNT(m."id")::int AS "messageCount"
    FROM "AiChatSession" s
    LEFT JOIN "AiChatMessage" m ON m."sessionId" = s."id"
    WHERE s."userId" = $1
    GROUP BY s."id"
    ORDER BY s."updatedAt" DESC
    LIMIT 30
    `,
    userId
  );

  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    title: r.title,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
    messageCount: Number(r.messageCount || 0),
  }));
}

export async function createSession(userId: string, title = 'New Chat'): Promise<StoredAiSession> {
  await ensureAiTables();
  const id = crypto.randomUUID();
  const cleanTitle = buildTitleFromPrompt(title);
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO "AiChatSession" ("id", "userId", "title", "createdAt", "updatedAt")
    VALUES ($1, $2, $3, NOW(), NOW())
    `,
    id,
    userId,
    cleanTitle
  );
  const nowIso = new Date().toISOString();
  return {
    id,
    userId,
    title: cleanTitle,
    createdAt: nowIso,
    updatedAt: nowIso,
    messageCount: 0,
  };
}

export async function getSessionWithMessages(
  sessionId: string,
  userId: string
): Promise<{ session: StoredAiSession; messages: StoredAiMessage[] } | null> {
  await ensureAiTables();
  const sessions: any[] = await prisma.$queryRawUnsafe(
    `SELECT "id", "userId", "title", "createdAt", "updatedAt" FROM "AiChatSession" WHERE "id" = $1 AND "userId" = $2 LIMIT 1`,
    sessionId,
    userId
  );

  if (!sessions || sessions.length === 0) return null;
  const s = sessions[0];

  const messages: any[] = await prisma.$queryRawUnsafe(
    `
    SELECT "id", "sessionId", "role", "text", "modelUsed", "toolsUsed", "pendingAction", "actionStatus", "actionResult", "createdAt"
    FROM "AiChatMessage"
    WHERE "sessionId" = $1
    ORDER BY "createdAt" ASC
    `,
    sessionId
  );

  return {
    session: {
      id: s.id,
      userId: s.userId,
      title: s.title,
      createdAt: new Date(s.createdAt).toISOString(),
      updatedAt: new Date(s.updatedAt).toISOString(),
      messageCount: messages.length,
    },
    messages: messages.map((m) => ({
      id: m.id,
      sessionId: m.sessionId,
      role: m.role === 'assistant' ? 'assistant' : 'user',
      text: m.text,
      modelUsed: m.modelUsed || undefined,
      toolsUsed: Array.isArray(m.toolsUsed) ? m.toolsUsed : undefined,
      pendingAction: m.pendingAction || undefined,
      actionStatus: m.actionStatus || undefined,
      actionResult: m.actionResult || undefined,
      createdAt: new Date(m.createdAt).toISOString(),
    })),
  };
}

export async function deleteSession(sessionId: string, userId: string): Promise<boolean> {
  await ensureAiTables();
  const affected = await prisma.$executeRawUnsafe(
    `DELETE FROM "AiChatSession" WHERE "id" = $1 AND "userId" = $2`,
    sessionId,
    userId
  );
  return Number(affected) > 0;
}

export async function appendChatMessage(params: {
  sessionId: string;
  role: 'user' | 'assistant';
  text: string;
  modelUsed?: string;
  toolsUsed?: string[];
  pendingAction?: any;
  actionStatus?: string;
}): Promise<StoredAiMessage> {
  await ensureAiTables();
  const id = crypto.randomUUID();
  const toolsJson = params.toolsUsed ? JSON.stringify(params.toolsUsed) : null;
  const actionJson = params.pendingAction ? JSON.stringify(params.pendingAction) : null;

  await prisma.$executeRawUnsafe(
    `
    INSERT INTO "AiChatMessage" (
      "id", "sessionId", "role", "text", "modelUsed", "toolsUsed", "pendingAction", "actionStatus", "createdAt"
    )
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, NOW())
    `,
    id,
    params.sessionId,
    params.role,
    params.text,
    params.modelUsed || null,
    toolsJson,
    actionJson,
    params.actionStatus || null
  );

  await prisma.$executeRawUnsafe(
    `UPDATE "AiChatSession" SET "updatedAt" = NOW() WHERE "id" = $1`,
    params.sessionId
  );

  return {
    id,
    sessionId: params.sessionId,
    role: params.role,
    text: params.text,
    modelUsed: params.modelUsed,
    toolsUsed: params.toolsUsed,
    pendingAction: params.pendingAction,
    actionStatus: (params.actionStatus as any) || undefined,
    createdAt: new Date().toISOString(),
  };
}

export async function updateSessionTitleIfDefault(sessionId: string, firstPrompt: string) {
  await ensureAiTables();
  const newTitle = buildTitleFromPrompt(firstPrompt);
  await prisma.$executeRawUnsafe(
    `UPDATE "AiChatSession" SET "title" = $1, "updatedAt" = NOW() WHERE "id" = $2 AND "title" = 'New Chat'`,
    newTitle,
    sessionId
  );
}

export async function updateMessageActionState(params: {
  messageId: string;
  userId: string;
  actionStatus: 'pending' | 'completed' | 'cancelled';
  actionResult?: { label: string; route: string } | null;
}) {
  await ensureAiTables();
  const resultJson = params.actionResult ? JSON.stringify(params.actionResult) : null;
  await prisma.$executeRawUnsafe(
    `
    UPDATE "AiChatMessage" m
    SET "actionStatus" = $1,
        "actionResult" = $2::jsonb
    FROM "AiChatSession" s
    WHERE m."id" = $3
      AND m."sessionId" = s."id"
      AND s."userId" = $4
    `,
    params.actionStatus,
    resultJson,
    params.messageId,
    params.userId
  );
}
