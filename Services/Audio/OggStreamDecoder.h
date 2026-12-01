#ifndef EMU_OGG_STREAM_DECODER_H
#define EMU_OGG_STREAM_DECODER_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct EmuOggStream EmuOggStream;

typedef struct {
    int32_t sampleRate;
    int32_t channels;
    uint32_t totalSamples;
    uint32_t loopStart;
    uint32_t loopLength;
} EmuOggInfo;

/// 从文件路径流式打开 OGG Vorbis，无需将整首歌载入内存。
EmuOggStream *emu_ogg_open_file(const char *path, EmuOggInfo *outInfo);

/// 从内存缓冲流式打开 OGG Vorbis（用于解密后的 .rpgmvo/.ogg_）；内部会拷贝数据，调用方可立即释放原 buffer。
EmuOggStream *emu_ogg_open_memory(const uint8_t *data, int32_t length, EmuOggInfo *outInfo);

/// 流式读取最多 maxFrames 帧 Planar Float32 PCM，直接写入 AVAudioPCMBuffer.floatChannelData。
int32_t emu_ogg_read_planar_float(EmuOggStream *stream, float * const *channelsOut, int32_t numChannels, int32_t maxFrames);

/// 样本级精确 Seek，返回 1 表示成功，0 表示失败。
int32_t emu_ogg_seek(EmuOggStream *stream, uint32_t sampleOffset);

/// 返回当前已解码到的样本偏移位置。
uint32_t emu_ogg_tell(EmuOggStream *stream);

/// 关闭流并释放所有 C 侧内存。
void emu_ogg_close(EmuOggStream *stream);

#ifdef __cplusplus
}
#endif

#endif /* EMU_OGG_STREAM_DECODER_H */
