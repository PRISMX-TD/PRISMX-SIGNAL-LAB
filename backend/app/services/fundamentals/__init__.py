"""经济数据面（2026-12-10，rev 新增，管理员先看）：给 XAUUSD / XAGUSD / EURUSD / GBPUSD / USDJPY 打一个
「偏多 / 中性 / 偏空」，和技术评级并排展示。只做展示和分析，不接进信号或下单（Narwhal 条款）。

- sources.py  免费公开数据：FRED（美联储 / 财政部利率、通胀预期、金融压力指数）、CFTC 持仓、GDELT 新闻热度
- scoring.py  纯函数：经济数据超预期、央行利率方向、各因子打分与合成
- service.py  取数缓存、计算、存最新结果与每日快照、后台循环

Economic-data panel (admin-first): a bullish / neutral / bearish read per symbol next to the technical
rating. Display and analysis only, never fed into signals or orders.
"""
