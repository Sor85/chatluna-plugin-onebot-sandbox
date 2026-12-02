import { SettingsIcon } from 'lucide-react'
import { useNavigate } from 'react-router'
import { Button, Item, ItemActions, ItemContent, ItemDescription } from '@chatluna/ui-kit'
import { useT } from './i18n'

/**
 * v2 插件页「设置」标签里的提示：插件的配置全在沙盒设置页编辑，交给插件页的 `Config` 字段全部 hidden，
 * 宿主的 SchemaForm 对没有可见字段的对象整块不渲染（连同 description），所以提示经 `plugin.config` 槽位单独挂上。
 */
export function PluginConfigNotice() {
  const t = useT()
  const navigate = useNavigate()
  return (
    <Item variant="outline" size="sm" className="text-sm leading-5">
      <ItemContent>
        <ItemDescription>{t('sandbox.pluginConfig.description')}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <Button size="sm" variant="outline" onClick={() => navigate('/onebot-sandbox/settings')}>
          <SettingsIcon />
          {t('sandbox.pluginConfig.open')}
        </Button>
      </ItemActions>
    </Item>
  )
}
