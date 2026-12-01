import { Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import {
  FREE_GEMINI_MODELS,
  getAiConfig,
  maskApiKey,
  runErpAiChat,
  saveAiConfig,
  type ChatTurnMessage,
} from '../services/aiAgentService';
import {
  appendChatMessage,
  createSession,
  deleteSession,
  getSessionWithMessages,
  listUserSessions,
  updateMessageActionState,
  updateSessionTitleIfDefault,
} from '../services/aiChatHistoryService';

const router = Router();
const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-key-fallback';

function getUserIdFromReq(req: Request): string {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (token) {
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      if (decoded?.id) return String(decoded.id);
      if (decoded?.username) return String(decoded.username);
    }
  } catch (_) {
    // ignore invalid/expired token and fallback
  }
  return 'default-user';
}

// GET AI Agent Config (without leaking raw key)
router.get('/config', async (req: Request, res: Response) => {
  try {
    const config = getAiConfig();
    res.json({
      configured: Boolean(config.apiKey),
      provider: config.provider,
      model: config.model,
      maskedKey: maskApiKey(config.apiKey),
      freeModels: FREE_GEMINI_MODELS,
    });
  } catch (error: any) {
    console.error('Error fetching AI config:', error);
    res.status(500).json({ error: error.message || 'Failed to load AI config' });
  }
});

// POST Update AI Agent Config
router.post('/config', async (req: Request, res: Response) => {
  try {
    const { apiKey, model, provider } = req.body;
    const updated = saveAiConfig({
      apiKey: apiKey !== undefined ? String(apiKey) : undefined,
      model: model !== undefined ? String(model) : undefined,
      provider: provider || 'gemini',
    });

    res.json({
      configured: Boolean(updated.apiKey),
      provider: updated.provider,
      model: updated.model,
      maskedKey: maskApiKey(updated.apiKey),
      freeModels: FREE_GEMINI_MODELS,
    });
  } catch (error: any) {
    console.error('Error saving AI config:', error);
    res.status(500).json({ error: error.message || 'Failed to save AI config' });
  }
});

// GET List Saved AI Chat Sessions for Current User
router.get('/sessions', async (req: Request, res: Response) => {
  try {
    const userId = getUserIdFromReq(req);
    const sessions = await listUserSessions(userId);
    res.json(sessions);
  } catch (error: any) {
    console.error('Error listing AI sessions:', error);
    res.status(500).json({ error: error.message || 'Failed to load chat history' });
  }
});

// POST Create New Empty AI Chat Session
router.post('/sessions', async (req: Request, res: Response) => {
  try {
    const userId = getUserIdFromReq(req);
    const { title } = req.body || {};
    const session = await createSession(userId, title || 'New Chat');
    res.status(201).json(session);
  } catch (error: any) {
    console.error('Error creating AI session:', error);
    res.status(500).json({ error: error.message || 'Failed to create chat session' });
  }
});

// GET Single AI Chat Session + Messages
router.get('/sessions/:id', async (req: Request, res: Response) => {
  try {
    const userId = getUserIdFromReq(req);
    const data = await getSessionWithMessages(req.params.id, userId);
    if (!data) {
      return res.status(404).json({ error: 'Chat session not found' });
    }
    res.json(data);
  } catch (error: any) {
    console.error('Error fetching AI session:', error);
    res.status(500).json({ error: error.message || 'Failed to load chat session' });
  }
});

// DELETE AI Chat Session
router.delete('/sessions/:id', async (req: Request, res: Response) => {
  try {
    const userId = getUserIdFromReq(req);
    await deleteSession(req.params.id, userId);
    res.json({ success: true });
  } catch (error: any) {
    console.error('Error deleting AI session:', error);
    res.status(500).json({ error: error.message || 'Failed to delete chat session' });
  }
});

// PATCH Update Action Card State on a Message
router.patch('/messages/:messageId', async (req: Request, res: Response) => {
  try {
    const userId = getUserIdFromReq(req);
    const { actionStatus, actionResult } = req.body;
    if (!['pending', 'completed', 'cancelled'].includes(actionStatus)) {
      return res.status(400).json({ error: 'Invalid actionStatus' });
    }
    await updateMessageActionState({
      messageId: req.params.messageId,
      userId,
      actionStatus,
      actionResult: actionResult || null,
    });
    res.json({ success: true });
  } catch (error: any) {
    console.error('Error updating message action state:', error);
    res.status(500).json({ error: error.message || 'Failed to update message action' });
  }
});

// POST AI Chat Turn (Persists User & Assistant Messages to PostgreSQL)
router.post('/chat', async (req: Request, res: Response) => {
  try {
    const userId = getUserIdFromReq(req);
    const { sessionId: reqSessionId, message, messages, companyId, currencySymbol } = req.body;

    const latestUserText =
      (typeof message === 'string' && message.trim()) ||
      (Array.isArray(messages) && messages.length > 0 ? String(messages[messages.length - 1]?.text || '').trim() : '');

    if (!latestUserText) {
      return res.status(400).json({ error: 'message is required' });
    }

    const config = getAiConfig();
    if (!config.apiKey) {
      return res.status(400).json({
        code: 'GEMINI_API_KEY_MISSING',
        error: 'Gemini API key is not configured yet. Click the Settings icon in Aura AI to paste your free Google AI Studio key.',
      });
    }

    // 1. Resolve or create PostgreSQL chat session
    let activeSessionId = reqSessionId ? String(reqSessionId) : '';
    let existingData = activeSessionId ? await getSessionWithMessages(activeSessionId, userId) : null;

    if (!existingData) {
      const created = await createSession(userId, latestUserText);
      activeSessionId = created.id;
      existingData = { session: created, messages: [] };
    } else {
      await updateSessionTitleIfDefault(activeSessionId, latestUserText);
    }

    // 2. Persist user message in PostgreSQL
    const savedUserMsg = await appendChatMessage({
      sessionId: activeSessionId,
      role: 'user',
      text: latestUserText,
    });

    // 3. Build conversation context from DB (last 12 turns so AI remembers history cleanly)
    const contextMessages: ChatTurnMessage[] = [
      ...existingData.messages.slice(-11).map((m) => ({
        role: m.role,
        text: m.text,
      })),
      { role: 'user', text: latestUserText },
    ];

    // 4. Call Gemini AI Agent
    const result = await runErpAiChat({
      messages: contextMessages,
      companyId,
      currencySymbol,
    });

    // 5. Persist assistant reply + action proposal in PostgreSQL
    const savedAssistantMsg = await appendChatMessage({
      sessionId: activeSessionId,
      role: 'assistant',
      text: result.reply,
      modelUsed: result.modelUsed,
      toolsUsed: result.toolsUsed,
      pendingAction: result.pendingAction,
      actionStatus: result.pendingAction ? 'pending' : undefined,
    });

    res.json({
      sessionId: activeSessionId,
      sessionTitle: existingData.session.title === 'New Chat' ? latestUserText.slice(0, 52) : existingData.session.title,
      userMessage: savedUserMsg,
      assistantMessage: savedAssistantMsg,
      ...result,
    });
  } catch (error: any) {
    console.error('AI Chat Error:', error);
    if (error.message === 'GEMINI_API_KEY_MISSING') {
      return res.status(400).json({
        code: 'GEMINI_API_KEY_MISSING',
        error: 'Gemini API key is not configured yet. Click the Settings icon in Aura AI to paste your free Google AI Studio key.',
      });
    }
    res.status(500).json({
      error: error.message || 'Failed to process AI request',
    });
  }
});

export default router;
