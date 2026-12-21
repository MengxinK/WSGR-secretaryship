import type { ModuleContext, RPModule } from '@secretaryship/shared';

/**
 * 语音输入模块 —— 占位实现（按计划先留接口）。
 *
 * 将来要做的：
 *  1. 前端采集麦克风（MediaRecorder / WebAudio），把音频 POST 到 /api/voice/transcribe；
 *  2. 本模块在该路由里调用本地 faster-whisper / whisper.cpp；
 *  3. 返回文本后，由前端走正常的 user.message 流程（与打字完全同一条链路）；
 *  4. 可选：唤醒词检测（"白雪"）与端点检测（VAD）在浏览器侧完成。
 *
 * 现在 onHttp 里已经挂了一条路由，明确返回"未实现"，方便前端提前对接联调。
 */
export function createVoiceInputModule(): RPModule {
  let ctxRef: ModuleContext | undefined;

  return {
    id: 'voice-input',
    displayName: '语音输入模块（未实现）',
    status: 'stub',

    async onInit(ctx) {
      ctxRef = ctx;
      ctx.log.info('⏳ 占位实现：接口已就绪，等待接入本地语音识别模型');
    },

    onHttp(http) {
      http.get('/api/voice/status', () => ({
        ok: false,
        implemented: false,
        message: '语音输入模块尚未实现',
        planned: ['faster-whisper 本地识别', '唤醒词「白雪」', 'VAD 端点检测'],
      }));
    },

    describe() {
      return {
        计划能力: ['本地语音识别', '唤醒词', 'VAD 自动断句'],
        预留路由: ['GET /api/voice/status', 'POST /api/voice/transcribe（待实现）'],
      };
    },
  };
}
