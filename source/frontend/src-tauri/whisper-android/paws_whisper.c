// Android voice input: one C entry point over whisper.cpp, linked into libpaws_whisper.so (scripts/build-whisper-android.mjs)
// and called through Rust FFI (src/whisper.rs). Returns 0, or -1 bad arguments, -2 model not loaded, -3 transcription failed.
#include "whisper.h"
#include <string.h>

int paws_whisper_transcribe(
    const char *model_path,
    const float *samples,
    int n_samples,
    int n_threads,
    char *out_buf,
    int out_buf_len
) {
    if (!model_path || !samples || n_samples <= 0 || !out_buf || out_buf_len <= 0) {
        return -1;
    }
    out_buf[0] = '\0';

    struct whisper_context_params cparams = whisper_context_default_params();
    cparams.use_gpu = false;
    struct whisper_context *ctx = whisper_init_from_file_with_params(model_path, cparams);
    if (!ctx) {
        return -2;
    }

    struct whisper_full_params wparams = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    wparams.print_progress = false;
    wparams.print_special = false;
    wparams.print_realtime = false;
    wparams.print_timestamps = false;
    wparams.translate = false;
    wparams.no_timestamps = true;
    wparams.language = "en";
    wparams.n_threads = n_threads > 0 ? n_threads : 4;

    if (whisper_full(ctx, wparams, samples, n_samples) != 0) {
        whisper_free(ctx);
        return -3;
    }

    int n_segments = whisper_full_n_segments(ctx);
    int pos = 0;
    for (int i = 0; i < n_segments; i++) {
        const char *seg = whisper_full_get_segment_text(ctx, i);
        if (!seg) continue;
        int len = (int)strlen(seg);
        if (pos > 0 && pos < out_buf_len - 1) {
            out_buf[pos++] = ' ';
        }
        int copy = len < (out_buf_len - 1 - pos) ? len : (out_buf_len - 1 - pos);
        if (copy > 0) {
            memcpy(out_buf + pos, seg, copy);
            pos += copy;
        }
    }
    out_buf[pos] = '\0';
    whisper_free(ctx);
    return 0;
}
