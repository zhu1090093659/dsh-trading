/**
 * 期货工具箱插件（dsh-trading futures 切片，issue #97）。
 * @module @dshtrading/kit-futures
 */
import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'
import { kitConfigSchema, type KitConfig } from '@dshtrading/base/role-skills'

export type Config = KitConfig
export const Config: Schema<Config> = kitConfigSchema()
export const inject: string[] = []
export const name = 'dsh-trading-futures-kit'

export function apply(_ctx: Context, _config: Config): void {}
