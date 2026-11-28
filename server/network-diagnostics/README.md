# PartyLAN 网络诊断

用途：在共享掉速时区分服务器公网链路、主机资源、观看端链路和浏览器自适应。服务端采样器仅使用 Python 标准库，客户端主动测速还需 Paramiko。

## 已部署的持续采样

- 服务：`partylan-netdiag.service`，开机自动启动。
- 命令：`/usr/local/bin/partylan-netdiag`。
- 配置：`/etc/partylan-netdiag/config.json`。
- 日志：`/var/log/partylan-netdiag/metrics-YYYY-MM-DD.jsonl`，仅root可读，保留7天，总量约限制128MiB。
- 每5秒记录默认网卡收发Mbps、网卡错误/丢弃、TCP重传、UDP缓冲区错误、softnet丢弃、CPU/steal/iowait、内存、负载、正式网页连接数和语音健康；每60秒对两个国内DNS各发3个ICMP包。
- 不开新公网端口，不自动占满链路测速，不记录账号、令牌或音频内容。

SSH登录服务器后：

```sh
partylan-netdiag status
partylan-netdiag report --minutes 15
partylan-netdiag webrtc --minutes 15
partylan-netdiag mark 'sharing dropped to 1-5 Mbps'
systemctl status partylan-netdiag.service --no-pager
```

`report` 是主机网络汇总；`webrtc` 读取现有共享性能日志，按白名单输出路径、可用发送码率、丢包、RTT和自适应原因。它只查看最近3个日期文件，每个最多8MiB尾部；`boundedTailReads` 表示读到了裁切窗口，不能当作全量历史统计。`mark` 用于记录故障时刻，不要填密码或私人信息。

## 手动双向传输测试

客户端运行 `link_test.py`，需要 Python 和 Paramiko。使用已有SSH22端口；脚本安全交互输入密码，也可读取临时环境变量 `PARTYLAN_SSH_PASSWORD`，不保存密码。可用 `python -m pip install paramiko` 安装依赖；独立依赖目录可通过 `--dependency-dir` 指定。

```sh
python link_test.py --host YOUR_SERVER_IP --rounds 3 --seconds 8 --max-mib 32 --output link-test.json
```

`server_tx` 为服务器到当前客户端；`server_rx` 为当前客户端到服务器。默认检查正式房间空闲后才运行，避免抢占共享带宽。需要主动在繁忙状态排查时才显式使用 `--allow-busy`，并考虑测速本身会影响共享。每方向每轮受时长和流量双上限约束，先达到任一上限就结束；默认每方向每轮最多32MiB。SSH压缩已关闭。服务端以实际读写字节计算 Mbps，并将测试事件写入同一监测日志。报告会区分与主动测试重叠的采样。

当前较长检查可用：

```sh
python link_test.py --host YOUR_SERVER_IP --rounds 1 --seconds 12 --max-mib 256 --output longer-test.json
```

该测试仍包含客户端、运营商路由、SSH加密和双方CPU开销；本地上传速度不等于服务器公网入站上限。较短测试可能受云带宽突发影响，超过标称200Mbps的瞬时结果不能证明可持续超出200Mbps。

## 如何判断

1. 先记下北京时间；查看浏览器“连接数据”中的P2P/TURN路径、可用发送码率、丢包、RTT及自适应档位。
2. P2P媒体绕过服务器；TURN媒体经服务器。不要在P2P场景仅根据服务器网卡流量判断共享链路。
3. 网卡Mbps是已经使用的流量，不是剩余或可用带宽。静态桌面画面简单时，发送码率降到1–5Mbps可能是编码需求变少；单凭这个值不能判断限速。
4. 掉速时对齐主机采样：出站接近200Mbps、CPU或steal升高、UDP缓冲区错误和softnet丢弃，分别提示不同排查方向。
5. TCP重传是整台主机的TCP指标，不是WebRTC UDP丢包率；主动压测可能引发重传。ICMP也可能被目标或链路降优先级。
6. 空闲状态的短时测试正常，不能排除晚高峰、特定运营商、观看端或云实例峰值/流量策略的问题。需要对照真实掉速时刻采样，必要时向云厂商核对公网带宽计费/峰值策略。

## 停止与恢复

```sh
systemctl disable --now partylan-netdiag.service
systemctl enable --now partylan-netdiag.service
```

停止不会修改PartyLAN服务或删除已有日志。
