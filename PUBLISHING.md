# 发布 / 投稿清单

本仓库（社区 fork：`Superco01-Ti/dsh-dumate-provider`，版本 2.0.0）的发布以 GitHub 为主：
推 `main` 并打 `v2.0.0` tag，`.github/workflows/release.yml` 会自动打包并把 `.tgz` 挂到 Release；
`publish.yml` 在没有 `NPM_TOKEN` 时只跳过 npm 发布。npm 上的 `dsh-dumate-provider` 属于上游作者，
本 fork 不发到那个包名。

下面是上游留下的上架清单，账号相关的占位已换成 fork。

---

## 1. 推到 GitHub

```bash
cd dumate-provider
git remote add origin https://github.com/<你的账号>/dsh-dumate-provider.git
git branch -M main
git push -u origin main
```

推送前先在 GitHub 建一个**同名空仓库** `dsh-dumate-provider`（不要初始化 README，会和本地冲突）。

推完给仓库打上 topic（awesome-dsh-plugin 要求，也是很多目录的自动入口）：

```bash
# 用 gh CLI（若已登录）
gh repo edit <你的账号>/dsh-dumate-provider --add-topic dsh-plugin --add-topic dumate --add-topic baidu
```

或网页：仓库 → About（右侧齿轮）→ Topics 填 `dsh-plugin`。

> README / README.zh 里的安装命令已按账号 `JieZhiF` 写好；
> 若最终传到别的账号，把两个 README 里的 `JieZhiF` 换成实际账号再推。

---

## 2. 提交到插件市场索引（awesome-dsh-plugin）

市场「发现」页的数据源就是这份列表。提一个 **只加一个文件** 的 PR：

- 目标仓库：`awesome-dsh-plugin/awesome-dsh-plugin`
- 新文件路径：`data/plugins/<你的账号>__dsh-dumate-provider.yml`
  （文件名 = 你的 GitHub 账号 + 双下划线 + 仓库名，必须和 `url` 完全一致）

文件内容（账号 `JieZhiF`，与 README 一致）：

```yaml
url: https://github.com/JieZhiF/dsh-dumate-provider
name: JieZhiF/dsh-dumate-provider
category: model
description:
  en: 'Native Baidu DuMate provider for DeepSeek Harness: 22 models in the picker, cookie sign-in, multi-account failover, balance and daily check-in.'
  zh: '百度搭子 DuMate 原生 provider：22 个模型进选择器，Cookie 登录、多账号故障切换、余额查询与每日签到。'
icon: https://raw.githubusercontent.com/JieZhiF/dsh-dumate-provider/main/assets/icon-180.png
```

要点（对照官方贡献指南）：

- `category: model` —— 它是一个 provider/模型接入插件，归类正确。
- 描述含 `:` 必须加引号（上面已加）。
- 仓库需有 `dsh.bundle` manifest —— 本仓库 `package.json` 的 `dsh.bundle.patch` + 根目录 `cordis.patch.yml` 已满足。
- 仓库需有真实可运行代码 —— 有（`src/` + `index.js` + 85 个单测）。
- 仓库需创建满 1 天 —— 新建当天提会被 CI 挡，隔天再提即可。
- 描述必须属实：22 个模型、多账号故障切换、余额、每日签到，都与代码一致。

PR 合并后，README 列表会自动重新生成，无需手动改列表文件。

---

## 3.（可选）发到 npm

npm 不是前置条件，但发一份能让 `dsh plugin add dsh-dumate-provider` 直接可用。

```bash
cd dumate-provider
npm login          # 需要 npm 账号
npm publish        # package.json 已设 publishConfig.access=public
```

发布前自检（只打包 `files` 列出的内容，不含 test/HANDOFF）：

```bash
npm pack --dry-run
```

---

## 发布前自检（本机已跑过）

- [x] `npm run check` —— 全部模块语法通过
- [x] `npm test` —— 85 个单测（84 通过、1 项原有跳过）
- [x] `npm pack --dry-run` —— 只含 index/client/src/locale/docs/icon/assets/README/LICENSE/CHANGELOG/cordis.patch.yml
- [x] 全仓库与 git 历史无凭据泄露（BDUSS / sessionid / API key / cookie 明文均无）
- [x] `engines.dsh` 覆盖 0.1.7–0.3.x，`dshReleases` 含 `0.3.0-rc.4` 标注 compatible
- [x] 风险横幅 + 「个人版没有 API」提示 + 官方 API 文档链接齐备

## 版本号一致性

当前 `package.json` = **2.0.0**。若发 npm 与 GitHub 用同一版本，直接推即可；
若之后改动过代码，记得同步 `package.json`、`CHANGELOG.md` 顶部的版本条目。

---

## 发布到 npm（CI 自动发，绕开被拦的 npmjs.com）

有些网络里 `www.npmjs.com` 被 Cloudflare 拦（403「Just a moment」），网站打不开就
没法在网页上建 token。好在**发布通道**走的是 `registry.npmjs.org`，不受那个拦截影响：
把发布交给 GitHub Actions，本机只需要推 tag。

`.github/workflows/publish.yml` 已就绪，推 `v*` tag 就发布。

**一次性设置**

1. 在**能打开 npmjs.com 的网络/电脑**上生成 token：头像 → Access Tokens →
   Generate New Token。新账号只有 **Granular Token** 一种，按下面勾：

   - **Bypass two-factor authentication**：**勾上**（否则 CI 发布时会要求 OTP，
     而 workflow 没法填）
   - **Permissions**：`Read and write (publish and stage)`
   - **Select Packages**：`All Packages`
   - **Organizations**：留空即可（这是可选项，个人账号不需要勾任何组织）
   - **Expiration**：按需，30 天或更长

   如果页面非要求选组织才能下一步，说明账号还在验证中；先完成邮箱验证再回来。
2. 仓库 → Settings → Secrets and variables → Actions → New repository secret：
   名字 `NPM_TOKEN`，值贴刚生成的 token。
3. 仓库 → Settings → Actions → General → Workflow permissions 保持默认（只读即可，
   provenance 只需要 `id-token: write`，workflow 里已经声明）。

**每次发版**

```bash
# 改 package.json 的 version（例如 1.5.1），提交
git tag v1.5.1
git push origin main --tags
```

workflow 会：校验 tag 与 `package.json` 的 version 一致 → `npm run check` →
`npm test` → `npm publish --provenance --access public`。任何一步失败都不会发布，
所以 tag 写错版本号会直接红叉，不会把错的版本发上去。

**注意**

- 已存在的版本号不能重复发布；同版本重发要先 `npm version patch` 再打新 tag。
- 手动重跑：Actions → publish → Run workflow（会按当前 `package.json` 版本发布，
  同样不能重复）。
- `--provenance` 会给包附上构建来源证明，要求仓库是 public 且 workflow 从 tag 触发。
