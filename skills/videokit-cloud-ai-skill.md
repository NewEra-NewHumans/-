---
name: videokit-cloud-ai-submitter
description: 专供网页端网络 AI（Muse / ChatGPT / Claude / Gemini）及本地 AI 使用的 VideoKit 云端每日工程（批量表格 .json）编写与自动投递 Skill。当用户要求制作 VideoKit 批量表格、推送今日任务到 VideoKit 云端中控台（日期贴）或上传工程文件到 Google Drive 供 VideoKit 一键加载时，严格按本规范执行。
---

# VideoKit 云端批量表格（`.json` 工程）编写与投递规范

## 一、工作原理与投递通道（AI 必读）

用户电脑上的 **VideoKit** 已开启「☁️ Cloudflare 远程总控中心 & Google Drive 每日工程（日期贴）」。
VideoKit 中的「批量表格」在云端传输时是一个 **`version: "2.0"` 的 `.json` 工程文件**（加载进 VideoKit 后即展开为包含视频素材、配音、文案、字幕样式、标题卡片、滚屏的完整批量生产表格）。

根据你当前绑定的工具能力，按以下优先级自动投递：

### 通道 1（优先）：已绑定「火狐多账户管理 MCP」+「Google Drive」
1. 按下方「二、标准工程 JSON 模板」生成完整的 `.json` 内容（文件名格式：`YYYY-MM-DD_工程标题.json`）。
2. **若绑定了 Google Drive**：将该 `.json` 上传到用户指定的 Google Drive 共享文件夹（确保文件权限为「知道链接的任何人可查看」或位于公开共享文件夹内），获取分享链接 `https://drive.google.com/file/d/<FILE_ID>/view?usp=sharing`，然后调用 MCP 工具 `bam_videokit_update_hub`：
   ```json
   {
     "action": "add_project",
     "date": "2026-11-16",
     "title": "今日批量工程标题",
     "url": "https://drive.google.com/file/d/<FILE_ID>/view?usp=sharing",
     "note": "共 N 条任务，已配好差异化字幕样式",
     "material_folder_hint": "2026-11-16_素材包"
   }
   ```
3. **若当前会话未绑定 Google Drive（或需免网盘极速直推）**：直接调用 `bam_videokit_update_hub` 的 `publish_project`，由云网关直接托管 JSON 并自动登记到 VideoKit 日期贴：
   ```json
   {
     "action": "publish_project",
     "date": "2026-11-16",
     "title": "今日批量工程标题",
     "note": "共 N 条任务",
     "material_folder_hint": "2026-11-16_素材包",
     "projectData": { "version": "2.0", "...": "完整工程JSON对象" }
   }
   ```

### 通道 2：仅绑定了「Google Drive」（未绑定火狐 MCP）
1. 按下方模板生成 `YYYY-MM-DD_工程标题.json`（注意：**严禁**命名为 `manifest.json`、`package.json` 或 `工程清单.json`，否则会被 VideoKit 忽略）。
2. 直接把该 `.json` 上传到用户的 **VideoKit 专用 Google Drive 公开共享文件夹**中，并把文件链接发给用户。VideoKit 扫描该共享文件夹即可自动列出该工程一键加载。

---

## 二、VideoKit 标准工程 `.json` 模板（AI 必须严格遵守字段名）

### 1. 核心防错铁律
- **顶层 `version` 必须是字符串 `"2.0"`**，且必须包含非空数组 `tabs`，`activeTabId` 必须等于第一个标签的 `id`（如 `"tab_1"`）。
- **素材路径跨电脑自动关联规则**：用户在 VideoKit 中设置了「本机素材自动关联总目录」。因此 `bgPath`、`videoPath`、`audioPath`、`bgmPath` **不需要知道用户电脑盘符**，统一写成 `<素材包文件夹名>/<子目录或任务名>/<文件名>`（例如 `"2026-11-16_素材包/01_晨祷/video.mp4"`），切勿所有任务都只写裸文件名 `"video.mp4"` 而不带父目录，否则多条同名文件会串素材！
- **文案与字幕两种填法**：
  - **情况 A（尚未对齐时间轴，让 VideoKit 加载后一键配音/云端转录对齐）**：填好 `ttsText`（配音原文）和 `txtContent`（按行断好句的字幕文案，用 `\n` 换行），此时设 `"aligned": false, "segments": []`。
  - **情况 B（已有精确时间轴或 SRT）**：设 `"aligned": true`，在 `segments` 数组中填入 `{ "start": 秒数小数, "end": 秒数小数, "text": "字幕文本" }`（**注意：`start`/`end` 单位必须是秒，如 `1.25`，严禁填毫秒整数！**）。
- **`style` 与 `subtitleStyle` 必须同时写入同一份完整样式对象**，确保主预览区与批量表格区样式 100% 一致；`bgSrcUrl` 和 `srcUrl` 必须固定填 `null`。
- **题材差异化与宗教红线**：
  - 严禁所有视频千篇一律使用黄字红边！按题材从下方「三、4 套内置验证样式库」中挑选对应样式。
  - **神圣/天主/耶稣/灵修绝对红线**：凡涉及神、天主、耶稣、圣经、祷告（含越语 `Chúa` / `Giê-su` / `Đức Mẹ` / `Lời Chúa` / `Cầu nguyện` / `Amen`），**字幕描边 `color_outline` 严禁使用纯黑或近黑（如 `#000000`、`#111418`）**，必须使用暖赤陶红 `#B45309`、圣金 `#8B7500` 或纯白 `#FFFFFF`！

### 2. 完整可运行骨架示例

```json
{
  "version": "2.0",
  "projectName": "2026-11-16_今日越语批量任务.json",
  "savedAt": "2026-11-16T12:00:00.000Z",
  "timestamp": "2026-11-16T12:00:00.000Z",
  "relinkRootHint": "2026-11-16_素材包",
  "activeTabId": "tab_1",
  "nextTabId": 2,
  "collapsedTabGroups": {},
  "globalConfig": {
    "outputDir": "",
    "namingTemplate": "{name}_final",
    "hwAccel": "auto",
    "concurrency": 2,
    "videoCodec": "h264",
    "crf": 18,
    "resolution": "1080x1920",
    "fps": 30,
    "audioNormalize": true
  },
  "exportOpts": {
    "videoCodec": "h264",
    "crf": 18,
    "fps": 30,
    "hwAccel": "auto",
    "audioNormalize": true,
    "copyProjectToOutput": false
  },
  "tabs": [
    {
      "id": "tab_1",
      "name": "今日第一组任务",
      "type": "standard",
      "group": "",
      "hidden": false,
      "materialDir": "2026-11-16_素材包",
      "folderQueueId": "",
      "externalFolderQueuesCombined": false,
      "lastRefreshTime": null,
      "tasks": [
        {
          "id": "task_001",
          "importedAt": 1794830000001,
          "baseName": "01_任务名称",
          "fileName": "01_任务名称.mp4",
          "exportName": "01_任务名称",
          "_exportSelected": true,
          "status": "",
          "bgMode": "single",
          "bgPath": "2026-11-16_素材包/01_任务名称/video.mp4",
          "videoPath": "2026-11-16_素材包/01_任务名称/video.mp4",
          "bgSrcUrl": null,
          "srcUrl": null,
          "bgClipPool": [],
          "bgTransition": "fade",
          "bgTransDur": 0.4,
          "audioPath": "2026-11-16_素材包/01_任务名称/audio.mp3",
          "srtPath": "",
          "txtPath": "",
          "bgmPath": "2026-11-16_素材包/bgm.mp3",
          "bgmVolume": 0.18,
          "bgmStart": 0,
          "bgVideoVolume": 0.0,
          "srcVolume": 1.0,
          "hookFile": "",
          "pipPath": "",
          "contentVideoPath": "",
          "insertClips": [],
          "aiScript": "完整原始口播稿（可选）",
          "ttsText": "需要配音的完整口播文本",
          "ttsVoiceId": "",
          "txtContent": "第一行断行字幕\n第二行断行字幕\n第三行断行字幕",
          "aligned": false,
          "segments": [],
          "_subtitlePreset": "在此填预设名称",
          "subtitleStyle": { "/* 从下方样式库复制完整对象 */": "" },
          "style": { "/* 与 subtitleStyle 完全一致 */": "" },
          "_overlayPresetName": "",
          "overlays": []
        }
      ]
    }
  ]
}
```
> **多素材混剪提示**：如果某一行任务有多个背景视频片段轮播，把 `"bgMode"` 设为 `"multi"`，`"bgClipPool"` 填入 `["2026-11-16_素材包/01/clip1.mp4", "2026-11-16_素材包/01/clip2.mp4"]`，同时把第一个片段填进 `bgPath` 和 `videoPath`。

---

## 三、4 套已验证完整字幕样式库（直接复制到 `subtitleStyle` 和 `style`）

### 样式 1：温柔灵修 / 圣经祷告（`Lora` 暖象牙白 + 圣金高亮 + 暖赤陶红描边，零黑边）
`"_subtitlePreset": "✨ 温柔灵修_Lora暖白圣金赤陶边"`
```json
{
  "font_family": "Lora",
  "font_weight": 700,
  "fontsize": 74,
  "bold": true,
  "italic": false,
  "text_transform": "none",
  "letter_spacing": 0,
  "line_spacing": 10,
  "text_align": "center",
  "text_direction": "auto",
  "color_text": "#FFFDF7",
  "color_high": "#FFD700",
  "highlight_enabled": true,
  "karaoke_highlight": true,
  "use_stroke": true,
  "color_outline": "#B45309",
  "border_width": 4.5,
  "opacity_outline": 255,
  "shadow_blur": 12,
  "shadow_offset_x": 0,
  "shadow_offset_y": 3,
  "color_shadow": "#78350F",
  "opacity_shadow": 170,
  "use_box": false,
  "pos_x": 0.5,
  "pos_y": 0.72,
  "wrap_width_percent": 84,
  "auto_wrap": true,
  "wrap_lines": 2,
  "anim_in_type": "holy_glow",
  "anim_in_duration": 0.38,
  "anim_out_type": "fade",
  "anim_out_duration": 0.2,
  "holy_glow_color": "#FDE68A",
  "holy_glow_radius": 9
}
```

### 样式 2：越南突发故事 / 新闻快讯（YAN News 玫瑰红字 + 7px 纯白粗描边）
`"_subtitlePreset": "🔥 YAN_News_玫瑰红粗白边"`
```json
{
  "font_family": "Montserrat",
  "font_weight": 800,
  "fontsize": 78,
  "bold": true,
  "italic": false,
  "text_transform": "none",
  "letter_spacing": 0,
  "line_spacing": 8,
  "text_align": "center",
  "text_direction": "auto",
  "color_text": "#E11D48",
  "color_high": "#BE123C",
  "highlight_enabled": true,
  "karaoke_highlight": true,
  "highlight_scale_enabled": true,
  "highlight_scale": 115,
  "use_stroke": true,
  "color_outline": "#FFFFFF",
  "border_width": 7,
  "opacity_outline": 255,
  "shadow_blur": 8,
  "shadow_offset_x": 0,
  "shadow_offset_y": 3,
  "color_shadow": "#000000",
  "opacity_shadow": 140,
  "use_box": false,
  "pos_x": 0.5,
  "pos_y": 0.74,
  "wrap_width_percent": 86,
  "auto_wrap": true,
  "wrap_lines": 2,
  "anim_in_type": "pop",
  "anim_in_duration": 0.22,
  "anim_out_type": "none",
  "anim_out_duration": 0.1
}
```

### 样式 3：双人播客 / 深度访谈（深蓝磨砂圆角胶囊底框 + 天蓝逐词高亮）
`"_subtitlePreset": "[sub-220] 💼 创始人访谈_深蓝磨砂圆角卡片"`
```json
{
  "font_family": "Be Vietnam Pro",
  "font_weight": 700,
  "fontsize": 68,
  "bold": true,
  "italic": false,
  "text_transform": "none",
  "letter_spacing": 0,
  "line_spacing": 8,
  "text_align": "center",
  "text_direction": "auto",
  "color_text": "#F8FAFC",
  "color_high": "#38BDF8",
  "highlight_enabled": true,
  "karaoke_highlight": true,
  "use_stroke": false,
  "use_box": true,
  "color_bg": "#0F172A",
  "opacity_bg": 215,
  "box_radius": 18,
  "box_padding_x": 24,
  "box_padding_y": 14,
  "pos_x": 0.5,
  "pos_y": 0.75,
  "wrap_width_percent": 84,
  "auto_wrap": true,
  "wrap_lines": 2,
  "anim_in_type": "slide_up",
  "anim_in_duration": 0.24,
  "anim_out_type": "fade",
  "anim_out_duration": 0.15
}
```

### 样式 4：高冲击重锤干货 / 警戒口播（超大白字粗黑边 + 电光绿动态跳词块，非宗教专用）
`"_subtitlePreset": "[sub-129] 🟢 Hormozi_电光绿胶囊跳词"`
```json
{
  "font_family": "Montserrat",
  "font_weight": 900,
  "fontsize": 82,
  "bold": true,
  "italic": false,
  "text_transform": "uppercase",
  "letter_spacing": 1,
  "line_spacing": 8,
  "text_align": "center",
  "text_direction": "auto",
  "color_text": "#FFFFFF",
  "color_high": "#0F172A",
  "highlight_enabled": true,
  "karaoke_highlight": true,
  "use_stroke": true,
  "color_outline": "#000000",
  "border_width": 6,
  "opacity_outline": 255,
  "use_box": false,
  "dynamic_box": true,
  "color_high_bg": "#22C55E",
  "opacity_high_bg": 245,
  "dynamic_radius": 12,
  "high_padding": 8,
  "pos_x": 0.5,
  "pos_y": 0.70,
  "wrap_width_percent": 85,
  "auto_wrap": true,
  "wrap_lines": 2,
  "anim_in_type": "pop",
  "anim_in_duration": 0.18,
  "anim_out_type": "none",
  "anim_out_duration": 0.1
}
```

---

## 四、可选：加「顶部新闻/祈祷标题卡」或「长文纵向滚屏」（填入 `task.overlays` 数组）

### 1. 顶部标题卡片（`textcard`）
```json
{
  "id": "ov_card_001",
  "type": "textcard",
  "x": 60,
  "y": 140,
  "w": 960,
  "h": 0,
  "rotation": 0,
  "opacity": 255,
  "start": 0,
  "end": 9999,
  "fixed_text": false,
  "title_text": "顶部主标题（如：TIN NÓNG / LỜI CHÚA HÔM NAY）",
  "body_text": "副标题或导语（可留空）",
  "footer_text": "",
  "card_enabled": true,
  "card_color": "#B91C1C",
  "card_opacity": 235,
  "radius_tl": 16,
  "radius_tr": 16,
  "radius_bl": 16,
  "radius_br": 16,
  "title_font": "Montserrat",
  "title_size": 46,
  "title_color": "#FFFFFF",
  "body_font": "Be Vietnam Pro",
  "body_size": 34,
  "body_color": "#FEF2F2"
}
```

### 2. 长段经文/故事纵向滚屏（`scroll`）
```json
{
  "id": "ov_scroll_001",
  "type": "scroll",
  "x": 50,
  "y": 380,
  "w": 980,
  "h": 1100,
  "rotation": 0,
  "opacity": 255,
  "start": 0,
  "end": 9999,
  "scroll_end_auto": true,
  "fixed_text": false,
  "scroll_title": "滚屏标题",
  "content": "第一段滚屏正文...\n\n第二段滚屏正文...",
  "font_family": "Lora",
  "fontsize": 58,
  "color_text": "#FFFDF7",
  "use_stroke": true,
  "color_outline": "#A93D3D",
  "border_width": 4
}
```
