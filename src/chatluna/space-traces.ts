import { findChatLunaRuntime, readRecord } from './runtime'
import { chatScopeTag, isChatSessionOfScope, type SandboxChatConversationLines } from './conversation-lines'

/**
 * 删除测试空间后收拾它在 ChatLuna 里留下的会话，也就是 v2 轨迹页上的条目。
 *
 * 归档与永久删除走 v2 自己的 `conversations.archive` / `remove`，与轨迹页的两个操作同义。区别只在头会话：
 * v2 不允许归档仍被对话指着的会话，轨迹页的做法是 `chat.reset` 换一份新会话；沙盒的会话键可能与主场景
 * 共用，重置出的会话不带沙盒后缀，重启后会被当成主场景的会话，主场景原来的历史就接不上了。因此这里把
 * 头会话交还给主场景（{@link SandboxChatConversationLines.handBackHead}）。
 */

export type SandboxSpaceTraceCleanup = 'archive' | 'delete'

/** v2 会话索引（`chatluna_sessions`、`chatluna_conversations`）里用到的查询；表由 v2 注册，类型在编译期不可见。 */
interface ChatSessionIndex {
  get(table: string, query: Record<string, unknown>, fields: string[]): Promise<Record<string, unknown>[]>
}

type Method = (...args: unknown[]) => unknown

function methodOf(service: Record<string, unknown> | undefined, name: string): Method | undefined {
  const method = service?.[name]
  return typeof method === 'function' ? (...args) => (method as Method).call(service, ...args) : undefined
}

export interface SandboxSpaceTraceCleanupInput {
  host: unknown
  lines: SandboxChatConversationLines
  scopeId: string
  mode: SandboxSpaceTraceCleanup
  /** 单个会话处理失败时调用；其余会话照常处理。 */
  onError: (sessionId: string, error: unknown) => void
}

/** 返回处理成功的会话数；ChatLuna 或数据库没有加载时轨迹页没有可收拾的条目，返回 0。 */
export async function cleanupSpaceTraces({ host, lines, scopeId, mode, onError }: SandboxSpaceTraceCleanupInput): Promise<number> {
  const conversations = findChatLunaRuntime(host, 'conversations', (service) => (
    typeof service.archive === 'function' && typeof service.remove === 'function' ? service : undefined
  ))
  const database = findChatLunaRuntime(host, 'database', (service) => (
    typeof service.get === 'function' ? service as unknown as ChatSessionIndex : undefined
  ))
  if (!conversations || !database) return 0
  const chat = findChatLunaRuntime(host, 'chat', (service) => service)
  const agents = findChatLunaRuntime(host, 'agents', (service) => service)
  const finish = methodOf(conversations, mode === 'delete' ? 'remove' : 'archive')!
  const seen = new Set<string>()
  let failed = false
  let cleaned = 0

  // 会话索引延迟落库，处理一批会顺带写出积压的行；子代理与分支会话又挂在父会话下面。逐轮查到没有新会话为止。
  for (;;) {
    const found = await findSessions(database, conversations, lines, scopeId, [...seen])
    const batch = [...found].filter((id) => !seen.has(id))
    if (!batch.length) break
    for (const id of batch) seen.add(id)
    await releaseHeads(database, chat, lines, batch, seen, mode)
    for (const id of batch) {
      try {
        await methodOf(conversations, 'release')?.(id)
        // 子代理的 agent 不归 conversations 管，留着会继续往已删除的会话里写。
        const agent = readRecord(methodOf(agents, 'get')?.(id))
        await methodOf(agent, 'close')?.()
        await finish(id)
        cleaned += 1
      } catch (error) {
        failed = true
        onError(id, error)
      }
    }
  }
  // 有失败时保留归属：那份会话可能仍是头会话，忘掉它属于谁就会被主场景接手。
  if (!failed) lines.forgetScope(scopeId)
  return cleaned
}

async function findSessions(
  database: ChatSessionIndex,
  conversations: Record<string, unknown>,
  lines: SandboxChatConversationLines,
  scopeId: string,
  parents: string[],
): Promise<Set<string>> {
  const rows = [
    ...await database.get('chatluna_sessions', { id: { $regex: new RegExp(chatScopeTag(scopeId)) } }, ['id']),
  ]
  const live = methodOf(conversations, 'lives')?.()
  const ids = [
    ...rows.map(({ id }) => id),
    ...(Array.isArray(live) ? live.map((record) => readRecord(record)?.sessionId) : []),
  ].map(String).filter((id) => isChatSessionOfScope(id, scopeId))
  const tracked = await lines.resetSessionsOf(scopeId)
  const known = [...new Set([...parents, ...ids, ...tracked])]
  const children = known.length ? await database.get('chatluna_sessions', { parent: known }, ['id']) : []
  return new Set([...ids, ...tracked, ...children.map(({ id }) => String(id))])
}

/** 让对话不再指着这批会话：永久删除且对话没有别的会话时连对话一起删，其余交还主场景。 */
async function releaseHeads(
  database: ChatSessionIndex,
  chat: Record<string, unknown> | undefined,
  lines: SandboxChatConversationLines,
  batch: string[],
  owned: ReadonlySet<string>,
  mode: SandboxSpaceTraceCleanup,
): Promise<void> {
  const deleteConversation = methodOf(chat, 'deleteConversation')
  const channels = readRecord(chat?.channels)
  const run = methodOf(channels, 'run')
  for (const { key: rawKey } of await database.get('chatluna_conversations', { headSessionId: batch }, ['key'])) {
    const key = String(rawKey)
    if (mode === 'delete' && deleteConversation) {
      const sessions = await database.get('chatluna_sessions', { conversationKey: key }, ['id'])
      if (sessions.every(({ id }) => owned.has(String(id))) && !lines.hasMainSession(key)) {
        // 与轨迹页删除最后一个会话相同：指向这个对话的定时唤醒与引擎状态一并清掉。
        await deleteConversation(key)
        continue
      }
    }
    const handBack = async () => {
      // 还在合并窗口里等待的消息属于已删除的空间，不丢弃就会写进主场景的会话。
      if (await lines.handBackHead(key, owned)) methodOf(channels, 'retire')?.(key, true)
    }
    await (run ? run(key, handBack) : handBack())
  }
}
