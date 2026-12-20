src/lib/ffmpeg/        @ffmpeg/ffmpeg 0.12.15（MIT）  https://github.com/ffmpegwasm/ffmpeg.wasm
src/lib/ffmpeg-core/   @ffmpeg/core（GPL-2.0-or-later，内含 FFmpeg n5.1.4 与
                       x264/x265/vpx/webp/lame/opus/ass 组件）
                       源码：https://github.com/ffmpegwasm/ffmpeg.wasm ， https://ffmpeg.org ，
                       https://www.videolan.org/developers/x264.html
用途：Dola 下载的 H.265 视频在后台自动转成 H.264（火狐播不了 H.265）。见 src/video-transcode.js。
本地补丁：src/lib/ffmpeg/const.js 已删除 unpkg 远程加载回退（CORE_URL 置空），只加载本地 core。
对外分发时须遵守 GPL：随软件附带根目录 NOTICE（含组件清单、源码地址与文件 SHA-256），
并按 NOTICE 中的地址提供对应源码。
