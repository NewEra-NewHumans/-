/**
 * 火狐多账户管理 · 云端远程 MCP 服务 + 零中转云端视频直传服务器 (Cloudflare Worker + Free SQLite Durable Object + Optional R2)
 *
 * 核心能力：
 * 1. 标准 MCP Streamable HTTP 端点 (/mcp)，原生对接各类标准远程 AI / MCP 客户端与安全网关
 * 2. 双认证支持：Static Bearer Token (MUSE_API_TOKEN) + 完整 OAuth 2.0 PKCE 动态客户端注册兜底
 * 3. 本机主动向外 HTTPS 长轮询 (/bridge/poll & /bridge/reply)，无需公网 IP，支持离线任务排队缓存
 * 4. 云端零中转视频直传 (/bridge/transfer)：直接在 Cloudflare 10Gbps 边缘节点拉取 Colab/Flow/Dola 成片，
 *    直推 Google Drive 分片上传会话和/或存入 Worker R2 服务器 (/files/*)，彻底免去本机来回下载上传！
 */

const CHUNK_8MB = 8 * 1024 * 1024; // Google Drive resumable chunk size (multiple of 256 KiB)
const SQLITE_CHUNK_BYTES = 512 * 1024; // 512 KiB per SQLite BLOB row (well within DO 1 MiB row limit)
const MAX_SQLITE_MEDIA_BYTES = 800 * 1024 * 1024; // 800 MiB rolling cloud cache inside free 5 GB DO SQLite tier
const MAX_SQLITE_SINGLE_BYTES = 120 * 1024 * 1024; // 120 MiB max single file in SQLite store

const MUSE_INSTRUCTIONS = [
  '# 火狐多账户管理 · 远程 AI 操作与调度规范',
  '',
  '你已连接用户电脑上的「火狐多账户管理」（支持 Google Flow / Colab H3 / RunningHub / Dola 四平台多账号调度）。',
  '本管理器只负责按参数调度平台生成视频并返回结果链接（或存至用户本机）；拿到视频链接后是否下载、是否调用你自己的网盘插件归档，完全由你（远程 AI）自行处理。',
  '',
  '## 1. 提交前必问确认铁律（严禁擅自套默认值耗费积分！）',
  '1. **Google Flow 必须确认模型**：当使用 `platform: "flow"` 且用户未明确指定模型时，**严禁静默默认提交 `Omni 1.2 Flash`**，必须先请用户三选一：',
  '   - `Omni 1.2 Flash`：3~15秒，720p 约 3 点/秒（8秒=24点），支持 1~4 张参考图；',
  '   - `Omni 1.1 Flash`：4/6/8/10秒，720p 8秒仅 12 点（省一半积分），支持 1~4 张参考图；',
  '   - `Veo 3.1 - Lite`：固定 8 秒 = 10 点，支持 1~3 张参考图。',
  '   同时确认画面比例（`9:16` / `16:9`）与参考模式（`footage`: `"帧"` 首尾帧过渡 / `"素材"` 多图参考）。',
  '2. **H3 跨平台智能判断（Colab vs RunningHub）与生成词优化默认开启规则**：当用户要做 H3（`multi` 多参考 / `mv` 数字人）且未指定平台时，**先调 `bam_get_status` 或 `bam_list_accounts` 检查可用账号**：',
  '   - **只有一边有可用账号**（例如只有 Colab 或只有 RunningHub）：答案已确定，**直接提交，不要反问**！',
  '   - **两边都有可用账号**：必须先向用户确认本次用 Colab 还是 RunningHub（RunningHub 的 `plus: true` VIP 节点未经用户明确要求严禁开启）。',
  '   - **H3 生成词优化默认已打开（`opt: true`）**：远程控制提交 H3 任务（`multi` 与 `mv`）时，**生成词优化默认自动开启**（由用户本机内置 Gemini 结合外挂 H3 Skill 自动扩写为六段式导演生成词，且 Colab 与 RunningHub 工作流均已内置方案 B 色彩矫正节点）。**请直接保持 `opt: true`（或不传 `opt`），不要反问用户是否开启生成词优化**；仅当用户明确要求“原样锁定提示词不优化”时才传 `opt: false`。',
  '   - **Colab 有排队任务自动开机 & 异常自动切号**：提交 Colab 任务后，软件会自动开机启动已勾选启用的 Colab 账号（多任务按启用账号数自动并发开机）；单账号报错自动切健康账号接管，仅当全部启用账号报错时才停下等待人工接管。',
  '3. **Dola 模型确认**：`Seedance 2.0 Fast`（4~10秒，省积分）与 `Seedance 2.5`（4~30秒），用户未指明时先确认。',
  '',
  '## 2. 各平台与模块真实字段填法（严格按以下字段传参）',
  '- **Flow (`platform: "flow"`)**：',
  '  - 顶层：`model`、`aspect`（`"9:16"` | `"16:9"`）、`duration`（如 `"8秒"`）、`footage`（`"帧"` | `"素材"`）、`batchName`。',
  '  - `segments`: `[{ prompt: "分镜描述", images: ["图1 URL", "图2 URL"], footage, duration, aspect }]`（1~4张图；`Veo 3.1 - Lite` 最多 3 张，≥3 张自动用 `"素材"`）。',
  '- **H3多参考 (`platform: "colab"` 或 `"runninghub"`, `module: "multi"`)**：',
  '  - `prompt`（生成词）、`images`（1~9 张参考图 URL 数组）、`duration`（1~30 秒）、`aspect`（`"9:16"` 等）、`res`（0.6~2.0 MP）、`opt`（布尔，**远程控制默认 `true` 已打开**，无需询问用户是否开启，由本机 Gemini 自动优化生成词）。批量可传 `segments` 或 `items`。',
  '- **H3数字人 (`platform: "colab"` 或 `"runninghub"`, `module: "mv"`, 无段数上限)**：',
  '  - **生成词优化默认开启**：`opt` 默认 `true` 已自动打开（无需询问用户；每段只需写清晰的动作/镜头/情绪提示词即可自动扩写六段式 H3 词）。',
  '  - **配音二选一**：① 外部现成音频直接传 `audio: "https://..."`；② 内置 Gemini TTS 传 `tts: { text: "口播台词原文", language: "vi", voice: "Kore", style: "可选语气/语速风格指令" }`（无其他隐藏字段）。',
  '  - **分段画面 `segments`**：`[{ prompt: "每段画面与动作提示词", images: ["1~6张人物/场景图"], start: 0, end: 10 }]`（也可用 `duration` 代替 `end`）。',
  '- **Inf数字人 (`platform: "runninghub"`, `module: "inf"`)**：',
  '  - `image`（单张人物图）、`audio`（或 `tts: { text, language, voice, style }`）、`prompt`（人物说话动作描述）。',
  '- **Dola (`platform: "dola"`)**：',
  '  - `model`、`aspect`、`duration`（如 `"5秒"`）、`segments: [{ prompt, images: ["0~10张参考图"] }]`。',
  '',
  '## 3. 远程素材规范与执行流程',
  '1. **先查状态**：调 `bam_get_status` / `bam_list_accounts` 核对 `bridgeOnline: true` 与各平台可用账号。',
  '2. **严禁传本机路径**：远程图片/音频仅支持 `https://` 直链、`gdrive://<id>` 或 `data:` Base64，严禁传 `C:\\...`。',
  '3. **批量与长任务**：少量用 `bam_submit_tasks`；多段长视频优先用 `bam_create_long_task({ mode: "mission", maxRetries: 2, batches: [...] })` 自动看护重试。',
  '4. **获取结果**：调 `bam_get_tasks({ batchId, waitSeconds: 15 })` 拿到 `cloudVideoUrl`（45分钟临时直链）或 `driveViewUrl`，后续由你自行决定展示下载或转存你的网盘。',
  '5. **Gemini 429 容错**：若返回 `errorCategory === "gemini_quota_exhausted"`，你可直接扩写完整生成词并调 `bam_manage_tasks({ action: "setPrompt", id, prompt: "...", opt: false, retry: true })` 秒级续跑。'
].join('\n');

const MCP_RESOURCES = [
  {
    uri: 'flowbrowser://guide/manual',
    name: '火狐多账户管理 全自动导演与操作手册',
    description: '包含 Flow / Colab H3无限段数字人 / Dola 平台选择、远程素材格式规范、长任务自动看护与私人云瞬态交付完整说明。',
    mimeType: 'text/markdown'
  },
  {
    uri: 'flowbrowser://guide/h3-prompt-skill',
    name: 'Colab H3 镜头与微表情导演生成词规范',
    description: 'MiniMax H3 多参考与数字人口播 6 段式物理冲击力与微表情生成词公式。',
    mimeType: 'text/markdown'
  }
];

const MCP_PROMPTS = [
  {
    name: 'flowbrowser-usage-guide',
    description: '获取「火狐多账户管理」的完整 AI 操作手册与参数规范'
  }
];

export const MCP_TOOLS = [
  {
    name: 'bam_get_status',
    description: '获取「火狐多账户管理」本机在线状态、Flow/Colab/RunningHub/Dola 四平台账号池可用数与积分、当前队列及长任务概览。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'bam_list_accounts',
    description: '列出指定平台（flow / colab / dola / runninghub / all）的脱敏虚拟账号明细、积分、健康状态及 Colab 热运行时。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['all', 'flow', 'colab', 'dola', 'runninghub', 'containers'], default: 'all' }
      }
    }
  },
  {
    name: 'bam_manage_accounts',
    description: '管理账号池或 Colab 运行时（启停账号、批量自动登录、刷新积分、启动/安全停止 Colab G4 GPU 运行时）。',
    inputSchema: {
      type: 'object',
      required: ['platform', 'action'],
      properties: {
        platform: { type: 'string', enum: ['flow', 'colab', 'dola', 'runninghub'] },
        action: { type: 'string', enum: ['enable', 'disable', 'login', 'check', 'points', 'startSession', 'stopSession', 'stopAllSessions'] },
        ids: { type: 'array', items: { type: 'string' } }
      }
    }
  },
  {
    name: 'bam_get_schema',
    description: '动态获取当前所有可用平台（Flow, Colab, Dola, RunningHub 等）的最新提交参数结构、支持模型、字段校验规则与状态定义。可调用 bam_get_schema 动态获取最新增软件/平台的完整参数规范。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          description: '可选指定平台标识符（如 flow, colab, dola, runninghub），留空或传 all 则返回全部可用平台'
        }
      }
    }
  },
  {
    name: 'bam_submit_tasks',
    description: '向「火狐多账户管理」提交批量视频生成任务（支持 Flow / Colab / RunningHub / Dola）。提交前必查规则：① Flow 未指定模型时必须让用户在 Omni 1.2 Flash(8s=24点) / Omni 1.1 Flash(8s=12点) / Veo 3.1 - Lite(8s=10点) 中确认，严禁静默默认 1.2；② H3 任务若 Colab 与 RunningHub 两边都有可用账号需让用户确认，只有一边有可用账号则直接提交；③ H3（multi/mv）生成词优化（opt: true）远程控制默认已自动打开，AI 无需询问是否开启优化（仅当用户明确要求原样不优化时才传 opt: false）。参考图/音频支持 https://、gdrive://<id> 或 data: Base64。',
    inputSchema: {
      type: 'object',
      required: ['platform'],
      properties: {
        platform: { type: 'string', enum: ['flow', 'colab', 'dola', 'runninghub'] },
        module: { type: 'string', enum: ['multi', 'mv', 'inf'], description: 'Colab/RunningHub 模块：multi=H3多参考（1~9图），mv=H3数字人（无段数上限），inf=Inf数字人（仅 RunningHub，单图对口型）' },
        batchName: { type: 'string', description: '批次或作品名称' },
        model: { type: 'string', description: 'Flow（Omni 1.2 Flash | Omni 1.1 Flash | Veo 3.1 - Lite）或 Dola（Seedance 2.0 Fast | Seedance 2.5）模型名；Flow 未指定时须向用户确认' },
        aspect: { type: 'string', default: '9:16' },
        duration: { type: ['string', 'number'] },
        res: { type: 'number', description: 'Colab/RunningHub H3 分辨率 MP (0.6 - 2.0)' },
        plus: { type: 'boolean', default: false, description: '仅 RunningHub 可选：VIP 加速节点（默认 false，未经用户明确要求严禁设为 true）' },
        audio: { type: 'string', description: 'H3数字人/Inf数字人外部音频 URL 或 Google Drive 链接（与 tts 二选一）' },
        tts: {
          type: 'object',
          description: '内置 Gemini TTS 合成配音（mv / inf 模块可用）',
          properties: {
            text: { type: 'string', description: '口播台词原文' },
            language: { type: 'string', default: 'vi', description: '语种代码，如 vi/pt/en/fr/ar/sw/zh' },
            voice: { type: 'string', default: 'Kore', description: '内置音色名称（如 Kore / Erinome）' },
            style: { type: 'string', description: '选填：声音/情绪/语速风格指令' }
          }
        },
        opt: {
          type: 'boolean',
          default: true,
          description: '仅 Colab/RunningHub H3（multi/mv）专属生成词优化开关：远程控制默认 true 已自动打开（无需询问用户是否开启，仅用户明确要求原样不优化时传 false）；Flow/Dola/Inf 无此项。'
        },
        deliveryMode: {
          type: 'string',
          enum: ['cloud', 'both', 'local'],
          description: '可选：cloud=仅返回云端临时直链；both=云端直链+本机下载；local=仅存本机。未传时使用用户在管理器设置里的默认配置。'
        },
        uploadToDrive: { type: 'boolean' },
        driveFolder: { type: 'string', description: '可选 Google 网盘子目录' },
        segments: {
          type: 'array',
          items: {
            type: 'object',
            required: ['prompt'],
            properties: {
              name: { type: 'string' },
              prompt: { type: 'string', description: '画面/分镜提示词' },
              image: { type: 'string', description: '单张/图1 URL' },
              endImage: { type: 'string', description: 'Flow 尾帧图2 URL（footage="帧" 时可用）' },
              images: { type: 'array', items: { type: 'string' }, description: '参考图 URL 数组（Flow 1~4 张，H3 multi 1~9 张，H3 mv 每段 1~6 张）' },
              footage: { type: 'string', enum: ['帧', '素材'] },
              start: { type: 'number', description: 'H3 mv 分段起始秒数' },
              end: { type: 'number', description: 'H3 mv 分段结束秒数' },
              duration: { type: ['string', 'number'] }
            }
          }
        }
      }
    }
  },
  {
    name: 'bam_get_tasks',
    description: '查询远程批次或任务进度（严格隔离本机任务），获取成品云端临时直链 (cloudVideoUrl) 或网盘链接 (driveViewUrl)。支持 waitSeconds 长轮询。',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: { type: 'string' },
        taskIds: { type: 'string', description: '逗号分隔的任务 ID' },
        platform: { type: 'string', enum: ['all', 'flow', 'colab', 'dola', 'runninghub'] },
        status: { type: 'string', enum: ['all', 'queued', 'running', 'done', 'failed'] },
        waitSeconds: { type: 'number', description: '最多等待秒数 (0 - 20)' },
        limit: { type: 'number', default: 100 }
      }
    }
  },
  {
    name: 'bam_manage_tasks',
    description: '控制远程任务队列：失败重试、批量重试、按任务/已完成一键重新生成 (regenerate)、暂停、继续、单条或整批取消 (cancel/cancelBatch)、清除已完成、手动触发传网盘、修改提示词重跑、远程开关队列。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['retry', 'retryBatch', 'regenerate', 'cancel', 'cancelBatch', 'pause', 'unpause', 'remove', 'setPrompt', 'uploadDrive', 'setRunning', 'clearDone'] },
        id: { type: 'string' },
        batchId: { type: 'string' },
        prompt: { type: 'string' },
        opt: { type: 'boolean', description: '仅 setPrompt / regenerate 可选：重设 H3 生成词优化开关' },
        retry: { type: 'boolean', description: '仅 setPrompt 可选：改完词后是否立即重新排队' },
        driveFolder: { type: 'string' },
        running: { type: 'boolean' },
        force: { type: 'boolean' }
      }
    }
  },
  {
    name: 'bam_create_long_task',
    description: '创建长任务目标（自动分批投递、偶发失败自动重试、自动拉起 Colab、跑完汇总全部成片链接）或常驻定时任务（everyMinutes / dailyAt）。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['mission', 'schedule'], default: 'mission' },
        name: { type: 'string' },
        deliveryMode: { type: 'string', enum: ['cloud', 'both', 'local'], default: 'cloud' },
        uploadToDrive: { type: 'boolean', default: true },
        driveFolder: { type: 'string' },
        maxRetries: { type: 'number', default: 2 },
        autoStartColab: { type: 'boolean', default: false },
        watchBatchIds: { type: 'array', items: { type: 'string' } },
        batches: { type: 'array', items: { type: 'object' } },
        everyMinutes: { type: 'number', description: '常驻定时任务间隔分钟数' },
        dailyAt: { type: 'string', description: '每日定时执行时间 HH:MM' },
        batchTemplate: { type: 'object' }
      }
    }
  },
  {
    name: 'bam_get_long_tasks',
    description: '查询长任务与常驻定时任务的执行进度、自动重试次数及最终交付视频清单 (deliverables)。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        mode: { type: 'string', enum: ['mission', 'schedule'] },
        status: { type: 'string', enum: ['all', 'running', 'paused', 'completed', 'failed', 'cancelled'] }
      }
    }
  },
  {
    name: 'bam_manage_long_task',
    description: '暂停、恢复、取消、立即触发或删除长任务/常驻任务，或开启全局常驻自动失败重试看护。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['pause', 'resume', 'cancel', 'remove', 'runNow', 'setAutoHeal'] },
        id: { type: 'string' },
        cancelSubtasks: { type: 'boolean' },
        autoHealGlobal: { type: 'boolean' }
      }
    }
  },
  {
    name: 'bam_get_logs',
    description: '读取远程沙盒脱敏运行日志与远程任务诊断信息用于排查异常（零本机路径、零账号隐私泄漏）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', default: 60 }
      }
    }
  },
  {
    name: 'bam_synthesize_tts',
    description: '调用本机内置 Gemini TTS 合成口播配音，并以 Cloudflare 私人云瞬态中继音频链接 (cloudAudioUrl / dataUrl) 返回，供 Colab 数字人直接复用。',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: '需要配音的口播文案（最长 5000 字）' },
        voice: { type: 'string', default: 'Kore', description: '配音音色名称（默认 Kore）' },
        style: { type: 'string', description: '可选情绪/语速风格要求' }
      }
    }
  },
  {
    name: 'bam_videokit_get_hub',
    description: '读取本机 VideoKit 云端中控台（/videokit）已保存的「每日工程（Google Drive 日期贴）」列表与远程 API Key 池摘要。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'bam_videokit_update_hub',
    description: '向 VideoKit 云端中控台（/videokit）推送/发布 v2.0 工程 JSON (publish_project)、管理每日工程条目 (add_project / remove_project / clear_projects / replace_projects) 或更新远程 API Key 池；推送后用户本机 VideoKit 启动或点同步即可自动拉取加载。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['add_project', 'publish_project', 'remove_project', 'clear_projects', 'replace_projects', 'add_daily_project', 'delete_daily_project', 'update_config'],
          description: '操作类型：publish_project 直接内联发布 v2.0 工程 JSON 并生成免密直链；add_project/remove_project/clear_projects/replace_projects 管理工程列表；update_config 更新配置'
        },
        title: { type: 'string', description: '工程标题（publish_project / add_project 可用）' },
        date: { type: 'string', description: '工程日期 YYYY-MM-DD（publish_project / add_project 可用）' },
        url: { type: 'string', description: '外部工程链接（add_project / remove_project 可用）' },
        note: { type: 'string', description: '工程备注说明' },
        material_folder_hint: { type: 'string', description: '本地素材文件夹提示名' },
        projectData: {
          type: ['object', 'string'],
          description: '当 action=publish_project 时传入：VideoKit v2.0 工程 JSON 对象或 JSON 字符串'
        },
        project: {
          type: 'object',
          description: '当 action=add_project / add_daily_project 时传入：{ date, title, url, note, material_folder_hint }',
          properties: {
            id: { type: 'string' },
            date: { type: 'string' },
            title: { type: 'string' },
            url: { type: 'string' },
            note: { type: 'string' },
            material_folder_hint: { type: 'string' }
          }
        },
        id: { type: 'string', description: '当 action=remove_project / delete_daily_project 时要删除的工程 id' },
        index: { type: 'number', description: '可选按索引删除工程' },
        projects: { type: 'array', items: { type: 'object' }, description: '当 action=replace_projects 时替换的工程列表' },
        primary_transcription: { type: 'string', enum: ['groq', 'gladia', 'deepgram'] },
        gemini_model: { type: 'string' },
        daily_projects: { type: 'array', items: { type: 'object' } }
      }
    }
  }
];

const EPHEMERAL_MEDIA_TTL_MS = 45 * 60 * 1000; // 45-minute ephemeral media relay TTL

function corsHeaders(allowCors = true) {
  const base = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
  if (!allowCors) return base;
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
    ...base
  };
}

function jsonResp(data, status = 200, extraHeaders = {}, allowCors = true) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(allowCors),
      ...extraHeaders
    }
  });
}

async function timingSafeSecretEq(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(sa)),
    crypto.subtle.digest('SHA-256', enc.encode(sb))
  ]);
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(da, db);
  }
  const ua = new Uint8Array(da);
  const ub = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

function timingSafeEq(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Base64Url(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function isSelfProvisionedKey(tok) {
  return /^fbk_[0-9a-f]{32,128}$/i.test(String(tok || '').trim());
}

async function deriveRoomName(tok) {
  const digest = await sha256Hex('flowbrowser-room-v1:' + String(tok || '').trim().toLowerCase());
  return 'room_' + digest.slice(0, 40);
}

function isValidRoomName(roomName) {
  return roomName === 'singleton' || /^room_[0-9a-f]{40}$/.test(String(roomName || ''));
}

const ALLOWED_DRIVE_UPLOAD_HOSTS = new Set([
  'googleapis.com',
  'www.googleapis.com',
  'script.google.com',
  'script.googleusercontent.com'
]);
const MAX_TRANSFER_BYTES = 300 * 1024 * 1024;
// 安全修复（L13）：流式读取并累计字节数，超限取消上游。无 body 流时回退 arrayBuffer 后复核。
async function readBodyCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new Error(`响应大小超出安全上限（${Math.round(maxBytes / (1024 * 1024))} MiB）`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (_) {}
      throw new Error(`响应大小超出安全上限（${Math.round(maxBytes / (1024 * 1024))} MiB）`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out.buffer;
}
let ephemeralOAuthSecret = '';

function sanitizeJsonPayload(val, depth = 0) {
  if (depth > 20 || val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(v => sanitizeJsonPayload(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = sanitizeJsonPayload(v, depth + 1);
  }
  return out;
}

const MAX_RPC_JSON_BYTES = 10 * 1024 * 1024;
async function readBoundedJson(request, maxBytes = MAX_RPC_JSON_BYTES) {
  const cl = Number(request.headers.get('Content-Length') || 0);
  if (cl > maxBytes) {
    const e = new Error('Payload Too Large');
    e.status = 413;
    throw e;
  }
  const raw = await request.text();
  if (raw.length > maxBytes || new TextEncoder().encode(raw).byteLength > maxBytes) {
    const e = new Error('Payload Too Large');
    e.status = 413;
    throw e;
  }
  if (!raw.trim()) return {};
  return sanitizeJsonPayload(JSON.parse(raw));
}

function isBlockedWorkerHost(hostname, selfHost = '') {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (selfHost && h === String(selfHost).trim().toLowerCase().replace(/\.+$/, '')) return true;
  if (
    h === 'localhost'
    || h.endsWith('.localhost')
    || h.endsWith('.local')
    || h.endsWith('.internal')
    || h.endsWith('.lan')
    || h.endsWith('.home')
    || h.endsWith('.corp')
    || h.endsWith('.localdomain')
  ) return true;
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
  if (
    h === '::'
    || h === '::1'
    || /^(?:0+:){7}0+$/.test(h)
    || h === '0:0:0:0:0:0:0:1'
    || /^::ffff:/i.test(h)
    || /^(?:[0:]+:)?ffff:/i.test(h)
    || /^f[cd][0-9a-f]{0,2}:/i.test(h)
    || /^fe[89ab][0-9a-f]:/i.test(h)
  ) return true;
  const parts4 = h.split('.');
  if (parts4.length === 4 && parts4.every(p => /^(?:0[0-7]*|0x[0-9a-f]+|\d+)$/i.test(p))) {
    const nums = parts4.map(p => (/^0x/i.test(p) ? parseInt(p, 16) : /^0\d+$/.test(p) ? parseInt(p, 8) : parseInt(p, 10)));
    if (nums.some(n => !Number.isFinite(n) || n < 0 || n > 255)) return true;
    const [a, b] = nums;
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
  }
  return false;
}

function isAllowedDriveUploadUrl(rawUrl) {
  if (!rawUrl) return true;
  let u;
  try { u = new URL(String(rawUrl)); } catch (_) { return false; }
  return u.protocol === 'https:' && ALLOWED_DRIVE_UPLOAD_HOSTS.has(u.hostname.toLowerCase());
}

const ALLOWED_OAUTH_REDIRECT_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  'chatgpt.com',
  'chat.openai.com',
  'claude.ai',
  'cursor.sh',
  'cursor.com',
  'vscode.dev',
  'github.dev',
  'www.cursor.com',
  'auth.openai.com'
]);
// 安全修复（L7）：不再按可托管子域后缀放行重定向（如 *.google.com / *.cloudflare.com
// 下任意用户可托管页面都能接走授权码），只允许下方精确主机名单 + 本机回环。
// 主流 MCP 客户端（ChatGPT / Claude / Cursor / VS Code）均在名单内；新客户端需在此登记精确主机。
const ALLOWED_OAUTH_REDIRECT_SUFFIXES = [];

function isValidOAuthRedirectUri(rawUri, selfHost = '') {
  if (!rawUri) return false;
  let u;
  try { u = new URL(String(rawUri)); } catch (_) { return false; }
  const host = u.hostname.toLowerCase();
  if (u.protocol === 'http:') {
    return host === '127.0.0.1' || host === 'localhost';
  }
  if (u.protocol === 'https:') {
    if (isBlockedWorkerHost(host, selfHost)) return false;
    if (ALLOWED_OAUTH_REDIRECT_HOSTS.has(host)) return true;
    return ALLOWED_OAUTH_REDIRECT_SUFFIXES.some(sfx => host.endsWith(sfx));
  }
  return false;
}

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeDecodeUri(s) {
  try { return decodeURIComponent(String(s || '')); } catch (_) { return String(s || ''); }
}

async function putDriveChunkWithRetry(driveUploadUrl, chunkBuf, offset, end, totalBytes) {
  const byteLen = chunkBuf.byteLength;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const putRes = await fetch(driveUploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(byteLen),
          'Content-Range': `bytes ${offset}-${end}/${totalBytes}`
        },
        body: chunkBuf
      });
      if (putRes.status === 200 || putRes.status === 201 || putRes.status === 308) {
        return putRes;
      }
      const errTxt = await putRes.text().catch(() => '');
      lastErr = new Error(`Google Drive 分片直传失败 HTTP ${putRes.status}: ${errTxt.slice(0, 140)}`);
      if (putRes.status !== 429 && putRes.status < 500) {
        throw lastErr;
      }
    } catch (e) {
      lastErr = e;
      if (/HTTP 4(?:00|01|03|04|10)\b/.test(String(e && e.message || ''))) {
        throw e;
      }
    }
    if (attempt < 3) {
      await new Promise(r => setTimeout(r, 800 * attempt));
    }
  }
  throw lastErr || new Error('Google Drive 分片直传失败');
}

async function safeWorkerFetch(targetUrl, init = {}, selfHost = '', maxHops = 4) {
  let cur = String(targetUrl || '');
  for (let hop = 0; hop <= maxHops; hop++) {
    const u = new URL(cur);
    if (u.protocol !== 'https:' || isBlockedWorkerHost(u.hostname, selfHost)) {
      throw new Error(`安全拦截：禁止访问非 HTTPS 或内网地址 (${u.hostname})`);
    }
    const res = await fetch(cur, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (res.body) { try { await res.body.cancel(); } catch (_) {} }
      if (!loc) return res;
      cur = new URL(loc, cur).toString();
      continue;
    }
    return res;
  }
  throw new Error('上游重定向次数过多');
}

async function resolveOAuthSecret(env) {
  const configured = String(env.OAUTH_SIGNING_SECRET || env.MUSE_API_TOKEN || env.BRIDGE_SECRET || '').trim();
  if (configured) return await sha256Hex('flowbrowser-oauth-v2:' + configured);
  if (env.FLOW_HUB) {
    try {
      const stub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName('__sys_oauth__'));
      const r = await stub.fetch(new Request('https://internal/_internal/secret?name=oauthSecret', {
        headers: { 'X-Flow-Internal': '1' }
      }));
      const j = await r.json().catch(() => null);
      if (j?.secret) return j.secret;
    } catch (_) {}
  }
  if (!ephemeralOAuthSecret) {
    const b = new Uint8Array(32);
    crypto.getRandomValues(b);
    ephemeralOAuthSecret = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  }
  return ephemeralOAuthSecret;
}

// 安全修复（L7）：OAuth access token 有效期 90 天→30 天，且带 jti+代次（gen），
// 可经 DO 撤销表单个撤销或整代撤销（撤销全部）。无 jti 的存量旧令牌一律拒绝，
// 重新部署后旧授权失效、客户端需重新走一次 OAuth 授权。
const OAUTH_ACCESS_TTL_MS = 30 * 86400000;
// 安全修复（L8）：URL 场景短期限派生令牌上限 1 小时，scope 仅 videokit。
const DERIVED_TOKEN_MAX_TTL_MS = 3600000;

function oauthSysStub(env) {
  return env.FLOW_HUB ? env.FLOW_HUB.get(env.FLOW_HUB.idFromName('__sys_oauth__')) : null;
}

async function oauthInternal(env, path, body) {
  const stub = oauthSysStub(env);
  if (!stub) return null;
  try {
    return await stub.fetch(new Request('https://internal' + path, {
      method: 'POST',
      headers: { 'X-Flow-Internal': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    })).then(r => r.json()).catch(() => null);
  } catch (_) { return null; }
}

// 校验 OAuth 令牌未被撤销：jti 在撤销表、或代次落后于当前代次（撤销全部后）即拒绝。
// DO 不可用时 fail-closed（拒绝委托令牌，不影响 owner/MCP 密钥直连）。
async function isOAuthTokenRevoked(env, claims) {
  if (!claims?.jti || !Number.isFinite(Number(claims.gen))) return true;
  const r = await oauthInternal(env, '/_internal/oauth-token-check', { jti: String(claims.jti), gen: Number(claims.gen) });
  return !(r && r.ok && !r.revoked);
}

// 安全修复（L8）：派生令牌校验。签名密钥由 owner 主密钥 HMAC 派生（域分离），
// 令牌本身泄露不暴露 owner 密钥；scope 只许 videokit，过期即失效。
async function verifyDerivedToken(env, token) {
  if (!token || !token.startsWith('fbd.')) return null;
  const ownerSecret = String(env.MUSE_API_TOKEN || env.BRIDGE_SECRET || '').trim();
  if (!ownerSecret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const derivedSecret = await sha256Hex('flowbrowser-url-token-v1:' + ownerSecret);
  const expected = await hmacHex(derivedSecret, parts[1]);
  if (!timingSafeEq(expected, parts[2])) return null;
  try {
    const pad = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const data = JSON.parse(atob(pad));
    if (data.scope !== 'videokit') return null;
    if (!Number.isFinite(Number(data.exp)) || Date.now() > Number(data.exp)) return null;
    // 即使签名有效，超长有效期（>1 小时+5 分钟时钟偏差）也拒绝，防生成端误发长命令牌。
    if (Number(data.exp) - Date.now() > DERIVED_TOKEN_MAX_TTL_MS + 300000) return null;
    return data;
  } catch (_) { return null; }
}

async function signJwtLike(secret, payload) {
  const body = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sig = await hmacHex(secret, body);
  return `fbm.${body}.${sig}`;
}

async function verifyJwtLike(secret, token) {
  if (!token || !token.startsWith('fbm.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const expected = await hmacHex(secret, parts[1]);
  if (!timingSafeEq(expected, parts[2])) return null;
  try {
    const pad = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const data = JSON.parse(atob(pad));
    // 安全修复（L17）：exp 缺失或非数字一律拒绝，避免无过期令牌长期有效。
    if (!Number.isFinite(Number(data.exp)) || Date.now() > Number(data.exp)) return null;
    return data;
  } catch (_) {
    return null;
  }
}

async function resolveMuseAuth(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return { ok: false, roomName: '', isOwner: false, kind: 'none', canPublishUpdate: false };
  const token = m[1].trim();
  const apiToken = String(env.MUSE_API_TOKEN || '').trim();
  const bridgeSecret = String(env.BRIDGE_SECRET || '').trim();
  const releasePubToken = String(env.RELEASE_PUBLISH_TOKEN || '').trim();
  const mcpApiKey = String(env.MCP_API_KEY || '').trim();
  const singleTenantOnly = String(env.SINGLE_TENANT_ONLY || '').trim() === '1';
  // 安全修复（L1/L15）：区分凭据种类。owner = 网关主密钥；release = 仅发布更新的
  // RELEASE_PUBLISH_TOKEN（不再等同 owner）；self = 多租户自备 fbk 密钥；
  // oauth = 委托令牌（只允许 MCP 工具路由）。路由层按 kind/isOwner 收口。
  const ownerMatch = Boolean(
    (apiToken && await timingSafeSecretEq(token, apiToken)) ||
    (bridgeSecret && await timingSafeSecretEq(token, bridgeSecret))
  );
  if (ownerMatch) {
    return { ok: true, roomName: isSelfProvisionedKey(token) ? await deriveRoomName(token) : 'singleton', isOwner: true, kind: 'owner', canPublishUpdate: true };
  }
  // 安全修复（L3 三把密钥拆分）：独立 MCP 密钥只许 /mcp 工具路由（等同 OAuth 委托
  // 权限面），房间映射到 owner 房间；不能调 REST/发布更新/VideoKit/bridge。
  if (mcpApiKey && await timingSafeSecretEq(token, mcpApiKey)) {
    const ownerTok = apiToken || bridgeSecret;
    return { ok: true, roomName: isSelfProvisionedKey(ownerTok) ? await deriveRoomName(ownerTok) : 'singleton', isOwner: false, kind: 'mcp', canPublishUpdate: false };
  }
  if (releasePubToken && await timingSafeSecretEq(token, releasePubToken)) {
    return { ok: true, roomName: 'singleton', isOwner: false, kind: 'release', canPublishUpdate: true };
  }
  if (!singleTenantOnly && isSelfProvisionedKey(token)) {
    return { ok: true, roomName: await deriveRoomName(token), isOwner: false, kind: 'self', canPublishUpdate: false };
  }
  // 安全修复（L8）：短期限派生令牌（?token= 场景），只许 /videokit 路由（路由层收口）。
  const derived = await verifyDerivedToken(env, token);
  if (derived) {
    const rm = isValidRoomName(derived.room) ? derived.room : 'singleton';
    return { ok: true, roomName: rm, isOwner: false, kind: 'derived', canPublishUpdate: false };
  }
  const oauthSecret = await resolveOAuthSecret(env);
  const claims = await verifyJwtLike(oauthSecret, token);
  if (claims && claims.scope === 'mcp') {
    // 安全修复（L7）：无 jti 的存量旧令牌拒绝；已撤销（单个/整代）拒绝。
    if (await isOAuthTokenRevoked(env, claims)) {
      return { ok: false, roomName: '', isOwner: false, kind: 'none', canPublishUpdate: false };
    }
    const rm = isValidRoomName(claims.room) ? claims.room : 'singleton';
    return { ok: true, roomName: rm, isOwner: false, kind: 'oauth', canPublishUpdate: false };
  }
  return { ok: false, roomName: '', isOwner: false, kind: 'none', canPublishUpdate: false };
}

async function resolveBridgeAuth(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return { ok: false, roomName: '' };
  const token = m[1].trim();
  const singleTenantOnly = String(env.SINGLE_TENANT_ONLY || '').trim() === '1';
  const bridgeSecret = String(env.BRIDGE_SECRET || '').trim();
  const apiToken = String(env.MUSE_API_TOKEN || '').trim();
  if ((bridgeSecret && await timingSafeSecretEq(token, bridgeSecret)) || (apiToken && await timingSafeSecretEq(token, apiToken))) {
    return { ok: true, roomName: isSelfProvisionedKey(token) ? await deriveRoomName(token) : 'singleton', isOwner: true, kind: 'owner' };
  }
  if (!singleTenantOnly && isSelfProvisionedKey(token)) {
    return { ok: true, roomName: await deriveRoomName(token), isOwner: false, kind: 'self' };
  }
  return { ok: false, roomName: '', isOwner: false, kind: 'none' };
}

function withRoomHeader(request, roomName, auth = null) {
  const headers = new Headers(request.headers);
  headers.set('X-Flow-Room', roomName || 'singleton');
  // 安全修复（L1）：把已校验的凭据种类传给 Durable Object，DO 内据此收口
  // VideoKit 密钥读写与 singleton 同步；调用方自带同名头已在入口剥离。
  headers.set('X-Flow-Owner', auth?.isOwner ? '1' : '0');
  headers.set('X-Flow-Auth-Kind', auth?.kind || 'none');
  return new Request(request, { headers });
}

const VK_KEY_FIELDS = ['groq_keys', 'gladia_keys', 'deepgram_keys', 'gemini_keys', 'gemini_tts_keys', 'elevenlabs_keys'];
function maskVkKeyList(arr) {
  return (Array.isArray(arr) ? arr.map(k => (String(k).length > 8 ? `${String(k).slice(0, 4)}••••${String(k).slice(-4)}` : '••••')) : []);
}
function maskVkData(data) {
  if (!data || typeof data !== 'object') return data;
  const out = { ...data };
  for (const k of VK_KEY_FIELDS) if (Array.isArray(out[k])) out[k] = maskVkKeyList(out[k]);
  return out;
}

// Stream sourceUrl -> Google Drive resumable uploadUrl in 8 MiB chunks AND Cloudflare R2 / Built-in SQLite Cloud Store
async function performCloudTransfer(body, env, originUrl, sqlMediaStore = null, roomName = 'singleton', signFileUrlFn = null, selfHost = '') {
  const { taskId, sourceUrl, fileName, mimeType = 'video/mp4', driveUploadUrl = '', storeInMuseServer = true } = body || {};
  if (!sourceUrl || !/^https:\/\//i.test(sourceUrl)) {
    throw new Error('sourceUrl 必须是有效的 HTTPS 视频地址');
  }
  const srcHost = new URL(sourceUrl).hostname.toLowerCase();
  if (isBlockedWorkerHost(srcHost, selfHost)) {
    throw new Error('sourceUrl 不允许指向本机或内网地址');
  }
  if (driveUploadUrl && !isAllowedDriveUploadUrl(driveUploadUrl)) {
    throw new Error('安全拦截：driveUploadUrl 仅允许指向 Google 官方域名');
  }

  const safeLeaf = String(fileName || 'video.mp4').replace(/[^A-Za-z0-9._-\u4e00-\u9fa5]/g, '_');
  const key = `videos/${taskId || Date.now()}/${safeLeaf}`;
  const r2Key = roomName && roomName !== 'singleton' ? `${roomName}/${key}` : key;
  const useR2 = !!(storeInMuseServer && env.MUSE_FILES);
  const useSql = !!(storeInMuseServer && !useR2 && sqlMediaStore);
  const signUrl = async () => (typeof signFileUrlFn === 'function' ? await signFileUrlFn(key) : '');

  let cloudVideoUrl = '';
  let storageBackend = '';
  let driveUploaded = false;
  let driveMeta = null;
  let totalBytes = 0;

  // Probe upstream size via Range request first for large MP4 streaming
  const probe = await safeWorkerFetch(sourceUrl, { headers: { Range: 'bytes=0-0' } }, selfHost).catch(err => {
    if (/安全拦截|重定向/.test(String(err && err.message || ''))) throw err;
    return null;
  });
  const cr = probe?.headers?.get('content-range') || '';
  const totalMatch = /\/(\d+)$/.exec(cr);
  const supportsRange = probe?.status === 206 && totalMatch && Number(totalMatch[1]) > 0;
  if (probe?.body) { try { await probe.body.cancel(); } catch (_) {} }

  if (supportsRange && (driveUploadUrl || useSql || (useR2 && Number(totalMatch[1]) > 64 * 1024 * 1024))) {
    totalBytes = Number(totalMatch[1]);
    if (totalBytes > MAX_TRANSFER_BYTES) {
      throw new Error(`视频大小超出安全传输上限（${Math.round(MAX_TRANSFER_BYTES / (1024 * 1024))} MiB）`);
    }
    const canMultipartR2 = Boolean(useR2 && totalBytes > 95 * 1024 * 1024 && typeof env.MUSE_FILES.createMultipartUpload === 'function');
    const r2Chunks = (useR2 && !canMultipartR2 && totalBytes <= 95 * 1024 * 1024) ? [] : null;
    const canSaveSql = Boolean((useSql || (useR2 && !canMultipartR2 && !r2Chunks && sqlMediaStore)) && totalBytes <= MAX_SQLITE_SINGLE_BYTES);
    let sqlChunkIdx = 0;
    let sqlStarted = false;
    let r2Multipart = null;
    const r2Parts = [];

    try {
      if (canMultipartR2) {
        r2Multipart = await env.MUSE_FILES.createMultipartUpload(r2Key, { httpMetadata: { contentType: mimeType } });
      } else if (canSaveSql) {
        sqlMediaStore.beginWrite(key, totalBytes);
        sqlStarted = true;
      }

      let offset = 0;
      let partNo = 1;
      while (offset < totalBytes) {
        const end = Math.min(offset + CHUNK_8MB, totalBytes) - 1;
        const expectedLen = end - offset + 1;
        const partRes = await safeWorkerFetch(sourceUrl, { headers: { Range: `bytes=${offset}-${end}` } }, selfHost);
        if (partRes.status !== 206 && !partRes.ok) {
          throw new Error(`拉取上游视频分片失败 HTTP ${partRes.status}`);
        }
        const buf = await readBodyCapped(partRes, expectedLen);
        if (buf.byteLength !== expectedLen) {
          throw new Error(`上游分片长度不符（期望 ${expectedLen}，实际 ${buf.byteLength}）`);
        }
        if (r2Multipart) {
          const uploadedPart = await r2Multipart.uploadPart(partNo++, buf);
          r2Parts.push(uploadedPart);
        } else if (r2Chunks) {
          r2Chunks.push(buf);
        } else if (canSaveSql) {
          sqlChunkIdx = sqlMediaStore.appendBuffer(key, buf, sqlChunkIdx);
        }

        if (driveUploadUrl) {
          const putRes = await putDriveChunkWithRetry(driveUploadUrl, buf, offset, end, totalBytes);
          if (putRes.status === 200 || putRes.status === 201) {
            driveMeta = await putRes.json().catch(() => ({}));
            driveUploaded = true;
          }
        }
        offset = end + 1;
      }

      if (r2Multipart) {
        await r2Multipart.complete(r2Parts);
        r2Multipart = null;
        cloudVideoUrl = await signUrl();
        storageBackend = 'r2';
      } else if (r2Chunks && env.MUSE_FILES) {
        const merged = new Blob(r2Chunks, { type: mimeType });
        await env.MUSE_FILES.put(r2Key, merged, { httpMetadata: { contentType: mimeType } });
        cloudVideoUrl = await signUrl();
        storageBackend = 'r2';
      } else if (canSaveSql) {
        sqlMediaStore.commitWrite(key, mimeType, totalBytes);
        sqlStarted = false;
        cloudVideoUrl = await signUrl();
        storageBackend = 'do-sqlite';
      }
    } catch (streamErr) {
      if (sqlStarted && sqlMediaStore?.abortWrite) {
        sqlMediaStore.abortWrite(key);
      }
      if (r2Multipart && typeof r2Multipart.abort === 'function') {
        try { await r2Multipart.abort(); } catch (_) {}
      }
      throw streamErr;
    }
  } else {
    // Single-stream fetch for smaller files or non-Range servers
    const fullRes = await safeWorkerFetch(sourceUrl, {}, selfHost);
    if (!fullRes.ok) throw new Error(`拉取上游视频失败 HTTP ${fullRes.status}`);
    // 安全修复（L13）：transfer 流式截断——先按 Content-Length 预检，再逐块累计，
    // 超过上限立即取消上游读取，不再整段缓冲后才判大小（防内存耗尽）。
    if (Number(fullRes.headers.get('content-length') || 0) > MAX_TRANSFER_BYTES) {
      try { await fullRes.body?.cancel(); } catch (_) {}
      throw new Error(`视频大小超出安全传输上限（${Math.round(MAX_TRANSFER_BYTES / (1024 * 1024))} MiB）`);
    }
    const fullBuf = await readBodyCapped(fullRes, MAX_TRANSFER_BYTES);
    totalBytes = fullBuf.byteLength;
    if (!(totalBytes > 0)) throw new Error('上游视频大小为 0');
    if (totalBytes > MAX_TRANSFER_BYTES) {
      throw new Error(`视频大小超出安全传输上限（${Math.round(MAX_TRANSFER_BYTES / (1024 * 1024))} MiB）`);
    }

    if (useR2) {
      await env.MUSE_FILES.put(r2Key, fullBuf, { httpMetadata: { contentType: mimeType } });
      cloudVideoUrl = await signUrl();
      storageBackend = 'r2';
    } else if (useSql && totalBytes <= MAX_SQLITE_SINGLE_BYTES) {
      let sqlCommitted = false;
      try {
        sqlMediaStore.beginWrite(key, totalBytes);
        sqlMediaStore.appendBuffer(key, fullBuf, 0);
        sqlMediaStore.commitWrite(key, mimeType, totalBytes);
        sqlCommitted = true;
        cloudVideoUrl = await signUrl();
        storageBackend = 'do-sqlite';
      } finally {
        if (!sqlCommitted && sqlMediaStore?.abortWrite) {
          sqlMediaStore.abortWrite(key);
        }
      }
    }

    if (driveUploadUrl) {
      let offset = 0;
      while (offset < totalBytes) {
        const end = Math.min(offset + CHUNK_8MB, totalBytes) - 1;
        const slice = fullBuf.slice(offset, end + 1);
        const putRes = await putDriveChunkWithRetry(driveUploadUrl, slice, offset, end, totalBytes);
        if (putRes.status === 200 || putRes.status === 201) {
          driveMeta = await putRes.json().catch(() => ({}));
          driveUploaded = true;
        }
        offset = end + 1;
      }
    }
  }

  return {
    ok: true,
    bytes: totalBytes,
    cloudVideoUrl,
    storageBackend,
    driveUploaded,
    driveMeta
  };
}

export class FlowBrowserHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.pendingRpc = new Map(); // id -> { req, resolve, timer }
    this.bridgeWaiters = new Set(); // resolve(requests)
    this.lastBridgeSeenAt = 0;
    this.lastSnapshot = null;
    this._memSecrets = {};

    if (ctx.storage?.sql) {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv_state (k TEXT PRIMARY KEY, v TEXT);
        CREATE TABLE IF NOT EXISTS offline_queue (id TEXT PRIMARY KEY, payload TEXT, created_at INTEGER);
        CREATE TABLE IF NOT EXISTS video_files (key TEXT PRIMARY KEY, mime_type TEXT, size INTEGER, created_at INTEGER);
        CREATE TABLE IF NOT EXISTS video_chunks (key TEXT, idx INTEGER, data BLOB, PRIMARY KEY (key, idx));
        CREATE TABLE IF NOT EXISTS oauth_failures (ip TEXT PRIMARY KEY, count INTEGER, reset_at INTEGER);
        CREATE TABLE IF NOT EXISTS used_jti (jti TEXT PRIMARY KEY, exp INTEGER);
        CREATE TABLE IF NOT EXISTS revoked_jti (jti TEXT PRIMARY KEY, exp INTEGER);
        CREATE TABLE IF NOT EXISTS oauth_tokens (jti TEXT PRIMARY KEY, room TEXT, gen INTEGER, issued_at INTEGER, exp INTEGER);
        CREATE TABLE IF NOT EXISTS software_update_blobs (slot TEXT, idx INTEGER, data BLOB, PRIMARY KEY (slot, idx));
      `);
      try {
        const rows = [...ctx.storage.sql.exec(`SELECT k, v FROM kv_state WHERE k IN ('lastSnapshot', 'lastBridgeSeenAt')`)];
        for (const r of rows) {
          if (r.k === 'lastSnapshot' && r.v) this.lastSnapshot = JSON.parse(r.v);
          if (r.k === 'lastBridgeSeenAt' && r.v) this.lastBridgeSeenAt = Number(r.v) || 0;
        }
      } catch (_) {}
    }
  }

  getOrCreateSecret(name) {
    if (this._memSecrets[name]) return this._memSecrets[name];
    const sql = this.ctx.storage?.sql;
    if (sql) {
      try {
        const row = [...sql.exec(`SELECT v FROM kv_state WHERE k = ?`, name)][0];
        if (row && typeof row.v === 'string' && /^[0-9a-f]{64}$/i.test(row.v)) {
          this._memSecrets[name] = row.v;
          return row.v;
        }
      } catch (_) {}
    }
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const fresh = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
    this._memSecrets[name] = fresh;
    if (sql) {
      try {
        sql.exec(`INSERT OR REPLACE INTO kv_state (k, v) VALUES (?, ?)`, name, fresh);
      } catch (_) {}
    }
    return fresh;
  }

  async buildRoomSignedFileUrl(originUrl, key, roomName = 'singleton') {
    const exp = Date.now() + EPHEMERAL_MEDIA_TTL_MS;
    const rn = roomName || 'singleton';
    const secret = this.getOrCreateSecret('fileSecret');
    const sig = await hmacHex(secret, `${rn}|${key}|${exp}`);
    const encodedKey = key.split('/').map(encodeURIComponent).join('/');
    return rn === 'singleton'
      ? `${originUrl}/files/${encodedKey}?exp=${exp}&sig=${sig}`
      : `${originUrl}/files/${encodedKey}?room=${encodeURIComponent(rn)}&exp=${exp}&sig=${sig}`;
  }

  async verifyRoomFileRequest(request, key, roomParam = 'singleton') {
    const u = new URL(request.url);
    const headerRoom = request.headers.get('X-Flow-Room') || 'singleton';
    if (roomParam !== headerRoom || !isValidRoomName(roomParam)) return false;
    const exp = Number(u.searchParams.get('exp') || 0);
    const sig = u.searchParams.get('sig') || '';
    if (!exp || Date.now() > exp || !sig) return false;
    const secret = this.getOrCreateSecret('fileSecret');
    const expected = await hmacHex(secret, `${roomParam}|${key}|${exp}`);
    return timingSafeEq(sig, expected);
  }

  getSqlMediaStore() {
    const sql = this.ctx.storage?.sql;
    if (!sql) return null;
    return {
      beginWrite: (key, incomingBytes) => {
        const expireBefore = Date.now() - EPHEMERAL_MEDIA_TTL_MS;
        const expired = [...sql.exec(`SELECT key FROM video_files WHERE created_at < ?`, expireBefore)];
        for (const r of expired) {
          sql.exec(`DELETE FROM video_chunks WHERE key = ?`, r.key);
          sql.exec(`DELETE FROM video_files WHERE key = ?`, r.key);
        }
        sql.exec(`DELETE FROM video_chunks WHERE key = ?`, key);
        sql.exec(`DELETE FROM video_files WHERE key = ?`, key);

        let curSum = Number([...sql.exec(`SELECT COALESCE(SUM(size), 0) AS s FROM video_files`)][0]?.s || 0);
        while (curSum + incomingBytes > MAX_SQLITE_MEDIA_BYTES) {
          const oldest = [...sql.exec(`SELECT key, size FROM video_files ORDER BY created_at ASC LIMIT 1`)][0];
          if (!oldest) break;
          sql.exec(`DELETE FROM video_chunks WHERE key = ?`, oldest.key);
          sql.exec(`DELETE FROM video_files WHERE key = ?`, oldest.key);
          curSum = Math.max(0, curSum - Number(oldest.size || 0));
        }
      },
      appendBuffer: (key, arrayBuf, startIdx = 0) => {
        const bytes = new Uint8Array(arrayBuf);
        let idx = startIdx;
        for (let off = 0; off < bytes.byteLength; off += SQLITE_CHUNK_BYTES) {
          const slice = bytes.subarray(off, Math.min(off + SQLITE_CHUNK_BYTES, bytes.byteLength));
          sql.exec(`INSERT OR REPLACE INTO video_chunks (key, idx, data) VALUES (?, ?, ?)`, key, idx, slice);
          idx++;
        }
        return idx;
      },
      commitWrite: (key, mimeType, totalBytes) => {
        sql.exec(
          `INSERT OR REPLACE INTO video_files (key, mime_type, size, created_at) VALUES (?, ?, ?, ?)`,
          key,
          mimeType || 'video/mp4',
          totalBytes,
          Date.now()
        );
      },
      abortWrite: (key) => {
        try {
          sql.exec(`DELETE FROM video_chunks WHERE key = ?`, key);
          sql.exec(`DELETE FROM video_files WHERE key = ?`, key);
        } catch (_) {}
      }
    };
  }

  serveSqlFile(request, key) {
    const sql = this.ctx.storage?.sql;
    if (!sql) return jsonResp({ ok: false, error: 'SQLite storage unavailable' }, 404);
    const meta = [...sql.exec(`SELECT mime_type, size FROM video_files WHERE key = ?`, key)][0];
    if (!meta) return jsonResp({ ok: false, error: 'File not found' }, 404);

    const totalSize = Number(meta.size || 0);
    const mimeType = String(meta.mime_type || 'video/mp4');
    const rangeHdr = request.headers.get('Range') || '';
    const rm = /^bytes=(\d+)-(\d*)$/i.exec(rangeHdr.trim());

    let rangeStart = 0;
    let rangeEnd = Math.max(0, totalSize - 1);
    let isPartial = false;
    if (rm && totalSize > 0) {
      const reqStart = Number(rm[1]);
      const reqEnd = rm[2] ? Number(rm[2]) : totalSize - 1;
      if (reqStart >= totalSize || (rm[2] && reqEnd < reqStart)) {
        const unsatHeaders = new Headers(corsHeaders());
        unsatHeaders.set('Content-Range', `bytes */${totalSize}`);
        return new Response(null, { status: 416, headers: unsatHeaders });
      }
      rangeStart = reqStart;
      rangeEnd = Math.min(reqEnd, totalSize - 1);
      isPartial = true;
    }

    const contentLen = totalSize > 0 ? (rangeEnd - rangeStart + 1) : 0;
    const headers = new Headers(corsHeaders());
    headers.set('Content-Type', mimeType);
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Content-Length', String(contentLen));
    if (isPartial) {
      headers.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
    }
    if (request.method === 'HEAD' || contentLen === 0) {
      return new Response(null, { status: isPartial ? 206 : 200, headers });
    }

    const firstIdx = Math.floor(rangeStart / SQLITE_CHUNK_BYTES);
    const lastIdx = Math.floor(rangeEnd / SQLITE_CHUNK_BYTES);
    let curIdx = firstIdx;
    const stream = new ReadableStream({
      pull(controller) {
        if (curIdx > lastIdx) {
          controller.close();
          return;
        }
        const row = [...sql.exec(`SELECT data FROM video_chunks WHERE key = ? AND idx = ?`, key, curIdx)][0];
        if (!row || !row.data) {
          controller.close();
          return;
        }
        const chunk = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
        const globalChunkStart = curIdx * SQLITE_CHUNK_BYTES;
        const s = curIdx === firstIdx ? (rangeStart - globalChunkStart) : 0;
        const e = curIdx === lastIdx ? (rangeEnd - globalChunkStart + 1) : chunk.byteLength;
        controller.enqueue((s > 0 || e < chunk.byteLength) ? chunk.subarray(s, e) : chunk);
        curIdx++;
      }
    });
    return new Response(stream, { status: isPartial ? 206 : 200, headers });
  }

  loadKv(k, fallback = '') {
    if (!this.ctx.storage?.sql) return fallback;
    try {
      const row = [...this.ctx.storage.sql.exec(`SELECT v FROM kv_state WHERE k = ?`, k)][0];
      return row && row.v !== undefined ? row.v : fallback;
    } catch (_) {
      return fallback;
    }
  }

  saveKv(k, val) {
    if (!this.ctx.storage?.sql) return;
    try {
      this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO kv_state (k, v) VALUES (?, ?)`, k, typeof val === 'string' ? val : JSON.stringify(val));
    } catch (_) {}
  }

  deleteKv(k) {
    if (!this.ctx.storage?.sql) return;
    try {
      this.ctx.storage.sql.exec(`DELETE FROM kv_state WHERE k = ?`, k);
    } catch (_) {}
  }

  enqueueOffline(id, reqObj) {
    if (!this.ctx.storage?.sql) return false;
    const expireBefore = Date.now() - EPHEMERAL_MEDIA_TTL_MS;
    this.ctx.storage.sql.exec(`DELETE FROM offline_queue WHERE created_at < ?`, expireBefore);
    this.ctx.storage.sql.exec(`INSERT INTO offline_queue (id, payload, created_at) VALUES (?, ?, ?)`, id, JSON.stringify(reqObj), Date.now());
    return true;
  }

  drainOfflineQueue() {
    if (!this.ctx.storage?.sql) return [];
    const expireBefore = Date.now() - EPHEMERAL_MEDIA_TTL_MS;
    this.ctx.storage.sql.exec(`DELETE FROM offline_queue WHERE created_at < ?`, expireBefore);
    const rows = [...this.ctx.storage.sql.exec(`SELECT id, payload FROM offline_queue ORDER BY created_at ASC LIMIT 20`)];
    if (rows.length) {
      for (const r of rows) {
        this.ctx.storage.sql.exec(`DELETE FROM offline_queue WHERE id = ?`, r.id);
      }
    }
    return rows.map(r => JSON.parse(r.payload));
  }

  offlineQueueCount() {
    if (!this.ctx.storage?.sql) return 0;
    const rows = [...this.ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM offline_queue`)];
    return Number(rows[0]?.c || 0);
  }

  isBridgeOnline() {
    return this.bridgeWaiters.size > 0 || (Date.now() - this.lastBridgeSeenAt < 40000);
  }

  dispatchToBridge(method, path, query = {}, body = {}, timeoutMs = 25000) {
    const id = `rpc_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`; // 安全修复（L17）：随机标识统一走 crypto
    const reqObj = { id, method, path, query, body, source: 'muse' };

    // If home PC is currently offline and this is a batch/long-task submission, persist in offline queue!
    if (!this.isBridgeOnline() && method === 'POST' && ['/api/v1/batches', '/api/v1/tasks', '/api/v1/long-tasks'].includes(path)) {
      if (this.enqueueOffline(id, reqObj)) {
        return Promise.resolve({
          ok: true,
          queuedOffline: true,
          offlineQueueId: id,
          message: '本机「火狐多账户管理」当前离线，已将任务安全存入云端待执行队列；您打开本机浏览器后将自动拉取并开始生成。'
        });
      }
    }

    if (!this.isBridgeOnline() && method === 'GET' && path === '/api/v1/status') {
      return Promise.resolve({
        ok: true,
        bridgeOnline: false,
        lastSeenAt: this.lastBridgeSeenAt ? new Date(this.lastBridgeSeenAt).toISOString() : null,
        offlineQueuedBatches: this.offlineQueueCount(),
        cachedStatus: this.lastSnapshot
      });
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(this.isBridgeOnline() ? '等待本机「火狐多账户管理」响应超时' : '本机「火狐多账户管理」未在线（请确认电脑上已打开火狐多账户管理并连上私人云）'));
      }, timeoutMs);

      this.pendingRpc.set(id, { req: reqObj, dispatched: false, resolve, reject, timer });

      if (this.bridgeWaiters.size > 0) {
        const waiter = this.bridgeWaiters.values().next().value;
        this.bridgeWaiters.delete(waiter);
        const batch = this.collectUndispatched();
        waiter(batch);
      }
    });
  }

  collectUndispatched() {
    const out = this.drainOfflineQueue();
    for (const entry of this.pendingRpc.values()) {
      if (!entry.dispatched) {
        entry.dispatched = true;
        out.push(entry.req);
      }
    }
    return out;
  }

  getLiveAiDocs() {
    if (this.cachedAiDocs !== undefined) return this.cachedAiDocs;
    if (!this.ctx || !this.ctx.storage) return null;
    const raw = this.loadKv('liveAiDocs', '');
    if (!raw) {
      this.cachedAiDocs = null;
      return null;
    }
    try {
      this.cachedAiDocs = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (_) {
      this.cachedAiDocs = null;
    }
    return this.cachedAiDocs;
  }

  saveLiveAiDocs(aiDocs, fallbackVersion = '') {
    if (!aiDocs || typeof aiDocs !== 'object' || typeof aiDocs.manual !== 'string' || !aiDocs.manual.trim()) return;
    const clean = {
      version: String(aiDocs.version || fallbackVersion || '1.6.9.2').slice(0, 32),
      updatedAt: Number(aiDocs.updatedAt) || Date.now(),
      syncedAt: Date.now(),
      quickDigest: String(aiDocs.quickDigest || '').slice(0, 2000),
      aiNotes: aiDocs.aiNotes && typeof aiDocs.aiNotes === 'object' ? aiDocs.aiNotes : {},
      manual: String(aiDocs.manual).slice(0, 128 * 1024),
      h3SkillGuide: String(aiDocs.h3SkillGuide || '').slice(0, 128 * 1024)
    };
    this.cachedAiDocs = clean;
    this.saveKv('liveAiDocs', JSON.stringify(clean));
  }

  async callMcpTool(name, args = {}, originUrl = 'https://internal', roomName = 'singleton', auth = null) {
    const liveDocs = this.getLiveAiDocs();
    switch (name) {
      case 'bam_get_status': {
        const data = await this.dispatchToBridge('GET', '/api/v1/status', {}, {}, 15000);
        return {
          bridgeOnline: this.isBridgeOnline(),
          offlineQueuedBatches: this.offlineQueueCount(),
          clientVersion: liveDocs?.version || data?.version || '1.6.9.2',
          aiDocsSyncedAt: liveDocs?.syncedAt || 0,
          ...(liveDocs?.aiNotes ? { aiNotes: liveDocs.aiNotes } : {}),
          ...data,
          usageHints: {
            platforms: 'flow (Omni 1.2 Flash 8s=24点 / Omni 1.1 Flash 8s=12点 / Veo 3.1 - Lite 8s=10点) | colab (multi H3多参考 1-9图 / mv H3数字人无段数上限，排队自动开机) | runninghub (multi H3多参考 / mv H3数字人 / inf Inf数字人) | dola (Seedance 2.0 Fast / 2.5)',
            confirmationPolicy: 'Flow 未指定模型时必须先向用户确认；H3 任务先查账号池，若 Colab 与 RunningHub 两边都有可用账号则询问用户，只有一边可用则直接提交；H3 生成词优化 (opt: true) 默认已开启无需询问。',
            remoteMediaRule: '远程模式下图片/音频仅支持 https:// 公网链接、Google Drive 分享链接 (gdrive://<id>) 或 data: Base64，严禁传 C:\\ 本地路径',
            deliveryNotice: '成片生成后返回临时下载直链 (cloudVideoUrl，45 分钟有效，激活 v1.6.9.2 后即可跳过本机下载)；拿到视频后由远程 AI 自行决定直接交付用户或转存外部网盘。',
            ...(liveDocs?.quickDigest ? { latestClientGuideDigest: liveDocs.quickDigest } : {})
          }
        };
      }
      case 'bam_get_schema': {
        const query = {};
        if (args && args.platform) query.platform = String(args.platform);
        return this.dispatchToBridge('GET', '/api/v1/schema', query, {}, 15000);
      }
      case 'bam_list_accounts':
        return this.dispatchToBridge('GET', '/api/v1/accounts', { platform: args.platform || 'all' }, {}, 15000);
      case 'bam_manage_accounts':
        return this.dispatchToBridge('POST', '/api/v1/accounts/action', {}, args, 25000);
      case 'bam_submit_tasks': {
        const payload = {
          ...args,
          ...(args.deliveryMode ? { deliveryMode: args.deliveryMode } : {}),
          ...(args.uploadToDrive !== undefined ? { uploadToDrive: args.uploadToDrive } : {})
        };
        return this.dispatchToBridge('POST', '/api/v1/batches', {}, payload, 90000);
      }
      case 'bam_get_tasks': {
        const waitSec = Math.min(20, Math.max(0, Number(args.waitSeconds || 0)));
        return this.dispatchToBridge('GET', '/api/v1/tasks', { ...args, waitSeconds: waitSec }, {}, (waitSec + 12) * 1000);
      }
      case 'bam_manage_tasks':
        return this.dispatchToBridge('POST', '/api/v1/tasks/action', {}, args, 25000);
      case 'bam_create_long_task': {
        const payload = {
          ...args,
          ...(args.deliveryMode ? { deliveryMode: args.deliveryMode } : {}),
          ...(args.uploadToDrive !== undefined ? { uploadToDrive: args.uploadToDrive } : {})
        };
        return this.dispatchToBridge('POST', '/api/v1/long-tasks', {}, payload, 90000);
      }
      case 'bam_get_long_tasks':
        return this.dispatchToBridge('GET', '/api/v1/long-tasks', args, {}, 15000);
      case 'bam_manage_long_task':
        return this.dispatchToBridge('POST', '/api/v1/long-tasks/action', {}, args, 20000);
      case 'bam_get_logs':
        return this.dispatchToBridge('GET', '/api/v1/logs', { limit: args.limit || 60 }, {}, 15000);
      case 'bam_synthesize_tts':
        return this.dispatchToBridge('POST', '/api/v1/tts', {}, args, 45000);
      case 'bam_videokit_get_hub': {
        const vkUrl = new URL(`${originUrl}/videokit?format=json`);
        const res = await this.handleVideoKitHub(new Request(vkUrl.toString(), {
          method: 'GET',
          headers: { 'X-Flow-Room': roomName || 'singleton', 'X-Flow-Owner': auth?.isOwner ? '1' : '0', 'X-Flow-Auth-Kind': auth?.kind || 'none' }
        }), vkUrl);
        const data = await res.json();
        const maskList = (arr) => (Array.isArray(arr) ? arr.map(k => (String(k).length > 8 ? `${String(k).slice(0, 4)}••••${String(k).slice(-4)}` : '••••')) : []);
        const projList = data.projects || data.daily_projects || [];
        return {
          ok: true,
          updatedAt: data.updatedAt || data.updated_at,
          updated_at: data.updated_at || data.updatedAt,
          primary_transcription: data.primary_transcription,
          gemini_model: data.gemini_model,
          projects: projList,
          daily_projects: projList,
          keySummary: {
            groq: maskList(data.groq_keys),
            gladia: maskList(data.gladia_keys),
            deepgram: maskList(data.deepgram_keys),
            gemini: maskList(data.gemini_keys),
            gemini_tts: maskList(data.gemini_tts_keys),
            elevenlabs: maskList(data.elevenlabs_keys)
          }
        };
      }
      case 'bam_videokit_update_hub': {
        const vkUrl = new URL(`${originUrl}/videokit?format=json`);
        const req = new Request(vkUrl.toString(), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Flow-Room': roomName || 'singleton',
            'X-Flow-Owner': auth?.isOwner ? '1' : '0',
            'X-Flow-Auth-Kind': auth?.kind || 'none'
          },
          body: JSON.stringify(args || {})
        });
        const res = await this.handleVideoKitHub(req, vkUrl);
        const rawOut = await res.json();
        if (rawOut && typeof rawOut === 'object' && rawOut.data && typeof rawOut.data === 'object') {
          const safeData = { ...rawOut.data };
          for (const k of ['groq_keys', 'gladia_keys', 'deepgram_keys', 'gemini_keys', 'gemini_tts_keys', 'elevenlabs_keys']) {
            if (Array.isArray(safeData[k])) {
              safeData[k] = safeData[k].map(x => (String(x).length > 8 ? `${String(x).slice(0, 4)}••••${String(x).slice(-4)}` : '••••'));
            }
          }
          return { ...rawOut, data: safeData };
        }
        return rawOut;
      }
      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }

  async handleJsonRpcOne(msg, originUrl = 'https://internal', roomName = 'singleton', auth = null) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return null; // notification

    try {
      const liveDocs = this.getLiveAiDocs();
      const liveManual = liveDocs?.manual || MUSE_INSTRUCTIONS;
      if (method === 'initialize') {
        const clientVer = params?.protocolVersion || '2025-03-26';
        const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: supported.includes(clientVer) ? clientVer : '2025-03-26',
            capabilities: {
              tools: { listChanged: true },
              resources: { listChanged: true },
              prompts: { listChanged: true }
            },
            serverInfo: {
              name: 'huohu-remote-mcp',
              version: '1.6.9.2',
              ...(liveDocs?.version ? { liveClientVersion: liveDocs.version } : {})
            },
            instructions: liveManual
          }
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }
      if (method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };
      }
      if (method === 'resources/read') {
        const uri = params?.uri || 'flowbrowser://guide/manual';
        const text = uri === 'flowbrowser://guide/h3-prompt-skill'
          ? (liveDocs?.h3SkillGuide || liveManual)
          : liveManual;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, mimeType: 'text/markdown', text }]
          }
        };
      }
      if (method === 'prompts/list') {
        return { jsonrpc: '2.0', id, result: { prompts: MCP_PROMPTS } };
      }
      if (method === 'prompts/get') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            description: `火狐多账户管理 全自动视频生成操作指南 (v${liveDocs?.version || '1.6.9.2'})`,
            messages: [
              { role: 'user', content: { type: 'text', text: liveManual } }
            ]
          }
        };
      }
      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const out = await this.callMcpTool(toolName, toolArgs, originUrl, roomName, auth);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
              isError: out?.ok === false
            }
          };
        } catch (toolErr) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(toolErr.message || toolErr) }, null, 2) }],
              isError: true
            }
          };
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message || e) } };
    }
  }

  async handleVideoKitHub(request, url) {
    const VK_KEY = 'videokit_hub_config_v1';
    const VK_PROJ_PREFIX = 'vk_proj_';
    const MAX_VK_PROJECT_BYTES = 8 * 1024 * 1024;
    const roomName = request.headers.get('X-Flow-Room') || 'singleton';
    // 安全修复（L1/L14）：非 owner（OAuth 委托 / 多租户自备密钥）读密钥池只给掩码、
    // 写密钥字段直接拒绝；向 singleton 同步工程 blob 也只许 owner，防跨租户覆盖/删除。
    // 安全修复（L8）：派生令牌 scope=videokit，在本页内等同 owner 读写密钥池，
    // 但路由层只放行 /videokit，够不到 MCP/REST/发布。有效期 ≤1 小时。
    const vkIsOwner = request.headers.get('X-Flow-Owner') === '1'
      || request.headers.get('X-Flow-Auth-Kind') === 'derived';
    const nowIso = () => new Date().toISOString();
    const DEFAULT_VK = {
      version: 1,
      updatedAt: nowIso(),
      updated_at: nowIso(),
      primary_transcription: 'groq',
      groq_keys: [],
      gladia_keys: [],
      deepgram_keys: [],
      gemini_keys: [],
      gemini_tts_keys: [],
      gemini_model: 'gemini-3.5-flash-lite',
      elevenlabs_keys: [],
      projects: [],
      daily_projects: []
    };
    const randomHex32 = () => {
      const b = new Uint8Array(16);
      crypto.getRandomValues(b);
      return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    };
    const extractVkProjId = (rawUrl) => {
      const m = /\/videokit\/projects\/([0-9a-f]{32,64})\.json(?:[?#]|$)/i.exec(String(rawUrl || '').trim());
      return m ? m[1].toLowerCase() : '';
    };
    const syncProjectBlob = async (op, projId, jsonStr = '') => {
      if (!projId || !/^[0-9a-f]{32,64}$/i.test(projId)) return;
      const key = VK_PROJ_PREFIX + projId.toLowerCase();
      if (op === 'put') this.saveKv(key, jsonStr);
      else if (op === 'del') this.deleteKv(key);
      if (vkIsOwner && roomName !== 'singleton' && this.env?.FLOW_HUB) {
        try {
          const singletonStub = this.env.FLOW_HUB.get(this.env.FLOW_HUB.idFromName('singleton'));
          await singletonStub.fetch(new Request('https://internal/_internal/vk-project', {
            method: 'POST',
            headers: { 'X-Flow-Internal': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify({ op, id: projId.toLowerCase(), data: op === 'put' ? jsonStr : undefined })
          }));
        } catch (_) {}
      }
    };
    const parseInlineProjectData = (raw) => {
      let parsed = null;
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) throw new Error('projectData 不能为空');
        if (trimmed.length > MAX_VK_PROJECT_BYTES) {
          const e = new Error('projectData 超出 8 MiB 上限');
          e.status = 413;
          throw e;
        }
        parsed = sanitizeJsonPayload(JSON.parse(trimmed));
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = sanitizeJsonPayload(raw);
      } else {
        throw new Error('publish_project 必须提供有效的 projectData 对象或 JSON 字符串');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('projectData 必须是 VideoKit 工程 JSON 对象');
      }
      if (!parsed.version) parsed.version = '2.0';
      const serialized = JSON.stringify(parsed);
      if (serialized.length > MAX_VK_PROJECT_BYTES || new TextEncoder().encode(serialized).byteLength > MAX_VK_PROJECT_BYTES) {
        const e = new Error('projectData 超出 8 MiB 上限');
        e.status = 413;
        throw e;
      }
      return { parsed, serialized };
    };
    const normalizeKeyList = (input) => {
      if (Array.isArray(input)) return [...new Set(input.map(k => String(k || '').trim()).filter(Boolean))];
      if (typeof input === 'string') return [...new Set(input.split(/[\r\n,]+/).map(k => k.trim()).filter(Boolean))];
      return [];
    };
    const sanitizeProject = (p) => {
      if (!p || typeof p !== 'object') return null;
      const projUrl = String(p.url || p.drive_url || '').trim().slice(0, 2048);
      if (!projUrl) return null;
      const ts = String(p.updated_at || p.updatedAt || nowIso()).slice(0, 64);
      return {
        id: String(p.id || ('dp_' + Date.now().toString(36))).slice(0, 64),
        date: String(p.date || nowIso().slice(0, 10)).trim().slice(0, 32),
        title: String(p.title || '每日云端工程').trim().slice(0, 200),
        url: projUrl,
        note: String(p.note || '').trim().slice(0, 500),
        material_folder_hint: String(p.material_folder_hint || '').trim().slice(0, 256),
        updated_at: ts
      };
    };
    const loadVk = () => {
      let base = { ...DEFAULT_VK };
      const raw = this.loadKv(VK_KEY, '');
      if (raw) {
        try { base = { ...DEFAULT_VK, ...JSON.parse(raw) }; } catch (_) {}
      }
      const listRaw = Array.isArray(base.projects) && base.projects.length
        ? base.projects
        : (Array.isArray(base.daily_projects) ? base.daily_projects : []);
      const cleanList = listRaw.map(sanitizeProject).filter(Boolean).slice(0, 200);
      const ts = String(base.updatedAt || base.updated_at || DEFAULT_VK.updated_at);
      return {
        ...base,
        updatedAt: ts,
        updated_at: ts,
        projects: cleanList,
        daily_projects: cleanList
      };
    };
    const saveVk = (data) => {
      const ts = nowIso();
      const listRaw = Array.isArray(data.projects)
        ? data.projects
        : (Array.isArray(data.daily_projects) ? data.daily_projects : []);
      const cleanList = listRaw.map(sanitizeProject).filter(Boolean).slice(0, 200);
      const next = {
        ...DEFAULT_VK,
        ...data,
        updatedAt: ts,
        updated_at: ts,
        projects: cleanList,
        daily_projects: cleanList
      };
      this.saveKv(VK_KEY, JSON.stringify(next));
      return next;
    };

    if (request.method === 'GET') {
      const rawData = loadVk();
      const data = vkIsOwner ? rawData : maskVkData(rawData);
      return jsonResp({
        ok: true,
        kv_bound: true,
        storage: 'do-sqlite',
        ...data,
        updatedAt: data.updatedAt,
        updated_at: data.updated_at,
        projects: data.projects,
        daily_projects: data.daily_projects
      }, 200, { 'Cache-Control': 'no-store' });
    }

    if (request.method === 'POST' || request.method === 'PUT') {
      try {
        const body = await readBoundedJson(request, MAX_RPC_JSON_BYTES);
        const current = loadVk();
        const action = String(body.action || '').trim();
        if (!vkIsOwner && VK_KEY_FIELDS.some(k => body[k] !== undefined)) {
          return jsonResp({ ok: false, error: 'Forbidden: VideoKit API Key 池读写需要网关主密钥（owner），委托令牌只能查看掩码摘要' }, 403);
        }

        if (action === 'publish_project') {
          const meta = (body.project && typeof body.project === 'object') ? { ...body.project, ...body } : body;
          const rawProjData = body.projectData !== undefined ? body.projectData : body.project?.projectData;
          const { parsed, serialized } = parseInlineProjectData(rawProjData);
          // 安全修复（L14）：非 owner 的工程 id 一律服务端生成，防猜测/复用他人 id 覆盖工程。
          const id = (vkIsOwner && /^[0-9a-f]{32,64}$/i.test(String(meta.id || '').trim()))
            ? String(meta.id).trim().toLowerCase()
            : randomHex32();
          await syncProjectBlob('put', id, serialized);
          const projUrl = `${url.origin}/videokit/projects/${id}.json`;
          const proj = sanitizeProject({
            id,
            date: meta.date,
            title: meta.title || parsed.projectName || parsed.name || '每日云端工程',
            url: projUrl,
            note: meta.note,
            material_folder_hint: meta.material_folder_hint
          });
          current.projects = [
            proj,
            ...current.projects.filter(item => item.id !== id && !(item.date === proj.date && item.title === proj.title && item.url === proj.url))
          ].slice(0, 200);
          const saved = saveVk(current);
          return jsonResp({
            ok: true,
            kv_bound: true,
            id,
            url: proj.url,
            project: proj,
            updatedAt: saved.updatedAt,
            updated_at: saved.updated_at,
            projects: saved.projects,
            daily_projects: saved.daily_projects,
            data: vkIsOwner ? saved : maskVkData(saved)
          });
        }

        if (action === 'add_project' || action === 'add_daily_project') {
          const rawProj = (body.project && typeof body.project === 'object') ? body.project : body;
          const proj = sanitizeProject(rawProj);
          if (!proj) return jsonResp({ ok: false, error: '工程链接不能为空' }, 400);
          const list = Array.isArray(current.projects) ? current.projects : [];
          current.projects = [proj, ...list.filter(item => item.id !== proj.id && !(item.date === proj.date && item.title === proj.title && item.url === proj.url))].slice(0, 200);
          const saved = saveVk(current);
          return jsonResp({
            ok: true,
            kv_bound: true,
            project: proj,
            updatedAt: saved.updatedAt,
            updated_at: saved.updated_at,
            projects: saved.projects,
            daily_projects: saved.daily_projects,
            data: vkIsOwner ? saved : maskVkData(saved)
          });
        }

        if (action === 'remove_project' || action === 'delete_daily_project') {
          const targetId = String(body.id || body.project?.id || '').trim();
          const targetUrl = String(body.url || body.project?.url || '').trim();
          const targetDate = String(body.date || body.project?.date || '').trim();
          const list = Array.isArray(current.projects) ? current.projects : [];
          const removed = [];
          current.projects = list.filter((item, idx) => {
            const matchId = targetId && item.id === targetId;
            const matchIdx = typeof body.index === 'number' && idx === body.index;
            const matchUrl = targetUrl && item.url === targetUrl && (!targetDate || item.date === targetDate);
            if (matchId || matchIdx || matchUrl) {
              removed.push(item);
              return false;
            }
            return true;
          });
          for (const rem of removed) {
            const vkId = extractVkProjId(rem.url) || (/^[0-9a-f]{32,64}$/i.test(rem.id || '') ? rem.id : '');
            if (vkId) await syncProjectBlob('del', vkId);
          }
          const saved = saveVk(current);
          return jsonResp({
            ok: true,
            kv_bound: true,
            updatedAt: saved.updatedAt,
            updated_at: saved.updated_at,
            projects: saved.projects,
            daily_projects: saved.daily_projects,
            data: vkIsOwner ? saved : maskVkData(saved)
          });
        }

        if (action === 'clear_projects') {
          for (const item of (current.projects || [])) {
            const vkId = extractVkProjId(item.url) || (/^[0-9a-f]{32,64}$/i.test(item.id || '') ? item.id : '');
            if (vkId) await syncProjectBlob('del', vkId);
          }
          current.projects = [];
          const saved = saveVk(current);
          return jsonResp({
            ok: true,
            kv_bound: true,
            updatedAt: saved.updatedAt,
            updated_at: saved.updated_at,
            projects: [],
            daily_projects: [],
            data: vkIsOwner ? saved : maskVkData(saved)
          });
        }

        if (action === 'replace_projects') {
          const incoming = Array.isArray(body.projects)
            ? body.projects
            : (Array.isArray(body.daily_projects) ? body.daily_projects : null);
          if (!incoming) return jsonResp({ ok: false, error: 'replace_projects 需要传入 projects 数组' }, 400);
          const cleanNext = incoming.map(sanitizeProject).filter(Boolean).slice(0, 200);
          const keepIds = new Set(cleanNext.map(it => extractVkProjId(it.url) || (/^[0-9a-f]{32,64}$/i.test(it.id || '') ? it.id.toLowerCase() : '')).filter(Boolean));
          for (const oldIt of (current.projects || [])) {
            const oldId = extractVkProjId(oldIt.url) || (/^[0-9a-f]{32,64}$/i.test(oldIt.id || '') ? oldIt.id.toLowerCase() : '');
            if (oldId && !keepIds.has(oldId)) await syncProjectBlob('del', oldId);
          }
          current.projects = cleanNext;
          const saved = saveVk(current);
          return jsonResp({
            ok: true,
            kv_bound: true,
            updatedAt: saved.updatedAt,
            updated_at: saved.updated_at,
            projects: saved.projects,
            daily_projects: saved.daily_projects,
            data: vkIsOwner ? saved : maskVkData(saved)
          });
        }

        if (!action || action === 'update_config') {
          const incomingProjects = Array.isArray(body.projects)
            ? body.projects
            : (Array.isArray(body.daily_projects) ? body.daily_projects : null);
          const next = {
            ...current,
            primary_transcription: body.primary_transcription || body.primary || current.primary_transcription || 'groq',
            groq_keys: body.groq_keys !== undefined ? normalizeKeyList(body.groq_keys) : current.groq_keys,
            gladia_keys: body.gladia_keys !== undefined ? normalizeKeyList(body.gladia_keys) : current.gladia_keys,
            deepgram_keys: body.deepgram_keys !== undefined ? normalizeKeyList(body.deepgram_keys) : current.deepgram_keys,
            gemini_keys: body.gemini_keys !== undefined ? normalizeKeyList(body.gemini_keys) : current.gemini_keys,
            gemini_tts_keys: body.gemini_tts_keys !== undefined ? normalizeKeyList(body.gemini_tts_keys) : current.gemini_tts_keys,
            gemini_model: body.gemini_model || current.gemini_model || 'gemini-3.5-flash-lite',
            elevenlabs_keys: body.elevenlabs_keys !== undefined ? normalizeKeyList(body.elevenlabs_keys) : current.elevenlabs_keys,
            projects: incomingProjects ? incomingProjects.map(sanitizeProject).filter(Boolean).slice(0, 200) : current.projects
          };
          const saved = saveVk(next);
          return jsonResp({
            ok: true,
            kv_bound: true,
            updatedAt: saved.updatedAt,
            updated_at: saved.updated_at,
            projects: saved.projects,
            daily_projects: saved.daily_projects,
            data: vkIsOwner ? saved : maskVkData(saved)
          });
        }

        return jsonResp({ ok: false, error: `Unsupported action: ${action}` }, 400);
      } catch (err) {
        return jsonResp({ ok: false, error: err?.message || '请求格式错误' }, err?.status || 400);
      }
    }
    return jsonResp({ ok: false, error: 'Method not allowed' }, 405);
  }

  async handleSoftwareUpdate(request, url, path) {
    try {
      const MANIFEST_KEY = 'software_update_manifest_v1';
      const BLOB_SLOT = 'latest';
      const roomScope = String(request.headers.get('X-Flow-Room') || 'singleton').replace(/[^A-Za-z0-9_-]/g, '_');
      const R2_KEY = `__software_update__/${roomScope}/latest.bin`;
      const LEGACY_R2_KEY = '__software_update__/latest.bin';
      const MAX_UPDATE_BYTES = 40 * 1024 * 1024;
      const CHUNK_SIZE = 512 * 1024;
      const loadManifest = () => {
        const raw = this.loadKv(MANIFEST_KEY, '');
        if (!raw) return null;
        try { return JSON.parse(raw); } catch (_) { return null; }
      };

      if ((path === '/api/v1/software-update/download' || path === '/release/download') && request.method === 'GET') {
        const manifest = loadManifest();
        if (!manifest) return jsonResp({ ok: false, error: '云端暂未发布软件更新包' }, 404);
        const safeName = String(manifest.filename || 'flow-ext-update.xpi').replace(/[^a-zA-Z0-9._-]/g, '_');
        const headers = {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${safeName}"`,
          'X-Update-Version': String(manifest.version || ''),
          'X-Update-Sha256': String(manifest.sha256 || ''),
          'X-Update-Signature': String(manifest.signature || ''),
          'Cache-Control': 'no-store',
          ...corsHeaders()
        };
        if (manifest.storageBackend === 'r2' && this.env.MUSE_FILES) {
          let obj = await this.env.MUSE_FILES.get(R2_KEY);
          if (!obj && (roomScope === '__public_release__' || roomScope === 'singleton')) {
            obj = await this.env.MUSE_FILES.get(LEGACY_R2_KEY);
          }
          if (!obj) return jsonResp({ ok: false, error: 'R2 更新包不存在，请重新上传' }, 404);
          return new Response(obj.body, { headers: { ...headers, 'Content-Length': String(obj.size || manifest.size || 0) } });
        }
        const sql = this.ctx.storage?.sql;
        if (!sql) return jsonResp({ ok: false, error: '云端存储不可用' }, 500);
        const firstRow = [...sql.exec(`SELECT data FROM software_update_blobs WHERE slot = ? AND idx = 0`, BLOB_SLOT)][0];
        if (!firstRow || !firstRow.data) return jsonResp({ ok: false, error: '更新包数据不存在，请重新上传' }, 404);
        const totalSize = Number(manifest.size || 0);
        const chunkCount = Math.max(1, Number(manifest.chunkCount || 0) || Math.ceil(totalSize / CHUNK_SIZE));
        let curIdx = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (curIdx >= chunkCount) {
              controller.close();
              return;
            }
            const row = curIdx === 0
              ? firstRow
              : [...sql.exec(`SELECT data FROM software_update_blobs WHERE slot = ? AND idx = ?`, BLOB_SLOT, curIdx)][0];
            curIdx++;
            if (!row || !row.data) {
              controller.close();
              return;
            }
            const chunk = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
            controller.enqueue(chunk);
          }
        });
        const respHeaders = totalSize > 0 ? { ...headers, 'Content-Length': String(totalSize) } : headers;
        return new Response(stream, { headers: respHeaders });
      }

      if (request.method === 'GET') {
        const manifest = loadManifest();
        const dlPath = path === '/release/latest' ? '/release/download' : '/api/v1/software-update/download';
        return jsonResp({
          ok: true,
          available: !!manifest,
          latest: manifest ? { ...manifest, downloadUrl: `${url.origin}${dlPath}` } : null,
          storageBackend: this.env.MUSE_FILES ? 'r2' : 'do-sqlite'
        });
      }

      if (request.method === 'PUT' || request.method === 'POST') {
        const lenHdr = Number(request.headers.get('content-length') || 0);
        if (lenHdr > MAX_UPDATE_BYTES) {
          return jsonResp({ ok: false, error: `更新包过大（上限 ${Math.round(MAX_UPDATE_BYTES / 1048576)} MiB）` }, 413);
        }
        const version = String(request.headers.get('x-update-version') || url.searchParams.get('version') || '').trim().slice(0, 40);
        if (!version) return jsonResp({ ok: false, error: '缺少版本号 X-Update-Version' }, 400);
        const rawName = safeDecodeUri(request.headers.get('x-update-filename') || url.searchParams.get('filename') || `flow-ext-${version}.xpi`);
        const filename = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || `flow-ext-${version}.xpi`;
        const notes = safeDecodeUri(request.headers.get('x-update-notes') || '').trim().slice(0, 600);
        const expectedSha = String(request.headers.get('x-update-sha256') || '').trim().toLowerCase();
        // 安全修复（L4）：透传发布方 Ed25519 签名（对 sha256 十六进制串的签名，base64）。
        // Worker 只存不验（私钥不在网关），扩展端用预置公钥验签。
        const signature = String(request.headers.get('x-update-signature') || '').trim().slice(0, 256);
        if (signature && !/^[A-Za-z0-9+/=_-]+$/.test(signature)) {
          return jsonResp({ ok: false, error: '更新包签名格式无效' }, 400);
        }

        const buf = await request.arrayBuffer();
        if (!buf || !buf.byteLength) return jsonResp({ ok: false, error: '更新包内容为空' }, 400);
        if (buf.byteLength > MAX_UPDATE_BYTES) {
          return jsonResp({ ok: false, error: `更新包过大（上限 ${Math.round(MAX_UPDATE_BYTES / 1048576)} MiB）` }, 413);
        }
        const digest = await crypto.subtle.digest('SHA-256', buf);
        const actualSha = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
        if (expectedSha && expectedSha !== actualSha) {
          return jsonResp({ ok: false, error: 'SHA-256 校验不匹配，上传已拒绝' }, 400);
        }

        let storageBackend = 'do-sqlite';
        let chunkCount = 0;
        if (this.env.MUSE_FILES) {
          await this.env.MUSE_FILES.put(R2_KEY, buf, {
            httpMetadata: { contentType: 'application/octet-stream' }
          });
          storageBackend = 'r2';
        } else {
          const sql = this.ctx.storage?.sql;
          if (!sql) return jsonResp({ ok: false, error: '云端存储不可用' }, 500);
          const bytes = new Uint8Array(buf);
          sql.exec(`DELETE FROM software_update_blobs WHERE slot = ?`, BLOB_SLOT);
          let idx = 0;
          for (let off = 0; off < bytes.byteLength; off += CHUNK_SIZE) {
            const slice = bytes.subarray(off, Math.min(off + CHUNK_SIZE, bytes.byteLength));
            sql.exec(`INSERT INTO software_update_blobs (slot, idx, data) VALUES (?, ?, ?)`, BLOB_SLOT, idx, slice);
            idx++;
          }
          chunkCount = idx;
        }

        const manifest = {
          version,
          filename,
          size: buf.byteLength,
          chunkCount,
          sha256: actualSha,
          signature,
          notes,
          storageBackend,
          updatedAt: Date.now()
        };
        this.saveKv(MANIFEST_KEY, JSON.stringify(manifest));
        return jsonResp({ ok: true, manifest, storageBackend });
      }

      return jsonResp({ ok: false, error: 'Method not allowed' }, 405);
    } catch (err) {
      return jsonResp({ ok: false, error: '云端更新服务异常: ' + String(err?.message || err) }, 500);
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/_internal/secret' && request.headers.get('X-Flow-Internal') === '1') {
      const sName = url.searchParams.get('name') || 'oauthSecret';
      return jsonResp({ ok: true, secret: this.getOrCreateSecret(sName) });
    }

    if (path === '/_internal/vk-project' && request.headers.get('X-Flow-Internal') === '1' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id || '').trim().toLowerCase();
      if (!/^[0-9a-f]{32,64}$/.test(id)) return jsonResp({ ok: false, error: 'invalid_id' }, 400);
      if (body.op === 'put' && typeof body.data === 'string') {
        this.saveKv('vk_proj_' + id, body.data);
      } else if (body.op === 'del') {
        this.deleteKv('vk_proj_' + id);
      }
      return jsonResp({ ok: true });
    }

    if (path === '/_internal/oauth-guard' && request.headers.get('X-Flow-Internal') === '1' && request.method === 'POST') {
      const sql = this.ctx.storage?.sql;
      const body = await request.json().catch(() => ({}));
      const ip = String(body.ip || 'unknown').slice(0, 128);
      const op = String(body.op || 'check');
      const now = Date.now();
      const windowMs = 60000;
      const maxFails = 6;
      if (!sql) return jsonResp({ blocked: false, count: 0, retryAfterSec: 0 });
      try { sql.exec(`DELETE FROM oauth_failures WHERE reset_at < ?`, now); } catch (_) {}
      if (op === 'reset') {
        sql.exec(`DELETE FROM oauth_failures WHERE ip = ?`, ip);
        return jsonResp({ blocked: false, count: 0, retryAfterSec: 0 });
      }
      const row = [...sql.exec(`SELECT count, reset_at FROM oauth_failures WHERE ip = ?`, ip)][0];
      let count = row && Number(row.reset_at) > now ? Number(row.count || 0) : 0;
      let resetAt = row && Number(row.reset_at) > now ? Number(row.reset_at) : now + windowMs;
      if (op === 'fail') {
        count += 1;
        sql.exec(`INSERT OR REPLACE INTO oauth_failures (ip, count, reset_at) VALUES (?, ?, ?)`, ip, count, resetAt);
      }
      const blocked = count >= maxFails;
      const retryAfterSec = blocked ? Math.max(1, Math.ceil((resetAt - now) / 1000)) : 0;
      return jsonResp({ blocked, count, retryAfterSec });
    }

    if (path === '/_internal/consume-jti' && request.headers.get('X-Flow-Internal') === '1' && request.method === 'POST') {
      const sql = this.ctx.storage?.sql;
      const body = await request.json().catch(() => ({}));
      const jti = String(body.jti || '').trim();
      const exp = Number(body.exp || 0) || (Date.now() + 300000);
      if (!jti || !sql) return jsonResp({ ok: false, error: 'missing_jti' });
      const now = Date.now();
      try { sql.exec(`DELETE FROM used_jti WHERE exp < ?`, now); } catch (_) {}
      const existing = [...sql.exec(`SELECT jti FROM used_jti WHERE jti = ?`, jti)][0];
      if (existing) return jsonResp({ ok: false, error: 'replayed' });
      sql.exec(`INSERT INTO used_jti (jti, exp) VALUES (?, ?)`, jti, exp);
      return jsonResp({ ok: true });
    }

    // 安全修复（L7）：OAuth 令牌登记/撤销。代次 gen 存 kv_state，撤销全部=代次+1，
    // 旧代次令牌全部失效；单个撤销写 revoked_jti。登记表供 owner 列出/单撤。
    if (path.startsWith('/_internal/oauth-token') && request.headers.get('X-Flow-Internal') === '1' && request.method === 'POST') {
      const sql = this.ctx.storage?.sql;
      const body = await request.json().catch(() => ({}));
      if (!sql) return jsonResp({ ok: false, error: 'no_sql' }, 500);
      const now = Date.now();
      try { sql.exec(`DELETE FROM revoked_jti WHERE exp < ?`, now); } catch (_) {}
      try { sql.exec(`DELETE FROM oauth_tokens WHERE exp < ?`, now); } catch (_) {}
      const curGen = () => {
        const row = [...sql.exec(`SELECT v FROM kv_state WHERE k = 'oauthTokenGen'`)][0];
        return Number(row?.v || 1) || 1;
      };
      if (path === '/_internal/oauth-token-register') {
        const jti = String(body.jti || '').trim();
        if (!jti) return jsonResp({ ok: false, error: 'missing_jti' }, 400);
        const gen = curGen();
        sql.exec(`INSERT OR REPLACE INTO oauth_tokens (jti, room, gen, issued_at, exp) VALUES (?, ?, ?, ?, ?)`,
          jti, String(body.room || 'singleton').slice(0, 64), gen, now, Number(body.exp || 0) || (now + OAUTH_ACCESS_TTL_MS));
        return jsonResp({ ok: true, gen });
      }
      if (path === '/_internal/oauth-token-check') {
        const jti = String(body.jti || '').trim();
        if (!jti || Number(body.gen) < curGen()) return jsonResp({ ok: true, revoked: true });
        const hit = [...sql.exec(`SELECT jti FROM revoked_jti WHERE jti = ?`, jti)][0];
        return jsonResp({ ok: true, revoked: !!hit });
      }
      if (path === '/_internal/oauth-token-revoke') {
        if (body.all === true) {
          const gen = curGen() + 1;
          sql.exec(`INSERT OR REPLACE INTO kv_state (k, v) VALUES ('oauthTokenGen', ?)`, String(gen));
          const n = [...sql.exec(`SELECT COUNT(*) AS c FROM oauth_tokens`)][0]?.c || 0;
          sql.exec(`DELETE FROM oauth_tokens`);
          return jsonResp({ ok: true, revokedAll: true, gen, count: Number(n) || 0 });
        }
        const jti = String(body.jti || '').trim();
        if (!jti) return jsonResp({ ok: false, error: 'missing_jti' }, 400);
        const row = [...sql.exec(`SELECT exp FROM oauth_tokens WHERE jti = ?`, jti)][0];
        sql.exec(`INSERT OR REPLACE INTO revoked_jti (jti, exp) VALUES (?, ?)`, jti, Number(row?.exp || 0) || (now + OAUTH_ACCESS_TTL_MS));
        sql.exec(`DELETE FROM oauth_tokens WHERE jti = ?`, jti);
        return jsonResp({ ok: true, revoked: jti });
      }
      if (path === '/_internal/oauth-token-list') {
        const rows = [...sql.exec(`SELECT jti, room, gen, issued_at, exp FROM oauth_tokens ORDER BY issued_at DESC LIMIT 100`)];
        return jsonResp({ ok: true, gen: curGen(), tokens: rows.map(r => ({ jti: r.jti, room: r.room, gen: r.gen, issuedAt: r.issued_at, exp: r.exp })) });
      }
      return jsonResp({ ok: false, error: 'unknown' }, 404);
    }

    const cloudStoreReady = !!(this.env.MUSE_FILES || this.ctx.storage?.sql);

    if (path === '/bridge/ping' && request.method === 'POST') {
      this.lastBridgeSeenAt = Date.now();
      this.saveKv('lastBridgeSeenAt', String(this.lastBridgeSeenAt));
      return jsonResp({
        ok: true,
        r2Available: cloudStoreReady,
        storageBackend: this.env.MUSE_FILES ? 'r2' : 'do-sqlite',
        offlineQueued: this.offlineQueueCount()
      });
    }

    if (path === '/bridge/transfer' && request.method === 'POST') {
      try {
        const body = await request.json();
        const roomName = request.headers.get('X-Flow-Room') || 'singleton';
        if (roomName !== 'singleton' && !(this.lastBridgeSeenAt > 0)) {
          return jsonResp({ ok: false, error: '安全拦截：请先在浏览器客户端建立连接后再使用云端中继' }, 403);
        }
        const res = await performCloudTransfer(
          body,
          this.env,
          url.origin,
          this.getSqlMediaStore(),
          roomName,
          k => this.buildRoomSignedFileUrl(url.origin, k, roomName),
          url.hostname
        );
        return jsonResp(res);
      } catch (e) {
        const msg = String(e.message || e);
        return jsonResp({ ok: false, error: msg }, /安全拦截|不允许/.test(msg) ? 403 : 500);
      }
    }

    if (path.startsWith('/files/') && (request.method === 'GET' || request.method === 'HEAD')) {
      const key = path.slice('/files/'.length).split('/').map(safeDecodeUri).join('/');
      const roomParam = url.searchParams.get('room') || 'singleton';
      const sigOk = await this.verifyRoomFileRequest(request, key, roomParam);
      if (!sigOk) {
        return jsonResp({ ok: false, error: 'Invalid or expired file signature' }, 403);
      }
      if (this.env.MUSE_FILES) {
        const r2Key = roomParam === 'singleton' ? key : `${roomParam}/${key}`;
        const rangeHeader = request.headers.get('Range');
        const obj = await this.env.MUSE_FILES.get(r2Key, rangeHeader ? { range: request.headers } : undefined);
        if (obj) {
          const headers = new Headers(corsHeaders());
          obj.writeHttpMetadata(headers);
          headers.set('Accept-Ranges', 'bytes');
          headers.set('ETag', obj.httpEtag);
          return new Response(request.method === 'HEAD' ? null : obj.body, {
            status: rangeHeader && obj.range ? 206 : 200,
            headers
          });
        }
      }
      return this.serveSqlFile(request, key);
    }

    if (path === '/bridge/poll' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      this.lastBridgeSeenAt = Date.now();
      this.saveKv('lastBridgeSeenAt', String(this.lastBridgeSeenAt));
      if (body?.version) {
        this.saveKv('clientVersion', String(body.version).slice(0, 32));
      }
      if (body?.aiDocs) {
        this.saveLiveAiDocs(body.aiDocs, body.version);
      }
      if (body?.snapshot) {
        this.lastSnapshot = body.snapshot;
        this.saveKv('lastSnapshot', body.snapshot);
      }

      const immediate = this.collectUndispatched();
      if (immediate.length > 0) {
        return jsonResp({ ok: true, r2Available: cloudStoreReady, requests: immediate });
      }

      const waitMs = Math.min(25000, Math.max(1000, Number(body?.waitMs) || 22000));
      const requests = await new Promise(resolve => {
        let settled = false;
        const onAbort = () => done([]);
        const done = list => {
          if (settled) return;
          settled = true;
          clearTimeout(tm);
          this.bridgeWaiters.delete(done);
          try { request.signal?.removeEventListener?.('abort', onAbort); } catch (_) {}
          resolve(list);
        };
        const tm = setTimeout(() => done([]), waitMs);
        this.bridgeWaiters.add(done);
        try {
          if (request.signal?.aborted) {
            done([]);
            return;
          }
          request.signal?.addEventListener?.('abort', onAbort, { once: true });
        } catch (_) {}
      });
      if (!request.signal?.aborted) {
        this.lastBridgeSeenAt = Date.now();
      }
      return jsonResp({ ok: true, r2Available: cloudStoreReady, requests });
    }

    if (path === '/bridge/reply' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      this.lastBridgeSeenAt = Date.now();
      const entry = this.pendingRpc.get(body?.id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingRpc.delete(body.id);
        entry.resolve(body.data);
      }
      return jsonResp({ ok: true });
    }

    if (path === '/videokit') {
      return this.handleVideoKitHub(request, url);
    }

    const vkProjMatch = /^\/videokit\/projects\/([0-9a-f]{32,64})\.json$/i.exec(path);
    if (vkProjMatch && (request.method === 'GET' || request.method === 'HEAD')) {
      const projId = vkProjMatch[1].toLowerCase();
      const rawJson = this.loadKv('vk_proj_' + projId, '');
      if (!rawJson) {
        return jsonResp({ ok: false, error: 'VideoKit project not found' }, 404, { 'Cache-Control': 'no-store' });
      }
      return new Response(request.method === 'HEAD' ? null : rawJson, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...corsHeaders(true)
        }
      });
    }

    if (path === '/mcp') {
      const sessionId = request.headers.get('Mcp-Session-Id') || crypto.randomUUID();
      const roomHdr = request.headers.get('X-Flow-Room') || 'singleton';
      const mcpAuth = { isOwner: request.headers.get('X-Flow-Owner') === '1', kind: request.headers.get('X-Flow-Auth-Kind') || 'none' };
      if (request.method === 'DELETE') {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if (request.method === 'GET') {
        // MCP Streamable HTTP allows 405 when server does not initiate standalone server-push SSE streams
        return new Response(JSON.stringify({ ok: true, transport: 'streamable-http', bridgeOnline: this.isBridgeOnline() }), {
          status: 405,
          headers: { Allow: 'POST, DELETE, OPTIONS', 'Content-Type': 'application/json', ...corsHeaders() }
        });
      }
      if (request.method === 'POST') {
        let payload = null;
        try {
          payload = await readBoundedJson(request, MAX_RPC_JSON_BYTES);
        } catch (err) {
          if (err && err.status === 413) return jsonResp({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload Too Large' } }, 413);
          return jsonResp({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
        }
        if (!payload || typeof payload !== 'object') return jsonResp({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
        if (Array.isArray(payload)) {
          const results = (await Promise.all(payload.map(m => this.handleJsonRpcOne(m, url.origin, roomHdr, mcpAuth)))).filter(Boolean);
          if (!results.length) return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': sessionId, ...corsHeaders() } });
          return jsonResp(results, 200, { 'Mcp-Session-Id': sessionId });
        }
        const single = await this.handleJsonRpcOne(payload, url.origin, roomHdr, mcpAuth);
        if (!single) return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': sessionId, ...corsHeaders() } });
        return jsonResp(single, 200, { 'Mcp-Session-Id': sessionId });
      }
    }

    if (path === '/api/v1/software-update' || path === '/api/v1/software-update/download' || path === '/release/latest' || path === '/release/download') {
      return this.handleSoftwareUpdate(request, url, path);
    }

    if (path === '/api/v1/ai-docs' && request.method === 'GET') {
      const liveDocs = this.getLiveAiDocs();
      if (liveDocs && !this.isBridgeOnline()) {
        return jsonResp({ ok: true, cached: true, ...liveDocs });
      }
    }

    if (path.startsWith('/api/v1/')) {
      const allowedRest = new Set([
        '/api/v1/status',
        '/api/v1/schema',
        '/api/v1/ai-docs',
        '/api/v1/accounts',
        '/api/v1/accounts/action',
        '/api/v1/batches',
        '/api/v1/tasks',
        '/api/v1/tasks/action',
        '/api/v1/long-tasks',
        '/api/v1/long-tasks/action',
        '/api/v1/logs',
        '/api/v1/tts'
      ]);
      if (!allowedRest.has(path) && !/^\/api\/v1\/batches\/[^/]+$/.test(path)) {
        return jsonResp({ ok: false, error: 'Forbidden: remote access to local system config routes is blocked' }, 403);
      }
      const query = Object.fromEntries(url.searchParams.entries());
      let body = {};
      if (request.method === 'POST') {
        try {
          body = await readBoundedJson(request, MAX_RPC_JSON_BYTES);
        } catch (err) {
          if (err && err.status === 413) return jsonResp({ ok: false, error: 'Payload Too Large' }, 413);
          return jsonResp({ ok: false, error: 'Invalid JSON payload' }, 400);
        }
      }
      try {
        const data = await this.dispatchToBridge(request.method, path, query, body, 45000);
        return jsonResp(data);
      } catch (e) {
        return jsonResp({ ok: false, error: String(e.message || e) }, 502);
      }
    }

    return jsonResp({ ok: false, error: 'Not found' }, 404);
  }
}

function renderOAuthAuthorizePage(targetHost, errorMsg = '') {
  const errHtml = errorMsg
    ? `<div style="background:#7f1d1d;border:1px solid #ef4444;color:#fecaca;padding:10px 12px;border-radius:8px;font-size:13px;margin:10px 0">${escapeHtml(errorMsg)}</div>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>授权连接 火狐多账户管理</title>
        <style>body{font-family:system-ui,sans-serif;background:#111827;color:#f9fafb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
        .box{background:#1f2937;padding:28px;border-radius:14px;width:90%;max-width:380px;box-shadow:0 10px 30px rgba(0,0,0,.4)}
        h2{margin:0 0 8px;font-size:18px}p{color:#9ca3af;font-size:13px;line-height:1.5}
        input{width:100%;box-sizing:border-box;padding:10px 12px;margin:14px 0;border-radius:8px;border:1px solid #374151;background:#111827;color:#fff}
        button{width:100%;padding:10px;border:0;border-radius:8px;background:#10b981;color:#fff;font-weight:600;cursor:pointer}</style></head>
        <body><form class="box" method="POST"><h2>连接「火狐多账户管理」</h2><p>授权目标：<strong>${escapeHtml(targetHost)}</strong></p><p>输入软件「设置 → 网络 AI 与私人云网关」中的 API 密钥以完成授权：</p>${errHtml}
        <input type="password" name="pin" placeholder="API 密钥 (fbk_...)" required autofocus>
        <button type="submit">允许授权连接</button></form></body></html>`;
}

export default {
  async fetch(origRequest, env) {
    const rawUrl = new URL(origRequest.url);
    const rawPath = rawUrl.pathname;
    if (origRequest.method === 'OPTIONS') {
      const isBridgeOrOAuth = rawPath.startsWith('/bridge/') || rawPath.startsWith('/oauth/');
      if (isBridgeOrOAuth) {
        return new Response(null, { status: 403, headers: corsHeaders(false) });
      }
      return new Response(null, { status: 204, headers: corsHeaders(true) });
    }

    // Strip any caller-injected internal routing headers
    const cleanHeaders = new Headers(origRequest.headers);
    cleanHeaders.delete('X-Flow-Internal');
    cleanHeaders.delete('X-Flow-Room');
    cleanHeaders.delete('X-Flow-Owner');
    cleanHeaders.delete('X-Flow-Auth-Kind');
    let request = new Request(origRequest, { headers: cleanHeaders });
    let url = new URL(request.url);
    const origin = url.origin;
    let path = url.pathname;
    if (path === '/videokit/') path = '/videokit';

    // Optional path-token alias (/u/<token>/mcp) for clients that cannot send Authorization header
    const uMatch = /^\/u\/([^/]+)(\/.*)?$/.exec(path);
    if (uMatch) {
      let pathTok = '';
      try { pathTok = decodeURIComponent(uMatch[1]); } catch (_) { pathTok = uMatch[1]; }
      let subPath = uMatch[2] || '/mcp';
      if (subPath === '/videokit/') subPath = '/videokit';
      const hdrs = new Headers(request.headers);
      if (pathTok && !hdrs.has('Authorization')) {
        hdrs.set('Authorization', `Bearer ${pathTok}`);
      }
      request = new Request(`${origin}${subPath}${url.search}`, {
        method: request.method,
        headers: hdrs,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body
      });
      url = new URL(request.url);
      path = url.pathname;
    }

    // Public health & discovery endpoints
    if (path === '/' || path === '/health') {
      return jsonResp({
        ok: true,
        service: 'huohu-remote-mcp-gateway',
        version: '1.6.9.2',
        multiTenant: true,
        mcpEndpoint: `${origin}/mcp`,
        openApiEndpoint: `${origin}/openapi.json`,
        releaseFeedEndpoint: `${origin}/release/latest`,
        cloudStorageEnabled: true,
        storageBackend: env.MUSE_FILES ? 'r2' : 'do-sqlite',
        r2StorageEnabled: !!env.MUSE_FILES
      });
    }

    // Public read-only software release channel (writes require authenticated PUT /api/v1/software-update)
    if ((path === '/release/latest' || path === '/release/download') && request.method === 'GET') {
      if (!env.FLOW_HUB) return jsonResp({ ok: false, error: 'FLOW_HUB not bound' }, 500);
      const pubStub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName('__public_release__'));
      return pubStub.fetch(withRoomHeader(request, '__public_release__'));
    }

    // RFC 9728 / MCP OAuth 2.0 Discovery + PKCE flow
    if (path === '/.well-known/oauth-protected-resource') {
      return jsonResp({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header']
      });
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return jsonResp({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/api/v1/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post']
      });
    }
    if (path === '/oauth/register' && request.method === 'POST') {
      const reg = await request.json().catch(() => ({}));
      // 安全修复（L7）：动态注册时即校验 redirect_uris，不登记任意回调地址。
      const regUris = Array.isArray(reg.redirect_uris) ? reg.redirect_uris : [];
      if (regUris.some(u => !isValidOAuthRedirectUri(u, url.hostname))) {
        return jsonResp({ error: 'invalid_redirect_uri', error_description: 'redirect_uris contains a disallowed URI' }, 400, {}, false);
      }
      return jsonResp({
        client_id: `muse_client_${crypto.randomUUID().slice(0, 8)}`,
        client_name: reg.client_name || 'Remote MCP Client',
        redirect_uris: regUris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      }, 201, {}, false);
    }
    if (path === '/oauth/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      if (!isValidOAuthRedirectUri(redirectUri, url.hostname)) {
        return jsonResp({ ok: false, error: 'invalid_redirect_uri' }, 400, {}, false);
      }
      const challenge = url.searchParams.get('code_challenge') || '';
      const method = url.searchParams.get('code_challenge_method') || 'S256';
      // 安全修复（L7）：只许 S256，拒绝 plain（verifier 明文即 challenge，无保护）。
      if (!challenge || challenge.length < 32 || method !== 'S256') {
        return jsonResp({ ok: false, error: 'invalid_request', error_description: 'PKCE code_challenge is required' }, 400, {}, false);
      }
      let targetHost = '';
      let redirectOrigin = '';
      try {
        const ru = new URL(redirectUri);
        targetHost = ru.host;
        redirectOrigin = ru.origin;
      } catch (_) {}
      const cspFormAction = redirectOrigin ? `form-action 'self' ${redirectOrigin}` : "form-action 'self'";
      const authPageHeaders = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; ${cspFormAction}`,
        'Referrer-Policy': 'no-referrer'
      };
      if (request.method === 'GET') {
        return new Response(renderOAuthAuthorizePage(targetHost), { headers: authPageHeaders });
      }
      if (request.method === 'POST') {
        const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
        const oauthStub = env.FLOW_HUB ? env.FLOW_HUB.get(env.FLOW_HUB.idFromName('__sys_oauth__')) : null;
        if (oauthStub) {
          try {
            const chk = await oauthStub.fetch(new Request('https://internal/_internal/oauth-guard', {
              method: 'POST',
              headers: { 'X-Flow-Internal': '1', 'Content-Type': 'application/json' },
              body: JSON.stringify({ ip: clientIp, op: 'check' })
            })).then(r => r.json());
            if (chk && chk.blocked) {
              return new Response(renderOAuthAuthorizePage(targetHost, `尝试次数过多，请 ${chk.retryAfterSec || 60} 秒后再试。`), {
                status: 429,
                headers: { ...authPageHeaders, 'Retry-After': String(chk.retryAfterSec || 60) }
              });
            }
          } catch (_) {}
        }

        const fd = await request.formData();
        const pin = String(fd.get('pin') || '').trim();
        const singleTenantOnly = String(env.SINGLE_TENANT_ONLY || '').trim() === '1';
        let roomName = '';
        if (!singleTenantOnly && isSelfProvisionedKey(pin)) {
          roomName = await deriveRoomName(pin);
        } else {
          const expected = String(env.MUSE_API_TOKEN || env.BRIDGE_SECRET || '').trim();
          if (expected && await timingSafeSecretEq(pin, expected)) {
            roomName = isSelfProvisionedKey(pin) ? await deriveRoomName(pin) : 'singleton';
          }
        }
        if (!roomName) {
          let blockedAfterFail = null;
          if (oauthStub) {
            try {
              blockedAfterFail = await oauthStub.fetch(new Request('https://internal/_internal/oauth-guard', {
                method: 'POST',
                headers: { 'X-Flow-Internal': '1', 'Content-Type': 'application/json' },
                body: JSON.stringify({ ip: clientIp, op: 'fail' })
              })).then(r => r.json());
            } catch (_) {}
          }
          if (blockedAfterFail && blockedAfterFail.blocked) {
            return new Response(renderOAuthAuthorizePage(targetHost, `尝试次数过多，请 ${blockedAfterFail.retryAfterSec || 60} 秒后再试。`), {
              status: 429,
              headers: { ...authPageHeaders, 'Retry-After': String(blockedAfterFail.retryAfterSec || 60) }
            });
          }
          return new Response(renderOAuthAuthorizePage(targetHost, 'API 密钥不正确，请核对「设置 → 网络 AI 与私人云网关」中的密钥后重试。'), {
            status: 403,
            headers: authPageHeaders
          });
        }
        if (oauthStub) {
          oauthStub.fetch(new Request('https://internal/_internal/oauth-guard', {
            method: 'POST',
            headers: { 'X-Flow-Internal': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ip: clientIp, op: 'reset' })
          })).catch(() => {});
        }
        const state = url.searchParams.get('state') || '';
        const code = await signJwtLike(await resolveOAuthSecret(env), {
          kind: 'auth_code',
          jti: crypto.randomUUID(),
          room: roomName,
          challenge,
          method,
          redirectUri,
          exp: Date.now() + 5 * 60000
        });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        const targetHref = target.toString();
        const redirectHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escapeHtml(targetHref)}"><title>授权成功，正在跳转…</title></head><body style="font-family:system-ui,sans-serif;background:#111827;color:#f9fafb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="text-align:center"><p>✅ 授权成功，正在返回 ${escapeHtml(targetHost)}…</p><p><a href="${escapeHtml(targetHref)}" style="color:#10b981">若未自动跳转，请点击此处继续</a></p></div><script>window.location.replace(${JSON.stringify(targetHref)});</script></body></html>`;
        return new Response(redirectHtml, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'",
            'Referrer-Policy': 'no-referrer'
          }
        });
      }
    }
    if (path === '/oauth/token' && request.method === 'POST') {
      const secret = await resolveOAuthSecret(env);
      const ct = request.headers.get('Content-Type') || '';
      const params = ct.includes('application/json')
        ? sanitizeJsonPayload(await request.json().catch(() => ({})))
        : Object.fromEntries((await request.formData().catch(() => new FormData())).entries());
      const claims = await verifyJwtLike(secret, String(params.code || ''));
      if (!claims || claims.kind !== 'auth_code' || !claims.jti) {
        return jsonResp({ error: 'invalid_grant' }, 400, {}, false);
      }
      if (params.redirect_uri && claims.redirectUri && String(params.redirect_uri) !== String(claims.redirectUri)) {
        return jsonResp({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400, {}, false);
      }
      if (!claims.challenge) {
        return jsonResp({ error: 'invalid_grant', error_description: 'PKCE challenge missing' }, 400, {}, false);
      }
      const verifier = String(params.code_verifier || '');
      if (claims.method !== 'S256') return jsonResp({ error: 'invalid_grant', error_description: 'PKCE method not allowed' }, 400, {}, false);
      const computed = await sha256Base64Url(verifier);
      // 安全修复（L17）：PKCE 比较改恒定时间。
      if (!verifier || !timingSafeEq(computed, String(claims.challenge))) return jsonResp({ error: 'invalid_grant', error_description: 'PKCE mismatch' }, 400, {}, false);
      if (env.FLOW_HUB) {
        const oauthStub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName('__sys_oauth__'));
        const consumed = await oauthStub.fetch(new Request('https://internal/_internal/consume-jti', {
          method: 'POST',
          headers: { 'X-Flow-Internal': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jti: claims.jti, exp: claims.exp || (Date.now() + 300000) })
        })).then(r => r.json()).catch(() => ({ ok: false }));
        if (!consumed || !consumed.ok) {
          return jsonResp({ error: 'invalid_grant', error_description: 'authorization code already used' }, 400, {}, false);
        }
      }
      const roomName = isValidRoomName(claims.room) ? claims.room : 'singleton';
      // 安全修复（L7）：30 天有效期 + jti 登记撤销表（可单撤/整代撤销）。
      const jti = crypto.randomUUID();
      const exp = Date.now() + OAUTH_ACCESS_TTL_MS;
      const reg = await oauthInternal(env, '/_internal/oauth-token-register', { jti, room: roomName, exp });
      if (!reg || !reg.ok) {
        return jsonResp({ error: 'server_error', error_description: 'token registry unavailable' }, 500, {}, false);
      }
      const accessToken = await signJwtLike(secret, { scope: 'mcp', room: roomName, jti, gen: reg.gen, iat: Date.now(), exp });
      return jsonResp({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: OAUTH_ACCESS_TTL_MS / 1000
      }, 200, {}, false);
    }

    // High-entropy capability URL for VideoKit v2.0 project JSON download (no custom headers required by fetchTextWithDriveBypass)
    if (/^\/videokit\/projects\/[0-9a-f]{32,64}\.json$/i.test(path) && (request.method === 'GET' || request.method === 'HEAD')) {
      const roomParam = url.searchParams.get('room') || 'singleton';
      if (!isValidRoomName(roomParam)) {
        return jsonResp({ ok: false, error: 'Invalid room parameter' }, 403, { 'Cache-Control': 'no-store' });
      }
      const stub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName(roomParam));
      return stub.fetch(withRoomHeader(request, roomParam));
    }

    // Signed cloud video playback/download verified per-room inside the room's Durable Object
    if (path.startsWith('/files/') && (request.method === 'GET' || request.method === 'HEAD')) {
      const roomParam = url.searchParams.get('room') || 'singleton';
      if (!isValidRoomName(roomParam)) {
        return jsonResp({ ok: false, error: 'Invalid room parameter' }, 403);
      }
      const stub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName(roomParam));
      return stub.fetch(withRoomHeader(request, roomParam));
    }

    // Bridge endpoints (authenticated with per-device fbk_* key OR legacy BRIDGE_SECRET; no wildcard CORS)
    if (path.startsWith('/bridge/')) {
      const auth = await resolveBridgeAuth(request, env);
      if (!auth.ok) {
        return jsonResp({ ok: false, error: 'API 密钥校验失败' }, 401, {}, false);
      }
      const stub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName(auth.roomName));
      const resp = await stub.fetch(withRoomHeader(request, auth.roomName, auth));
      const hdrs = new Headers(resp.headers);
      hdrs.delete('Access-Control-Allow-Origin');
      hdrs.delete('Access-Control-Allow-Methods');
      hdrs.delete('Access-Control-Allow-Headers');
      return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: hdrs });
    }

    // OpenAPI schema endpoint
    if (path === '/openapi.json') {
      return jsonResp({
        openapi: '3.1.0',
        info: {
          title: '火狐多账户管理 Remote AI Control API',
          version: '1.6.9.2',
          description: '远程控制「火狐多账户管理」四平台视频调度网关。重要默认规则：提交 Colab / RunningHub 的 H3 任务（multi 多参考与 mv 数字人）时，H3 生成词优化（opt: true）默认已自动打开，AI 无需询问用户是否开启优化，仅当用户明确要求原样锁定提示词不优化时才传 opt: false。'
        },
        servers: [{ url: origin }],
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer' },
            oauth2: {
              type: 'oauth2',
              flows: {
                authorizationCode: {
                  authorizationUrl: `${origin}/oauth/authorize`,
                  tokenUrl: `${origin}/oauth/token`,
                  scopes: { mcp: 'Remote AI Sandbox Control' }
                }
              }
            }
          }
        },
        security: [{ bearerAuth: [] }, { oauth2: ['mcp'] }],
        paths: {
          '/api/v1/status': { get: { operationId: 'getStatus', summary: '获取全平台状态与脱敏账号额度' } },
          '/api/v1/schema': { get: { operationId: 'getSchema', summary: '获取各平台参数规范' } },
          '/api/v1/accounts': { get: { operationId: 'listAccounts', summary: '列出脱敏虚拟账号与 Colab 热运行时' } },
          '/api/v1/accounts/action': { post: { operationId: 'manageAccounts', summary: '启停账号、自动登录、刷新积分、安全开关 Colab GPU' } },
          '/api/v1/batches': { post: { operationId: 'submitBatch', summary: '提交批量视频任务（H3 生成词优化 opt: true 默认开启，强制云端直达网盘/Muse）' } },
          '/api/v1/tasks': { get: { operationId: 'getTasks', summary: '查询远程任务进度与云端视频链接' } },
          '/api/v1/tasks/action': { post: { operationId: 'manageTasks', summary: '重试、一键重新生成、暂停/继续、单条/整批取消、改词重跑、队列总开关' } },
          '/api/v1/long-tasks': {
            get: { operationId: 'getLongTasks', summary: '查询远程长任务与常驻定时任务' },
            post: { operationId: 'createLongTask', summary: '创建远程长任务目标或常驻定时任务' }
          },
          '/api/v1/long-tasks/action': { post: { operationId: 'manageLongTask', summary: '暂停、恢复、取消、立即触发、删除远程长任务' } },
          '/api/v1/logs': { get: { operationId: 'getLogs', summary: '查询远程沙盒脱敏日志' } },
          '/api/v1/tts': { post: { operationId: 'synthesizeTts', summary: 'Gemini TTS 配音并生成私人云瞬态中继音频链接' } }
        }
      });
    }

    // VideoKit Cloud Hub (/videokit) + MCP & REST endpoints (authenticated with per-device fbk_* key, MUSE_API_TOKEN, or OAuth token)
    if (path === '/videokit') {
      const accept = request.headers.get('accept') || '';
      const wantsJson = url.searchParams.get('format') === 'json' || !accept.includes('text/html');
      if (request.method === 'GET' && !wantsJson) {
        return new Response(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VideoKit ☁️ 云端中控台</title><style>:root{color-scheme:dark}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px}.wrap{max-width:980px;margin:0 auto;display:flex;flex-direction:column;gap:18px}.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:18px 20px}h1{margin:0 0 6px;font-size:22px;color:#38bdf8}h2{margin:0 0 12px;font-size:16px;color:#fde047}label{display:block;font-size:12.5px;color:#94a3b8;margin-bottom:4px;font-weight:600}textarea,input,select{width:100%;box-sizing:border-box;background:#0f172a;border:1px solid #475569;color:#f8fafc;border-radius:8px;padding:8px 10px;font-size:13px;font-family:monospace}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}.btn{background:linear-gradient(135deg,#0284c7,#2563eb);color:#fff;border:1px solid #7dd3fc;border-radius:8px;padding:9px 16px;font-size:13.5px;font-weight:700;cursor:pointer}.btn-green{background:linear-gradient(135deg,#059669,#10b981);border-color:#6ee7b7}.btn-red{background:rgba(239,68,68,.2);border:1px solid rgba(248,113,113,.5);color:#fca5a5;padding:4px 10px;font-size:12px}.proj-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;background:#0f172a;border:1px solid #334155;border-radius:8px;margin-bottom:8px}.status{font-size:13px;color:#6ee7b7;font-weight:600}</style></head><body><div class="wrap"><div class="card"><h1>☁️ VideoKit 云端中控台（与火狐管理器共用网关）</h1><div style="font-size:13px;color:#94a3b8;">把本页地址（不含 /u/ 密钥时需填下方访问口令）填入 VideoKit「☁️ 云端中控 · 日期贴」即可同步 Key 池与每日工程。</div><div style="margin-top:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;"><input id="token" type="password" placeholder="火狐私人云密钥 (若通过免密单链接进入可留空)" style="max-width:340px;"><button class="btn" onclick="loadConfig()">🔄 读取当前配置</button><button class="btn btn-green" onclick="saveConfig()">💾 保存修改到云端</button><span id="status" class="status"></span></div></div><div class="card"><h2>📅 1. 每日工程（Google Drive 日期贴）</h2><div style="display:grid;grid-template-columns:140px 1fr 1.4fr 1fr auto;gap:8px;margin-bottom:12px;align-items:end;"><div><label>日期</label><input id="new-date" type="date"></div><div><label>工程标题</label><input id="new-title" placeholder="例如：今日主日祷告20条"></div><div><label>Google Drive 分享链接</label><input id="new-url" placeholder="https://drive.google.com/file/d/.../view"></div><div><label>备注(可选)</label><input id="new-note" placeholder="素材包说明"></div><button class="btn btn-green" onclick="addProject()">➕ 添加</button></div><div id="proj-list"></div></div><div class="card"><h2>🔑 2. 远程 API Key 池（一行一个）</h2><div class="grid2" style="margin-bottom:12px;"><div><label>首选转录引擎</label><select id="primary_transcription"><option value="groq">Groq</option><option value="gladia">Gladia</option><option value="deepgram">Deepgram</option></select></div><div><label>Gemini 默认模型</label><input id="gemini_model" placeholder="gemini-3.5-flash-lite"></div></div><div class="grid2"><div><label>Groq Keys</label><textarea id="groq_keys" rows="4"></textarea></div><div><label>Gladia Keys</label><textarea id="gladia_keys" rows="4"></textarea></div><div><label>Deepgram Keys</label><textarea id="deepgram_keys" rows="3"></textarea></div><div><label>Gemini Keys</label><textarea id="gemini_keys" rows="3"></textarea></div><div><label>Gemini TTS Keys</label><textarea id="gemini_tts_keys" rows="3"></textarea></div><div><label>ElevenLabs Keys</label><textarea id="elevenlabs_keys" rows="3"></textarea></div></div></div></div><script>
const pathMatch=location.pathname.match(/^\\/u\\/([^\\/]+)(\\/.*)$/);
const autoTok=pathMatch?decodeURIComponent(pathMatch[1]):(new URLSearchParams(location.search).get('token')||'');
let projects=[];
const $=id=>document.getElementById(id);
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
$('new-date').value=new Date().toISOString().slice(0,10);
if(autoTok){$('token').value=autoTok;try{const u=new URL(location.href);u.searchParams.delete('token');history.replaceState(null,'',u.pathname+u.search);}catch(_){}}
function setStatus(m,err){const e=$('status');e.style.color=err?'#f87171':'#6ee7b7';e.textContent=m;}
function apiUrl(){return location.pathname+(location.pathname.includes('?')?'&':'?')+'format=json';}
function headers(){const h={'Content-Type':'application/json','Accept':'application/json'};const t=$('token').value.trim();if(t)h['Authorization']='Bearer '+t;return h;}
function renderProjects(){const b=$('proj-list');b.innerHTML=projects.length?projects.map((p,i)=>'<div class="proj-row"><div><b>['+esc(p.date)+'] '+esc(p.title)+'</b><div style="font-size:12px;color:#94a3b8;word-break:break-all;">'+esc(p.url)+'</div></div><button class="btn btn-red" data-del="'+i+'">删除</button></div>').join(''):'<div style="color:#64748b;font-size:13px;">暂无每日工程</div>';b.querySelectorAll('button[data-del]').forEach(btn=>btn.addEventListener('click',()=>delProject(Number(btn.dataset.del))));}
async function loadConfig(){if(!$('token').value.trim()){setStatus('请输入火狐私人云密钥后点击「读取当前配置」（或通过免密单链接打开）',false);return;}setStatus('读取中...');try{const r=await fetch(apiUrl(),{headers:headers()});const j=await r.json();if(!r.ok||!j.ok)throw new Error(j.error||('HTTP '+r.status));$('primary_transcription').value=j.primary_transcription||'groq';$('gemini_model').value=j.gemini_model||'gemini-3.5-flash-lite';['groq_keys','gladia_keys','deepgram_keys','gemini_keys','gemini_tts_keys','elevenlabs_keys'].forEach(k=>{$(k).value=(j[k]||[]).join('\\n');});projects=j.daily_projects||[];renderProjects();setStatus('✅ 已同步');}catch(e){setStatus('❌ '+e.message,true);}}
async function saveConfig(){if(!$('token').value.trim()){setStatus('❌ 请先输入火狐私人云密钥',true);return;}setStatus('保存中...');try{const payload={primary_transcription:$('primary_transcription').value,gemini_model:$('gemini_model').value.trim()||'gemini-3.5-flash-lite',daily_projects:projects};['groq_keys','gladia_keys','deepgram_keys','gemini_keys','gemini_tts_keys','elevenlabs_keys'].forEach(k=>{payload[k]=$(k).value.split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);});const r=await fetch(apiUrl(),{method:'POST',headers:headers(),body:JSON.stringify(payload)});const j=await r.json();if(!r.ok||!j.ok)throw new Error(j.error||('HTTP '+r.status));setStatus('✅ 已保存到云端');}catch(e){setStatus('❌ '+e.message,true);}}
function addProject(){const u=$('new-url').value.trim();if(!u)return alert('请填写 Google Drive 链接');projects.unshift({id:'dp_'+Date.now().toString(36),date:$('new-date').value||new Date().toISOString().slice(0,10),title:$('new-title').value.trim()||'每日云端工程',url:u,note:$('new-note').value.trim()});$('new-url').value='';$('new-title').value='';$('new-note').value='';renderProjects();saveConfig();}
function delProject(i){projects.splice(i,1);renderProjects();saveConfig();}
loadConfig();
</script></body></html>`, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
            ...corsHeaders(false)
          }
        });
      }
      if (!request.headers.get('Authorization')) {
        const qTok = (url.searchParams.get('token') || '').trim() || (request.headers.get('x-hub-token') || '').trim();
        if (qTok) {
          const hdrs = new Headers(request.headers);
          hdrs.set('Authorization', `Bearer ${qTok}`);
          request = new Request(request, { headers: hdrs });
        }
      }
    }

    // MCP & REST endpoints (authenticated with per-device fbk_* key, MUSE_API_TOKEN, or OAuth token)
    if (path === '/mcp' || path.startsWith('/api/v1/') || path === '/videokit') {
      const auth = await resolveMuseAuth(request, env);
      if (!auth.ok) {
        return jsonResp(
          { ok: false, error: 'Unauthorized: missing or invalid Bearer token' },
          401,
          { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }
        );
      }
      // 安全修复（L7）：OAuth 令牌撤销入口，仅 owner。POST {all:true} 撤销全部，
      // POST {jti} 撤销单个；GET 列出当前有效令牌（供单撤选择）。
      if (path === '/api/v1/oauth/revoke' || path === '/api/v1/oauth/tokens') {
        if (!auth.isOwner) {
          return jsonResp({ ok: false, error: 'Forbidden: only gateway owner can manage OAuth tokens' }, 403);
        }
        if (path === '/api/v1/oauth/tokens' && request.method === 'GET') {
          const r = await oauthInternal(env, '/_internal/oauth-token-list', {});
          return jsonResp(r && r.ok ? r : { ok: false, error: 'token registry unavailable' }, r && r.ok ? 200 : 500);
        }
        if (path === '/api/v1/oauth/revoke' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const r = await oauthInternal(env, '/_internal/oauth-token-revoke',
            body.all === true ? { all: true } : { jti: String(body.jti || '') });
          return jsonResp(r && r.ok ? r : { ok: false, error: (r && r.error) || 'revoke failed' }, r && r.ok ? 200 : 400);
        }
        return jsonResp({ ok: false, error: 'Method not allowed' }, 405);
      }
      // 安全修复（L8）：派生令牌只许 VideoKit 页，够不到 MCP/REST/发布。
      if (auth.kind === 'derived' && path !== '/videokit') {
        return jsonResp({ ok: false, error: 'Forbidden: derived URL token may only use the VideoKit page' }, 403);
      }
      // 安全修复（L1/L15）：OAuth 委托令牌只允许 MCP 工具路由；RELEASE_PUBLISH_TOKEN
      // 只允许软件更新 PUT/POST；软件更新发布要求 owner 或专用发布令牌。
      if ((auth.kind === 'oauth' || auth.kind === 'mcp') && path !== '/mcp') {
        return jsonResp({ ok: false, error: 'Forbidden: delegated MCP credential may only use the MCP tool route' }, 403);
      }
      if (auth.kind === 'release' && !(path === '/api/v1/software-update' && (request.method === 'PUT' || request.method === 'POST'))) {
        return jsonResp({ ok: false, error: 'Forbidden: release publish token may only publish software updates' }, 403);
      }
      if (path === '/api/v1/software-update' && (request.method === 'PUT' || request.method === 'POST')) {
        if (!auth.canPublishUpdate) {
          return jsonResp({ ok: false, error: 'Forbidden: only gateway owner can publish software updates' }, 403);
        }
        const reqUrl = request.url;
        const reqMethod = request.method;
        const baseHeaders = new Headers(request.headers);
        baseHeaders.set('X-Flow-Owner', auth.isOwner ? '1' : '0');
        baseHeaders.set('X-Flow-Auth-Kind', auth.kind || 'none');
        // RELEASE_PUBLISH_TOKEN 的本职就是发布（含公开渠道），故 public-only 对它放行；
        // 它仍不能访问任何其他 owner 接口（上方 kind 路由已收口）。
        if (baseHeaders.get('x-update-public-only') === '1' && !auth.isOwner && auth.kind !== 'release') {
          return jsonResp({ ok: false, error: 'Forbidden: only gateway owner can publish public release updates' }, 403);
        }
        // 安全修复（I19）：整包入内存前先按 Content-Length 拦截超大包（上限 64 MiB）。
        if (Number(baseHeaders.get('content-length') || 0) > 64 * 1024 * 1024) {
          return jsonResp({ ok: false, error: '更新包过大（上限 64 MiB）' }, 413);
        }
        const makeRoomHeaders = (rm) => {
          const h = new Headers(baseHeaders);
          h.set('X-Flow-Room', rm || 'singleton');
          return h;
        };
        const bodyBuf = await request.arrayBuffer();
        if (bodyBuf.byteLength > 64 * 1024 * 1024) {
          return jsonResp({ ok: false, error: '更新包过大（上限 64 MiB）' }, 413);
        }
        const publicOnly = (auth.isOwner || auth.kind === 'release') && baseHeaders.get('x-update-public-only') === '1';
        const targetRoom = publicOnly ? '__public_release__' : auth.roomName;
        const stub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName(targetRoom));
        const primaryResp = await stub.fetch(new Request(reqUrl, {
          method: reqMethod,
          headers: makeRoomHeaders(targetRoom),
          body: bodyBuf
        }));
        if (!publicOnly && auth.isOwner && primaryResp.ok && baseHeaders.get('x-update-public') !== '0' && targetRoom !== '__public_release__') {
          try {
            const pubStub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName('__public_release__'));
            await pubStub.fetch(new Request(reqUrl, {
              method: reqMethod,
              headers: makeRoomHeaders('__public_release__'),
              body: bodyBuf
            }));
          } catch (_) {}
        }
        return primaryResp;
      }
      const stub = env.FLOW_HUB.get(env.FLOW_HUB.idFromName(auth.roomName));
      return stub.fetch(withRoomHeader(request, auth.roomName, auth));
    }

    return jsonResp({ ok: false, error: 'Not found' }, 404);
  }
};
