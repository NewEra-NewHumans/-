src/lib/ffmpeg/        @ffmpeg/ffmpeg 0.12.15（MIT）  https://github.com/ffmpegwasm/ffmpeg.wasm
src/lib/ffmpeg-core/   @ffmpeg/core 0.12.10（GPL-2.0-or-later，内含 FFmpeg 与 libx264）
                       源码：https://github.com/ffmpegwasm/ffmpeg.wasm ， https://ffmpeg.org ， https://www.videolan.org/developers/x264.html
用途：Dola 下载的 H.265 视频在后台自动转成 H.264（火狐播不了 H.265）。见 src/video-transcode.js。
对外分发时须遵守 GPL：随软件附带本说明，并提供上述源码地址。
