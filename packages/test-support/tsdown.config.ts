import { packageConfig } from '../../tsdown.package.config.ts'

export default packageConfig({
  entry: ['src/index.ts', 'src/pbt.ts', 'src/connector-contract-suite.ts'],
  // vitest 是本包唯一的运行期 import（仅限 src/index.ts），且在 devDependencies 里（消费方自带 vitest）；
  // src/pbt.ts 与 src/connector-contract-suite.ts 零 vitest 依赖，可同时被 node:test 与 vitest 消费。
  deps: { neverBundle: ['vitest'] },
})
