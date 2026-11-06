# 网页房间语音 v2（2026-11-06）

## 实现范围

沿用现有 Python 控制服务与 Go/Pion 语音 SFU，网页使用独立 WebRTC 连接进入现有房间。
本版交付房间内语音；社区、常驻频道和频道权限不在本版范围内。

- 进房自动加入语音并默认闭麦，不请求麦克风权限；主动开麦后申请权限，拒绝授权仍能收听。
- 麦克风开关与原设置、退出按钮同风格同排；原设置对话框统一显示语音连接、总收听音量、停止/恢复收听及播放恢复。
- 成员列表显示语音状态、说话提示及个人语音音量（0–100%）；音量仅影响本人收听。
- 总音量与个人音量相乘，个人设置按成员 ID 绑定，在连接重试、接收轨道重用后继续生效；离房后重置。
- 浏览器播放被拦截时提供手动播放按钮；离房、关闭页面时释放连接与音轨。
- 服务中断后按 1/2/4/8/10 秒退避重连，重新连接保持闭麦。
- 单声道音频、浏览器回声消除/降噪/自动增益，发送码率目标 32 kbit/s。
- 语音使用原生独立 PeerConnection，不进入屏幕共享的连接清理集合。
- 共享声音与麦克风语音使用独立连接和播放器。闭麦不会停止共享音轨，停止共享不影响语音，停止语音收听也不会静音共享声音。
- 共享音频策略支持现有界面的窗口/系统选项对象，保留所选来源的音轨；关闭音频或来源不匹配时仍移除音轨。
- 用户接受佩戴耳机；本版不再因为语音在线而禁用共享声音。浏览器是否提供窗口或系统音频仍取决于系统、浏览器及选择器授权。

## 鉴权与兼容

`/api/voice/token` 继续验证现有 Cookie 会话与 Presence 的账号、房间和成员归属，
令牌类型取自服务端已验证的 Presence。网页令牌有效期 60 秒，原生客户端保持 15 秒。
服务端每 5 秒发送 `auth-required`，网页通过现有 Presence 心跳申请新令牌。

新增 `/voice-web-ws` → SFU `/ws/web`。浏览器必须来自精确匹配的 Origin；
连接建立后第一帧提交 `auth`。服务端限制最多 32 个同时待鉴权连接、5 秒等待和
4096 字节首帧。鉴权前不创建 WebRTC 连接、不占用房间名额，令牌不放入 URL。

原 `/ws` 继续使用 Bearer 头，仅允许 `client`；网页入口仅允许 `web`。
刷新令牌必须仍属于相同房间、成员和客户端类型。旧客户端不接收新增网页成员消息。
原生客户端成员可显示在线，但闭麦/停止收听状态未知。网页自报闭麦状态只用于界面；
**本版没有服务端管理员禁言，也不能把客户端自报状态当成强制禁言。**

## 200Mbps 带宽预算

200Mbps 是用户确认的套餐上限，语音、屏幕共享及其他流量共用。一个 20 人房间中，
若全部同时发送 32 kbit/s 音频，SFU 的编码负载出口约为：

`20 × 19 × 32 kbit/s = 12.16Mbps`

这不包含 IP/UDP/RTP/SRTP、RTCP 等开销。小音频包的包头占比高，初期可为一个
满员语音房预留约 **25Mbps**，再以实际网络计数校准。当前 SFU 转发所有音轨，
没有只转发活跃说话人的机制。

建议试运行按总持续出口 140Mbps 做规划，保留约 60Mbps 余量；其中暂按语音
25Mbps、视频 100Mbps、其他 15Mbps 分配。这些是规划值，**不是已实现的全站限速**。
每房 20 人也不是全站容量保证。若视频经服务器转发/中继，一路 4Mbps 屏幕共享
转发给 19 人，仅视频编码负载就是约 76Mbps。多个房间需累加计算。

现有 `GAMECAST_SAFE_VIDEO_EGRESS_KBPS` 属于视频控制建议参数，不能替代语音与
全站的总出口准入控制。本次未自动修改生产视频策略或套餐配置。

2 核、约 1.8GiB 主机先用 4–8 人试用，观察 CPU、内存、出口、丢包和音频间断，
再决定是否开放 20 人或多个房间。不能用本地测试推断生产总容量。

## 源码与构建

PartyLAN 基线：`5d981357eda43b1d2fdd7350604dc7d7fd1b3175`。
Screego 上游：`f946cee83b61d9f47c2f1c2238fb31f4042b628a`。
网页由 `patches/0001–0015` 维护。0014 引入独立语音；0015 将悬浮面板替换为
`RoomVoice.tsx`、工具栏麦克风、设置对话框和成员音量，并移除共享音频互斥。

在干净 PartyLAN 基线上应用交付的整体补丁，再按照本目录 README 获取干净上游、
顺序应用全部 15 个补丁、使用 Yarn v1 锁文件安装 UI 依赖并构建。
先构建 UI，再编译嵌入 UI 的 Screego。语音服务在 PartyLAN 根目录编译。

```bash
# 在已应用全部补丁、已安装 UI 依赖的 Screego 源码内
cd ui && npm run build && cd ..
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w' -o screego .

# 在 PartyLAN 仓库根目录
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath \
  -ldflags='-s -w -X main.version=web-voice-v1-20261106' \
  -o voice-sfu ./server/voice-sfu/cmd/voice-sfu
```

交付二进制使用 Go 1.26.3、Linux amd64、CGO=0。
网页镜像更新为 `gamecast-sfu:partylan-web-voice-v2-20261106`，语音服务继续使用
`partylan-voice-sfu:web-voice-v1-20261106`。后续变更使用新标签，不能覆盖本版标签。

## 配置与部署

- 控制服务和语音 SFU 使用同一 `GAMECAST_VOICE_SECRET`，生产与测试使用不同密钥。
- SFU 的 `VOICE_SFU_WEB_ORIGINS` 为空格分隔的完整来源，例如
  `https://partylanapp.com`。必须包含测试入口实际使用的端口，禁止通配来源。
- 正式站点 SFU：TCP `127.0.0.1:5054`、UDP `0.0.0.0:5054`。
  本版隔离测试 SFU：TCP `127.0.0.1:5154`、UDP `0.0.0.0:5154`。
- `VOICE_SFU_PUBLIC_IP=8.134.126.54`，浏览器通过 HTTPS/WSS 接入；媒体直接走 UDP。
- Nginx 需要保留浏览器 Origin 并代理 WebSocket Upgrade。正式配置位于
  `/etc/nginx/conf.d/screego.conf`，只能定点修改，不能用仓库模板整份覆盖。
- `server/register.py` 与 `server/screego/deploy/register.py` 保持同步；发布同时
  更新 `gamecast_control.py`。只更换网页资源无法启用完整鉴权链路。
- 对外与维护目录的 inject/audio 脚本也应同步，并更新资源版本避免旧缓存。

可选 TURN：在独立 coturn 中配置 REST shared secret，在控制服务设置
`GAMECAST_VOICE_TURN_URLS`（逗号分隔 turn/turns URL）和
`GAMECAST_VOICE_TURN_SECRET`，按需返回一小时的浏览器临时凭据。
URL 非法或缺少配套密钥返回 503。不能把长期共享密钥发送到网页；也不能复用
Screego 内置 TURN 的鉴权规则。本版提供了接口，但**没有部署和验收独立 coturn**。
当前未配置时浏览器使用直连 UDP，严格企业网络等场景可能无法接入。

交付包的 `deploy-voice-v2-test-stack.py` 仅用于服务器已有 v1 的 `/opt/partylan-test`。
它校验发布文件、备份测试环境/代理/两份静态脚本，创建新网页镜像，仅重建隔离网页、
重载隔离 Nginx；测试语音与控制服务保留。正式服务前后快照必须一致，失败自动回滚。
环境文件备份仅留在服务器受保护目录，不打包交付。不可覆盖已存在的不可变镜像标签。

```bash
python3 /opt/partylan-test/releases/web-voice-v2-20261106/deploy-voice-v2-test-stack.py
# 回滚至 v1，使用 deployment-result.json 中的真实备份路径
python3 /opt/partylan-test/releases/web-voice-v2-20261106/deploy-voice-v2-test-stack.py \
  rollback /opt/partylan-test/backups/web-voice-v2-<实际时间戳>
```

测试站点原有 TLS 证书独立于正式域名证书，测试时需确认证书信任。正式发布仍应
按 deploy.md 备份正式文件、更新不可变镜像和定点修改代理、验证后切换。

## 已完成验证与边界

本轮 v2 验证：本地 19 项共享音频/连接隔离测试、16 项 UI 行为测试、TypeScript 和 Vite 构建通过。
组件真实 Chromium 验证个人音量跨成员重进、接收轨道重用和 SFU 重启保持；完整网页与公网双浏览器
验证默认自动加入但不采集麦克风、语音/共享音频/视频 RTP 同时增长、成员音量 35% 仅影响语音、
工具栏对齐、共享静音/语音收听静音/闭麦/停止共享各自独立、续签和离房清理。
公网两端均经 UDP 5154 收到音频，采样各 27 包、丢包 0、RTT 各 8ms，并继续验证收包增长。
这些是同一测试主机上两路浏览器的短时合成媒体指标，不代表多运营商真人音质或长期质量保证。
2026-11-06 完成 v2 隔离部署，正式快照未变；测试语音和控制服务未重启，临时测试账号精确清除，
其他账号记录原样保留，最终语音连接/房间为 0。实际回滚备份为
`/opt/partylan-test/backups/web-voice-v2-20261106-210802`。


- Go：语音 SFU、原生语音库、Screego auth/config/ws/turn 回归通过。
- UI：TypeScript 编译、Vite 生产构建及现有 16 项 UI 行为测试通过。
- 新增浏览器测试：默认无麦克风权限请求、双向真实 WebRTC RTP、第三人晚加入、
  闭麦后恢复、停止收听、拒绝授权仍收听、成员说话映射、离开释放资源、服务重启后
  闭麦重连、服务端驱动续签通过。
- 完整网页：真实 Cookie 登录、Python 控制服务、Presence、语音令牌、双浏览器 RTP、
  续签及退出房间清理通过；并非只测试孤立的语音组件。
- v1 公网隔离站点基线：两路 Chromium 测试音频均经 UDP 5154 收包，采样时各 22 包且
  丢包为 0，随后均验证继续增长至少 21 包；采样 RTT 为 7/8ms。续签正常，离房后
  服务端房间/连接归零，临时账号已删除。两浏览器在同一测试主机，使用合成麦克风，
  这些数据不代表多运营商互通、真人音质或长期丢包保证。
- 浏览器异步统计在 Node 端显式轮询 `page.evaluate` 并检查布尔结果，避免此版
  Playwright 的 `waitForFunction(async ...)` 对 Promise 提前判真的假阳性。
- 本地 20 人合成负载：10 秒、3 次成员进出；发送 9795 包、接收 182849 包，
  最终房间/连接均为 0。这个 Windows 本地测试不是公网容量或主观音质验收。
- Python 全量 51 项中 50 项通过，1 项图标路径断言失败；未修改基线同样失败。
- JS 全量 194 项中 189 项通过，5 项失败；未修改基线同样有 5 项失败，涉及旧资源
  版本等现有约束。这些既有失败未在本次语音功能中顺带改写。
- 当前 Windows 没有 C 编译器，`-race` 未执行。未声称测试全绿。
- v2 已修复共享音频策略与界面调用参数不一致，并用完整 Chromium 页面验证语音/共享音频/视频 RTP 同时增长、个人音量、独立静音与关闭共享。
  显示采集使用合成画面与音轨，随后经过真实采集包装、共享信令、发送接收与播放器；真人系统选择器和操作系统混音仍需人工验收。
- Safari、移动端后台、睡眠恢复、蓝牙切换和多运营商弱网尚需人工验证。

服务器隔离测试入口为 `https://8.134.126.54:5151`。本次仅更新此测试栈，正式
`https://partylanapp.com` 尚未切换。发布后再次比较正式容器 ID/启动时间、控制服务
和 Nginx 主进程以及正式配置哈希，均与部署前相同。完整证据在交付包的
`public-test-result.json`、`server-acceptance.json`，部署结果含真实回滚备份路径。

浏览器联调脚本位于 `tests/`，依赖外部安装的 `playwright-core` 与 Chrome，不能用
纯 Node 单元测试命令代替。组件脚本需要 `SCREEGO_UI_ROOT`、
`VOICE_SFU_TEST_BINARY`；完整本地脚本还需 `SCREEGO_TEST_BINARY`、`PYTHON_PATH`，
以及 Python bcrypt 依赖。通用变量为 `PLAYWRIGHT_PACKAGE`（可解析该依赖的
package.json 路径）、`CHROME_PATH`。公网脚本只允许隔离 HTTPS 5151 端口，需设置
`VOICE_TEST_ORIGIN`、`VOICE_TEST_USERS`、`VOICE_TEST_RESULT`、`VOICE_TEST_SCREENSHOT`。
它会真实注册两个临时账号；操作者必须依据 `VOICE_TEST_USERS` 记录，使用服务器
credential_store 的文件锁与原子替换机制只删除这两个账号，禁止覆盖整个用户文件。

## 后续顺序

1. 服务器测试站点跨网络实测：家宽、移动热点各至少一端；先两人，再 4–8 人，
   同时做屏幕共享开关、浏览器刷新和后台恢复。
2. 配置并验证独立 TURN UDP/TCP/TLS 回退；记录实际选中的候选类型和流量，
   不把“配置已写入”视为回退成功。
3. 加入全站语音人数/出口准入、质量指标，依据 200Mbps 的实际共享占用确定容量。
4. PTT、麦克风/扬声器选择、服务端管理员禁言和设备切换，再评估 RNNoise。
   浏览器现有降噪不等于 OOPZ 同等级的弱网或 AI 降噪效果。
5. 小规模稳定后发布正式站点，再设计社区和常驻频道；若维护媒体层持续成为瓶颈，
   用同一套验收指标比较 LiveKit 迁移成本。
