/**
 * 全球品种工具箱插件（dsh-trading global 切片，market-group 平权）。
 * @module @dshtrading/kit-global
 */
import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'
import { createMarketSkillKit } from '@dshtrading/base/kit-helpers'
import { kitConfigSchema, registerSkillProvider, type KitConfig } from '@dshtrading/base/role-skills'

const kit = createMarketSkillKit({
  providerName: 'dsh-trading-global',
  skillsDirUrl: new URL('../assets/skills/', import.meta.url),
  marketSkills: [{
    name: 'global-risk-checklist',
    description: '全球品种交易风控检查清单：开仓前逐项核对杠杆与保证金、隔夜利息与强平、休市跳空（每日 05:00-06:00 与周末）、数据行情波动（非农/FOMC/OPEC）、美元计价与汇率回吐，覆盖现货贵金属/原油/外汇/全球指数。',
    file: 'global-risk-checklist.md',
  }],
})

export const { provider, providerForSkills } = kit
export type Config = KitConfig
export const Config: Schema<Config> = kitConfigSchema()
export const inject = ['skills']
export const name = 'dsh-trading-global-kit'

export function apply(ctx: Context, config: Config): void {
  registerSkillProvider(ctx, config, providerForSkills)
}
