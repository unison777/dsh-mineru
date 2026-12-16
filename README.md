# @unison777/dsh-mineru

MinerU 文档解析插件（DeepSeek Harness bundle，适配 DSH `0.3.x`）。把 `mineru-mcp` 通过 DSH 的
`mcp-manager` 接进来，并补上配置层做不到的东西：

- **按 0.3 的方式接入 MCP**：Host 半在自身生命周期内调用 `ctx.mcpManager.register('mineru', …)`，
  不再往 profile 里插入 `mcp-mineru` 配置行；工具仍是 `mcp__mineru__*` 共 8 个。
- **开箱即用**：`mineru-mcp` 是本包依赖，安装时由 pnpm 一起装好；Host 半会自动探测
  Node 运行时和 `mineru-mcp` 的入口并完成注册。用户通常只需要填 API Key。
- **设置页**（`插件 → MinerU 文档解析 → 包含的组件 mineru`，也会出现在「设置」里）：运行环境状态（附「一键配置」）、
  一个不回显明文的 API Key 输入框、插件 / mineru-mcp / MCP 连接三项状态，以及 MinerU 官网、
  API Key、使用文档链接。
- **检查与更新**：设置页会向 GitHub 查询 `unison777/dsh-mineru` 的最新 semver tag；有新版本时点「更新」
  会通过 DSH 的 `pluginManager.installBundle()` 安装对应的 GitHub tag 并热重载。另有「前往 GitHub」按钮直达仓库。
- **密钥进凭据库**：API Key 写入 DSH 的 credentials 服务（`MINERU_API_KEY`），以
  `${credential:MINERU_API_KEY}` 交给 mcp-client；不落 profile 的 YAML，页面只拿到掩码。
- **mineru skill**：随插件注册进 skill 目录（`ctx.skills.register`），已按 `mineru-mcp` 当前的
  8 个工具名更新，不用往 `~/.dsh/skills` 拷一份。
- **不与已有配置打架**：如果 profile 已经声明了名为 `mineru` 的服务（例如 0.3 迁移后留下的
  `mcp-server-mineru` 行或 `mcp-manager.servers.mineru`），插件会复用它、不再重复注册，
  只继续提供设置页和 skill。

> **隐私提示**：MinerU 是云端解析，文件会上传到 mineru.net。涉密材料请勿使用。

## 首次使用

1. 安装 bundle（见下）；
2. 打开 `插件 → MinerU 文档解析`，在「包含的组件」里点 `mineru` 行（或打开「设置」里的同名页面）：
   - 「运行环境」应为 **已就绪**；如果不是，点 **一键配置** 重试探测与注册；
3. 在 `mineru.net` 申请 API Key，粘贴到 **API Key** 输入框并保存；
4. 回到对话，让模型解析 PDF / 扫描件 / Office 文档。

正常情况下，安装完成后用户只需要第 3 步；运行环境由插件自动处理。

## 安装

在 DSH 插件页的安装输入框里填地址，一键装好：

```
github:unison777/dsh-mineru
```

想锁定版本就在后面加 tag，例如 `github:unison777/dsh-mineru#v0.3.5`；不加则跟踪 `main`。
本地开发也可以直接把仓库目录作为本地 bundle 安装。

装完确认：

1. 插件列表里有 `mineru` 行且处于启用状态；
2. 模型工具列表里出现 `mcp__mineru__mineru_parse` 等 8 个 `mcp__mineru__*` 工具；
3. 设置页的「运行环境」为已就绪、「MCP 连接」为已连接。

如果运行环境显示未就绪、原因为 `no-entry`，说明插件没能定位 `mineru-mcp`：在设置页点
**一键配置** 即可，或手动设 `MINERU_MCP_ENTRY`。

## 更新

打开 MinerU 设置页的「插件更新」行：

1. 点 **检查更新**：插件用 `git ls-remote --tags` 读取 GitHub 的 tags，按 semver 选出最新版本并与当前版本比较。
2. 有新版本时 **更新** 按钮会亮起：点击后 Host 半先 `removeBundle` 卸载旧版，再调用
   `ctx.pluginManager.installBundle()` 以 `github:unison777/dsh-mineru#v<最新版本>` 安装并触发热重载；
   安装失败会尝试装回旧版本。期间页面轮询状态，完成后显示新版本。
3. **前往 GitHub** 会在新窗口打开仓库主页。

更新只接受 `vX.Y.Z` 形式的 release tag，并会校验安装出的包名与版本；失败时页面显示插件管理器或 pnpm 的诊断。

## 结构

| 文件 | 作用 |
|---|---|
| `package.json` | bundle manifest：`dsh.bundle.patch`、`dsh.client`、`engines.dsh`、依赖与展示元数据 |
| `cordis.patch.yml` | 只插入 `mineru`（本包 host 半）一行；MCP 服务由 host 半注册，不再有静态 `mcp-mineru` 行 |
| `index.js` | host 半：注册内嵌 skill；绑定 `mcpManager` 注册/复用 `mineru` 服务；`/api/mineru/state` 提供状态、密钥保存、运行环境重试 |
| `environment.js` | 运行环境探测：Node 候选 + `mineru-mcp` 入口解析 |
| `client.js` | browser 半：注册 `settings.section` 设置页 |
| `skill/SKILL.md` | 内嵌 `mineru` skill 正文（frontmatter 的 description 进 skill 目录） |
| `locale/{zh,en}.json` | 插件管理器/设置里的标题与描述 |
| `icon.svg` | 插件卡片图标 |

## 设置页与写入

页面通过同源 `POST /api/mineru/state` 与 Host 通信（经 `/api` 的浏览器登录态校验），
支持三种动作：

- `status`：版本、连接状态、运行环境、密钥是否已配置与掩码；
- `save`：`ctx.credentials.set('MINERU_API_KEY', …)` 保存密钥；传空串则 `unset`，回落到环境变量兜底；
- `configure`：重新探测 Node / `mineru-mcp`，并在名字空闲时通过 `ctx.mcpManager` 注册服务。

完整密钥只进入 DSH 的凭据库，Host 只向页面返回 `sk-…abcd` 这类掩码。保存后 mcp-client
按凭据轮换机制重连，**不需要重启**。

如果 profile 里已经有名为 `mineru` 的 MCP 服务（`mcp-server-mineru` 行或
`mcp-manager.servers.mineru`），插件只复用、不接管它的连接配置；此时设置页的密钥读写仍然作用于
同一个 `MINERU_API_KEY`，足以让已有服务换用新 Key。

## 运行环境与依赖

- `mineru-mcp` 声明在 `dependencies`，安装时由 pnpm 自动装好（含依赖约 19 MB，
  无原生编译）。本地 `link:` 安装不会自动装它的依赖，此时请用下面的环境变量或
  profile 覆盖指向已有的 `mineru-mcp`。
- Host 半按以下顺序探测 Node，并用 `--version` 实测：
  1. `MINERU_NODE`；
  2. Host 自身是 node 时的 `process.execPath`；
  3. `$DSH_HOME/dsh-runtimes/*/dependencies/node/bin/node(.exe)`（排除 `.previous`）；
  4. PATH 里的 `node`。
- `mineru-mcp` 入口按以下顺序探测：
  1. `MINERU_MCP_ENTRY`；
  2. 本包依赖 `mineru-mcp`：先按 `import.meta.url` 解析，再按
     `realpathSync.native` 得到的真实路径解析（pnpm 的 junction 只有后者能看到
     `.pnpm/<id>/node_modules`）；
  3. 包旁边常见的依赖布局；
  4. 既有独立安装 `$DSH_HOME/tools/mineru/node_modules/mineru-mcp/dist/index.js`（老版本迁移兜底）。
- 只要探测成功，插件会在 `mcp-manager` 可用时自动注册 `mineru` 服务；用户自定义的
  `MINERU_NODE` / `MINERU_MCP_ENTRY` 优先。若名字已被其他配置占用，插件不会抢名字。
- 自动注册的条目参数：`transport: stdio`、`command`/`args` 来自探测结果、
  `env.MINERU_API_KEY = '${credential:MINERU_API_KEY}'`、`toolCallTimeoutMs: 180000`。

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `MINERU_NODE` | 自动探测 | 覆盖 Node 可执行文件 |
| `MINERU_MCP_ENTRY` | 自动探测 | 覆盖 `mineru-mcp/dist/index.js` 路径 |
| `MINERU_API_KEY` | 空 | MinerU API Key（设置页保存的值会写入凭据库并优先于此） |

升级 `mineru-mcp` 后路径不变；换目录时设对应环境变量或让插件重新探测即可。

## 从旧版（≤0.3.2）升级

- 目标运行时改为 DSH `0.3.x`（`0.3.0-rc.2` 上验证）；`engines.dsh` 为 `^0.3.0-rc.2`，
  `engines.node` 为 `>=24`。依赖 `ctx.mcpManager`，不再支持没有该服务的 DSH 0.2.x。
- 旧版会向 profile 写入 `mcp-mineru` 配置行/覆盖并把 API Key 明文放在 `env` 里。新版不再创建
  这一行；升级后请删除 `~/.dsh/profiles/<profile>/cordis.patch.yml` 里遗留的 `id: mcp-mineru`
  配置块，并在新版设置页重新保存一次 API Key 到凭据库。
- 如果升级前已经迁到原生 `mcp-server-mineru` 行，直接安装新版即可：插件会复用它，不会产生
  重复的 `serverName: mineru`。

## 兼容性

- 目标运行时：DSH `0.3.0-rc.2` 起（`0.3.x`），`engines.dsh: ^0.3.0-rc.2`。
- 不声明 `peerDependencies`：只依赖公开的 Host 服务（`skills` / `mcpManager` / `connection` /
  `credentials` / `tools`），不绑定具体 DSH 小版本。

## 许可

MIT
