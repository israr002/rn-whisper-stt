#import "WSTEngine.h"

#import <UIKit/UIKit.h>
#import <ggml-backend.h>
#import <sys/sysctl.h>
#import <whisper.h>

#include <atomic>
#include <cmath>
#include <map>
#include <string>
#include <vector>

static const int kSampleRate = 16000;
static const int kMaxAudioCtx = 1500; // 30 s
// Extra encoder positions beyond the audio; too tight a window makes whisper loop or drop words.
// Same on Metal and CPU. A wider window (256) is nearly free on Metal and loops less, but it
// changed the text: on identical iPhone 13 Pro captures it dropped leading words ("ask what you
// can do" -> "what you can do") on CPU and GPU alike. Loops are caught and retried instead.
static const int kAudioCtxPadding = 64;
// Short utterances loop most often with a tight window; never go below this (256 = 5 s)
static const int kMinAudioCtx = 256;
// Language detection looks at most at the first 10 s of an utterance
static const int kDetectMaxSamples = 10 * kSampleRate;
// Extra work is only paid for where it is cheap: a loop retry predicted to take longer than this is
// skipped and the loop cut instead (CutLoop), and a run predicted to take longer gets no temperature
// fallback. Both are nearly free on Metal but took 15-23 s on a Snapdragon 636, long enough to back
// up every utterance after them
static const double kMaxRetryMs = 3000;

// whisper.cpp logs every VAD chunk at INFO level; keep only warnings and errors, except the
// expected stop of every language detection (see PrepareDetection)
static void WSTLog(enum ggml_log_level level, const char *text, void *) {
  if (level >= GGML_LOG_LEVEL_WARN && !strstr(text, "encoder_begin_callback returned false")) {
    fprintf(stderr, "%s", text);
  }
}

int WSTThreadCount(void) {
  int pcores = 0;
  size_t size = sizeof(pcores);
  if (sysctlbyname("hw.perflevel0.physicalcpu", &pcores, &size, NULL, 0) != 0 || pcores <= 0) {
    pcores = (int)NSProcessInfo.processInfo.activeProcessorCount / 2;
  }
  return MAX(1, MIN(4, pcores));
}

WSTModelFormat WSTModelFormatOfFile(NSString *path) {
  NSFileHandle *handle = [NSFileHandle fileHandleForReadingAtPath:path];
  NSData *head = [handle readDataOfLength:4];
  [handle closeFile];
  if (head.length != 4) return WSTModelFormatUnknown;
  // ggml's magic 0x67676d6c, stored little-endian
  if (memcmp(head.bytes, "lmgg", 4) == 0) return WSTModelFormatWhisper;
  // "TZF" and the format version, e.g. "TZF6"
  if (memcmp(head.bytes, "TZF", 3) == 0) return WSTModelFormatTinyAsr;
  return WSTModelFormatUnknown;
}

// Hindi and Urdu sound almost the same, and Whisper often writes Hindi speech in Urdu (Arabic)
// script even with language "hi". For Hindi, block every token containing an Arabic-script lead
// byte (U+0600-U+06FF is UTF-8 0xD8-0xDB) so the same words come out in Devanagari.
static std::vector<whisper_token> ArabicScriptTokens(struct whisper_context *ctx) {
  std::vector<whisper_token> ids;
  const int n = whisper_n_vocab(ctx);
  for (whisper_token t = 0; t < n; t++) {
    const char *s = whisper_token_to_str(ctx, t);
    for (; s && *s; s++) {
      const unsigned char b = (unsigned char) *s;
      if (b >= 0xD8 && b <= 0xDB) {
        ids.push_back(t);
        break;
      }
    }
  }
  return ids;
}

static void SuppressTokens(struct whisper_context *, struct whisper_state *, const whisper_token_data *, int,
               float *logits, void *userData) {
  for (whisper_token t : *static_cast<const std::vector<whisper_token> *>(userData)) logits[t] = -INFINITY;
}

static bool StopBeforeEncoder(struct whisper_context *, struct whisper_state *, void *) { return false; }

// Cancelling a run: each transcribe gets a unique id, and abortRun: names the id to stop, so a
// cancel that arrives late can't stop the run after it. whisper.cpp polls the callback after
// every encoder pass and every decoded token, on Metal as on the CPU.
struct RunControl {
  std::atomic<int> runId{0};
  std::atomic<int> abortId{0};
};

static bool AbortRequested(void *userData) {
  auto *control = static_cast<RunControl *>(userData);
  const int run = control->runId.load();
  return run != 0 && control->abortId.load() == run;
}

enum RunResult { kRunOK, kRunFailed, kRunCancelled };

// Computes the mel of the samples and sets the encoder window for whisper_lang_auto_detect
// without encoding: whisper_full stores params.audio_ctx in the state, then calls
// encoder_begin_callback before encoding, and returning false there stops it
static bool PrepareDetection(struct whisper_context *ctx, const float *samples, int count, int audioCtx,
                             int threads) {
  struct whisper_full_params params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
  params.n_threads = threads;
  params.language = "en"; // fixed, so whisper_full doesn't run a detection of its own
  params.audio_ctx = audioCtx;
  params.no_timestamps = true;
  params.print_progress = false;
  params.print_realtime = false;
  params.print_special = false;
  params.print_timestamps = false;
  params.encoder_begin_callback = StopBeforeEncoder;
  return whisper_full(ctx, params, samples, count) == 0;
}

static bool LooksLikeLoop(const std::string &text, int nSamples);
static bool TrimRestart(const std::string &text, std::string *out);
static std::string CutLoop(const std::string &text, int nSamples);
static NSString *Trimmed(const std::string &text);
// Transcript text for log messages: users' speech stays out of the system log (readable by
// sysdiagnose and log tools) except in Debug builds. Timings are always logged.
static NSString *LogText(NSString *text) {
#if DEBUG
  return text;
#else
  return [NSString stringWithFormat:@"<%lu chars>", (unsigned long)text.length];
#endif
}
static NSString *LogText(const std::string &text) {
  return LogText([NSString stringWithUTF8String:text.c_str()] ?: @"");
}

static struct whisper_context *LoadContext(NSString *path, bool gpu) {
  struct whisper_context_params cparams = whisper_context_default_params();
  cparams.use_gpu = gpu;
  // No flash attention: with it, Metal output differed from the CPU's on 1 of 8 captured segments
  // (4 of 8 combined with a wide audio_ctx); without it the two matched on all 8, for ~25% more time
  cparams.flash_attn = false;
  CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  struct whisper_context *ctx = whisper_init_from_file_with_params(path.fileSystemRepresentation, cparams);
  NSLog(@"[WhisperStt] loaded %s context in %.0fms", gpu ? "Metal" : "CPU", (CFAbsoluteTimeGetCurrent() - t) * 1000);
  return ctx;
}

/// iOS refuses GPU work from background apps (kIOGPUCommandBufferCallbackErrorBackgroundExecutionNotPermitted),
/// and a Metal backend that hit that error stays broken until it is recreated. So: Metal in the foreground,
/// a CPU context in the background (loaded on first need), and a failed Metal run is redone on the CPU,
/// with the Metal context rebuilt after the app returns to the foreground.
@implementation WSTEngine {
  NSString *_path;
  struct whisper_context *_gpuCtx;
  struct whisper_context *_cpuCtx;
  std::atomic<bool> _background;
  std::atomic<bool> _multilingual;
  // Tokens containing Arabic script, blocked for Hindi; the vocabulary is the same for both contexts
  std::vector<whisper_token> _arabicTokens;
  // Set when a Metal run fails; cleared on returning to the foreground
  std::atomic<bool> _gpuFailed;
  RunControl _runControl;
  // Measured run time per encoder position, per backend [cpu, metal]; 0 = not measured yet
  double _msPerPosition[2];
  id _backgroundObserver;
  id _foregroundObserver;
}

+ (void)initialize {
  if (self == [WSTEngine class]) whisper_log_set(WSTLog, NULL);
}

+ (void)prepareBackends {
  // ggml builds its backend registry once per process, and creating the Metal device compiles the
  // shader library from source. Any registry query triggers it, even for CPU-only use.
  CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  size_t devices = ggml_backend_dev_count();
  NSLog(@"[WhisperStt] backends ready in %.0fms (%zu devices)", (CFAbsoluteTimeGetCurrent() - t) * 1000, devices);
}

- (instancetype)init {
  if ((self = [super init])) {
    __weak WSTEngine *weakSelf = self;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    _backgroundObserver = [center addObserverForName:UIApplicationDidEnterBackgroundNotification
                                              object:nil
                                               queue:nil
                                          usingBlock:^(NSNotification *note) {
                                            WSTEngine *strongSelf = weakSelf;
                                            if (strongSelf) strongSelf->_background = true;
                                          }];
    _foregroundObserver = [center addObserverForName:UIApplicationWillEnterForegroundNotification
                                              object:nil
                                               queue:nil
                                          usingBlock:^(NSNotification *note) {
                                            WSTEngine *strongSelf = weakSelf;
                                            if (!strongSelf) return;
                                            strongSelf->_background = false;
                                            strongSelf->_gpuFailed = false;
                                          }];
    dispatch_async(dispatch_get_main_queue(), ^{
      WSTEngine *strongSelf = weakSelf;
      if (strongSelf) {
        strongSelf->_background = UIApplication.sharedApplication.applicationState == UIApplicationStateBackground;
      }
    });
  }
  return self;
}

- (BOOL)isLoaded {
  return _path != nil;
}

- (BOOL)isMultilingual {
  return _multilingual;
}

- (NSString *)defaultLanguage {
  return @"en";
}

- (nullable NSArray<NSString *> *)languages {
  return nil;
}

- (nullable NSString *)loadError {
  return nil;
}

- (BOOL)canRetryIfEmpty {
  return NO;
}

- (BOOL)supportsLanguage:(NSString *)code {
  return [code isEqualToString:@"auto"] || whisper_lang_id(code.UTF8String) >= 0;
}

- (BOOL)inBackground {
  return _background;
}

- (BOOL)loadModelAtPath:(NSString *)path {
  [self unload];
  if (![NSFileManager.defaultManager fileExistsAtPath:path]) return NO;
  _path = [path copy];

  bool gpu = false;
  struct whisper_context *loaded = [self contextUsingGpu:&gpu];
  if (!loaded) {
    [self unload];
    return NO;
  }
  _multilingual = whisper_is_multilingual(loaded) != 0;
  if (_multilingual) _arabicTokens = ArabicScriptTokens(loaded);
  // Warm-up: the first run compiles Metal pipelines and allocates compute buffers
  CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  std::vector<float> silence(kSampleRate, 0.0f);
  [self transcribe:silence.data() count:(int)silence.size() prompt:nil language:@"en" runId:0 retryIfEmpty:NO];
  NSLog(@"[WhisperStt] warmup=%.0fms threads=%d", (CFAbsoluteTimeGetCurrent() - t) * 1000, WSTThreadCount());
  return YES;
}

/// The context for the next run, loading it if needed
- (struct whisper_context *)contextUsingGpu:(bool *)gpu {
#if !TARGET_OS_SIMULATOR // the simulator's Metal driver can't create ggml's shared buffers
  if (!_background && !_gpuFailed) {
    if (!_gpuCtx) _gpuCtx = LoadContext(_path, true);
    if (_gpuCtx) {
      // Back in the foreground: give the background context's memory back
      if (_cpuCtx) {
        whisper_free(_cpuCtx);
        _cpuCtx = NULL;
      }
      *gpu = true;
      return _gpuCtx;
    }
  }
#endif
  if (!_cpuCtx) _cpuCtx = LoadContext(_path, false);
  *gpu = false;
  return _cpuCtx;
}

- (void)unload {
  if (_gpuCtx) whisper_free(_gpuCtx);
  if (_cpuCtx) whisper_free(_cpuCtx);
  _gpuCtx = NULL;
  _cpuCtx = NULL;
  _path = nil;
  _gpuFailed = false;
  _multilingual = false;
  _arabicTokens.clear();
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:_backgroundObserver];
  [NSNotificationCenter.defaultCenter removeObserver:_foregroundObserver];
  [self unload];
}

- (nullable NSString *)detectLanguage:(const float *)samples
                                count:(int)count
                           candidates:(nullable NSArray<NSString *> *)candidates
                          probability:(float *)probability {
  if (!_path || !_multilingual) return nil;
  bool gpu = false;
  struct whisper_context *ctx = [self contextUsingGpu:&gpu];
  if (!ctx) return nil;
  CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
  const int threads = WSTThreadCount();
  // The first kDetectMaxSamples are plenty to tell languages apart, and keep the cost bounded.
  // whisper_lang_auto_detect encodes with the window (audio_ctx) the last whisper_full left in
  // the state, since whisper.cpp has no setter: after a full-window retry, all 1500 positions.
  // So PrepareDetection sets the window to cover just this audio (as for transcription): on 33
  // FLEURS clips as accurate as the full window, and ~8-9x cheaper on 3 s of speech
  const int n = MIN(count, kDetectMaxSamples);
  const int audioCtx = MAX(kMinAudioCtx, MIN(kMaxAudioCtx, n / 320 + kAudioCtxPadding));
  std::vector<float> probs(whisper_lang_max_id() + 1, 0.0f);
  if (!PrepareDetection(ctx, samples, n, audioCtx, threads) ||
      whisper_lang_auto_detect(ctx, 0, threads, probs.data()) < 0) {
    NSLog(@"[WhisperStt] language detection failed (%s)", gpu ? "Metal" : "CPU");
    if (gpu) {
      // Same recovery as a failed transcription: drop the Metal context, use the CPU from now on
      _gpuFailed = true;
      whisper_free(_gpuCtx);
      _gpuCtx = NULL;
      return [self detectLanguage:samples count:count candidates:candidates probability:probability];
    }
    return nil;
  }
  std::vector<int> ids;
  for (NSString *code in candidates) {
    const int id = whisper_lang_id(code.UTF8String);
    if (id >= 0 && id < (int)probs.size()) ids.push_back(id);
  }
  if (ids.empty()) {
    for (int id = 0; id < (int)probs.size(); id++) ids.push_back(id);
  }
  int best = ids[0];
  double total = 0;
  for (int id : ids) {
    total += probs[id];
    if (probs[id] > probs[best]) best = id;
  }
  *probability = total > 0 ? (float)(probs[best] / total) : 0.0f;
  NSString *code = @(whisper_lang_str(best));
  NSLog(@"[WhisperStt] detect audio=%dms audio_ctx=%d total=%.0fms %s -> %@ (p=%.2f)", n / 16, audioCtx,
        (CFAbsoluteTimeGetCurrent() - t0) * 1000, gpu ? "metal" : "cpu", code, *probability);
  return code;
}

- (void)abortRun:(int)runId {
  if (runId > 0) _runControl.abortId = runId;
}

- (nullable NSString *)transcribe:(const float *)samples
                            count:(int)count
                           prompt:(nullable NSString *)prompt
                         language:(NSString *)language
                            runId:(int)runId
                     retryIfEmpty:(BOOL)retryIfEmpty {
  if (!_path) return @"";
  // English-only models have no language tokens: anything but "en" would fail
  NSString *lang = !_multilingual || [language isEqualToString:@"auto"] ? @"en" : language;
  bool gpu = false;
  struct whisper_context *ctx = [self contextUsingGpu:&gpu];
  if (!ctx) return @"";

  // A reduced audio_ctx occasionally sends the decoder into a repetition loop; retry with
  // progressively wider windows, then the full one. Encoder positions: one per 320 samples.
  // Multilingual models used to get the full window always: on Android the reduced one produced
  // text unrelated to the audio, but that was flash attention (on there, off here) leaking state
  // between runs. With a known language the reduced window matched the full one.
  const int padding = kAudioCtxPadding;
  std::string lastText;
  for (int audioCtx : {MAX(kMinAudioCtx, MIN(kMaxAudioCtx, count / 320 + padding)),
                       MAX(kMinAudioCtx, MIN(kMaxAudioCtx, count / 320 + padding * 4)), 0}) {
    if (!lastText.empty()) {
      // Retrying: skip it when this device would take too long; a late transcript backs up the rest
      const double estimateMs = _msPerPosition[gpu] * (audioCtx ? audioCtx : kMaxAudioCtx);
      if (estimateMs > kMaxRetryMs) {
        const std::string cut = CutLoop(lastText, count);
        NSLog(@"[WhisperStt] retry with audio_ctx=%d skipped (about %.0fms), cut: %@", audioCtx, estimateMs, LogText(cut));
        return Trimmed(cut);
      }
    }
    std::string text;
    const RunResult result = [self run:ctx gpu:gpu samples:samples count:count audioCtx:audioCtx prompt:prompt
                              language:lang runId:runId text:&text];
    if (result == kRunCancelled) return nil;
    if (result == kRunFailed) {
      if (!gpu) return @"";
      // Most likely the app just went to the background: drop the broken Metal context, redo on the CPU
      NSLog(@"[WhisperStt] Metal run failed, falling back to the CPU");
      _gpuFailed = true;
      whisper_free(_gpuCtx);
      _gpuCtx = NULL;
      return [self transcribe:samples count:count prompt:prompt language:language runId:runId retryIfEmpty:retryIfEmpty];
    }
    if (!LooksLikeLoop(text, count)) return Trimmed(text);
    if (audioCtx == 0) return Trimmed(CutLoop(text, count)); // even the full window looped
    // Usually the decoder transcribed everything, then started over from the beginning. Cutting
    // the restart costs nothing; the wider retries cost seconds (on Android, 25 of 27 loops on
    // LibriSpeech were recovered this way with the same text the full window produced)
    std::string trimmed;
    if (TrimRestart(text, &trimmed) && !LooksLikeLoop(trimmed, count)) {
      NSLog(@"[WhisperStt] repetition trimmed: %@", LogText(trimmed));
      return Trimmed(trimmed);
    }
    NSLog(@"[WhisperStt] repetition with audio_ctx=%d, retrying: %@", audioCtx, LogText(text));
    lastText = text.empty() ? " " : text;
  }
  return @"";
}

- (RunResult)run:(struct whisper_context *)ctx
              gpu:(bool)gpu
          samples:(const float *)samples
            count:(int)count
         audioCtx:(int)audioCtx
           prompt:(nullable NSString *)prompt
         language:(NSString *)language
            runId:(int)runId
             text:(std::string *)text {
  CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
  int threads = WSTThreadCount();

  struct whisper_full_params params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
  params.n_threads = threads;
  params.language = language.UTF8String;
  if ([language isEqualToString:@"hi"] && !_arabicTokens.empty()) {
    params.logits_filter_callback = SuppressTokens;
    params.logits_filter_callback_user_data = &_arabicTokens;
  }
  params.translate = false;
  params.no_context = true; // segments are independent utterances
  params.no_timestamps = true;
  params.single_segment = true;
  params.print_progress = false;
  params.print_realtime = false;
  params.print_special = false;
  params.print_timestamps = false;
  params.suppress_blank = true;
  params.suppress_nst = true; // no "(music)", "[noise]"-style tokens on background noise
  params.audio_ctx = audioCtx; // 0 = full 30 s window
  // On repetitive/low-confidence output re-decode at a higher temperature, at most twice (0.4, 0.8).
  // On 140 FLEURS clips this only ever fired for Hindi (small: CER 36.5% -> 34.6%, fewer loops, but
  // Hindi runs ~30% slower and the slowest 2x), so skip it where this run alone is predicted to be slow
  const bool fallback = _msPerPosition[gpu] * (audioCtx ? audioCtx : kMaxAudioCtx) <= kMaxRetryMs;
  params.temperature_inc = fallback ? 0.4f : 0.0f;
  params.greedy.best_of = 1;
  // English: ~3 words/s of speech is ~4 tokens/s; 6/s plus slack leaves room for fast talkers.
  // Other scripts take more tokens per word (e.g. Devanagari), so allow 10/s
  params.max_tokens = 16 + count * ([language isEqualToString:@"en"] ? 6 : 10) / kSampleRate;
  // Vocabulary hint; whisper.cpp adds it after no_context clears the history
  if (prompt.length) params.initial_prompt = prompt.UTF8String;
  // Cancellation (runId 0: not cancellable)
  _runControl.runId = runId;
  params.abort_callback = AbortRequested;
  params.abort_callback_user_data = &_runControl;

  if (whisper_full(ctx, params, samples, count) != 0) {
    if (AbortRequested(&_runControl)) {
      NSLog(@"[WhisperStt] audio=%dms cancelled after %.0fms", count / 16, (CFAbsoluteTimeGetCurrent() - t0) * 1000);
      return kRunCancelled;
    }
    NSLog(@"[WhisperStt] whisper_full failed (%s)", gpu ? "Metal" : "CPU");
    return kRunFailed;
  }
  text->clear();
  for (int i = 0; i < whisper_full_n_segments(ctx); i++) *text += whisper_full_get_segment_text(ctx, i);

  const double elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000;
  NSLog(@"[WhisperStt] audio=%dms total=%.0fms audio_ctx=%d %s threads=%d lang=%@%s", count / 16,
        elapsedMs, audioCtx, gpu ? "metal" : "cpu", threads, language, fallback ? "" : " fallback=off");
  // Smoothed cost per encoder position, for deciding whether a loop retry is affordable
  const double sample = elapsedMs / (audioCtx ? audioCtx : kMaxAudioCtx);
  double &perPosition = _msPerPosition[gpu];
  perPosition = perPosition == 0 ? sample : 0.7 * perPosition + 0.3 * sample;
  return kRunOK;
}

// BEGIN text checks (compiled on its own by the bench's loop test; plain C++ only)

// Characters of scripts written without spaces between words (Chinese, Japanese kana, Thai, Lao,
// Khmer, Myanmar): each is its own word, weighted 1/2, since about two of them carry what one
// English word does. Without this a whole Chinese sentence was one "word" and loops went unnoticed.
static bool IsUnspacedScript(uint32_t c) {
  return (c >= 0x3040 && c <= 0x30FF) || (c >= 0x3400 && c <= 0x4DBF) || (c >= 0x4E00 && c <= 0x9FFF) ||
         (c >= 0xF900 && c <= 0xFAFF) || (c >= 0x0E00 && c <= 0x0EFF) || (c >= 0x1780 && c <= 0x17FF) ||
         (c >= 0x1000 && c <= 0x109F);
}

// Punctuation that separates words: ASCII except letters/digits/apostrophe, plus Latin-1 and
// general punctuation, CJK and fullwidth punctuation, Devanagari danda, Arabic comma/stops
static bool IsSeparator(uint32_t c) {
  if (c < 0x80) return !isalnum((int)c) && c != '\'';
  return (c >= 0xA0 && c <= 0xBF) || (c >= 0x2000 && c <= 0x206F) || (c >= 0x3000 && c <= 0x303F) ||
         (c >= 0xFF00 && c <= 0xFF0F) || (c >= 0xFF1A && c <= 0xFF20) || c == 0x0964 || c == 0x0965 ||
         c == 0x060C || c == 0x061B || c == 0x061F || c == 0x06D4;
}

// Decodes one UTF-8 character at text[i], returning its length; a malformed byte is its own character
static int DecodeUtf8(const std::string &text, size_t i, uint32_t *c) {
  const unsigned char b = (unsigned char)text[i];
  const int len = b < 0x80 ? 1 : (b >> 5) == 0x6 ? 2 : (b >> 4) == 0xE ? 3 : (b >> 3) == 0x1E ? 4 : 0;
  if (len == 0 || i + len > text.size()) { *c = b; return 1; }
  uint32_t v = len == 1 ? b : b & (0xFF >> (len + 1));
  for (int k = 1; k < len; k++) {
    const unsigned char cb = (unsigned char)text[i + k];
    if ((cb & 0xC0) != 0x80) { *c = b; return 1; }
    v = (v << 6) | (cb & 0x3F);
  }
  *c = v;
  return len;
}

struct Words {
  std::vector<std::string> words;   // lowercased (ASCII)
  std::vector<size_t> starts;       // byte offset of each word in the text
  std::vector<float> sum;           // sum[i] = total weight of words[0..i)
  float weight(int from, int to) const { return sum[to] - sum[from]; }
};

static Words SplitWords(const std::string &text) {
  Words w;
  w.sum.push_back(0);
  std::string word;
  auto flush = [&] {
    if (word.empty()) return;
    w.words.push_back(word);
    w.sum.push_back(w.sum.back() + 1);
    word.clear();
  };
  for (size_t i = 0; i < text.size();) {
    uint32_t c;
    const int len = DecodeUtf8(text, i, &c);
    if (IsSeparator(c)) {
      flush();
    } else if (IsUnspacedScript(c)) {
      flush();
      w.starts.push_back(i);
      w.words.push_back(text.substr(i, len));
      w.sum.push_back(w.sum.back() + 0.5f);
    } else {
      if (word.empty()) w.starts.push_back(i);
      for (int k = 0; k < len; k++) word += (char)tolower((unsigned char)text[i + k]);
    }
    i += len;
  }
  flush();
  return w;
}

// If the text after some word repeats the opening words (worth at least 3 words), i.e. the decoder
// restarted the transcript, sets `out` to the text before the restart. The last word may be cut
// short (max_tokens stops the decoder mid-word)
static bool TrimRestart(const std::string &text, std::string *out) {
  const Words w = SplitWords(text);
  const int n = (int)w.words.size();
  for (int k = 1; k < n; k++) {
    if (w.weight(0, k) < 3 || w.weight(k, n) < 3) continue;
    const int m = n - k;
    bool restarts = true;
    for (int i = 0; i < m && restarts; i++) {
      restarts = w.words[k + i] == w.words[i] || (i == m - 1 && w.words[i].rfind(w.words[k + i], 0) == 0);
    }
    if (restarts) {
      std::string head = text.substr(0, w.starts[k]);
      while (!head.empty() && (head.back() == ' ' || head.back() == ',')) head.pop_back();
      *out = head;
      return true;
    }
  }
  return false;
}

// Too many words for the audio length, a phrase worth 3+ words repeated back to back,
// or a phrase worth 3-6 words repeated 3+ times anywhere
static bool LooksLikeLoop(const std::string &text, int nSamples) {
  const Words w = SplitWords(text);
  const int n = (int)w.words.size();
  if (w.weight(0, n) > 6 + (float)nSamples * 5 / kSampleRate) return true;

  for (int len = 1; len <= n / 2; len++) {
    for (int i = 0; i + 2 * len <= n; i++) {
      if (w.weight(i, i + len) < 3) continue;
      if (std::equal(w.words.begin() + i, w.words.begin() + i + len, w.words.begin() + i + len)) return true;
    }
  }
  for (int len = 1; len <= 12; len++) {
    std::map<std::vector<std::string>, int> counts;
    for (int i = 0; i + len <= n; i++) {
      const float weight = w.weight(i, i + len);
      if (weight < 3 || weight > 6) continue;
      if (++counts[std::vector<std::string>(w.words.begin() + i, w.words.begin() + i + len)] >= 3) return true;
    }
  }
  return false;
}

// Best-effort text for a loop that is too expensive to retry: cut where the repetition begins
// (keeping the first occurrence of a back-to-back phrase, or up to the second occurrence of a phrase
// that appears 3+ times), then drop words beyond what the audio length can hold.
static std::string CutLoop(const std::string &text, int nSamples) {
  const Words w = SplitWords(text);
  const int n = (int)w.words.size();
  int cut = n;
  for (int len = 1; len <= n / 2; len++) {
    for (int i = 0; i + 2 * len <= n && i + len < cut; i++) {
      if (w.weight(i, i + len) < 3) continue;
      if (std::equal(w.words.begin() + i, w.words.begin() + i + len, w.words.begin() + i + len)) {
        cut = i + len;
        break;
      }
    }
  }
  for (int len = 1; len <= 12; len++) {
    std::map<std::vector<std::string>, std::vector<int>> seen;
    for (int i = 0; i + len <= n; i++) { // whole text: the 3rd copy may lie past an earlier cut
      const float weight = w.weight(i, i + len);
      if (weight < 3 || weight > 6) continue;
      auto &at = seen[std::vector<std::string>(w.words.begin() + i, w.words.begin() + i + len)];
      at.push_back(i);
      if (at.size() >= 3) {
        cut = std::min(cut, at[1]);
        break;
      }
    }
  }
  const float maxWeight = 6 + (float)nSamples * 5 / kSampleRate;
  while (cut > 0 && w.weight(0, cut) > maxWeight) cut--;
  if (cut == n) return text;
  std::string head = cut == 0 ? "" : text.substr(0, w.starts[cut]);
  while (!head.empty() && (head.back() == ' ' || head.back() == ',')) head.pop_back();
  return head;
}

// END text checks

static NSString *Trimmed(const std::string &text) {
  // whisper can end on a multibyte character split across tokens: drop up to 3 trailing bytes
  NSString *s = nil;
  for (size_t cut = 0; !s && cut <= 3 && cut <= text.size(); cut++) {
    s = [[NSString alloc] initWithBytes:text.data() length:text.size() - cut encoding:NSUTF8StringEncoding];
  }
  return [s ?: @"" stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

@end
