# partylan

**面向小团体的浏览器屏幕共享与语音房间。** 打开网页即可创建房间，和朋友边看屏幕边聊天。项目面向游戏开黑、远程演示和学习交流，提供公开体验站，也支持自行部署。

[在线体验](https://partylanapp.com/) · [部署指南](server/screego/deploy.md) · [开发与构建](server/screego/README.md) · [更新记录](CHANGELOG.md)

## 开始使用

1. 打开在线体验站，注册并登录。
2. 点击 **创建我的房间**，将房间链接发给朋友，或在大厅加入活动房间。
3. 入房后会自动连接语音，麦克风默认关闭。可在工具栏开麦、开始共享，或打开设置选择音频设备。

## 功能

- **屏幕共享**：共享整个屏幕、窗口或浏览器标签页，可设置分辨率、帧率和码率上限。系统及标签页音频的可用性取决于浏览器与操作系统。
- **独立的房间语音**：屏幕共享音频与麦克风语音分开传输，可边共享边聊天。支持降噪、麦克风增益和逐成员音量调节。
- **画质自适应**：共享端根据网络和系统负载调整画质，链路稳定后逐级恢复。观看端会调整缓冲并尝试恢复卡住的播放。
- **中文房间与资料**：支持中文用户名与房间名，资料保存在服务器，可在不同设备登录后继续使用。

## 站点管理与共享诊断

部署者启用管理后台后，使用保留的管理员账号登录，便可从大厅进入 **管理员后台**。后台支持搜索注册账号和重置普通用户密码，也可按房间和时间查询共享记录，查看共享者、房间成员，以及各观看端的帧率、实际视频下行码率、丢包率和抖动趋势。图表附带最低值、最高值和平均值，方便对照不同观看端定位问题。

诊断只保存运行指标与房间活动，默认保留 30 天，不保存共享内容、麦克风音频或密码。启用前的共享不会生成历史记录；浏览器未上报的指标显示为缺测。自托管启用方式见[部署指南](server/screego/deploy.md#管理员与共享诊断)。

## 架构与部署

| 组件 | 职责 |
| --- | --- |
| **React + Screego** | 登录大厅、房间界面、WebRTC 屏幕共享；网页资源编译进 Go 服务 |
| **独立语音 SFU** | 使用 Pion WebRTC 接收和转发房间语音，与屏幕共享分开部署 |
| **Python 控制服务** | 账号注册与资料、在线状态、共享控制和质量监测 |
| **Nginx** | HTTPS、WebSocket 代理与静态资源 |

网页端是主要入口。仓库中的 Windows/Wails 客户端保留作兼容接入。自行部署前请阅读部署指南，了解构建依赖、运行时配置和浏览器采集限制。

## 开源项目致谢

| 项目 | 在 partylan 中的用途 |
| --- | --- |
| [Screego](https://github.com/screego/server) | 网页共享服务和 React 界面的上游基础。改动以[补丁](server/screego/patches/)维护，[上游版本](server/screego/upstream.lock)固定，可复现构建。 |
| [Pion WebRTC](https://github.com/pion/webrtc) | 房间语音 SFU 的 WebRTC 实现。 |
| [RNNoise](https://github.com/xiph/rnnoise)、[web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor) 与 [rnnoise-wasm](https://github.com/shiguredo/rnnoise-wasm) | 网页麦克风降噪及浏览器 WebAssembly 集成。 |
| [React](https://github.com/facebook/react) 与 [Material UI](https://github.com/mui/material-ui) | 网页界面与组件。 |
| [Wails](https://github.com/wailsapp/wails)、[Tailscale](https://github.com/tailscale/tailscale) 与 [Opus](https://opus-codec.org/) | Windows 兼容客户端的桌面框架、组网与音频能力。 |

Screego 上游使用 [GNU GPL v3](https://github.com/screego/server/blob/f946cee83b61d9f47c2f1c2238fb31f4042b628a/LICENSE)。其他组件保留各自的许可证与版权声明，可在相应上游仓库及 [third_party](third_party/) 查看。复用或分发代码时，请遵守适用的许可证；公开源码不代表所有目录共享同一份授权。

## 项目定位与使用约定

partylan 是公开源码的非营利个人项目，正式站提供免费的在线体验。禁止将体验站用于违法经营、欺诈、侵权传播或转售体验服务。上述约定适用于本站的使用，第三方源码的复用与分发遵循其适用许可证。

欢迎通过 [Issues](https://github.com/Ashen-huang/PartyLAN/issues) 反馈问题或提出建议。反馈共享或语音问题时，可附上浏览器、操作系统和复现步骤，避免提交密码、令牌及个人资料。
