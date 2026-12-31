# @dshtrading/connector-qmt

## 0.14.1

### Patch Changes

- @dshtrading/api@0.14.1
- @dshtrading/authority@0.14.1

## 0.14.0

### Patch Changes

- @dshtrading/api@0.14.0
- @dshtrading/authority@0.14.0

## 0.13.5

### Patch Changes

- @dshtrading/api@0.13.5
- @dshtrading/authority@0.13.5

## 0.13.4

### Patch Changes

- @dshtrading/api@0.13.4
- @dshtrading/authority@0.13.4

## 0.13.3

### Patch Changes

- @dshtrading/api@0.13.3
- @dshtrading/authority@0.13.3

## 0.13.2

### Patch Changes

- @dshtrading/api@0.13.2
- @dshtrading/authority@0.13.2

## 0.13.1

### Patch Changes

- @dshtrading/api@0.13.1
- @dshtrading/authority@0.13.1

## 0.13.0

### Patch Changes

- @dshtrading/api@0.13.0
- @dshtrading/authority@0.13.0

## 0.12.8

### Patch Changes

- @dshtrading/api@0.12.8
- @dshtrading/authority@0.12.8

## 0.12.7

### Patch Changes

- @dshtrading/api@0.12.7
- @dshtrading/authority@0.12.7

## 0.12.6

### Patch Changes

- @dshtrading/api@0.12.6
- @dshtrading/authority@0.12.6

## 0.12.5

### Patch Changes

- @dshtrading/api@0.12.5
- @dshtrading/authority@0.12.5

## 0.12.4

### Patch Changes

- @dshtrading/api@0.12.4
- @dshtrading/authority@0.12.4

## 0.12.3

### Patch Changes

- @dshtrading/api@0.12.3
- @dshtrading/authority@0.12.3

## 0.12.2

### Patch Changes

- @dshtrading/api@0.12.2
- @dshtrading/authority@0.12.2

## 0.12.1

### Patch Changes

- @dshtrading/api@0.12.1
- @dshtrading/authority@0.12.1

## 0.12.0

### Patch Changes

- @dshtrading/api@0.12.0
- @dshtrading/authority@0.12.0

## 0.11.0

### Minor Changes

- 0.11.0 新增多股同列跨市场同屏监控视图，升级 DV-ZScore 盘中触价模式并完善跨版本更新日志聚合：

  - **多股同列同屏监控视图与宿主持久化**：中栏新增「多股同列」页签，支持 `1x2` / `2x2` / `3x2` / `3x3` 布局，同屏展示跨市场实时分时、VWAP 均价线、昨收对称三色双轴与成交量副图；支持单格独立切换 K 线周期与指标、搜索换股、拖拽换位、单格放大、跨格十字线联动及自选分组分页载入；布局状态持久化至宿主 `dsh-home` 并在重启后自动恢复，分时 `1m` 取数异常时按市场自动降级 `5m`，QMT 非日线网关离线严格 fail-closed。
  - **DV-ZScore 盘中触价与未收盘 K 线处理**：主图预置指标新增「盘中触价 / 收盘确认」触发时机选项（默认盘中触价），挂单轨线锁定前收盘参数避免盘中漂移，极端恐慌态自动回退收盘减速确认；优化当日未收盘实时柱的停牌与一字板判定。
  - **更新器跨版本全量说明聚合**：跨多版本升级时自动翻页收集并完整聚合当前运行版本至目标版本之间的全部更新日志，面板标题清晰标注版本跨度。

### Patch Changes

- @dshtrading/api@0.11.0
- @dshtrading/authority@0.11.0

## 0.10.3

### Patch Changes

- @dshtrading/api@0.10.3
- @dshtrading/authority@0.10.3

## 0.10.2

### Patch Changes

- @dshtrading/api@0.10.2
- @dshtrading/authority@0.10.2

## 0.10.1

### Patch Changes

- @dshtrading/api@0.10.1
- @dshtrading/authority@0.10.1

## 0.10.0

### Patch Changes

- Updated dependencies
  - @dshtrading/api@0.10.0
  - @dshtrading/authority@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/api@0.9.1
- @dshtrading/authority@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies
  - @dshtrading/api@0.9.0
  - @dshtrading/authority@0.9.0

## 0.8.0

### Patch Changes

- @dshtrading/api@0.8.0
- @dshtrading/authority@0.8.0

## 0.7.1

### Patch Changes

- @dshtrading/api@0.7.1
- @dshtrading/authority@0.7.1

## 0.7.0

### Patch Changes

- @dshtrading/api@0.7.0
- @dshtrading/authority@0.7.0

## 0.6.3

### Patch Changes

- @dshtrading/api@0.6.3
- @dshtrading/authority@0.6.3

## 0.6.2

### Patch Changes

- Updated dependencies [a838864]
- Updated dependencies [add0db1]
  - @dshtrading/api@0.6.2
  - @dshtrading/authority@0.6.2

## 0.6.1

### Patch Changes

- Updated dependencies
  - @dshtrading/authority@0.6.1
  - @dshtrading/api@0.6.1

## 0.6.0

### Patch Changes

- @dshtrading/api@0.6.0
- @dshtrading/authority@0.6.0

## 0.5.0

### Patch Changes

- @dshtrading/api@0.5.0

## 0.4.1

### Patch Changes

- @dshtrading/api@0.4.1

## 0.4.0

### Patch Changes

- @dshtrading/api@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [152c0c0]
  - @dshtrading/api@0.3.0

## 0.2.1

### Patch Changes

- @dshtrading/api@0.2.1

## 0.2.0

### Patch Changes

- @dshtrading/api@0.2.0

## 0.1.6

### Patch Changes

- @dshtrading/api@0.1.6

## 0.1.5

### Patch Changes

- @dshtrading/api@0.1.5

## 0.1.4

### Patch Changes

- @dshtrading/api@0.1.4

## 0.1.3

### Patch Changes

- @dshtrading/api@0.1.3

## 0.1.2

### Patch Changes

- @dshtrading/api@0.1.2

## 0.1.1

### Patch Changes

- @dshtrading/api@0.1.1
