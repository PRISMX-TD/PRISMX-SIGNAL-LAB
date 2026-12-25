# PRISMX Bridge（Windows 桥接程序）

一个本地桌面程序。它扫描本机正在运行的 MT5 终端，用 API Token 连上 PRISMX 后端，上报账户，执行网页下发的下单指令。**无需安装 EA。**

它是交易执行的两条通道之一。另一条是服务端直连券商的网关。本程序适用于任意券商。

## 它能做什么

- 扫描本机所有 `terminal64.exe`，分开安装的多个 MT5 都能识别。显式排除 MT4 的 `terminal.exe`。
- 上报账户名称、券商、余额、净值、杠杆。
- 按账户路由指令：下单、平仓（含部分平仓）、改止损止盈、挂单、改挂单、撤单。
- 把信号的 SL/TP 按比例换算到券商真实市价，并夹紧最小止损距离。
- 上报按账户区分的报价（含合约规格）、持仓、挂单和平仓明细。
- 最小化到托盘。打包版可设开机自启。有 Token 时启动即自动连接。
- 发现新版本且验签通过时，一键自更新。

## 前提

- 仅支持 Windows（`MetaTrader5` 包限制）。
- MT5 终端已打开并登录，且开启「算法交易」。
- 想要多账号，就多开几个 MT5 终端，各登录一个账号。

## 运行（开发）

```powershell
pip install -r requirements.txt
python bridge_app.py
```

打开后粘贴网页「绑定」页里的 API Token，点「连接」。后端地址固定写在代码里，不读用户输入。

自检：`python bridge_app.py --selftest`，结果写到 `~/.prismx_selftest.txt`。

## 测试

```powershell
python -m pytest tests
```

`tests/conftest.py` 负责把本目录加进 `sys.path`。

| 测试文件 | 覆盖 |
|---|---|
| `tests/test_config_storage.py` | 本地配置与 Token 加密 |
| `tests/test_execution_three_states.py` | 执行结果三态 |
| `tests/test_inflight_and_missing_coid.py` | 在途占位与缺指令号 |
| `tests/test_redelivery_reconfirm.py` | 重发指令的复核 |
| `tests/test_quote_thread_and_lock_split.py` | 报价线程与分段拿锁 |
| `tests/test_load_and_resilience.py` | 减负与退避 |
| `tests/test_engine_handover_and_order_guards.py` | 引擎交接与下单防护 |
| `tests/test_update_verification.py` | 自更新验签 |

改自更新相关代码，前后都要跑最后一个。

## 代码结构

| 文件 | 内容 |
|---|---|
| `bridge_app.py` | 界面、协调、后端通信、自更新 |
| `mt5_worker.py` | MT5 终端操作 |
| `release_sign.py` | 发版签名 |
| `PRISMX-Bridge.spec` | PyInstaller 打包配置 |
| `requirements.txt` | 运行依赖（版本全部钉死） |
| `requirements-build.txt` | 打包和测试依赖 |
| `requirements-build.lock` | 锁文件：全部依赖加哈希，打包和 CI 都按它装 |
| `app.ico`、`app.png` | 图标 |

### 线程

- **指令循环**：长轮询取指令，到手立即执行。
- **状态循环**：1.5 秒一拍。先读各终端（账户、持仓、平仓扫描），再依次上报持仓、账号心跳、报价、回执重试、平仓明细。
- **报价线程**：只在单终端时工作，0.5 秒读一次 tick，只发变化的。
- **回报线程**：排队发送执行结果，失败写入本地重试队列。

MT5 调用共用一把进程级锁。同一进程内逐个附着各终端，串行轮询。打包成单文件时子进程起不来，所以不按终端分进程。

减负：

- 持仓为空且没变时不上报，约 15 秒保活一次。
- 账号心跳约 3 秒一次。
- 没人开着网页时，报价放慢到约 3 秒。
- 网络异常指数退避加抖动，指令循环上限 10 秒，状态循环上限 15 秒。

## 不要改坏的语义

- **只碰本平台开的仓**。下单打魔术号 `778899`，平仓、改单前先核对；持仓上报也按它过滤。
- **不重复下单**。`clientOrderId` 与结果缓存 24 小时并落盘。执行前先写占位。重发只回报缓存或复核。
- **发单前核对账号**。终端当前账号与指令不一致，直接 `REJECTED`。
- **三态结果**。确定没执行是 `REJECTED`；结果未知是 `FAILED`，用户要先核对持仓。只有 `mt5_worker._REJECT_RETCODES` 里的返回码算确定没执行；部分成交、超时、断连和不认识的码都是 `FAILED`。
- **没读到不等于没有**。持仓或挂单查询失败时，这一拍不上报那张表。多开时某个终端连账号都读不到，60 秒内沿用它上一份持仓，之后才当它退出登录。
- **品种名不靠前缀猜**。只认账号后缀、带分隔符的后缀，和 5 个字母以上名字后面的后缀。
- **手数有本机上限**。开仓和挂单超过 `MAX_ORDER_LOTS` 或券商上限就拒绝，不夹小了再下。
- **挂单成功是 `PLACED`**，不是 `FILLED`。混用会把没成交的挂单算进胜率。
- **缺哪一项就保留哪一项**。改单和改挂单只改传来的字段，显式传 0 才清除。
- **Token 只用 DPAPI 密文落盘**。加密失败绝不退回明文。
- **平仓查询时间用服务器时间**（由最新 tick 推算），不能用本地时钟。
- **滑点按品种精度折算**，写死点数在部分品种上会反复重报价。

## 本地文件

都在用户主目录。

| 文件 | 内容 |
|---|---|
| `~/.prismx_bridge.json` | 后端地址与 Token 密文 |
| `~/.prismx_bridge.log` | 运行日志，轮转保存 |
| `~/.prismx_bridge_executed.json` | 幂等缓存 |
| `~/.prismx_bridge_reports.json` | 未回报的执行结果 |
| `~/.prismx_bridge_trades.json` | 未上报的平仓明细 |
| `~/.prismx_selftest.txt` | `--selftest` 输出 |

## 打包

用 Python 3.12，最好新建一个 venv：

```powershell
pip install --require-hashes -r requirements-build.lock
pyinstaller --clean --noconfirm PRISMX-Bridge.spec
```

产出 `dist/PRISMX-Bridge-Setup.exe`，单文件。

- 只按锁文件装。它钉死 PyInstaller 和全部间接依赖，并校验哈希。改了 `requirements*.txt` 要重新生成，命令写在 `requirements-build.txt` 开头。
- 用仓库里的 spec：onefile、`upx=False`。开 UPX 会提高杀软误报率。
- 不要让 PyInstaller 重新生成 spec。`hiddenimports` 是手工维护的，漏掉时打包不报错，只会让一键更新验不了签。
- 文件名必须三处一致：Release 资产名、`bridge_app.py` 里的资产名、`frontend/src/api/bridgeDownload.ts` 的 `BRIDGE_FILENAME`。
- 未做代码签名的程序在开启「智能应用控制」的 Windows 上仍可能被拦。

## 发布新版本

1. 改 `bridge_app.py` 里的 `APP_VERSION`。
2. 重新打包。
3. `python release_sign.py`，得到 `dist/SHA256SUMS` 和 `dist/SHA256SUMS.sig`。
4. 建 GitHub Release，上传三个资产，名字不能改：`PRISMX-Bridge-Setup.exe`、`SHA256SUMS`、`SHA256SUMS.sig`。
5. 把三个文件从 `releases/latest/download/` 下载回来，与 `dist/` 比对哈希。
6. 在装着上一版的机器上等约 10 分钟，确认出现「一键更新」。

```powershell
gh release create v<APP_VERSION> dist\PRISMX-Bridge-Setup.exe dist\SHA256SUMS dist\SHA256SUMS.sig --target main --latest --notes-file notes.md
```

- **tag 必须恰好是 `v<APP_VERSION>`**，不要加后缀。签名后不能再改版本号。
- 发布说明文件不要带 BOM。PowerShell 5.1 的 `Out-File -Encoding utf8` 会加 BOM。
- 少传后两个资产，已装的桥接会当成校验不通过，停止更新并叫用户联系客服。
- 网页下载按钮走 `releases/latest`，下载页版本号由后端动态读取，都不用改代码。
- 网页上的桥接入口当前关闭：`bridgeDownload.ts` 的 `BRIDGE_OPEN=false`。重新开放改成 `true`。

## 更新签名

自更新会在用户机器上替换并运行程序，而那台机器正登录着真实交易账户。所以必须验签。

校验顺序：

1. 下载 `SHA256SUMS` 与 `SHA256SUMS.sig`，用代码里的公钥验签。
2. 检查清单里的版本号：必须存在、等于 tag、且新于当前版本。
3. 下载 exe，比对 SHA-256。

任何一步失败都不替换自身。下载地址必须是 https 且主机在允许名单内。

- 验签、版本号或哈希不对：停止更新，提示用户不要手动下载、先联系客服。发布页上挂的就是同一个文件，所以点提示条不打开任何网页。
- 网络等其他错误：点提示条打开固定的官方发布页。不使用 Release 信息里的下载直链。

| 东西 | 位置 | 作用 |
|---|---|---|
| 私钥 | 只在发布者手上，默认 `keys/bridge/`，不入库 | 给哈希清单签名 |
| 公钥 `UPDATE_PUBLIC_KEY_B64` | 写在 `bridge_app.py` | 用户机器上验签 |
| `release_sign.py` | 本目录 | 生成清单与签名，并用公钥反验 |

```powershell
python release_sign.py
python release_sign.py --key <私钥路径>
```

清单格式（LF、无 BOM）：

```
version=<x.y.z>
<64 位十六进制>  PRISMX-Bridge-Setup.exe
```

一律用脚本生成，不要手编。

可选 Authenticode：设了 `SIGNTOOL_CERT`（证书指纹）时，脚本先用 `signtool` 签名并校验，再算哈希。`SIGNTOOL`、`SIGNTOOL_TIMESTAMP_URL` 可覆盖默认值。

### 换钥

已装的版本只认旧公钥。直接换公钥并用新私钥签，全部存量用户都会验签失败，且没有提示。

安全做法分两步：

1. 发一版代码里换成新公钥、但仍用**旧私钥**签名的版本。
2. 等用户升上来，下一版再用新私钥签。

私钥丢失就再也签不出已装版本认的清单，只能让用户手动下载。私钥要有离线备份，不和源码放在一起。

## 常见问题

| 现象 | 原因 |
|---|---|
| 点一键更新就提示校验未通过 | 先看日志。常见是 Release 少传了签名资产，或 `cryptography` 没打进包（检查 spec 的 `hiddenimports`） |
| `SHA256SUMS` 验签失败 | 清单被改过（BOM、CRLF、尾空格），用脚本重出 |
| `manifest has no signed version line` | 清单里没有版本行，用 `release_sign.py` 重签 |
| 版本与 tag 不一致 | tag 不对，或签名后改了版本号 |
| `refusing downgrade` | 版本号忘了升，或本机已是同版或更新版 |
