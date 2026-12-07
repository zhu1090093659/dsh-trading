/**
 * 期货工具箱插件（dsh-trading futures 切片，issue #97）。
 * @module @dshtrading/kit-futures
 */
import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'
import { createMarketSkillKit } from '@dshtrading/base/kit-helpers'
import { kitConfigSchema, registerSkillProvider, type KitConfig } from '@dshtrading/base/role-skills'

const kit = createMarketSkillKit({
  providerName: 'dsh-trading-futures',
  skillsDirUrl: new URL('../assets/skills/', import.meta.url),
  marketSkills: [{
    name: 'futures-risk-checklist',
    description: '期货交易风控检查清单：开仓前逐项核对保证金与杠杆、强平与追保线、合约到期与移仓换月、夜盘时段与隔夜跳空、涨跌停板流动性、品种主力合约切换。',
    file: 'futures-risk-checklist.md',
  }],
})

export const { provider, providerForSkills } = kit
export type Config = KitConfig
export const Config: Schema<Config> = kitConfigSchema()
export const inject = ['skills']
export const name = 'dsh-trading-futures-kit'

export function apply(ctx: Context, config: Config): void {
  registerSkillProvider(ctx, config, providerForSkills)
}
