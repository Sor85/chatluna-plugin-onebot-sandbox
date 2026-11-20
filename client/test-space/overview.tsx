import * as React from 'react'
import { PlusIcon, Trash2Icon } from 'lucide-react'
import { Badge, Button, cn, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@chatluna/ui-kit'
import type { SandboxTestSpaceStatus, SandboxTestSpaceSummary } from '../../src/test-spaces'
import type { SandboxWorkspaceState } from '../../src/types'
import { WebqqView } from '../chat/webqq-view'
import { useT } from '../i18n'
import { ConfirmDialog, type ConfirmRequest } from '../shared/confirm-dialog'
import { SandboxProvider, useSandbox, type SandboxDialogs } from '../workspace/context'
import { WorkspaceStore } from '../workspace/store'
import { AgentCursor } from './agent-visuals'
import { instantiateWorkspaceThumbnail, restoreWorkspaceThumbnailScroll, type WorkspaceThumbnailCapture } from './thumbnail-capture'
import { calculateContainedWorkspaceThumbnailTransform } from './thumbnail-scale'
import { zoomOverviewIn } from './zoom'
import './spaces.css'

export type SpaceCardAction = 'return' | 'reactivate' | 'delete'
type Filter = 'all' | SandboxTestSpaceStatus

const FILTERS: Filter[] = ['all', 'running', 'taken-over', 'completed', 'failed']
const PREVIEW_WIDTH = 1440
const PREVIEW_HEIGHT = 760
/** 卡片进入总览视口上下这么远就挂载缩略画面，滚到眼前时已经画好。 */
const NEAR_MARGIN = 480

/** 缩略图里的工作区只负责绘制，任何打开二级面的意图都不响应。 */
const NOOP_DIALOGS: SandboxDialogs = {
  openEntity() {},
  openRemark() {},
  openGroupAction() {},
  openConversationRename() {},
  openProfile() {},
  openGroupProfile() {},
}

const timeFormat = new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

/**
 * AI 测试空间总览：主环境卡片、各测试空间卡片（按创建时间从旧到新）与创建卡片。卡片缩略图优先用
 * 离开该空间时克隆的真实画面，从未进入过的空间按服务端快照渲染一份只读工作区。
 *
 * `exitZoom` 是从空间退回总览时留下的起点：挂载后让对应卡片从工作区位置缩回网格位，其余卡片错落浮现（`zoom.ts`）。
 * `launching` 表示正在进入某个空间：总览脱离文档流垫在工作区背后播完推近淡出。
 */
export function SpaceOverview({ spaces, mainStore, captures, exitZoom, launching, onEnter, onCreate, onAction, onClearAll }: {
  spaces: SandboxTestSpaceSummary[]
  mainStore: WorkspaceStore
  captures: Readonly<Record<string, WorkspaceThumbnailCapture>>
  exitZoom: React.RefObject<{ key: string, rect: DOMRect } | undefined>
  launching?: { top: number }
  onEnter(spaceId?: string): void
  onCreate(): void
  onAction(action: SpaceCardAction, spaceId: string): void
  onClearAll(): void
}) {
  const t = useT()
  const [filter, setFilter] = React.useState<Filter>('all')
  const [confirm, setConfirm] = React.useState<ConfirmRequest>()
  const overview = React.useRef<HTMLElement>(null)
  const mainView = React.useSyncExternalStore(mainStore.subscribe, mainStore.getView, mainStore.getView)
  const base = mainView.workspace
  const previews = usePreviewStores(spaces, base)
  const visible = filter === 'all' ? spaces : spaces.filter((space) => space.status === filter)
  // 退回总览时 zoomOverviewIn 在本组件的 layout effect 里读这张卡片的缩略画面，比子组件按视口补挂载更早，所以直接挂载。
  const exitKey = exitZoom.current?.key
  const filterItems = FILTERS.map((value) => ({ value, label: t(`sandbox.spaces.filter.${value}`) }))

  // 进入动画没播完就退回时总览不重新挂载，launching 由有变无也要补一次退回动画。
  const backdrop = launching !== undefined
  React.useLayoutEffect(() => {
    if (backdrop) return
    const pending = exitZoom.current
    exitZoom.current = undefined
    const root = overview.current
    if (!root) return
    // 只在挂载（或进入动画中途退回）时播一次。
    const cancel = zoomOverviewIn(root, pending && {
      card: root.querySelector<HTMLElement>(`[data-space-id="${CSS.escape(pending.key)}"]`),
      rect: pending.rect,
    })
    // 动画没播完就被清理（StrictMode 的模拟卸载）时放回起点，重跑的 effect 才能接着从工作区缩回。
    return () => {
      if (cancel()) exitZoom.current = pending
    }
  }, [exitZoom, backdrop])

  const openCard = (spaceId?: string) => (event: React.KeyboardEvent | React.MouseEvent) => {
    if ('key' in event && event.key !== 'Enter') return
    onEnter(spaceId)
  }

  return (
    <section
      ref={overview}
      aria-label={t('sandbox.spaces.overviewLabel')}
      className={cn('sandbox-space-overview', backdrop && 'is-backdrop')}
      inert={backdrop}
      aria-hidden={backdrop || undefined}
      style={{ '--sandbox-accent': base?.appearance.sandboxAccentColor ?? '#2563eb', top: launching?.top } as React.CSSProperties}
    >
      <header className="sandbox-space-toolbar">
        <p>{t('sandbox.spaces.summary', { count: spaces.length })}</p>
        <div className="flex items-center gap-2">
          <Select value={filter} onValueChange={(value) => value && setFilter(value as Filter)} items={filterItems}>
            <SelectTrigger className="w-36" aria-label={t('sandbox.spaces.filterLabel')}><SelectValue /></SelectTrigger>
            <SelectContent className="sandbox-glass">
              {filterItems.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
            </SelectContent>
          </Select>
          {/* 不跟随筛选：清空的是全部测试空间，主环境不在其中。 */}
          <Button variant="outline" disabled={spaces.length === 0} onClick={() => setConfirm({
            title: t('sandbox.spaces.clearAllTitle'),
            description: t('sandbox.spaces.clearAllDescription', { count: spaces.length }),
            action: t('sandbox.spaces.clearAll'),
            onConfirm: onClearAll,
          })}><Trash2Icon data-icon="inline-start" />{t('sandbox.spaces.clearAll')}</Button>
        </div>
      </header>

      <div className="sandbox-space-grid">
        <article className="sandbox-space-card is-main" data-space-id="main" tabIndex={0} onClick={openCard()} onKeyDown={openCard()}>
          <SpaceThumbnail capture={captures['main']} store={base ? mainStore : undefined} eager={exitKey === 'main'} />
          <footer>
            <div className="min-w-0">
              <strong className="truncate">{t('sandbox.spaces.main.name')}</strong>
              <small>{t('sandbox.spaces.main.note')}</small>
            </div>
            <Badge variant="secondary">{t('sandbox.spaces.main.badge')}</Badge>
          </footer>
        </article>

        {visible.map((space) => {
          const running = space.status === 'running'
          return (
            <article
              key={space.id}
              className={cn('sandbox-space-card', running && 'is-running')}
              data-space-id={space.id}
              tabIndex={0}
              onClick={openCard(space.id)}
              onKeyDown={openCard(space.id)}
            >
              <SpaceThumbnail capture={captures[space.id]} store={base ? previews.get(space.id) : undefined} running={running} eager={exitKey === space.id} />
              <footer>
                <div className="min-w-0">
                  <strong className="truncate">{space.name}</strong>
                  <small>
                    {running && <span className="sandbox-agent-pulse-dot" aria-hidden="true" />}
                    {t(`sandbox.spaces.status.${space.status}`)} · {timeFormat.format(new Date(space.createdAt))}
                  </small>
                </div>
                {/* 「接管」在空间内部的任务栏里，运行中卡片不再提供接管入口。 */}
                <div className="sandbox-space-card-actions" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                  {space.status === 'taken-over' && (
                    <button type="button" className="sandbox-space-card-pill" onClick={() => onAction('return', space.id)}>{t('sandbox.spaces.return')}</button>
                  )}
                  {(space.status === 'completed' || space.status === 'failed') && (
                    <button type="button" className="sandbox-space-card-pill" onClick={() => onAction('reactivate', space.id)}>{t('sandbox.spaces.reactivate')}</button>
                  )}
                  <Button size="icon-xs" variant="ghost" aria-label={t('sandbox.spaces.delete')} onClick={() => setConfirm({
                    title: t('sandbox.spaces.deleteTitle', { name: space.name }),
                    description: t('sandbox.spaces.deleteDescription'),
                    action: t('sandbox.spaces.delete'),
                    onConfirm: () => onAction('delete', space.id),
                  })}><Trash2Icon /></Button>
                </div>
              </footer>
            </article>
          )
        })}

        <button type="button" className="sandbox-space-card sandbox-space-create" onClick={onCreate}>
          <PlusIcon className="size-10" strokeWidth={1.4} aria-hidden="true" />
          <strong className="font-medium">{t('sandbox.spaces.create')}</strong>
        </button>
      </div>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(undefined)} />
    </section>
  )
}

/**
 * 每个测试空间一份只读 store，按服务端快照填充；快照修订号不变就不重填，轮询返回同一份数据时
 * 不会重新渲染缩略图。外观与持久化状态借用主环境，这两项不随空间变化。
 */
function usePreviewStores(spaces: SandboxTestSpaceSummary[], base: SandboxWorkspaceState | undefined) {
  const entries = React.useRef(new Map<string, { store: WorkspaceStore, revision?: number }>())
  for (const space of spaces) {
    if (!entries.current.has(space.id)) entries.current.set(space.id, { store: new WorkspaceStore(space.id) })
  }
  React.useEffect(() => {
    const ids = new Set(spaces.map(({ id }) => id))
    for (const id of entries.current.keys()) if (!ids.has(id)) entries.current.delete(id)
    if (!base) return
    for (const space of spaces) {
      const entry = entries.current.get(space.id)
      if (!entry || entry.revision === space.snapshot.revision) continue
      entry.store.seed({ ...base, snapshot: space.snapshot, chatLunaStates: [] })
      entry.revision = space.snapshot.revision
    }
  }, [spaces, base])
  return new Map([...entries.current].map(([id, { store }]) => [id, store]))
}

/**
 * 卡片缩略图。真实画面的克隆与快照渲染的工作区都按 contain 缩放居中：卡片与页面宽高比不一致时
 * 保留留白，不裁掉页面区域。
 *
 * 每张缩略图都是一整份工作区，空间一多开销就很可观：用 memo 隔开总览的重渲染（主环境信号、轮询换列表），
 * 只有自己的 store 变化时才重绘；离视口较远的卡片先不挂载画面，接近视口时再挂上，挂上后不再卸载。
 */
const SpaceThumbnail = React.memo(function SpaceThumbnail({ capture, store, running, eager }: {
  capture?: WorkspaceThumbnailCapture
  store?: WorkspaceStore
  running?: boolean
  eager?: boolean
}) {
  const frame = React.useRef<HTMLDivElement>(null)
  const host = React.useRef<HTMLDivElement>(null)
  const preview = React.useRef<HTMLDivElement>(null)
  const near = useNearViewport(frame, eager)
  const shownCapture = near ? capture : undefined
  const shownStore = near ? store : undefined

  const scale = React.useCallback(() => {
    const container = frame.current
    const element = shownCapture ? host.current?.firstElementChild : preview.current
    if (!container || !(element instanceof HTMLElement)) return
    // 进入总览时卡片正在做 transform 动画，getBoundingClientRect 会读到过渡帧尺寸；用不受祖先变换影响的布局尺寸。
    const transform = calculateContainedWorkspaceThumbnailTransform({
      containerWidth: container.clientWidth,
      containerHeight: container.clientHeight,
      canvasWidth: shownCapture?.width ?? PREVIEW_WIDTH,
      canvasHeight: shownCapture?.height ?? PREVIEW_HEIGHT,
    })
    if (!transform) return
    if (shownCapture) {
      element.style.width = `${shownCapture.width}px`
      element.style.height = `${shownCapture.height}px`
    }
    element.style.transform = `translate(${transform.left}px, ${transform.top}px) scale(${transform.scale})`
  }, [shownCapture])

  React.useLayoutEffect(() => {
    const target = host.current
    if (!target) return
    target.replaceChildren()
    if (!shownCapture) return
    const element = instantiateWorkspaceThumbnail(shownCapture)
    target.append(element)
    scale()
    // scrollTop/scrollLeft 只有在克隆节点接入文档、完成布局后才会生效。
    const frameId = requestAnimationFrame(() => restoreWorkspaceThumbnailScroll(shownCapture, element))
    return () => cancelAnimationFrame(frameId)
  }, [shownCapture, scale])

  // 快照预览要等 store 就绪、卡片接近视口才挂载（刷新后直接落在总览时主环境还没读完），挂上那一刻卡片尺寸不变，
  // ResizeObserver 不会触发，所以把预览是否在场也作为依赖，挂上后补算一次缩放。
  const previewMounted = !shownCapture && shownStore !== undefined
  React.useLayoutEffect(() => {
    scale()
    const container = frame.current
    if (!container) return
    const observer = new ResizeObserver(scale)
    observer.observe(container)
    return () => observer.disconnect()
  }, [scale, previewMounted])

  return (
    <div ref={frame} className="sandbox-space-thumbnail" aria-hidden="true">
      <div ref={host} className="sandbox-space-thumbnail-host" />
      {!shownCapture && shownStore && (
        <div ref={preview} inert className="sandbox-space-thumbnail-preview">
          <SandboxProvider store={shownStore} dialogs={NOOP_DIALOGS}>
            <PreviewWorkspace />
          </SandboxProvider>
        </div>
      )}
      {/* AI 控制中的游走光标放在缩放层之外，保持真实尺寸覆盖在缩略图上。 */}
      {running && <AgentCursor size={16} />}
    </div>
  )
})

/**
 * 缩略图所在卡片是否已接近总览视口。挂载时先同步量一次，视口内的卡片在首帧绘制前就挂上画面，
 * 不会先空一帧；其余卡片交给 IntersectionObserver。观察整张卡片而不是缩略图：卡片带
 * `content-visibility: auto`，视口外时里面的元素不做布局。
 */
function useNearViewport(target: React.RefObject<HTMLElement | null>, eager = false) {
  const [near, setNear] = React.useState(eager)
  React.useLayoutEffect(() => {
    if (near || eager) {
      if (!near) setNear(true)
      return
    }
    const card = target.current?.closest<HTMLElement>('.sandbox-space-card')
    if (!card) return
    const root = card.closest<HTMLElement>('.sandbox-space-overview')
    const box = card.getBoundingClientRect()
    const bounds = root?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight)
    if (box.bottom >= bounds.top - NEAR_MARGIN && box.top <= bounds.bottom + NEAR_MARGIN) {
      setNear(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true)
    }, { root, rootMargin: `${NEAR_MARGIN}px 0px` })
    observer.observe(card)
    return () => observer.disconnect()
  }, [near, eager, target])
  return near
}

function PreviewWorkspace() {
  const { derived } = useSandbox()
  return derived ? <WebqqView /> : null
}
