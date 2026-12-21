import type { ModuleContext, RPModule } from '@secretaryship/shared';

/**
 * 语音输出模块 —— 占位实现（按计划先留接口）。
 *
 * 将来要做的：
 *  1. onInit 里探测本地 TTS 服务（GPT-SoVITS / edge-tts / piper 任选），读 config/tts.json；
 *  2. 监听 assistant.done 事件，把文本切成句丢给 TTS，拿到音频文件；
 *  3. emit module.notify 或新增 audio.play 事件，让前端 <audio> 播放；
 *  4. 断句要跟着情绪走（emotion.change 决定语速/语调）。
 *
 * 主程序已经会调用下面的钩子，所以只需在这里补实现，不必改动主程序。
 */
export function createTtsModule(): RPModule {
  let ctxRef: ModuleContext | undefined;

  return {
    id: 'tts',
    displayName: '语音输出模块（未实现）',
    status: 'stub',

    async onInit(ctx) {
      ctxRef = ctx;
      ctx.log.info('⏳ 占位实现：接口已就绪，等待接入本地文字转语音模型');
    },

    async onEvent(event) {
      if (event.type === 'assistant.done') {
        ctxRef?.log.debug(`（占位）本应把这段文本送去合成语音：${event.text.slice(0, 30)}…`);
      }
    },

    async onTick() {
      /* 将来在这里做长文本预合成 / 音频缓存清理 */
    },

    describe() {
      return {
        计划能力: ['本地 TTS 接入', '按句流式合成', '跟随表情调整语气', '音频缓存'],
        预留事件: ['assistant.done → 合成', 'emotion.change → 语气'],
      };
    },
  };
}
