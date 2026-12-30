# Claude Hub

在手机或浏览器里和本机的 Claude Code session 对话，与终端实时双向同步。不使用 Remote Control。

```sh
npm install && npm link   # 安装 hub 命令
hub serve --lan           # 启动网页，手机扫二维码
hub                       # 在当前目录开一个可同步的 session（代替 claude）
```

`hub --help` 查看全部命令。

## 原理

- session 用 `claude --bg` 运行；终端和网页都 `claude attach` 到同一个进程。
- 聊天内容读取 `~/.claude/projects/**/*.jsonl`；发消息是通过隐藏的 attach 终端输入。
- 直接用 `claude` 或 IDE 打开的 session 在网页上只读；退出后可在网页唤醒，沿用原 session ID。

## 安全

- 登录链接里的 token 等于这台电脑的控制权。保存在 `~/.claude-hub/token`，删除后重启即更换，旧登录同时失效。
- 默认只监听 localhost。`--lan` 是明文 HTTP，只在可信 Wi-Fi 使用；外出请走 Tailscale 之类的加密网络，不要直接暴露到公网。

## 限制

- transcript 格式、`claude agents --json` 的字段和 attach 界面可能随 Claude Code 升级变化。
- 终端输入框与网页共用：终端里有没发出的草稿时，网页消息会接在草稿后面。
- 电脑睡眠时无法访问。
