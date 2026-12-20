# 火狐多账户管理

Firefox 多账号容器管理与 AI 视频批量生成控制台。每个账号一个 Firefox 容器（独立登录态），任务队列按账号轮询提交、自动下载成片。

## 生成平台

- **Flow**：Google Flow（Omni 1.2 Flash / Omni 1.1 Flash / Veo 3.1 Lite），图生视频、多参考图。
- **Dola**：Seedance 系列，文生/图生视频。
- **Google Vids**（v1.6.9.3 新增）：docs.google.com/videos 的 Omni 模型，文生视频（Create，3–15 秒）与图生视频（Animate，3–10 秒），720p/1080p，竖屏 9:16 / 横屏 16:9。与 Flow 共用同一批 Google 容器账号和登录态，额度账本独立、按月计（促销期至 2027-01-31 默认每号每月 25 条，之后默认 60 秒/月；账号池里可按账号改上限，AI Pro 可填 500 秒/月）。每条任务新建一个单场景 Vids 文档，生成后自动 Insert 并导出整文档 MP4 到下载目录。
- **RunningHub**、**Colab**：各自的任务提交与队列。

## 使用

1. 打开控制台 → 新建任务 → 选择生成平台。
2. 拖入图片 / 选择文件夹 / 直接粘贴 Excel 表格（提示词列、图片名列自动识别），或新建空任务填提示词。
3. 提交到任务队列，点「开始任务」；队列里看进度，成片自动下载。
4. 账号池里勾选参与轮询的账号；Google Vids 页签可单独开关账号、改本月上限、重置用量、打开 Vids 检查登录。

Google Vids 注意：生成在隐藏的工作标签里进行；如果某个账号的编辑器在隐藏标签里渲染不正常，到设置 → Google Vids 打开「生成时显示工作标签」。任务失败时错误信息里附带页面按钮清单，方便对照修正。

## 源码说明

这是扩展本体源码（manifest.json 在根目录），基于 v1.6.9.2 安装包解出，v1.6.9.3 新增 Google Vids 平台。仓库里不含二进制文件：`icons/*.png`、`src/themes/*.xpi` 与 `src/lib/ffmpeg-core/ffmpeg-core.wasm`（32 MB 转码组件）随 Release 的 xpi / 更新包一起分发，打包时从上一版 xpi 取回原样放入即可。

打包 xpi：把根目录全部文件（除 .git）打成 zip 并改后缀为 .xpi。Windows 更新包为自研 BAMPK001 封装（PE 头 + 条目载荷），把新版 xpi 换进 `ext/flow-ext.xpi` 条目即可重建。
