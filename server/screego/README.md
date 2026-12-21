# partylan 网页端 Screego 补丁集

partylan 当前以网页端为主要开发和交付形态。此目录将 partylan 对
Screego 上游的网页、房间和媒体兼容改动维护为可复现的补丁集；Screego
只是上游实现和内部服务名称，不是对外产品名称。

网页入口为 `https://partylanapp.com`。桌面端 Wails 工程仍保留在仓库根目录，
但不属于本目录的日常网页开发流程。

## 目录职责

- `upstream.lock`：锁定可应用补丁的 Screego 上游版本和基线文件哈希。
- `patches/`：按文件名顺序应用的 partylan 补丁。当前链路覆盖原生网页 UI、
  中文主题、房间外数据面板、设备会话与房间生命周期、悬停控制、播放器控制及
  原始应用图标、`0014` 的独立网页房间语音，以及 `0015` 的语音工具栏、成员音量与双音频并行。
- `apply-patches.ps1`：先验证基线，再顺序应用全部补丁；它只能用于干净的上游
  工作树，不能在已经应用过补丁的目录重复执行。
- `verify-build.ps1`：执行 Screego 网页行为测试、网页构建及相关 Go 回归测试。
- `deploy/`：受版本控制的网页运行时静态脚本、Nginx 位置块模板、控制服务副本和
  Compose 模板。它们是部署输入，不代表可以直接覆盖生产主 Nginx 配置。

`inject.js` 保留 WebRTC、SFU、统计、动态画质和兼容逻辑；网页主界面由原生
React UI 负责，补丁不再通过脚本注入第二套工具栏或面板。

## 获取并验证上游源码

请使用新的临时目录，避免对现有本地工作树重复应用补丁。以下命令从仓库根目录
执行：

```powershell
$source = 'tmp/screego-upstream-clean'
git clone https://github.com/screego/server.git $source
git -C $source checkout f946cee83b61d9f47c2f1c2238fb31f4042b628a

.\server\screego\apply-patches.ps1 -SourceRoot $source

Push-Location "$source\ui"
corepack yarn install --frozen-lockfile
Pop-Location

.\server\screego\verify-build.ps1 -SourceRoot $source
```

上游 UI 使用 Yarn v1 锁文件，因此依赖安装必须使用上述 Corepack Yarn 流程。
验证脚本随后会通过 `npm run build` 调用已经安装好的项目构建脚本。

## 构建网页服务镜像

验证通过后，先在上游源码根目录构建嵌入网页资源的 Screego 可执行文件，再生成
新的不可变镜像标签。标签必须是本次发布的新值，不能覆盖正在运行或可回滚的旧
镜像。

```powershell
Push-Location $source
$env:GOOS = 'linux'
$env:GOARCH = 'amd64'
$env:CGO_ENABLED = '0'
$version = '2026.12.21'
go build -trimpath -ldflags "-X main.version=$version" -o screego .
$tag = "gamecast-sfu:partylan-web-$(Get-Date -Format yyyyMMdd-HHmmss)"
docker build -t $tag .
Pop-Location
```

镜像仓库名前缀 `gamecast-sfu` 是既有部署兼容名称；对外产品和网页文案统一使用
partylan。发布时将已验证的 `$tag` 写入生产 Compose 文件中的 `screego.image`，
并按 [deploy.md](deploy.md) 的备份、灰度和回滚流程执行。

## 仓库级网页验证

补丁构建验证之外，部署输入还应运行控制服务和浏览器运行时测试：

```powershell
Push-Location server
python -m unittest discover -s . -p 'test_*.py'
Pop-Location

$tests = Get-ChildItem .\server -Filter 'test_*.mjs' | Sort-Object Name
foreach ($test in $tests) {
  & node --test $test.FullName
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
```

这些测试覆盖控制服务、网页共享音频、SFU 兼容、WebRTC 自适应、Nginx 静态资源和
原始应用图标的部署约束。真实浏览器联调还应至少覆盖登录、建房/加入、共享、观看、
刷新重连和移动端控制。

## 相关配置

当前 Compose 模板位于 `deploy/docker-compose.yml`，运行时变量名位于
`deploy/runtime.env.example`。敏感值只放在生产服务器的运行时环境文件中，不能
提交到仓库、写入镜像、日志或命令历史。

网页端会话与房间生命周期的兼容配置包括：

- `SCREEGO_SESSION_TIMEOUT_SECONDS=2592000`：设备登录会话保持 30 天。
- `SCREEGO_CLOSE_ROOM_WHEN_OWNER_LEAVES=false`：用户离开不因旧“房主”语义关闭
  仍有成员的房间。

不要仅为了统一产品名称而改名既有 `SCREEGO_*` 或 `GAMECAST_*` 环境变量、接口
和镜像前缀；它们属于已部署服务之间的兼容契约。

0016 新增自动共享音频、移动端菜单、输入/输出设备选择与默认开启的 RNNoise 降噪。详见 web-voice.md。

0017 新增手机默认原生降噪、可切换降噪模式与麦克风/成员 0–300% 实际增幅。默认100%，独立共享音频保持，详见 web-voice.md。

0018 修复无共享时成员增强无声，增加实际远端PCM回归，电脑使用原生 + RNNoise 两级降噪。

## 2026-11-25 共享起步与更新公告（0021）

`0021-share-startup-and-update-notice.patch` 在既有补丁 0001–0020 后应用。
首次为观看者协商共享视频时，根据实际采集分辨率和帧率写入起始码率提示：
1080p60 为 4000 kbps，1080p30 为 3000 kbps，720p60 为 2000 kbps。
不设置最低码率；现有最高码率、拥塞控制及弱网保护继续生效。
提示同时覆盖共享者的初次 offer 与 answer；浏览器拒绝带提示的 SDP 时回退原描述。

公告内容统一维护在应用补丁后的 `ui/src/releaseNotes.ts`，最新版本放在首项，
每次更新内容时同步更改版本号。登录大厅后自动展示未读版本，关闭后按浏览器
记录已读版本；大厅和房间工具栏均可手动查看。房间内不自动弹出，避免干扰共享。
以后发布新公告，应将源文件修改保存为后续补丁，并重新构建、验收和发布。

`tests/share-startup.browser.mjs` 保存真实 Chromium 的起步 A/B 对照；
`tests/update-notice.browser.mjs` 覆盖公告已读、升级、手动重开、存储受限与四档宽度。
公网完整栈验证还包括语音与共享并行、协商参数和共享期间打开公告。
公开更新记录见 [CHANGELOG.md](../../CHANGELOG.md)，部署和回滚流程见 [deploy.md](deploy.md)。

## 2026-11-28 波动后共享恢复（0022 / adaptive v12）

`0022-share-recovery-release-notes.patch` 追加到 0001–0021，公告版本为 `2026.11.28`。
运行时需同时交付 `deploy/inject.js` 与 `deploy/webrtc-adaptive.js`，后者必须与
`server/webrtc_adaptive_policy.js` 字节一致。不要仅更新网页公告镜像。

恢复判断使用实际流量与下一档成本，低动作画面和低档编码流量少不再永久阻止试升档。
正式模式稳定观察 6 秒后逐级试升，探测至少覆盖两次有效样本，并有最长 12 秒的档位切换等待；
真实丢包、重传、队列或 CPU 压力仍触发回退。测试模式较长观察窗口保持独立。
观看端按实际到达帧率判断缓冲恢复，持续有视频输入但解码/显示不前进时先重置播放器，
持续失败才调用现有连接恢复，每次事件最多两次操作；后台、主动暂停和静止源不触发。
编码参数写入串行，执行时读取最新档位，失败或不一致可有限重试。

`server/test_webrtc_recovery_v12.mjs` 和 `server/test_webrtc_parameter_queue.mjs`
覆盖现场恢复回归、弱网保护、CPU、缓冲、播放器及异步参数顺序。
完整浏览器测试设置 `VOICE_RECOVERY_TEST=1`，以 `RECOVERY_TEST_RESULT` 保存真实收发统计。
故障通过注入自适应降档状态构造，采集和收发使用真实 Chromium；不等同于真实系统 CPU 限流。
公开更新和验证范围见 [CHANGELOG.md](../../CHANGELOG.md)，部署与回滚见 [deploy.md](deploy.md)。
具体环境的备份路径与部署快照应保存在该环境的发布记录中。

## 2026-11-28 项目主页链接（0023）

`0023-project-homepage-link.patch` 在 0001–0022 后应用，将大厅“项目主页”按钮
指向 `https://github.com/Ashen-huang/PartyLAN`。修改嵌入式 UI 后需重新构建网页服务镜像，
并在发布后核验页面加载的新资源与实际链接。

## 2026-12-09 注册与账号资料（0024）

`0024-account-registration-and-profiles.patch` 追加到 0001–0023。登录页可切换到注册，
复用限流的 `/api/register`；大厅账号管理通过受登录态保护的 `/api/profile` 保存中文显示名
和房间名。`/api/rooms` 只增加公开展示字段 `roomName`，加入房间仍使用原始 `room` ID。

控制服务配置 `GAMECAST_PROFILE_DIR`，默认 `/var/lib/partylan/profiles`；该目录必须持久化、
权限限于服务账号，并纳入部署备份。发布时同步 `register.py`、`profile_store.py`、Nginx
代理配置与网页镜像。先在测试环境验证注册、跨会话资料读取、房间列表、成员显示，再按
`deploy.md` 备份资料目录并切换正式服务。语音与媒体服务本次不变。

## 2026-12-21 账号与公开名称（0025）

登录账号用于身份校验，用户名用于大厅和成员列表。网页注册确认密码；账号管理可修改
用户名及密码，个人房间名可在大厅和房间内修改。清空自定义房间名后跟随用户名。
老账号已保存的用户名和房间名自动保留，未设置用户名时暂显示“成员”。

发布需同步网页镜像、控制服务模块和 `inject.js`，并更新 Nginx 中静态脚本的版本参数。
确保 `/api/profile/password` 代理到控制服务。构建时通过 `-X main.version=...` 写入版本。
