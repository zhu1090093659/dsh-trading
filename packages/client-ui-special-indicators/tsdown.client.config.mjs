import { createClientBundleConfig } from '../../tsdown.client.preset.mjs'

const base = createClientBundleConfig('@dshtrading/client-ui-special-indicators')
export default { ...base, outputOptions: { ...base.outputOptions, inlineDynamicImports: true } }
