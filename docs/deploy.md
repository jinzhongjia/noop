# 部署

Noop 由三个相互独立的部分组成，没有一键部署脚本，也没有 `curl | sh` 安装命令：

| 组成 | 代码 | 怎么部署 |
|---|---|---|
| **Cloudflare Worker（API + 网页面板）** | `cloud/`，网页版由 `app/` 编译 | 第 1 部分：`mise run deploy:worker` |
| **本地守护进程（primary + worker，单一二进制）** | `src/`，由 `mise run build:daemon` 编译 | 第 2 部分：复制二进制并运行 |
| **原生 GUI 客户端（可选）** | `app/` | 第 3 部分：`mise run build:macos` |

这三部分各自部署、互不代管：**没有任何机器（包括守护进程）会部署 Worker**；守护进程也不会自动更新。客户端和网页面板使用同一个 Worker API：客户端只需要 Worker 地址，不直接依赖主机。

外部依赖：Cloudflare 账号（免费版就够）；构建用的机器需要 [mise](https://mise.jdx.dev)，构建工具和任务都在仓库根目录的 `mise.toml` 里；运行守护进程的机器需要 `git` 和至少一个已登录的 agent CLI（claude、codex、opencode、devin、agy），不需要 Bun。

## 1. Cloudflare Worker（API + Web 面板）

Worker 负责 API、Durable Object（SQLite）存储、邮件登录和 Web Push，同时把 `app/` 编译出的网页版作为静态资源提供。

### 准备

构建工具全部由 mise 安装，版本锁定在 `mise.toml` 里：Bun、NSH v0.12.0、带 `wasm32-unknown-unknown` 目标的 Rust，以及和 NSH v0.12.0 匹配的 `wasm-bindgen-cli` 0.2.130。这个 App 用了 NSH 的额外模块，网页版的运行时要从源码编译，所以需要 Rust 和 wasm-bindgen。在仓库根目录运行：

```bash
mise trust          # 第一次使用这个仓库时信任 mise.toml
mise install        # 安装上面这些工具
mise run install    # 安装 JavaScript 依赖（只用 lockfile 里锁定的版本）
```

另外还需要 LLVM：网页运行时里的 C 代码要用 `llvm-ar` 和支持 wasm 的 clang 编译。macOS 上运行 `brew install llvm`，`build:web` 任务会自动把 Homebrew 的 llvm 加进 PATH。Linux 上安装发行版的 `clang`、`llvm`。

### 域名

`cloud/wrangler.toml` 里写的是这个 fork 自己的部署：Worker 只通过自定义域名 `noop.nvimer.org` 访问（`routes` 里的 `custom_domain = true`），并且用 `workers_dev = false` 关掉了 `*.workers.dev` 地址。部署时 Cloudflare 会自动创建 DNS 记录和证书，前提是这个域名在你的 Cloudflare 账号里。换成别的域名就改 `routes` 里的 `pattern`；不用自定义域名的话，删掉 `routes`，并把 `workers_dev` 改回 `true`。

### 编译网页并部署

在仓库根目录运行：

```bash
bunx wrangler login --cwd cloud   # 登录你自己的 Cloudflare 账号，只需要一次
mise run deploy:worker            # 先编译网页版（build:web，输出到 app/dist/web/noop），再在 cloud/ 里 wrangler deploy
```

只想编译网页版、不部署的话，运行 `mise run build:web`。部署成功后，wrangler 会打印 Worker 的地址，浏览器打开它就是网页面板。

### 设置密钥

所有密钥都在 `cloud/` 目录下用 `wrangler secret put` 写入，每个密钥单独执行一次。设置或修改后重新运行 `bunx wrangler deploy` 让部署生效。

**必需：**

```bash
cd cloud
openssl rand -hex 32                         # 生成 HUB_TOKEN，复制输出
bunx wrangler secret put HUB_TOKEN           # 机器（fleet）凭证；主机 init 和 API 验证都用它
bunx wrangler secret put HUB_OWNER_EMAIL     # 允许登录的邮箱，多个用逗号分隔，例如 you@example.com
```

- `HUB_TOKEN`：机器凭证，`noop init --primary ... --token <HUB_TOKEN>` 和各机器的 `--token` 都用它。不要在客户端里填，也不要提交到仓库。
- `HUB_OWNER_EMAIL`：主人登录邮箱白名单（逗号分隔）。只有这些邮箱能请求登录验证码；两步验证（2FA）绑定前任何人都无法登录。

**可选：**

- 邮件发送（二选一）：
  - **SMTP**：设置 `HUB_SMTP`，值是单行 JSON：`{"host":"smtp.example.com","port":465,"secure":true,"user":"...","pass":"...","from":"noop@example.com"}`（`secure` 为 465 端口隐式 TLS 时为 `true`；587 用 STARTTLS 时为 `false`）。
    ```bash
    bunx wrangler secret put HUB_SMTP
    ```
  - **Cloudflare Email Routing**：在 Cloudflare 上为一个域名开启 Email Routing，并验证 `HUB_OWNER_EMAIL` 里的收件地址；然后设置该域名下的发件地址 `HUB_MAIL_FROM`（`wrangler.toml` 里已经有 `send_email` 绑定）：
    ```bash
    bunx wrangler secret put HUB_MAIL_FROM     # 例如 noop@example.com
    ```

  - **Cloudflare Email Sending**：如果账号给某个域名或子域开了 Email Sending（`bunx wrangler email sending list` 可以查看），把 `HUB_MAIL_FROM` 设成这个子域下的地址，例如 `noop@mail.nvimer.org`。这样可以发给任意收件人，主人邮箱不需要是 Email Routing 的已验证地址。这个 fork 用的就是这种方式：验证码发到 `mail@nvimer.org`，再由 Email Routing 转发到真实邮箱。

  两种都不配置也能用：验证码不会发邮件，改为在主机终端运行 `noop login` 查看（先在 App 或网页里输入邮箱并点发送验证码，再在主机运行 `noop login`）。

- `HUB_ALLOW_IPS`：来源 IP 白名单（IP 或 CIDR，逗号或空格分隔）。设置后其他人访问 Worker（包括静态资源）都会得到 403，页面会显示当前网络的出口 IP。它**只能在 Worker 部署侧修改**：网页面板和客户端的白名单是只读的，修改方法只有 `bunx wrangler secret put HUB_ALLOW_IPS`，然后重新部署。手机流量常用会变化的 IPv6，可以写 `/64` 网段。
  ```bash
  bunx wrangler secret put HUB_ALLOW_IPS       # 例如 203.0.113.7, 2001:db8::/32
  bunx wrangler deploy
  ```
- `HUB_DPOP`：机器令牌的 DPoP 模式，`off` / `warn`（默认）/ `require`，用 `[vars]` 或 `--var HUB_DPOP:require` 设置。`noop init` 加入时会把设备公钥交给 Worker，令牌绑定该密钥（`machine_tokens.jkt`），之后每个请求（含 WebSocket 握手）都要带 `DPoP:` 头（ES256 JWT：`htm`、`htu`=origin+path、`iat` ±60 秒、`jti` 一次性、`ath`=令牌的 sha256）。绑定的令牌在 `warn` / `require` 下必须带有效证明，`off` 下不检查；没有绑定的旧令牌在 `off` / `warn` 下放行（`warn` 会记日志并计数），`require` 下拒绝。`HUB_TOKEN` 和主人会话不受影响。`GET /api/host/2fa` 返回 `dpop: {mode, bound, unbound, warnings}`，可看还剩多少没绑定的令牌。**这是只改 Worker 的版本**：当前发布的 `noop init` 客户端加入时不带设备公钥，之后的请求也不带 DPoP 证明，所以重新运行它不会得到绑定的令牌，在 `require` 下会被拒绝。请保持 `warn`，等每台机器都换成能生成设备密钥并发送证明的客户端版本、`GET /api/host/2fa` 的 `unbound` 降到 0 之后，再改 `require`。
- `SECRETS_KEK`：**可选**的密钥加密密钥。设置后，共享密钥和 MCP OAuth 状态用它加密（新格式 `k2.<iv>.<ct>`），不再依赖 `HUB_TOKEN`，这样 `HUB_TOKEN` 才能安全轮换；没设置时仍是旧格式（用 `HUB_TOKEN` 派生密钥）。旧值读取时会顺手重新加密。
  ```bash
  openssl rand -hex 32 | bunx wrangler secret put SECRETS_KEK
  ```
  **轮换 `HUB_TOKEN` 的步骤**：1) 只有还没有 `SECRETS_KEK` 时才生成并设置它（`openssl rand -hex 32 | wrangler secret put SECRETS_KEK`），已经有就保持原值，**不要重新生成**（换掉 KEK 会让现有 `k2.` 值全部解不开；如果误换了，先恢复备份的旧值），然后 `wrangler deploy`；2) 用根密钥（或已绑定 2FA 时用绑定了 DPoP 的机器令牌加 `X-Noop-Totp: <6 位验证码>` 头）调用 `POST /api/host/rekey`，返回 `{secrets, mcp_oauth, remaining}`；3) 确认 `remaining` 为 0（不为 0 表示有值用当前密钥解不开，包括 KEK 被换掉的 `k2.` 值，需要恢复旧 KEK 或重新录入）；4) 只有这时才 `wrangler secret put HUB_TOKEN` 并重新部署。`SECRETS_KEK` 本身丢失会让所有 `k2.` 值无法解密，请单独备份。
- 根操作（首次绑定 2FA 之外的 `2fa/setup`、`2fa/confirm`、`revoke-sessions`、`export`、`import`、`rekey`）除了 `HUB_TOKEN`，也接受已绑定 DPoP 的机器令牌加 `X-Noop-Totp` 头（新的两步验证码，每个码只能用一次，失败计入每日上限）。2FA 尚未绑定时仍只有 `HUB_TOKEN` 能绑定。
  - 换绑 2FA 需要两个验证码：`2fa/setup` 和 `2fa/confirm` 各算一次提权，每个码只能用一次，所以要等下一个 30 秒再输入第二个码。
  - 提权**不能**导出或导入凭据类的表：`kv`（含 2FA 种子）、`sessions`、`machine_tokens`、`secrets`、`mcp_oauth*`、`oauth_*`、`auth_*`、`push_subs`、`guests`、`guest_codes`、`mcp_sessions`、`mcp_events`；这些只有 `HUB_TOKEN` 能碰（`export` 的表清单里也不会出现）。所以只靠提权做迁移会缺这些表，迁移请用 `HUB_TOKEN`。
  - `export` / `import` 提权成功后，同一令牌可以不再输入验证码继续翻页，宽限是滑动的：每次请求把到期时间推到 90 秒之后，静默 90 秒才失效（所以带 `reset` 的长导入不会被时钟切断一半）。
  - 提权的错误验证码按令牌单独计数（每小时 10 次，超过返回 429），和登录的每日失败计数分开，被攻破的主机不能借此把主人锁在登录之外。
- `HUB_MOVED_TO`（Worker 迁移到新地址）：绑定了 DPoP 的令牌签的是旧地址（htu），迁移后在新地址上会因 `dpop_htu` 失败，需要在迁移后重新运行 `noop init` 换发新令牌。
- `HUB_LANG`：界面语言，设为 `en` 用英文，否则默认简体中文。
- `HUB_TELEMETRY`：设为 `off` 关闭每日使用统计上报。
- 远程控制 STUN/TURN（可选，仅用于信令下发短期凭据，Worker 严禁中转音视频或键鼠）：
  - Cloudflare Calls TURN：`HUB_CF_TURN_TOKEN_ID`、`HUB_CF_TURN_API_TOKEN`
  - 自建 coturn（HMAC-SHA1 短期凭据）：`HUB_TURN_URLS`、`HUB_TURN_SECRET`
  - 静态回退与自定义 STUN：`HUB_TURN_USERNAME`、`HUB_TURN_CREDENTIAL`、`HUB_STUN_URLS`、`HUB_TURN_TTL`（默认 3600 秒）
  - 守护进程侧也可用 `NOOP_SCREEN_BIN`、`NOOP_STUN_URLS`、`NOOP_TURN_URLS`、`NOOP_TURN_SECRET` 覆盖。
- `HUB_VAPID_PUBLIC` / `HUB_VAPID_PRIVATE`：Web Push 密钥对，**可选**。不设置时 Worker 会自动生成一对密钥并持久化在 Durable Object 里，之后一直复用；如果显式设置了这两个密钥，则以配置的为准。一般不用手动设置。
- 其他来自 `cloud/wrangler.toml` 和 `cloud/src/index.ts` 的 `Env` 的可选项：`HUB_MOVED_TO`（把 Worker 迁移到新地址时，旧地址转发所有请求到新 Worker）、`HUB_DAILY_WRITE_BUDGET`（部署级别的 SQLite 行数写入限制/节流）、`NOOP_VERSION` / `NOOP_REV`（Worker 部署时的 `git describe` 和提交，由 `mise run deploy:worker` 用 `--var` 自动注入，网页面板的设置页「云端 Worker」一行显示它们）、`NOOP_BUILD`（使用统计里报告的构建日期，未设置时显示 `unknown`，可在 `wrangler.toml` 的 `[vars]` 里配置）。

### 更新 Worker

Worker 不会自动更新。改了 `cloud/` 或 `app/` 的代码，或者增删、修改了密钥，在部署机重新执行：

```bash
cd /path/to/noop
mise run deploy:worker
```

Durable Object 里的数据（聊天、文件、任务、登录会话等）保存在 Cloudflare 账号里，重新部署不会清空。

## 2. 本地守护进程（primary + worker，单一二进制）

守护进程是一个自包含的单一可执行文件：运行时、模板和内部子命令都打进同一个二进制，目标机器不需要源码目录，也不需要安装 Bun。

### 用 Homebrew 安装（macOS、Linux）

```bash
brew install jinzhongjia/tap/noop
```

装好后 `noop` 就在 PATH 里，后台运行用 `brew services`（见下面「后台运行」）。

### 下载发布版

[GitHub Releases](https://github.com/jinzhongjia/noop/releases) 里每个版本都有五个平台的压缩包：`noop-<版本>-<系统>-<架构>.tar.gz`，Windows 是 `.zip`，里面只有一个 `noop`（或 `noop.exe`）。下载后先用同一个版本的 `SHA256SUMS` 核对，再解压：

```bash
V=v1.3.0                                           # 换成要装的版本
gh release download $V -R jinzhongjia/noop -p "noop-$V-darwin-arm64.tar.gz" -p SHA256SUMS
shasum -a 256 -c SHA256SUMS --ignore-missing
tar -xzf noop-$V-darwin-arm64.tar.gz               # 得到 ./noop，按下面「安装二进制」装好
```

也可以自己从源码构建，见下一节。

### 构建

在仓库根目录：

```bash
mise run install
mise run build:daemon
```

任务用 `bun build --compile` 构建全部目标，输出在 `dist/daemon/`：

- `noop-darwin-arm64`、`noop-darwin-x64`
- `noop-linux-x64`、`noop-linux-arm64`
- `noop-windows-x64.exe`

版本号默认取 `git describe --tags --always`，也可以作为参数传入：`mise run build:daemon v1.2.3`。`noop --version` 会打印版本、提交和构建时间。

### 安装二进制

把对应平台的二进制复制到目标机器，例如：

```bash
mkdir -p ~/.local/bin
cp dist/daemon/noop-darwin-arm64 ~/.local/bin/noop   # 换成你的系统和架构
chmod +x ~/.local/bin/noop                            # ~/.local/bin 需要在 PATH 里
```

macOS 上如果二进制是从网络下载的，可能带隔离属性，需要去掉：

```bash
xattr -d com.apple.quarantine ~/.local/bin/noop
```

Windows 上把 `noop-windows-x64.exe` 复制为 `noop.exe`，并把所在目录加入 PATH。

确认版本：

```bash
noop --version
```

**运行环境依赖：**

- `git`：用于数据同步、任务仓库克隆等。
- 你想使用的 agent CLI（`claude`、`codex`、`opencode`、`devin`、`agy` 中的任意一个或多个），并已在运行守护进程的账号里登录。
- 不需要 Bun（只有从源码运行或自行构建时才需要）。

### 主机（primary）

主机是一台常开的 macOS 或 Linux 机器，整个系统只能有一台。它负责定时任务、调度、聊天处理和对接 Worker。

```bash
noop init --primary https://noop.nvimer.org --token <HUB_TOKEN>
noop 2fa setup
noop 2fa confirm <6 位数字>
brew services start noop      # 用 Homebrew 安装时；否则见下面「后台运行」
```

- `noop init --primary <Worker 地址> --token <HUB_TOKEN>`：写入本机连接 Worker 的 `[cloud]` 设置和机器令牌，初始化共享数据 `~/.noop/data`（`config.toml` 会同步到所有机器，`config.local.toml` 只留在本机），并推送初始数据。Worker 必须先完成第 1 部分并设置好 `HUB_TOKEN`。
- `noop 2fa setup`：用验证器 App（1Password、Google Authenticator 等）扫描二维码或手动输入密钥，然后输入验证器上的 6 位数字确认。非交互环境（不是 TTY）下按提示运行 `noop 2fa confirm <6 位数字>`。登录必须有两步验证，绑定之前任何人都无法登录。
- `brew services start noop`：由 Homebrew 把守护进程（`noop run`）注册成后台服务，登录后自动启动、退出后自动拉起。Noop 自己不注册服务，见下面「后台运行」。

其他常用命令：

```bash
noop run                # 在前台运行守护进程；Ctrl+C 或 SIGTERM 停止（正在运行的任务先跑完）
noop status             # 查看本机心跳、同步、Cloudflare 用量、机器和账号状态
noop doctor             # 检查依赖（agent CLI、gh、无头 GUI 工具等）
```

### 后台运行

Noop 不注册后台服务，也不管开机自启和保活：这些交给安装它的包。它只提供前台常驻的 `noop run`，收到 SIGTERM 时会等正在运行的任务跑完再退出。

- **Homebrew**（macOS、Linux）：`brew services start noop` 启动并设为登录自启，`brew services stop noop` 停止，`brew services restart noop` 重启（升级后用它加载新版本），`brew services list` 查看状态。日志在 `~/.noop/data/logs/daemon.log`。Linux 上要在没人登录时也运行，执行一次 `loginctl enable-linger`。
- **其他方式**：用你自己的服务管理器运行 `noop run`，比如 systemd 用户服务、launchd、Windows 计划任务，或者 tmux。停止时发 SIGTERM，并给足等待时间（正在运行的 agent 最长 60 分钟），否则任务会被打断、重启后重做。
- 守护进程运行时自己会阻止系统休眠（macOS 用 `caffeinate`，Linux 用 `systemd-inhibit`），不需要外面再套一层。

主机的本地 API 默认只监听 `127.0.0.1:8787`，只有本机能访问；要开放给局域网或 tailnet，在共享配置的 `[server]` 里设置 `host = "0.0.0.0"`（注意防护）。主机的本地 API 不提供网页面板，网页面板在 Worker 上。

### 其他工作机（worker）

工作机只领任务、跑任务，可以有多台（macOS、Linux、Windows）。在每台工作机上复制并安装好同样的二进制后：

```bash
noop init https://noop.nvimer.org
brew services start noop      # 或用其他方式运行 noop run，见「后台运行」
```

`noop init <url>` 会按提示让你输入主人邮箱、邮箱验证码和验证器上的 6 位数字，通过 `/api/host/join` 换取这台机器自己的令牌并镜像数据。也可以显式指定已有的机器令牌，跳过登录提示：

```bash
noop init https://noop.nvimer.org --token <machine-token>
```

> **Worker 和 CLI 必须一起升级。** 机器令牌绑定在换取它的那次登录上，登录一退出令牌就失效。旧版 CLI 在 `/api/host/join` 之后会立刻调用 `/api/auth/logout`，在新版 Worker 上拿到的就是一个已失效的令牌（`noop init` 会报“the new machine token does not work”）。解决办法：先升级 CLI，再运行 `noop init`。`noop revoke-sessions` 只有根密钥（HUB_TOKEN）能运行，会踢掉所有登录和所有机器令牌。

之后同样用 `brew services start noop` 或其他方式运行 `noop run`。工作机不需要运行 `noop 2fa setup`（2FA 只在主机上绑定一次）。Windows 上用 `noop.exe` 执行同样的命令。

### 访客机器（guest）

访客机器是别人的共享机器，只跑不受信任的小任务，不需要 `noop init`、不需要登录、也拿不到机器令牌。详见 [guest-workers.md](guest-workers.md)。

先在主机上生成一次性加入码（10 分钟内有效，只能用一次）：

```bash
noop guest invite "shared-win-1"
```

在访客机器上，在将要运行它的账号里安装同样的二进制（见上面的「安装二进制」），然后：

```bash
noop guest join https://noop.nvimer.org <加入码>   # 不带加入码时从标准输入读取
noop guest run                                           # 前台运行；后台运行交给你的服务管理器
```

- 访客机器上先安装并登录一个 agent CLI（`claude`、`codex`、`opencode`、`devin`、`agy`），访客任务使用这台机器自己的模型登录。默认按 claude、codex、opencode、devin、agy 的顺序选第一个已安装的，也可以用 `noop guest run --cli <名字>` 指定。
- 访客只需要自己的令牌，保存在 `~/.noop-guest`（可用 `NOOP_GUEST_HOME` 改），不保存 `HUB_TOKEN`，也没有全量数据镜像。
- 主机的管理命令：`noop guest list`、`noop guest assign <G-id> <T-id> ...`、`noop guest results [--ack]`、`noop guest revoke <G-id>`。

### 更新守护进程

守护进程没有自动更新。

- **Homebrew**：`brew upgrade noop`，然后 `brew services restart noop`。重启会先等正在运行的任务跑完。
- **其他方式**：用新版本二进制替换已安装的 `noop`，再让你的服务管理器重启 `noop run`。Windows 上运行中的 `noop.exe` 不能被覆盖，要先停止它再替换。

`noop --version` 可以确认当前版本。访客机器的更新方法相同。

### 从源码运行（开发用）

不编译二进制也可以直接运行源码，需要本机有 Bun（`mise install` 会装好）：

```bash
mise run install
bun src/cli.ts --version
bun src/cli.ts init --primary https://noop.nvimer.org --token <HUB_TOKEN>
bun src/cli.ts run
```

`noop install` 在源码模式下注册的服务会调用 Bun 运行当前源码目录，不适用于只想部署二进制的机器。

## 3. 原生 GUI 客户端

[GitHub Releases](https://github.com/jinzhongjia/noop/releases) 里每个版本都有 `noop-desktop-<版本>-macos-arm64.dmg`（Apple 芯片）、`noop-desktop-<版本>-windows-x64.zip`（解压后运行 `Noop.exe`）、`noop-desktop-<版本>-linux-x64.tar.gz`（GTK 4，解压后运行 `Noop`）和 `Noop-<版本>-android.apk`（Android 8 及以上，arm64 和 armv7），可以直接下载安装；macOS 也可以 `brew install --cask jinzhongjia/tap/noop-app`。Android 上安装 APK 要先允许浏览器或文件管理器「安装未知应用」。也可以自己构建：

原生客户端和 Worker、守护进程都没有关系，可以在任何装了 mise 和 Xcode 命令行工具的 Mac 上构建。在仓库根目录运行（`nsh.json` 在那里）：

```bash
mise run build:macos      # nsh package 打包，本机临时（ad-hoc）签名并校验，输出 dist/Noop.dmg
```

- 本机临时签名的 App 没有经过公证，第一次打开时要右键 →「打开」，或者在「系统设置 → 隐私与安全性」里允许。
- Android：`mise run setup:android` 先装好 NSH 的 Android 运行时和 Rust 的 Android 目标，再 `mise run build:android` 输出 `dist/Noop.apk`。需要 Android SDK（`platforms;android-36` 和 build tools，`ANDROID_HOME`）、Android NDK（`ANDROID_NDK_HOME`）和 JDK。设置 `NOOP_ANDROID_KEYSTORE`、`NSH_KEYSTORE_PASSWORD`（和可选的 `NOOP_ANDROID_KEY_ALIAS`，默认 `noop`）时用发布密钥签名，否则用调试密钥，调试密钥签的包不能覆盖安装发布版。
- Windows、Linux：NSH 不能在 Mac 上交叉打包这两个平台，要在对应系统上运行 `mise run build:windows` / `mise run build:linux`（输出 `dist/Noop-windows-x64.zip` / `dist/Noop-linux-x64.tar.gz`）。Linux 需要 GTK 4、GStreamer 的开发包和 clang（Debian/Ubuntu：`libgtk-4-dev libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev clang libclang-dev pkg-config`）；Windows 需要 LLVM（设置 `LIBCLANG_PATH`）。
- iOS：用 `nsh package app --target ios` 打包，iOS 包装到设备前，用 `mise run check:ios-sdk <App 里的可执行文件>` 确认它链接的是 iOS SDK 27 或更新版本。
- 构建出来的 App **不会自动更新**（`nsh.json` 里没有 `updater`），客户端也没有自动更新器，要更新就重新构建并覆盖安装。
- 网页版（`mise run build:web`）构建时会自动把 `git describe` 写进客户端版本（只改构建，不改工作区里的 `app/version.ts`）；原生 App 正式发版前，仍要先把版本号写进 `app/version.ts`，否则设置里会显示 "dev"。

**首次登录**：打开 App 后依次填写：

1. **服务器地址（Worker 地址）**：`https://noop.nvimer.org`（`wrangler deploy` 会打印出来）。
2. **邮箱**：`HUB_OWNER_EMAIL` 里的主人邮箱，点「发送验证码」。
3. **邮箱验证码**：收到的验证码；如果 Worker 没有配置 `HUB_SMTP` / `HUB_MAIL_FROM`，验证码不会发邮件，改为在主机终端运行 `noop login` 查看。
4. **两步验证码**：验证器 App 上的 6 位数字（先在主机运行 `noop 2fa setup` 绑定）。

客户端和网页面板使用同一个 Worker API，登录后看到相同的数据和会话。

## 发布新版本

守护进程二进制、Windows / Linux / Android 客户端通过 GitHub Actions 发布（`.github/workflows/release.yml`）；macOS 客户端在本机 Mac 上打包后补传，因为 GitHub 托管的 macOS 机器经常排不上。Worker 不在这里部署，仍然用 `mise run deploy:worker`。

```bash
gh release create v1.3.0 --draft --notes-file notes.md   # 可选：先写好发布说明，不写就按提交自动生成
git tag -a v1.3.0 -m v1.3.0 && git push origin v1.3.0
```

推送 `v*` 标签后，CI 会：

1. 运行 `check`、`test`、`test:e2e`，然后用标签名作版本号构建五个平台的守护进程，并打包成压缩包（`build:daemon`、`package:daemon`）；
2. 在 `ubuntu-24.04` 上构建 Linux 客户端（`build:linux`），在 `windows-latest` 上构建 Windows 客户端（`build:windows`），版本号写进设置页；
3. 在 Linux 上构建 Android APK（`setup:android`、`build:android`），用仓库 secrets 里的发布密钥库签名（`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`，别名 `noop`）；
4. 四项都成功后生成 `SHA256SUMS`，把所有文件上传到这个标签的 GitHub Release。已有同名的草稿就上传到它并正式发布，没有就新建一个。

Release 发布出来以后，在 Mac 上检出这个标签，打包 DMG 并补传（会连同 DMG 重新生成 `SHA256SUMS`）：

```sh
git checkout v1.3.0
mise run release:macos v1.3.0
git checkout main
```

在 GitHub 的 Actions 页面手动运行 release（`workflow_dispatch`）时只构建、不发布，可以选只构建其中一项（`daemon`、`linux`、`windows`、`android`）。

Android 发布密钥库的原件在维护者机器的 `~/.config/noop-release/` 里，要另外备份：Android 只允许同一把密钥签名的 APK 覆盖升级，密钥丢了，已安装的 App 就只能卸载重装。

发布的二进制和 DMG 都只有本机临时（ad-hoc）签名，没有公证，Windows 客户端也没有代码签名（第一次运行时 SmartScreen 会提示，选「仍要运行」）：DMG 第一次打开要右键 →「打开」，下载的二进制要去掉隔离属性（见「安装二进制」）。

## 验证

守护进程（主机）启动后，在任意机器上验证 Worker 收到的状态：

```bash
curl https://noop.nvimer.org/api/status -H "Authorization: Bearer $HUB_TOKEN"
```

返回的 JSON 里应包含 `"hub":{"online":true,...}`（即 `hub.online: true`），表示主机已连上 Worker 并持续发送心跳。如果 `online` 是 `false` 或 `hub` 为空，检查主机上的 `noop status`、服务是否在运行，以及 `~/.noop/noop.toml` 里的 Worker 地址和令牌是否正确。注意把 `$HUB_TOKEN` 换成第 1 部分生成的密钥值（或在当前 shell 里 `export HUB_TOKEN=...`）。
