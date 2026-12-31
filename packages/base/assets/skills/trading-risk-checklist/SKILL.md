---
name: trading-risk-checklist
description: 六市场通用盘前交易风控检查清单（A股/美股/港股/加密与TradFi永续/国内期货/全球现货）。开仓、加仓或独立风控审查前先过通用依据与仓位闸门，再按目标市场读取 references/<market>.md 核对交易制度与微观结构风险。
---

# 通用交易风控检查清单（trading-risk-checklist）

开仓、加仓或做独立风控审查前逐项核对；任何一项不通过即不建仓，并将未通过项写入计划风险栏。

## 1. 通用盘前闸门（全市场适用）

1. **依据锚点闸门（先过）**：每条开仓或加仓理由必须指回可核验锚点（工具名 + 参数 + 数值 + 数据时间、公告或财报章节、知识卡 id + `updatedAt`）。仅依赖 C/D/E 级来源或写不出锚点的理由按 `insufficient` 处理，不得作为入场依据。
2. **可证伪假设与失效条件**：开仓前写清一句话假设、预期验证信号、可观测且可执行的失效条件，以及双向预案（成立怎么办 / 证伪怎么办 / 再入场条件）。禁止临时改理由把短线亏损单扛成长线。
3. **仓位与风险预算**：单笔风险控制在账户权益的既定百分比内；合并计算同标的与高相关性资产的净敞口；确认现金、杠杆倍数与最坏跳空损失。已有持仓先调 `holdings_list`（必要时辅以 `<market>_get_balance` / `crypto_get_positions`）核对真值。
4. **止损与对手侧情景**：入场前设定止损位与触发方式（交易所条件单优先于口头止损）；明确反向运行到止损位后是否接受该笔亏损且绝不临时加倍或放大杠杆摊平。连续两笔止损即当日停手复盘。
5. **数据源与时段核对**：先调 `routing_get` 确认目标市场当前激活的提供方与能力边界（例如仅日线、仅分钟线、降级新闻源或闭市空序列），不跨市场、不跨源混用口径。
6. **执行安全闸门**：下单、撤单、改杠杆一律默认 `dryRun: true`；实盘必须显式开启 `liveTrading: true`、持有人工签发的实盘授权并通过 base 统一审批闸门。本清单与研究结论均不构成审批授权或投资建议。

## 2. 市场路由（必读目标市场细则）

确认目标市场后，按本技能目录下的对应参考文件逐项核对制度与微观结构陷阱（仅核对当前涉及且已安装的市场）：

| 市场 | 参考文件 | 核心风控焦点 | 常用核查工具 |
|---|---|---|---|
| A 股（`cn`） | `references/cn.md` | T+1 交收、涨跌停板与一字板排队、9:20 后集合竞价不可撤单、ST/*ST 退市、两融追保、解禁与减持 | `cn_get_fundamentals`、`cn_get_news`、`cn_get_limit_up_pool`、`cn_get_auction_strength` |
| 美股（`us`） | `references/us.md` | 常规/盘前盘后流动性差异、标普熔断与 LULD 停牌、做空 locate/HTB/Rule 201、T+1 与 PDT 限制、财报/FOMC 跳空 | `us_get_fundamentals`、`us_get_news` |
| 港股（`hk`） | `references/hk.md` | T+0 无涨跌幅限制、整手与碎股（board lot）、供股/配股摊薄、窝轮牛熊证强制收回、港元汇率与港股通差异、仙股流动性 | `hk_get_fundamentals`、`hk_get_news` |
| 加密与 TradFi 永续（`crypto`） | `references/crypto.md` | 杠杆上限、资金费率、`liquidationPrice` 交易所口径、全仓/逐仓与 `crypto_set_leverage` 顺序、TradFi 合成合约对手方与闭市跳空、OKX `ctVal` 与 `env=demo` | `crypto_get_positions`、`crypto_funding_rate`、`crypto_get_derivatives`、`crypto_get_news` |
| 国内商品/金融期货（`futures`） | `references/futures.md` | 保证金率与 70%/80% 风险度、到期与主力移仓换月、夜盘与 2% 隔夜跳空压力、连续停板流动性、禁锁仓 | `routing_get`、品种目录参数与行情工具（纯数据面） |
| 全球现货贵金属/原油/外汇/指数（`global`） | `references/global.md` | 杠杆保证金与隔夜利息、05:00-06:00 BJT 休市与周末跳空、非农/CPI/FOMC/OPEC 事件波动、美元计价汇率回吐、分钟线窗口限制 | `global_quote`、`global_klines`、`global_instruments`、`econ_calendar` |

## 3. 产品归属边界（禁止互相顶替）

| 交易标的 | 使用细则 | 关键边界 |
|---|---|---|
| 加密永续与交易所合成 TradFi 永续（如 `BTCUSDT-SWAP`、`TSLAUSDT-SWAP`、`XAU-USDT-SWAP`） | `references/crypto.md` | 交易所合成产品，24/7 报价、有资金费率与 ADL，无交割月/移仓换月，也不是正股/现货本身 |
| 国内商品/金融期货（`futures` 市场） | `references/futures.md` | 有交割月、移仓换月、夜盘与涨跌停板；数据面只读，无实盘下单面 |
| 现货贵金属/原油/外汇/海外股指（`global` 市场） | `references/global.md` | 报价为现货口径（如 `XAUUSD`），与期金或合成永续存在基差；纯数据面，无下单/账户工具 |

## 4. 退出纪律

- 达到目标位或止损位按计划执行；移动止损只朝有利方向调整，不反向放宽。
- 重大财报、供股、交割、数据行情或停牌窗口前重新评估隔夜仓：跳空无法被日内止损保护，不确定即先减仓。
- 资金费率、隔夜利息或跨期移仓成本显著反向恶化时，重新核算持有成本与盈亏比，不得忽略。
