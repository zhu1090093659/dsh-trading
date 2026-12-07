import { instrumentFormOf, type InstrumentAssetClass, type InstrumentForm } from '@dshtrading/api'

export type CatalogMarket = 'crypto' | 'us' | 'cn' | 'hk' | 'futures' | 'global'
export interface CatalogEntry { symbol: string; name: string; pinyin?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass }
export interface CatalogSeed { symbol: string; name?: string; pinyin?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass }
export interface Suggestion extends CatalogEntry { market: CatalogMarket }

function parseCatalog(raw: string, extra?: Pick<CatalogEntry, 'form' | 'assetClass'>): CatalogEntry[] {
  const out: CatalogEntry[] = []
  for (const item of raw.split(/[;\n]/)) {
    const t = item.trim()
    if (!t) continue
    const [symbol = '', name = '', pinyin] = t.split('|')
    out.push({
      symbol, name,
      ...(pinyin ? { pinyin } : {}),
      ...(extra?.form !== undefined ? { form: extra.form } : {}),
      ...(extra?.assetClass !== undefined ? { assetClass: extra.assetClass } : {}),
    })
  }
  return out
}

const CRYPTO_SPOT = parseCatalog(`
BTCUSDT|比特币|BTC,BITCOIN,BITEBI; ETHUSDT|以太坊|ETH,ETHEREUM,YITAIFANG; SOLUSDT|Solana|SOL; BNBUSDT|BNB|BNB;
XRPUSDT|XRP|XRP,RIPPLE,RUIBO; DOGEUSDT|狗狗币|DOGE,GOUGOUBI; ADAUSDT|艾达币|ADA,AIDABI; TRXUSDT|波场|TRX,BOCHANG;
AVAXUSDT|雪崩|AVAX,XUEBENG; LINKUSDT|链link|LINK; TONUSDT|Toncoin|TON; SHIBUSDT|屎币|SHIB,SHIBI;
SUIUSDT|Sui|SUI; DOTUSDT|波卡|DOT,BOKA; LTCUSDT|莱特币|LTC,LAITEBI; BCHUSDT|比特币现金|BCH;
NEARUSDT|NEAR|NEAR; APTUSDT|Aptos|APT; ARBUSDT|Arbitrum|ARB; OPUSDT|Optimism|OP;
ATOMUSDT|Cosmos|ATOM; XLMUSDT|恒星币|XLM; HBARUSDT|Hedera|HBAR; INJUSDT|Injective|INJ;
SEIUSDT|Sei|SEI; TIAUSDT|Celestia|TIA; PEPEUSDT|Pepe|PEPE; WIFUSDT|dogwifhat|WIF;
BONKUSDT|Bonk|BONK; ORDIUSDT|ORDI|ORDI; NOTUSDT|Notcoin|NOT; UNIUSDT|Uniswap|UNI;
AAVEUSDT|Aave|AAVE; RENDERUSDT|Render|RENDER; FETUSDT|ASAI|FET; WLDUSDT|世界币|WLD,SHIJIEBI;
JUPUSDT|Jupiter|JUP; PYTHUSDT|Pyth|PYTH; STXUSDT|Stacks|STX; IMXUSDT|Immutable|IMX;
GALAUSDT|Gala|GALA; SANDUSDT|The Sandbox|SAND; MANAUSDT|Decentraland|MANA; AXSUSDT|Axie Infinity|AXS;
CRVUSDT|Curve|CRV; LDOUSDT|Lido DAO|LDO; ETCUSDT|以太经典|ETC; FILUSDT|Filecoin|FIL;
MATICUSDT|Polygon|MATIC; ETHBTC|ETH/BTC|ETHBTC
`)

const NO_CRYPTO_PERP = new Set(['TONUSDT', 'MATICUSDT', 'ETHBTC'])
const CRYPTO_PERP: CatalogEntry[] = CRYPTO_SPOT
  .filter(e => !NO_CRYPTO_PERP.has(e.symbol))
  .map(e => ({ ...e, symbol: `${e.symbol}-SWAP`, name: `${e.name} 永续`, form: 'perp' as const, assetClass: 'crypto' as const }))

const TRADFI_EQUITY_PERP = parseCatalog(`
TSLAUSDT-SWAP|特斯拉 永续|TESLA,TSILA; NVDAUSDT-SWAP|英伟达 永续|NVIDIA,YINGWEIDA; AAPLUSDT-SWAP|苹果 永续|APPLE,PINGGUO;
MSFTUSDT-SWAP|微软 永续|MICROSOFT,WEIRUAN; GOOGLUSDT-SWAP|谷歌 永续|GOOGLE,GUGE; METAUSDT-SWAP|Meta 永续|FACEBOOK;
AMZNUSDT-SWAP|亚马逊 永续|AMAZON,YAMAXUN; COINUSDT-SWAP|Coinbase 永续|COINBASE; MSTRUSDT-SWAP|微策略 永续|MICROSTRATEGY,WEICELVE;
SPYUSDT-SWAP|标普500ETF 永续; QQQUSDT-SWAP|纳指100ETF 永续; US500USDT-SWAP|标普500 永续|SPX500; JP225USDT-SWAP|日经225 永续|NIKKEI
`, { form: 'perp', assetClass: 'equity' })

const TRADFI_COMMODITY_PERP = parseCatalog(`
XAUUSDT-SWAP|黄金 永续|GOLD,HUANGJIN; XAGUSDT-SWAP|白银 永续|SILVER,BAIYIN;
CLUSDT-SWAP|WTI原油 永续|CRUDE,WTI,YUANYOU; NGUSDT-SWAP|天然气 永续|NATGAS,TIANRANQI
`, { form: 'perp', assetClass: 'commodity' })

export const SYMBOL_CATALOG: Record<CatalogMarket, CatalogEntry[]> = {
  crypto: [...CRYPTO_SPOT, ...CRYPTO_PERP, ...TRADFI_EQUITY_PERP, ...TRADFI_COMMODITY_PERP],
  us: parseCatalog(`
AAPL|苹果|AAPL,APPLE,PG,PINGGUO; MSFT|微软|MSFT,MICROSOFT,WR,WEIRUAN; GOOGL|谷歌|GOOGL,GOOGLE,GG,GUGE; AMZN|亚马逊|AMZN,AMAZON,YMX,YAMAXUN;
META|Meta|META,FACEBOOK,FB; NVDA|英伟达|NVDA,NVIDIA,YWD,YINGWEIDA; TSLA|特斯拉|TSLA,TESLA,TSL,TESILA; AVGO|博通|AVGO,BROADCOM,BT,BOTONG;
TSM|台积电|TSM,TSMC,TJD,TAIJIDIAN; LLY|礼来|LLY,LILLY,LL,LILAI; JPM|摩根大通|JPM,MGDT,MOGENDATONG; V|Visa|V,VISA;
MA|万事达|MA,MASTERCARD,WSD,WANSHIDA; UNH|联合健康|UNH,LHJK,LIANHEJIANKANG; JNJ|强生|JNJ,QS,QIANGSHENG; WMT|沃尔玛|WMT,WALMART,WEM,WOERMA;
PG|宝洁|PG,BJ,BAOJIE; HD|家得宝|HD,HOMEDEPOT,JDB,JIADEBAO; ORCL|甲骨文|ORCL,ORACLE,JGW,JIAGUWEN; CRM|赛富时|CRM,SALESFORCE,SFS,SAIFUSHI;
NFLX|奈飞|NFLX,NETFLIX,NF,NAIFEI; AMD|超威半导体|AMD,CWBDT,CHAOWEI; INTC|英特尔|INTC,INTEL,YTE,YINGTEER; QCOM|高通|QCOM,QUALCOMM,GT,GAOTONG;
TXN|德州仪器|TXN,DZYQ,DEZHOUYIQI; ADBE|Adobe|ADBE,ADOBE; PYPL|PayPal|PYPL,PAYPAL; DIS|迪士尼|DIS,DISNEY,DSN,DISHINI;
KO|可口可乐|KO,COCACOLA,KKKL,KEKOUKELE; PEP|百事|PEP,PEPSI,BS,BAISHI; MCD|麦当劳|MCD,MCDONALDS,MDL,MAIDANGLAO; NKE|耐克|NKE,NIKE,NK,NAIKE;
BA|波音|BA,BOEING,BY,BOYIN; CAT|卡特彼勒|CAT,KTPL,KATEBILE; XOM|埃克森美孚|XOM,EXXON,AKSMF; CVX|雪佛龙|CVX,CHEVRON,XFL,XUEFOLONG;
BAC|美国银行|BAC,MGYH,MEIGUOYINHANG; C|花旗|C,CITI,HQ,HUAQI; GS|高盛|GS,GOLDMAN,GS,GAOSHENG; MS|摩根士丹利|MS,MORGAN,MGSDL;
BLK|贝莱德|BLK,BLACKROCK,BLD,BEILAIDE; UBER|优步|UBER,YB,YOUBU; ABNB|爱彼迎|ABNB,AIRBNB,ABY,AIBIYING; COIN|Coinbase|COIN,COINBASE;
MSTR|微策略|MSTR,MICROSTRATEGY,WCL,WEICELVE; PLTR|Palantir|PLTR,PALANTIR; SMCI|超微电脑|SMCI,CWDN,CHAOWEIDIANNAO; BABA|阿里巴巴|BABA,ALIBABA,ALBB;
GM|通用汽车|GM,TYQC,TONGYONGQICHE; F|福特|F,FORD,FT,FUTE
`),
  cn: parseCatalog(`
000001.SH|上证指数|SZZS,SHANGZHENG,SHANGZHENGZHISHU,SZZH; 399001.SZ|深证成指|SZCZ,SHENZHENGCHENGZHI; 399006.SZ|创业板指|CYBZ,CHUANGYEBANZHI,CYB;
000688.SH|科创50|KC50,KECHUANG50,KECHUANG,KC; 000300.SH|沪深300|HS300,HUSHEN300,HS; 000016.SH|上证50|SZ50,SHANGZHENG50,SZ;
000905.SH|中证500|ZZ500,ZHONGZHENG500,ZZ; 000852.SH|中证1000|ZZ1000,ZHONGZHENG1000; 588000.SH|科创50ETF|KC50ETF,588000;
510300.SH|沪深300ETF|HS300ETF,510300; 600519.SH|贵州茅台|GZMT,MT,GUIZHOUMAOTAI,MAOTAI; 000001.SZ|平安银行|PAYH,PA,PINGANYINHANG,PINGAN;
600036.SH|招商银行|ZSYH,ZS,ZHAOSHANGYINHANG,ZHAOSHANG; 000333.SZ|美的集团|MDJT,MD,MEIDEJITUAN,MEIDE; 000651.SZ|格力电器|GLDQ,GL,GELIDIANQI,GELI;
601318.SH|中国平安|ZGPA,PA,ZHONGGUOPINGAN,PINGAN; 600900.SH|长江电力|CJDL,CHANGJIANGDIANLI; 601398.SH|工商银行|GSYH,GS,GONGSHANGYINHANG,GONGHANG;
601988.SH|中国银行|ZGYH,ZG,ZHONGGUOYINHANG,ZHONGHANG; 601939.SH|建设银行|JSYH,JS,JIANSHANG,JIANHANG; 600030.SH|中信证券|ZXZQ,ZX,ZHONGXINZHENGQUAN,ZHONGXIN;
601899.SH|紫金矿业|ZJKY,ZJ,ZIJINKUANGYE,ZIJIN; 000002.SZ|万科A|WKA,WK,WANKEA,WANKE; 002594.SZ|比亚迪|BYD,BIYADI;
300750.SZ|宁德时代|NDSD,ND,NINGDESHIDAI,NINGDE; 002475.SZ|立讯精密|LXJM,LX,LIXUNJINMI,LIXUN; 603259.SH|药明康德|YMKD,YM,YAOMINGKANGDE,YAOMING;
600276.SH|恒瑞医药|HRYY,HR,HENGRUIYIYAO,HENGRUI; 000858.SZ|五粮液|WLY,WULIANGYE; 002415.SZ|海康威视|HKWS,HK,HAIKANGWEISHI,HAIKANG;
688981.SH|中芯国际|ZXGJ,ZX,ZHONGXINGUOJI,ZHONGXIN; 601012.SH|隆基绿能|LJLN,LJ,LONGJILVNENG,LONGJI; 600887.SH|伊利股份|YLGF,YL,YILIGUFEN,YILI;
601888.SH|中国中免|ZGZM,ZM,ZHONGGUOZHONGMIAN,ZHONGMIAN; 600028.SH|中国石化|ZGSH,SH,ZHONGGUOSHIHUA,ZHONGSHIHUA; 601857.SH|中国石油|ZGSY,SY,ZHONGGUOSHIYOU,ZHONGSHIYOU;
601668.SH|中国建筑|ZGJZ,JZ,ZHONGGUOJIANZHU,ZHONGJIAN; 601728.SH|中国电信|ZGDX,DX,ZHONGGUODIANXIN,ZHONGDIANXIN; 600941.SH|中国移动|ZGYD,YD,ZHONGGUOYIDONG,ZHONGYIDONG;
600050.SH|中国联通|ZGLT,LT,ZHONGGUOLIANTONG,ZHONGLIANTONG; 300059.SZ|东方财富|DFCF,DC,DONGFANGCAIFU,DONGCAI; 300124.SZ|汇川技术|HCJS,HC,HUICHUANJISHU,HUICHUAN;
002230.SZ|科大讯飞|KDXF,XF,KEDAXUNFEI,XUNFEI; 688111.SH|金山办公|JSBG,WPS,JINSHANBANGONG,JINSHAN; 688041.SH|海光信息|HGXX,HG,HAIGUANGXINXI,HAIGUANG;
002371.SZ|北方华创|BFHC,HC,BEIFANGHUACHUANG,HUACHUANG; 603501.SH|韦尔股份|WEGF,WE,WEIERGUFEN,WEIER; 600584.SH|长电科技|CDKJ,CD,CHANGDIANKEJI,CHANGDIAN;
601127.SH|赛力斯|SLS,SAILISI; 002714.SZ|牧原股份|MYGF,MY,MUYUANGUFEN,MUYUAN; 002745.SZ|木林森|MLS,MULINSEN;
002240.SZ|盛新锂能|SXLN,SX,SHENGXINLINENG,SHENGXIN; 002466.SZ|天齐锂业|TQLY,TQ,TIANQILIYE,TIANQI; 002460.SZ|赣锋锂业|GFLY,GF,GANFENGLIYE,GANFENG;
600438.SH|通威股份|TWGF,TW,TONGWEIGUFEN,TONGWEI; 300274.SZ|阳光电源|YGDY,YG,YANGGUANGDIANYUAN,YANGGUANG; 600000.SH|浦发银行|PFYH,PF,PUFAYINHANG,PUFA;
002142.SZ|宁波银行|NBYH,NB,NINGBOYINHANG,NINGBO; 601166.SH|兴业银行|XYYH,XY,XINGYEYINHANG,XINGYE; 601919.SH|中远海控|ZYHK,ZY,ZHONGYUANHAIKONG,HAIKONG;
000063.SZ|中兴通讯|ZXTX,ZX,ZHONGXINGTONGXUN,ZHONGXIN; 002241.SZ|歌尔股份|GEGF,GE,GEERGUFEN,GEER; 300433.SZ|蓝思科技|LSKJ,LS,LANSIKEJI,LANSI;
603986.SH|兆易创新|ZYCX,ZY,ZHAOYICHUANGXIN,ZHAOYI; 002156.SZ|通富微电|TFMD,TF,TONGFUWEIDIAN,TONGFU; 600460.SH|士兰微|SLW,SL,SHILANWEI;
300014.SZ|亿纬锂能|YWLN,YW,YIWEILINENG,YIWEI; 300015.SZ|爱尔眼科|AEYK,AE,AERYANKE,AIER
`),
  hk: parseCatalog(`
HSI.HK|恒生指数|HSI,HANGSENG,HENGSHENG; HSTECH.HK|恒生科技指数|HSTECH,HENGSHENGKEJI; HSCEI.HK|恒生中国企业指数|HSCEI,GUOQI,HENGSHENGGUOQI;
00700.HK|腾讯控股|TXKG,TX,TENGXUN,TENGXUNGUFEN; 09988.HK|阿里巴巴-W|ALBB,ALI,ALIBABA; 03690.HK|美团-W|MT,MEITUAN;
09618.HK|京东集团-SW|JDJT,JD,JINGDONG; 09999.HK|网易-S|WY,WANGYI,NTES; 09888.HK|百度集团-SW|BDJT,BD,BAIDU;
01024.HK|快手-W|KS,KUAISHOU; 09626.HK|哔哩哔哩-W|BLBL,BILI,BILIBILI; 01810.HK|小米集团-W|XMJT,XM,XIAOMI;
02015.HK|理想汽车-W|LXQC,LX,LIXIANG,LI; 09868.HK|小鹏汽车-W|XPQC,XP,XIAOPENG,XPEV; 09866.HK|蔚来-SW|WL,WEILAI,NIO;
09863.HK|零跑汽车|LPQC,LP,LINGPAO; 01211.HK|比亚迪股份|BYD,BIYADI; 02333.HK|长城汽车|CCQC,CC,CHANGCHENG;
00175.HK|吉利汽车|JLQC,JL,JILI; 00981.HK|中芯国际|ZXGJ,ZX,ZHONGXINGUOJI,SMIC; 00939.HK|建设银行|JSYH,JS,JIANSHANG;
01398.HK|工商银行|GSYH,GS,GONGSHANGYINHANG,GONGHANG; 01299.HK|友邦保险|YBBX,YB,YOUBANG; 02318.HK|中国平安|ZGPA,PA,PINGAN;
00388.HK|香港交易所|HKEX,XGJYS,GANGJIAOSUO; 00005.HK|汇丰控股|HSBC,HFKG,HUIFENG; 00941.HK|中国移动|ZGYD,YD,YIDONG;
00857.HK|中国石油股份|ZGSY,SY,SHIYOU; 00883.HK|中国海洋石油|ZGHY,CNOOC,HAIYOU; 03888.HK|金山软件|JSRJ,JS,JINSHAN;
02628.HK|中国人寿|ZGRS,RS,RENSHOU; 00322.HK|康师傅控股|KSF,KANGSHIFU; 02319.HK|蒙牛乳业|MNRY,MN,MENGNIU;
01876.HK|百威亚太|BWYT,BW,BAIWEI; 00316.HK|东方海外国际|DFHW,DONGFA; 00669.HK|创科实业|CKSY,CHUANGKE
`),
  futures: [],
  global: [],
}

const ALL_MARKETS: readonly CatalogMarket[] = ['crypto', 'us', 'cn', 'hk', 'futures', 'global']
const dynamicCatalogs = new Map<CatalogMarket, CatalogEntry[]>()

function buildEntry(e: CatalogSeed, fallback?: CatalogEntry): CatalogEntry {
  const pinyin = e.pinyin ?? fallback?.pinyin
  const form = e.form ?? fallback?.form
  const assetClass = e.assetClass ?? fallback?.assetClass
  return {
    symbol: e.symbol, name: e.name ?? e.symbol,
    ...(pinyin !== undefined ? { pinyin } : {}),
    ...(form !== undefined ? { form } : {}),
    ...(assetClass !== undefined ? { assetClass } : {}),
  }
}

export function setDynamicCatalog(market: CatalogMarket, entries: CatalogSeed[]): void {
  dynamicCatalogs.set(market, entries.map(e => buildEntry(e)))
}

export function updateDynamicCatalog(market: CatalogMarket, entries: CatalogSeed[]): void {
  const map = new Map<string, CatalogEntry>((dynamicCatalogs.get(market) ?? []).map(e => [e.symbol.toUpperCase(), e]))
  for (const e of entries) {
    if (!e.symbol || !e.name || e.name === e.symbol || /\(A股\)|\(港股\)/.test(e.name)) continue
    const sym = e.symbol.toUpperCase()
    map.set(sym, buildEntry(e, map.get(sym)))
  }
  dynamicCatalogs.set(market, Array.from(map.values()))
}

export function getMergedCatalog(market: CatalogMarket): CatalogEntry[] {
  const staticList = SYMBOL_CATALOG[market] ?? []
  const dynamicList = dynamicCatalogs.get(market) ?? []
  if (dynamicList.length === 0) return staticList
  const seen = new Set(staticList.map(e => e.symbol.toUpperCase()))
  return [...staticList, ...dynamicList.filter(e => !seen.has(e.symbol.toUpperCase()) && (seen.add(e.symbol.toUpperCase()), true))]
}

export const catalogFormOf = (entry: CatalogEntry): InstrumentForm => entry.form ?? instrumentFormOf(entry.symbol)

function scoreCatalogEntry(entry: CatalogEntry, q: string): number {
  const symbol = entry.symbol.toUpperCase()
  const name = entry.name ? entry.name.toUpperCase() : ''
  const pinyin = entry.pinyin ? entry.pinyin.toUpperCase().split(',') : []
  if (symbol === q || name === q || pinyin.includes(q)) return 0
  if (symbol.startsWith(q) || name.startsWith(q) || pinyin.some(p => p.startsWith(q))) return 1
  if (name && name.includes(q)) return 2
  if (symbol.includes(q) || pinyin.some(p => p.includes(q))) return 3
  return -1
}

function queryMarkets<T>(markets: readonly CatalogMarket[], query: string, limit: number, form: InstrumentForm | undefined, wrap: (e: CatalogEntry, m: CatalogMarket) => T): T[] {
  const q = query.trim().toUpperCase()
  if (q === '') return []
  const scored: Array<{ entry: T; score: number }> = []
  for (const market of markets) {
    for (const entry of getMergedCatalog(market)) {
      if (form !== undefined && catalogFormOf(entry) !== form) continue
      const score = scoreCatalogEntry(entry, q)
      if (score >= 0) scored.push({ entry: wrap(entry, market), score })
    }
  }
  return scored.sort((a, b) => a.score - b.score).slice(0, limit).map(s => s.entry)
}

export const searchSymbols = (market: CatalogMarket, query: string, limit = 8, form?: InstrumentForm): CatalogEntry[] =>
  queryMarkets([market], query, limit, form, e => e)

export const searchAllMarkets = (query: string, limit = 8, form?: InstrumentForm): Suggestion[] =>
  queryMarkets(ALL_MARKETS, query, limit, form, (e, market) => ({ ...e, market }))
