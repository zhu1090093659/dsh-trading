/**
 * 全球品种工具箱插件（dsh-trading global 切片，market-group 平权）。
 * @module @dshtrading/kit-global
 */
import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'
import { kitConfigSchema, type KitConfig } from '@dshtrading/base/role-skills'

export type Config = KitConfig
export const Config: Schema<Config> = kitConfigSchema()
export const inject: string[] = []
export const name = 'dsh-trading-global-kit'

export function apply(_ctx: Context, _config: Config): void {}
