# Agentic Browser

[简体中文](README_zh.md)

Agentic Browser connects a Chrome or Chromium profile to [Agentic](https://github.com/slhaf/AgenticGPT). Use Agentic's `browser.*` tools to work with the profile's tabs and pages. An Agentic instance can connect to multiple browsers, and a browser can pair with multiple Agentic instances. One instance holds the browser's execution lease at a time.

## Build and load

Requires Chrome or Chromium 116+, Node.js 22.12+, and pnpm 8.15.9.

```sh
pnpm install --frozen-lockfile
pnpm build
```

In `chrome://extensions`, turn on **Developer mode**, select **Load unpacked**, and open `app/chrome-extension/.output/chrome-mv3` in the profile you want Agentic to use. `pnpm zip` builds an extension archive.

## Pair with Agentic

1. Enable the `browser` toolset in Agentic and set `browser.pairingToken`. If you need a token, generate one with `openssl rand -hex 32`.
2. Open **Agentic Browser** in the Chrome toolbar, give the browser a name, and add the Agentic address and matching token. The default address on the same machine is `ws://127.0.0.1:39421`. For a connection across machines, set up TLS and enter its `wss://` address.
3. Save and check that the extension shows the connection as **Online**. Run `browser.list` in Agentic to get the `browserId`, then pass that ID to `browser.acquire`. Read `browser.manual` for the supported REPL API and examples.

Add a separate connection for each Agentic instance. The popup shows the connection state of each instance and whether the browser has an active lease. Pairing settings persist in the profile, and the extension reconnects when the browser is reopened. Closing the browser or losing the lease owner's connection ends the active session.

See [Agentic's browser setup guide](https://github.com/slhaf/AgenticGPT/blob/main/docs/browser-self-hosted.md) for listener configuration, operation, and verification.

## License

Agentic Browser reuses browser code from [MCP Chrome](https://github.com/hangwin/mcp-chrome) under the [MIT license](LICENSE).
