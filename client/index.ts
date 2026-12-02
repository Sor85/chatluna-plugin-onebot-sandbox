import type { Context } from 'cordis'
import zh from './locales/zh.yml'
import en from './locales/en.yml'
import './nav-badge.css'
import { name } from '../package.json'
import { PluginConfigNotice } from './plugin-config-notice'

export default function apply(ctx: Context) {
  ctx.locale.register('onebot-sandbox', { zh, en })
  const t = ctx.locale.bind('onebot-sandbox')
  ctx.slots.route({
    path: '/onebot-sandbox/:view?',
    page: async () => (await import('./app')).SandboxApp,
    title: () => t('onebot-sandbox.nav'),
    icon: 'flask',
    order: 60,
    group: 'chat',
    groupOrder: 20,
  })
  ctx.slots.register('plugin.config', { id: 'onebot-sandbox-settings', plugin: name, order: -1 }, PluginConfigNotice)
}
