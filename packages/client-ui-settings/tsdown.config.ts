import { packageConfig } from '../../tsdown.package.config.ts'

export default packageConfig({
  entry: {
    index: 'src/index.ts',
    'client/locales': 'src/client/locales.ts',
  },
  unbundle: false,
})
