# 部署

Noop 由三部分组成，各自单独部署，没有一键安装脚本：

| 组成 | 代码 | 怎么部署 |
|---|---|---|
| **Worker**：API 和网页版 GUI | `cloud/`，网页版由 `app/` 编译 | 第 3 步：`noop cloud deploy` |
| **守护进程**：主机（primary）、工作机、访客 | `src/` | 第 2、5、6 步：从源码安装 |
| **原生 GUI 客户端**：DMG 等安装包 | `app/` | 第 7 步：`nsh package` |

外部依赖：Cloudflare 账号（免费版就够）、至少一个 agent CLI（claude、codex、opencode、devin、agy）并已登录，以及可选的发验证码用的邮箱。

顺序：先装主机（第 2 步），再部署 Worker（第 3 步），绑定两步验证（第 4 步），然后启动守护进程（第 5 步）。工作机、访客和客户端可以之后再加。

## 1. 准备

所有机器都需要：

- `git`
- [Bun](https://bun.sh)，比如 `brew install oven-sh/bun/bun`

部署 Worker 的那台机器（一般就是主机），以及构建原生客户端的机器，还需要：

- **NSH** v0.10.0：从 [longbridge/nsh 的 Release](https://github.com/longbridge/nsh/releases/tag/v0.10.0) 下载，并核对校验和。
  macOS（Apple 芯片）：

  ```bash
  mkdir -p ~/.local/nsh && cd ~/.local/nsh
  gh release download v0.10.0 -R longbridge/nsh -p 'nsh-macos-arm64.tar.gz*' -p 'nsh-web.tar.gz*'
  shasum -a 256 -c nsh-macos-arm64.tar.gz.sha256 nsh-web.tar.gz.sha256
  tar -xzf nsh-macos-arm64.tar.gz && tar -xzf nsh-web.tar.gz   # 都解压到 ./nsh
  export PATH="$HOME/.local/nsh/nsh/bin:$PATH"                  # 或者用 NSH=<路径> 指定
  nsh --version
  ```

- **编译网页版要用的 Rust 工具**：这个 App 用了 NSH 的额外模块，网页版的运行时只能从源码编译，不能用预编译的。
  `wasm-bindgen-cli` 的版本必须和 NSH v0.10.0 锁定的一致：

  ```bash
  rustup target add wasm32-unknown-unknown
  cargo install wasm-bindgen-cli --version 0.2.129 --locked
  brew install llvm                                   # 编译 wasm 里的 C 代码要用 llvm-ar 和支持 wasm 的 clang
  export PATH="/opt/homebrew/opt/llvm/bin:$PATH"      # Homebrew 的 llvm 默认不在 PATH 里
  ```

- **wrangler**：不用单独安装，用 `bunx wrangler` 运行。

## 2. 安装主机

主机是一台常开的 macOS 或 Linux 机器，整个系统只能有一台。

```bash
git clone https://github.com/jinzhongjia/noop.git ~/.noop/app
cd ~/.noop/app && git log --oneline -1          # 确认装的是哪个提交
bun install --frozen-lockfile
mkdir -p ~/.local/bin && ln -sf ~/.noop/app/bin/noop ~/.local/bin/noop   # ~/.local/bin 要在 PATH 里
noop init --primary
```

`noop init --primary` 只做本机初始化：写入默认配置、策略和记忆，生成机器令牌（也就是 Worker 的 `HUB_TOKEN`）。它**不会**部署 Worker，在部署之前，数据只保存在本地。

数据在 `~/.noop/data`：

- `config.toml`：共享配置，会同步到所有机器；
- `config.local.toml`：本机配置和密钥，不会同步。

如果是给已有的 Worker 换一台新主机，就用 `noop init --primary <Worker 地址> --token <HUB_TOKEN>`，不要再走第 3 步。

## 3. 部署 Worker（API 和网页版 GUI）

先在共享配置 `~/.noop/data/config.toml` 里填好邮箱，用来发登录验证码。两种方式选一种：

```toml
[email]
to = "you@example.com"           # 谁可以登录（多个用逗号隔开）
# 方式一：Cloudflare Email Routing，不用 SMTP
from = "noop@example.com"        # 你在 Cloudflare 上开了 Email Routing 的域名下的地址；to 必须是已验证的收件地址
# 方式二：SMTP（密码放在 config.local.toml 里，别放这里）
# host = "smtp.example.com"
# port = 465
# user = "..."
```

不配置邮箱也能用：验证码不发邮件，改在机器上用 `noop login` 查看。

然后部署：

```bash
bunx wrangler login     # 登录你自己的 Cloudflare 账号，只需要一次
noop cloud deploy
```

`noop cloud deploy` 会依次做这些事：

1. 运行 `app/build-web.sh`，用 `nsh package --target web` **从当前代码编译网页版**，输出到 `app/dist/web/noop`。
2. 用 `bunx wrangler deploy` 部署 `cloud/`，网页版作为静态资源一起上传。如果账号还没有 workers.dev 子域名，会提示你注册一次。
3. 写入 Worker 的密钥：`HUB_TOKEN`、邮箱、推送密钥对、语言、统计开关、IP 白名单。推送密钥对只生成一次，保存在 `~/.noop/vapid.json`。
4. 把 Worker 地址写进 `noop.toml` 和共享配置。

Worker 地址类似 `https://noop.<你>.workers.dev`，浏览器打开它就是网页版。

**之后什么时候要重新部署**：Worker 不会自动更新，机器的自动更新也不会碰它。改了 `cloud/` 或 `app/` 的代码，或者改了 `[email]`、`[cloud]` 配置之后，都要在这台机器上重新运行 `noop cloud deploy`。

## 4. 两步验证和登录

登录必须有两步验证。先在主机上绑定：

```bash
noop 2fa setup          # 用验证器 App（1Password、Google Authenticator 等）扫码，再输入 6 位数字确认
noop 2fa status
```

登录 App 或网页版时要填三样：Worker 地址、`[email] to` 里的邮箱、邮件里的验证码，再加上验证器里的 6 位数字。没配置邮箱的话，验证码在主机上用 `noop login` 查看。

## 5. 启动守护进程

二选一：

```bash
noop daemon             # 前台运行，Ctrl+C 停止，适合先观察
noop install            # 注册成系统服务（macOS 用 launchd，Linux 用 systemd 用户服务），开机自启
noop status             # 查看状态
noop stop               # 停止服务
```

主机的本地 API 监听 `127.0.0.1:8787`，只有本机能访问。要开放给局域网或 tailnet，在 `[server]` 里设置 `host = "0.0.0.0"`。

**自动更新**：守护进程空闲时，会定期拉取安装目录的 `origin/main`（`[update] check_minutes`，默认 30 分钟）。它会跑测试，通过后切换到新代码并重启，失败就回滚。它只更新机器上的代码，不部署 Worker。

## 6. 工作机和访客

**工作机**（macOS、Linux、Windows）：只领任务、跑任务。安装方式和第 2 步一样，只是 `init` 时填 Worker 地址：

```bash
git clone https://github.com/jinzhongjia/noop.git ~/.noop/app
cd ~/.noop/app && bun install --frozen-lockfile
mkdir -p ~/.local/bin && ln -sf ~/.noop/app/bin/noop ~/.local/bin/noop
noop init https://noop.<你>.workers.dev   # 按提示输入邮箱、邮件验证码和两步验证码，换取这台机器的令牌
noop install
```

Windows 上用 `bin\noop.cmd`，把 `%USERPROFILE%\.noop\app\bin` 加进 PATH。

**访客机器**：别人的共享机器，只跑不受信任的小任务（见 [guest-workers.md](guest-workers.md)）。先在主机上运行 `noop guest invite <名字>` 拿到加入码，然后在访客机器上：

```bash
git clone https://github.com/jinzhongjia/noop.git ~/.noop/app
cd ~/.noop/app && bun install --frozen-lockfile
mkdir -p ~/.local/bin && ln -sf ~/.noop/app/bin/noop ~/.local/bin/noop
noop guest join https://noop.<你>.workers.dev <加入码>   # 10 分钟内有效，只能用一次
noop guest install      # 后台运行；或者 noop guest run 前台运行
```

访客不需要 `noop init`，也不需要登录。它用这台机器上已登录的 agent CLI 跑任务。

## 7. 构建原生 GUI 客户端

和 Worker、守护进程都没有关系，在任何装了 NSH 的 Mac 上都能构建。在仓库根目录运行（`nsh.json` 在那里）：

```bash
nsh package --target macos --sign - -o /tmp/noop-out      # --sign - 是本机临时签名
codesign --verify --strict --deep /tmp/noop-out/Noop.app
```

打成 DMG：

```bash
mkdir -p /tmp/noop-dmg && ditto /tmp/noop-out/Noop.app /tmp/noop-dmg/Noop.app
ln -s /Applications /tmp/noop-dmg/Applications
hdiutil create -volname Noop -srcfolder /tmp/noop-dmg -ov -format UDZO ~/Desktop/Noop.dmg
```

- 本机临时签名的 App 没有经过公证，第一次打开时要右键 → 「打开」，或者在「系统设置 → 隐私与安全性」里允许。
- 构建出来的 App **不会自动更新**（`nsh.json` 里没有 `updater`），要更新就重新构建。
- 正式发版前，先把版本号写进 `app/version.ts`，否则设置里会显示 "dev"。
- 其他平台：把 `--target` 换成 `windows`、`linux`、`ios`、`android`，各平台需要的 NSH 组件和工具链见 NSH 的文档。
