# Agentic Browser

[English](README.md)

Agentic Browser 将 Chrome 或 Chromium 的浏览器配置连接到 [Agentic](https://github.com/slhaf/AgenticGPT)。配对后可用 Agentic 的 `browser.*` 工具操作该配置中的标签页和网页。一个 Agentic 实例可以连接多个浏览器，一个浏览器也可以配对多个 Agentic 实例。同一时间由一个实例持有浏览器执行租约。

## 构建与加载

需要 Chrome 或 Chromium 116+、Node.js 22.12+ 和 pnpm 8.15.9。

```sh
pnpm install --frozen-lockfile
pnpm build
```

在目标浏览器配置中打开 `chrome://extensions`，启用**开发者模式**，选择**加载已解压的扩展程序**，打开 `app/chrome-extension/.output/chrome-mv3`。也可以用 `pnpm zip` 构建扩展压缩包。

## 配对

1. 在 Agentic 中启用 `browser` 工具集并设置 `browser.pairingToken`。需要生成令牌时，可以运行 `openssl rand -hex 32`。
2. 点击 Chrome 工具栏中的 **Agentic Browser**，在弹窗内填写浏览器名称，添加 Agentic 地址和对应令牌。同机默认使用 `ws://127.0.0.1:39421`。跨主机连接时配置 TLS，并填写对应的 `wss://` 地址。
3. 保存后，确认扩展显示**已连接**。在 Agentic 中调用 `browser.list` 获取 `browserId`，再将其传给 `browser.acquire`。`browser.manual` 提供 REPL 支持的 API 和示例。

每个 Agentic 实例对应一条连接。工具栏弹窗显示各实例的连接状态和浏览器的租约状态。配对信息保存在浏览器配置中，浏览器重新打开后扩展会自动重连。关闭浏览器或持有租约的连接断开时，当前执行会话结束。

监听器配置、使用和验证步骤见 [Agentic 自托管浏览器手册](https://github.com/slhaf/AgenticGPT/blob/main/docs/browser-self-hosted.zh-CN.md)。

## 许可证

Agentic Browser 使用了 [MCP Chrome](https://github.com/hangwin/mcp-chrome) 的浏览器代码，采用 [MIT 许可证](LICENSE)。
