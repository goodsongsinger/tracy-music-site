# 圆喜 Tracy · 个人音乐典藏馆

黑胶典藏馆风格的静态个人音乐展示与播放站点，支持直接本地预览及一键部署到 **Cloudflare Pages（Direct Upload）**。

## 目录结构

* `public/` —— 纯静态站点根目录（可自动或手动部署至 Cloudflare Pages）
  * `index.html` / `styles.css` / `app.js` —— 网站前端页面与实时声浪播放器
  * `_headers` —— Cloudflare Pages 跨域与缓存响应头配置
  * `assets/photos/` —— 经滤镜统一的歌手背景与头像照片
  * `data/artist.json` —— 歌手基本信息
  * `data/works.json` —— 全集 471 首公开作品目录与元数据
  * `data/charts.json` —— 平台认证荣誉、四维榜单 Top 10 与 App 官方上榜档案
* `scripts/sync_changba.py` —— 唱吧公开作品抓取与更新脚本
* `scripts/migrate_to_pages_packs.py` —— Cloudflare Pages 零 R2 每日分包增量迁移脚本
* `.github/workflows/daily-sync.yml` —— GitHub Actions 每日定时增量迁移与自动部署工作流
* `start_local.ps1` —— Windows 一键启动本地预览脚本

## 本地预览

在 PowerShell 中运行（默认使用非常用端口 `38472`，避免占用 `8080`）：

```powershell
.\start_local.ps1
```

也可指定其他端口（如 `.\start_local.ps1 -Port 41735`）或手动执行：

```powershell
python -m http.server 38472 --bind 127.0.0.1 -d .\public
```

然后打开浏览器访问 `http://127.0.0.1:38472`。

## 部署到 Cloudflare Pages（Direct Upload）

1. 登录 Cloudflare 控制台 -> **Workers & Pages** -> **Create** -> **Pages** -> **Direct Upload**；
2. 将 `public` 文件夹直接拖拽上传，或使用 Wrangler CLI：
   ```powershell
   npx wrangler pages deploy ./public --project-name=tracy-music
   ```

## 关于榜单与更新

* 网站内「作品四维实力 Top 10」根据全集公开作品的真实收听数、热度值、鲜花数、评论数自动统计生成。
* 唱吧网页版公开接口暂不返回 App 端历史“全国榜 / 地区榜”排名明细。你可以在页面点击 **「+ 录入上榜记录」** 添加并点击 **「导出 JSON」**，用导出的文件替换 `public/data/charts.json` 即可永久展示在网站上。
* 如需更新最新曲目或调整本地下载曲目上限（例如增加到 50 首），可运行：
  ```powershell
  python .\scripts\sync_changba.py --site-dir .\public --max-downloads 50 --delay 2.5
  ```

## 零 R2 方案：GitHub Actions + Cloudflare Pages 自动分包每日迁移

无需开通 Cloudflare R2、无需绑定信用卡。本仓库采用 **Cloudflare Pages 分包托管 + GitHub Actions 每日定时增量迁移**：

- Git 仓库**不提交**任何 `.mp3` 音频或封面大图（已在 `.gitignore` 中排除），仓库体积长期保持在几 MB。
- 每个音频分包（如 `<pack-prefix>-01`、`02` …）最多存放 **80 首** 歌曲（约 330 MB），满 80 首后自动封包（`sealed: true`），后续不再重复上传。
- 主站页面与各音频分包均自带 `_headers`（允许跨域读取，确保 Web Audio API 实时旋律声浪动画正常工作）。
- GitHub Actions 每天北京时间 **12:17**（`17 4 * * *` UTC，避开整点高峰延迟）自动检查唱吧新歌 + 增量迁移 **25 首**（约 18~19 天完成全部公开曲目，之后自动转为仅同步新歌）。

### 一次性配置步骤

1. **创建 Cloudflare API Token**（Cloudflare Dashboard → My Profile → API Tokens → Create Token）：
   - 使用模板或自定义权限：`Account` → `Cloudflare Pages` → `Edit`。
   - 同时记录你的 **Account ID**（Cloudflare Dashboard 首页右侧边栏或任意域名的右下角）。
2. **在 GitHub 仓库配置 Secrets**（`Settings → Secrets and variables → Actions → Secrets`）：
   - `CLOUDFLARE_API_TOKEN`：上一步创建的 Cloudflare API Token。
   - `CLOUDFLARE_ACCOUNT_ID`：你的 Cloudflare Account ID。
3. **可选：自定义 Pages 项目名前缀 Variables**（`Actions → Variables`）：
   - `CF_MAIN_PROJECT`：主站 Pages 项目名（不填则默认为 `tracy-<github用户名>-site`）。
   - `CF_PACK_PREFIX`：音频分包前缀（不填则默认为 `tracy-<github用户名>-pack`，分包项目名形如 `tracy-<用户名>-pack-01`）。
4. **开启首次迁移**：
   - 将代码推送到 GitHub `main` 分支后，进入仓库 `Actions → Daily Changba Sync & Cloudflare Pages Pack Migration → Run workflow`，即可立即触发第一批 25 首部署；之后每天自动增量运行。
5. **自定义域名（可选）**：
   - 如已在 Cloudflare 托管域名，只需在 Cloudflare Pages 主站项目中绑定自定义域名（无需单独绑定分包域名）。
