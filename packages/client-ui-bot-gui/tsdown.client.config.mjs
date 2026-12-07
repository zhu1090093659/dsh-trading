import { createClientBundleConfig } from '../../tsdown.client.preset.mjs'

const base = createClientBundleConfig('@dshtrading/client-ui-bot-gui')
export default { ...base, outputOptions: { ...base.outputOptions, inlineDynamicImports: true } }
