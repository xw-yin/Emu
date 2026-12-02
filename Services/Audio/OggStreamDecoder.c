#include "OggStreamDecoder.h"
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#define STB_VORBIS_HEADER_ONLY
#include "stb_vorbis.c"

struct EmuOggStream {
    stb_vorbis *vorbis;
    uint8_t *ownedData;
    uint32_t currentSample;
};

static void emu_parse_loop_comments(stb_vorbis *v, EmuOggInfo *info) {
    info->loopStart = 0;
    info->loopLength = 0;
    if (!v) return;
    stb_vorbis_comment comment = stb_vorbis_get_comment(v);
    uint32_t loopEnd = 0;
    for (int i = 0; i < comment.comment_list_length; i++) {
        const char *entry = comment.comment_list[i];
        if (!entry) continue;
        if (strncasecmp(entry, "LOOPSTART=", 10) == 0) {
            long long val = strtoll(entry + 10, NULL, 10);
            if (val > 0) info->loopStart = (uint32_t)val;
        } else if (strncasecmp(entry, "LOOPLENGTH=", 11) == 0) {
            long long val = strtoll(entry + 11, NULL, 10);
            if (val > 0) info->loopLength = (uint32_t)val;
        } else if (strncasecmp(entry, "LOOPEND=", 8) == 0) {
            long long val = strtoll(entry + 8, NULL, 10);
            if (val > 0) loopEnd = (uint32_t)val;
        }
    }
    if (info->loopLength == 0 && loopEnd > info->loopStart) {
        info->loopLength = loopEnd - info->loopStart;
    }
}

static void emu_fill_info(stb_vorbis *v, EmuOggInfo *outInfo) {
    if (!outInfo) return;
    stb_vorbis_info vi = stb_vorbis_get_info(v);
    outInfo->sampleRate = (int32_t)vi.sample_rate;
    outInfo->channels = (int32_t)vi.channels;
    outInfo->totalSamples = stb_vorbis_stream_length_in_samples(v);
    emu_parse_loop_comments(v, outInfo);
}

EmuOggStream *emu_ogg_open_file(const char *path, EmuOggInfo *outInfo) {
    if (!path) return NULL;
    int error = 0;
    stb_vorbis *v = stb_vorbis_open_filename(path, &error, NULL);
    if (!v) return NULL;
    EmuOggStream *stream = (EmuOggStream *)calloc(1, sizeof(EmuOggStream));
    if (!stream) {
        stb_vorbis_close(v);
        return NULL;
    }
    stream->vorbis = v;
    stream->ownedData = NULL;
    stream->currentSample = 0;
    emu_fill_info(v, outInfo);
    return stream;
}

EmuOggStream *emu_ogg_open_memory(const uint8_t *data, int32_t length, EmuOggInfo *outInfo) {
    if (!data || length <= 0) return NULL;
    uint8_t *copy = (uint8_t *)malloc((size_t)length);
    if (!copy) return NULL;
    memcpy(copy, data, (size_t)length);
    int error = 0;
    stb_vorbis *v = stb_vorbis_open_memory(copy, length, &error, NULL);
    if (!v) {
        free(copy);
        return NULL;
    }
    EmuOggStream *stream = (EmuOggStream *)calloc(1, sizeof(EmuOggStream));
    if (!stream) {
        stb_vorbis_close(v);
        free(copy);
        return NULL;
    }
    stream->vorbis = v;
    stream->ownedData = copy;
    stream->currentSample = 0;
    emu_fill_info(v, outInfo);
    return stream;
}

int32_t emu_ogg_read_planar_float(EmuOggStream *stream, float * const *channelsOut, int32_t numChannels, int32_t maxFrames) {
    if (!stream || !stream->vorbis || !channelsOut || numChannels <= 0 || maxFrames <= 0) return 0;
    int read = stb_vorbis_get_samples_float(stream->vorbis, numChannels, (float **)channelsOut, maxFrames);
    if (read > 0) {
        stream->currentSample += (uint32_t)read;
    }
    return (int32_t)read;
}

int32_t emu_ogg_seek(EmuOggStream *stream, uint32_t sampleOffset) {
    if (!stream || !stream->vorbis) return 0;
    int ok = (sampleOffset == 0)
        ? stb_vorbis_seek_start(stream->vorbis)
        : stb_vorbis_seek(stream->vorbis, sampleOffset);
    if (ok) {
        stream->currentSample = sampleOffset;
    }
    return ok ? 1 : 0;
}

uint32_t emu_ogg_tell(EmuOggStream *stream) {
    if (!stream) return 0;
    return stream->currentSample;
}

void emu_ogg_close(EmuOggStream *stream) {
    if (!stream) return;
    if (stream->vorbis) {
        stb_vorbis_close(stream->vorbis);
        stream->vorbis = NULL;
    }
    if (stream->ownedData) {
        free(stream->ownedData);
        stream->ownedData = NULL;
    }
    free(stream);
}
