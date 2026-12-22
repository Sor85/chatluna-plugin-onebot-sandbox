import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config } from '../src'
import { findChatConversationHeads, SandboxChatConversationLines } from '../src/chatluna/conversation-lines'
import { cleanupSpaceTraces, type SandboxSpaceTraceCleanup } from '../src/chatluna/space-traces'
import { SandboxRuntimeBotRegistry } from '../src/control-service'
import { SandboxTestSpaceService } from '../src/test-spaces'
import { App } from './helpers/app'
import { FakeDatabase } from './helpers/fake-database'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** 按 v2 的规则保存会话索引与头会话的假运行时：仍被对话指着的会话不能归档。 */
function createRuntime() {
  const database = new FakeDatabase({ chatluna_sessions: ['id'], chatluna_conversations: ['key'] })
  const deletedConversations: string[] = []
  const retired: string[] = []
  const headOf = async (key: string) => (await database.get('chatluna_conversations', { key }))[0] as { headSessionId: string } | undefined
  const setHead = (key: string, headSessionId: string) => database.upsert('chatluna_conversations', [{ key, headSessionId }])
  const addSession = (id: string, conversationKey: string | null, parent: string | null = null) => (
    database.upsert('chatluna_sessions', [{ id, conversationKey, parent, archivedAt: 0 }])
  )
  const conversations = {
    current: async (key: string) => {
      const row = await headOf(key)
      return row && { sessionId: row.headSessionId }
    },
    switch: async (key: string, to: string) => { await setHead(key, to) },
    release: async () => {},
    lives: () => [],
    archive: async (id: string) => {
      if ((await database.get('chatluna_conversations', { headSessionId: id })).length) throw new Error(`${id} 仍是头会话`)
      await database.upsert('chatluna_sessions', [{ id, archivedAt: 1 }])
    },
    remove: async (id: string) => { await database.remove('chatluna_sessions', { id }) },
  }
  const chat = {
    binding: (session: { key: string }) => ({ conversationKey: session.key }),
    channels: {
      run: <T>(_key: string, task: () => Promise<T>) => task(),
      retire: (key: string) => { retired.push(key) },
    },
    deleteConversation: async (key: string) => {
      deletedConversations.push(key)
      await database.remove('chatluna_sessions', { conversationKey: key })
      await database.remove('chatluna_conversations', { key })
    },
  }
  const services: Record<string, unknown> = { chat, conversations, database }
  const host = { get: (name: string) => services[name] }
  const lines = new SandboxChatConversationLines(() => findChatConversationHeads(host))
  /** 模拟一次入站消息：切换对话线，再由 v2 在头会话上建立索引。 */
  const receive = async (key: string, scopeId?: string, instanceId?: string) => {
    await lines.followInboundConversation({ session: { key }, scopeId, instanceId })
    const id = (await headOf(key))?.headSessionId ?? `route:${key}`
    await setHead(key, id)
    await addSession(id, key)
    return id
  }
  const errors: string[] = []
  const cleanup = (scopeId: string, mode: SandboxSpaceTraceCleanup, using = lines) => cleanupSpaceTraces({
    host, lines: using, scopeId, mode, onError: (id) => errors.push(id),
  })
  const sessions = async () => Object.fromEntries((await database.get('chatluna_sessions') as Array<{ id: string, archivedAt: number }>)
    .map(({ id, archivedAt }) => [id, archivedAt > 0 ? 'archived' : 'active']))
  return { host, services, conversations, database, lines, receive, setHead, addSession, headOf, cleanup, sessions, errors, deletedConversations, retired }
}

describe('删除测试空间后处理 ChatLuna 轨迹', () => {
  it('归档空间的全部会话，头会话交还主场景，主场景与其他空间不受影响', async () => {
    const runtime = createRuntime()
    await runtime.receive('k')
    await runtime.receive('k', 'b')
    await runtime.receive('k', 'a', 'i1')
    await runtime.receive('k', 'a')

    expect(await runtime.cleanup('a', 'archive')).toBe(2)
    expect(await runtime.sessions()).toEqual({
      'route:k': 'active',
      'route:k:sandbox-space-b': 'active',
      'route:k:sandbox-space-a:sandbox-line-i1': 'archived',
      'route:k:sandbox-space-a': 'archived',
    })
    expect((await runtime.headOf('k'))?.headSessionId).toBe('route:k')
    expect(runtime.retired).toEqual(['k'])
    expect(runtime.errors).toEqual([])
  })

  it('主场景重置过时，头会话回到主场景自己的那一份', async () => {
    const runtime = createRuntime()
    await runtime.setHead('k', 'route:k:rMain')
    await runtime.receive('k')
    await runtime.receive('k', 'a')

    await runtime.cleanup('a', 'archive')
    expect((await runtime.headOf('k'))?.headSessionId).toBe('route:k:rMain')
    expect((await runtime.sessions())['route:k:rMain']).toBe('active')
  })

  it('永久删除：只属于空间的对话整个删除，与主场景共用的对话只删空间的会话', async () => {
    const runtime = createRuntime()
    await runtime.receive('own', 'a')
    await runtime.receive('shared')
    await runtime.receive('shared', 'a')

    await runtime.cleanup('a', 'delete')
    expect(await runtime.sessions()).toEqual({ 'route:shared': 'active' })
    expect(runtime.deletedConversations).toEqual(['own'])
    expect((await runtime.headOf('shared'))?.headSessionId).toBe('route:shared')
  })

  it('空间里重置出的会话不带后缀，同样处理；连续重置与重置后没有新消息的也不遗漏', async () => {
    const runtime = createRuntime()
    await runtime.receive('k')
    await runtime.receive('k', 'a')
    await runtime.setHead('k', 'route:k:r1')
    await runtime.receive('k', 'a')
    await runtime.setHead('k', 'route:k:r2')
    await runtime.addSession('route:k:r2', 'k')

    await runtime.cleanup('a', 'archive')
    expect(await runtime.sessions()).toEqual({
      'route:k': 'active', 'route:k:sandbox-space-a': 'archived', 'route:k:r1': 'archived', 'route:k:r2': 'archived',
    })
  })

  it('子代理与分支会话随父会话一起处理，主场景的子会话保留', async () => {
    const runtime = createRuntime()
    await runtime.receive('k')
    const parent = await runtime.receive('k', 'a')
    await runtime.addSession('child', null, parent)
    await runtime.addSession('grandchild', null, 'child')
    await runtime.addSession('main-child', null, 'route:k')

    await runtime.cleanup('a', 'delete')
    expect(await runtime.sessions()).toEqual({ 'route:k': 'active', 'main-child': 'active' })
  })

  it('重启后没有内存归属记录，仍按会话 ID 找到空间的会话', async () => {
    const runtime = createRuntime()
    await runtime.receive('k', 'a')
    const restarted = new SandboxChatConversationLines(() => findChatConversationHeads(runtime.host))

    await runtime.cleanup('a', 'archive', restarted)
    expect(await runtime.sessions()).toEqual({ 'route:k:sandbox-space-a': 'archived' })
  })

  it('单个会话失败不影响其余会话', async () => {
    const runtime = createRuntime()
    await runtime.receive('one', 'a')
    await runtime.receive('two', 'a')
    const archive = runtime.conversations.archive
    runtime.conversations.archive = async (id) => {
      if (id.startsWith('route:one')) throw new Error('失败')
      await archive(id)
    }

    expect(await runtime.cleanup('a', 'archive')).toBe(1)
    expect(runtime.errors).toEqual(['route:one:sandbox-space-a'])
    expect((await runtime.sessions())['route:two:sandbox-space-a']).toBe('archived')
  })

  it('切换会话失败时不更换归属，主场景的会话不会算到空间名下', async () => {
    const runtime = createRuntime()
    await runtime.setHead('k', 'route:k:rMain')
    await runtime.receive('k')
    const original = runtime.conversations.switch
    runtime.conversations.switch = async () => { throw new Error('失败') }
    await expect(runtime.lines.followInboundConversation({ session: { key: 'k' }, scopeId: 'a' })).rejects.toThrow('失败')
    runtime.conversations.switch = original

    await runtime.cleanup('a', 'delete')
    expect(await runtime.sessions()).toEqual({ 'route:k:rMain': 'active' })
  })

  it('ChatLuna 或数据库没有加载时跳过', async () => {
    const runtime = createRuntime()
    await runtime.receive('k', 'a')
    delete runtime.services.database
    expect(await runtime.cleanup('a', 'delete')).toBe(0)
  })
})

describe('测试空间删除入口', () => {
  async function createSpaces(traceCleanup?: SandboxSpaceTraceCleanup) {
    const runtime = createRuntime()
    const app = new App()
    const baseDir = mkdtempSync(join(tmpdir(), 'sandbox-space-traces-'))
    app.baseDir = baseDir
    cleanups.push(() => app.stop(), () => rmSync(baseDir, { recursive: true, force: true }))
    let spaces: SandboxTestSpaceService | undefined
    app.plugin((ctx) => {
      for (const [name, service] of Object.entries(runtime.services)) {
        ctx.provide(name)
        Reflect.set(ctx, name, service)
      }
      spaces = new SandboxTestSpaceService(ctx, new SandboxRuntimeBotRegistry(), undefined, undefined, { traceCleanup })
    })
    await app.start()
    if (!spaces) throw new Error('测试空间服务未创建')
    return { runtime, spaces }
  }

  it('配置默认归档，可以改为永久删除，不接受其他取值', () => {
    expect(Config({}).deletedSpaceTraces).toBe('archive')
    expect(Config({ deletedSpaceTraces: 'delete' }).deletedSpaceTraces).toBe('delete')
    expect(() => Config({ deletedSpaceTraces: 'keep' as never })).toThrow()
  })

  it('删除单个空间默认归档它的轨迹', async () => {
    const { runtime, spaces } = await createSpaces()
    const kept = spaces.createSpace({})
    const removed = spaces.createSpace({})
    const keptSession = await runtime.receive('kept', kept.id)
    const removedSession = await runtime.receive('removed', removed.id)

    spaces.deleteSpace(removed.id)
    await vi.waitFor(async () => {
      expect(await runtime.sessions()).toEqual({ [keptSession]: 'active', [removedSession]: 'archived' })
    })
  })

  it('清空全部时每个空间的轨迹都按设置永久删除', async () => {
    const { runtime, spaces } = await createSpaces('delete')
    // 两个空间共用同一个会话键，逐个处理后主场景的会话仍在。
    await runtime.receive('k')
    for (const { id } of [spaces.createSpace({}), spaces.createSpace({})]) await runtime.receive('k', id)

    spaces.deleteAllSpaces()
    await vi.waitFor(async () => expect(await runtime.sessions()).toEqual({ 'route:k': 'active' }))
  })
})
