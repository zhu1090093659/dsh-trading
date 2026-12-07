import { createClientBundleConfig } from '../../tsdown.client.preset.mjs'

const ID = '@dshtrading/client-ui-masters-quotes'
const EXTERNALS = new Set(['@deepseek-ai/cordis'])
const isExternal = (s) => EXTERNALS.has(s)
const base = createClientBundleConfig(ID)

export default {
  ...base,
  deps: { neverBundle: isExternal, alwaysBundle: (s) => !isExternal(s) },
  plugins: [{
    name: 'masters-quotes-client-purity',
    resolveId(source) {
      if (!source.startsWith('@deepseek-ai/') || isExternal(source)) return null
      if (/^@deepseek-ai\/(?:cosmokit|schemastery)(?:\/|$)/.test(source)) return null
      throw new Error(`client bundle purity: "${source}" is not in the externals list — the masters-quotes client half must stay SDK-value-free (type-only imports)`)
    },
  }],
}
