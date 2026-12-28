# 色块时间 · TimeBlock

一个兼顾手机与电脑的极简时间审计工具，支持：
- **15 分钟色块涂抹**（滑动涂色 / 两点成段防误触）与**自定义色块**
- **自定义瞬发（触发）事件**一键打点，直接叠加在时间轴色块上，直观暴露「时间碎屑」
- **先记录，后整理**：随时按「整理分组」归并分析，支持 168 小时周全景矩阵、连续整块时长与能量体验（DRM）统计
- **Cloudflare 云端多端同步**：通过专属「同步口令」或配对链接，手机和电脑自动同步（离线可用，冲突自动合并）

## 本地运行

```bash
npm install
npm run dev
```

## 推送到 GitHub 自动发版（GitHub Pages）

1. 在 GitHub 上新建一个仓库（例如 `timeblock-tracker`）。
2. 在本目录（`time-tracker/`）执行：
   ```bash
   git init
   git add .
   git commit -m "feat: initial timeblock tracker v1"
   git branch -M main
   git remote add origin https://github.com/AlienYvonne/<你的仓库名>.git
   git push -u origin main
   ```
3. 打开 GitHub 仓库的 **Settings -> Pages**，将 **Build and deployment -> Source** 改为 **GitHub Actions**。
4. 之后每次 `git push`，都会自动构建并发布到 `https://alienyvonne.github.io/<你的仓库名>/`（手机浏览器打开后可「添加到主屏幕」作为 PWA 使用）。

## 云端同步后端（Cloudflare Workers + D1）

- 已部署的 Worker 接口：`https://timeblock-sync.alienyvonne96.workers.dev`
- 后端源码与配置位于 [`worker/`](./worker/) 目录，使用 Cloudflare D1（`timeblock-sync-db`）存储同步空间。
