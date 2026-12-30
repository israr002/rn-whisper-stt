#import "WSTStreamingTranscriber.h"

#import <AVFoundation/AVFoundation.h>
#import <algorithm>
#import <atomic>
#import <deque>
#import <vector>

#import "WSTVad.h"

static const int kSampleRate = 16000;

@implementation WSTStreamingConfig
- (instancetype)init {
  if ((self = [super init])) {
    _speechThreshold = 0.45f;
    _silenceThreshold = 0.3f;
    _endSilenceMs = 700;
    _minUtteranceMs = 1000;
    _maxHoldSilenceMs = 2000;
    _minSpeechMs = 250;
    _carryWindowMs = 2000;
    _maxUtteranceMs = 20000;
    _preRollMs = 800;
    _livePartials = YES;
    _partialIntervalMs = 600;
    _speculativeSilenceMs = 200;
  }
  return self;
}
@end

// Look-back before speech onset (same values as Android's StreamingTranscriber)
static const int kLookBackMs = 5000;
static const int kLookBackGapMs = 1500;
static const float kWeakSpeechProb = 0.15f;
// Loud = this many times the quietest recent chunk, and at least kMinLoudRms
static const float kLoudOverFloor = 3.0f;
static const float kMinLoudRms = 0.01f;
static const int kLookBackMarginChunks = 6; // ~190 ms before the first evidence
// Automatic gain for the VAD's input (see -feed:)
static const float kVadTargetRms = 0.06f; // for the 90th-percentile chunk
static const float kMaxVadGain = 12.0f;
static const size_t kLevelWindowChunks = 312; // ~10 s

struct WSTChunk {
  std::vector<float> frame;
  float prob;
  float rms;
};

// Transcript text for log messages: users' speech stays out of the system log (readable by
// sysdiagnose and log tools) except in Debug builds. Timings are always logged.
static NSString *LogText(NSString *text) {
#if DEBUG
  return text;
#else
  return [NSString stringWithFormat:@"<%lu chars>", (unsigned long)text.length];
#endif
}

static double NowMs(void) {
  return CACurrentMediaTime() * 1000.0;
}

// Wall clock for the audio heartbeat: unlike CACurrentMediaTime it keeps counting while the
// device sleeps, so a suspension shows up as lost audio
static double WallMs(void) {
  return NSDate.timeIntervalSinceReferenceDate * 1000.0;
}
static const double kAudioGapMs = 1000;    // tap buffers arrive every ~100 ms
static const double kHeartbeatMs = 30000;

@implementation WSTStreamingTranscriber {
  id<WSTSpeechEngine> _engine;
  dispatch_queue_t _worker;
  dispatch_queue_t _audioQueue; // VAD + segmenting, off the real-time audio thread
  NSString *_vadModelPath;
  WSTStreamingConfig *_config;
  WSTTranscriptHandler _onTranscript;
  WSTErrorHandler _onError;
  WSTStateHandler _onState;

  AVAudioEngine *_audioEngine;
  AVAudioConverter *_converter;
  AVAudioFormat *_targetFormat;
  WSTVad *_vad;
  std::atomic<bool> _running;
  std::atomic<bool> _workerBusy;
  // Mid-speech partials are cancellable: each gets a unique run id, and _liveRunId is the one in
  // progress (0: none). With a slow model a partial takes seconds, and the speculative run or the
  // final would otherwise wait for text that is about to be replaced anyway
  std::atomic<int> _runIds;
  std::atomic<int> _liveRunId;
  int _cancelledRunId; // _audioQueue only
  // Live partials only update the UI: after one that took T ms, wait at least T before the next,
  // so they use at most half the compute and finals start promptly whatever the model's speed.
  // With a fast model partialIntervalMs is the limit
  std::atomic<double> _nextLivePartialAt;
  dispatch_source_t _fileTimer; // config.audioFile: feeds the file in real time on _audioQueue
  // Microphone audio received vs wall time (_audioQueue): a suspended app or a stalled audio
  // session loses that audio, so it is logged as a heartbeat and as gaps
  double _hbStartMs;
  double _hbLastFeedMs;
  double _hbLastLogMs;
  int64_t _hbSamples;

  // --- Segmenter state: _audioQueue only ---
  std::vector<float> _pending; // resampled audio not yet fed to the VAD
  std::deque<WSTChunk> _preRoll; // recent chunks from before speech onset
  std::deque<float> _levels;     // RMS of the last ~10 s of chunks
  float _gain;                   // VAD input gain derived from them
  std::vector<float> _audio;
  BOOL _active, _inSpeech;
  int _speechMs, _trailingSilenceMs, _segmentId;
  float _speechProbSum;    // VAD score summed over this utterance's speech chunks: see -surelySpeech
  int _speechChunks;
  size_t _speechEnd;       // audio length right after the last speech chunk
  long _submittedSpeechEnd;
  double _lastPartialAt;
  // A too-short burst (e.g. "ask not" under noise) waiting to be prepended to the next utterance
  std::vector<float> _carry;
  int _carrySpeechMs, _chunksSinceCarry;

  // --- Last result: _worker only ---
  int _cachedId;
  size_t _cachedSpeechEnd;
  NSString *_cachedText;
  NSString *_cachedLanguage;

  // --- Language (same rules as Android). Detection on a second of audio is unreliable, so an
  // utterance keeps the first language detected with confidence, and utterances detected without
  // confidence fall back to the session's last confident language. Set at init, then _worker only
  BOOL _autoDetect;
  NSString *_fixedLanguage;
  int _lockedId;
  NSString *_lockedLanguage;
  NSString *_sessionLanguage;
}

// Renormalised over the candidate languages
static const float kConfidentLanguage = 0.7f;
static const int kLockLanguageMs = 3000;
// See -surelySpeech (same values as Android)
static const int kRetryMinSpeechMs = 1000;
static const float kRetryMinProb = 0.8f;

- (instancetype)initWithEngine:(id<WSTSpeechEngine>)engine
                        worker:(dispatch_queue_t)worker
                  vadModelPath:(NSString *)vadModelPath
                        config:(WSTStreamingConfig *)config
                  onTranscript:(WSTTranscriptHandler)onTranscript
                       onError:(WSTErrorHandler)onError
                       onState:(WSTStateHandler)onState {
  if ((self = [super init])) {
    _engine = engine;
    _worker = worker;
    _vadModelPath = vadModelPath;
    _config = config;
    _onTranscript = onTranscript;
    _onError = onError;
    _onState = onState;
    _audioQueue = dispatch_queue_create("WhisperAudio", dispatch_queue_attr_make_with_qos_class(
                                                          DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
    _running = false;
    _workerBusy = false;
    _runIds = 0;
    _liveRunId = 0;
    _cancelledRunId = 0;
    _nextLivePartialAt = 0;
    _cachedId = -1;
    _lockedId = -1;
    NSString *language = config.language;
    const BOOL fixed = language.length && ![language isEqualToString:@"auto"];
    _autoDetect = engine.isMultilingual && !fixed && config.languages.count != 1;
    _fixedLanguage = fixed                          ? language
                     : config.languages.count == 1 ? config.languages[0]
                                                   : engine.defaultLanguage;
    _cachedText = @"";
  }
  return self;
}

#pragma mark - Capture

- (BOOL)start:(NSString **)errorMessage {
  if (_running) return YES;
  _vad = [[WSTVad alloc] initWithModelPath:_vadModelPath];
  if (!_vad) {
    if (errorMessage) *errorMessage = @"Could not load the VAD model";
    return NO;
  }
  if (_config.audioFile.length) return [self startFile:errorMessage];
  _hbStartMs = _hbLastFeedMs = _hbLastLogMs = WallMs();
  _hbSamples = 0;

  NSError *error = nil;
  AVAudioSession *session = AVAudioSession.sharedInstance;
  // .measurement turns off the system's voice processing (AGC, noise suppression): raw audio is
  // closest to what Whisper was trained on. playAndRecord + mixing keeps other app audio working.
  if (![session setCategory:AVAudioSessionCategoryPlayAndRecord
                       mode:AVAudioSessionModeMeasurement
                    options:AVAudioSessionCategoryOptionDefaultToSpeaker |
                            AVAudioSessionCategoryOptionAllowBluetoothHFP |
                            AVAudioSessionCategoryOptionMixWithOthers
                      error:&error] ||
      ![session setActive:YES error:&error]) {
    if (errorMessage) *errorMessage = [NSString stringWithFormat:@"Audio session: %@", error.localizedDescription];
    return NO;
  }

  _audioEngine = [AVAudioEngine new];
  AVAudioInputNode *input = _audioEngine.inputNode;
  AVAudioFormat *inputFormat = [input outputFormatForBus:0];
  if (inputFormat.sampleRate == 0) {
    if (errorMessage) *errorMessage = @"No microphone input available";
    return NO;
  }
  _targetFormat = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                   sampleRate:kSampleRate
                                                     channels:1
                                                  interleaved:NO];
  _converter = [[AVAudioConverter alloc] initFromFormat:inputFormat toFormat:_targetFormat];

  [self resetSegmenter];
  __weak __typeof(self) weakSelf = self;
  [input installTapOnBus:0
              bufferSize:4096
                  format:inputFormat
                   block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
                     [weakSelf onInputBuffer:buffer];
                   }];
  [_audioEngine prepare];
  if (![_audioEngine startAndReturnError:&error]) {
    [input removeTapOnBus:0];
    if (errorMessage) *errorMessage = [NSString stringWithFormat:@"Audio engine: %@", error.localizedDescription];
    return NO;
  }
  _running = true;

  [NSNotificationCenter.defaultCenter addObserver:self
                                         selector:@selector(onInterruption:)
                                             name:AVAudioSessionInterruptionNotification
                                           object:session];
  return YES;
}

/// Testing: feeds config.audioFile in 100 ms chunks paced by the wall clock, as a microphone would.
/// Each chunk is read when it is due, so file length costs no memory
- (BOOL)startFile:(NSString **)errorMessage {
  NSString *path = [_config.audioFile hasPrefix:@"file://"] ? [NSURL URLWithString:_config.audioFile].path
                                                            : _config.audioFile;
  if (!path.isAbsolutePath) {
    // Relative to the app's Documents folder
    NSString *docs = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    path = [docs stringByAppendingPathComponent:path];
  }
  NSError *error = nil;
  AVAudioFile *file = [[AVAudioFile alloc] initForReading:[NSURL fileURLWithPath:path]
                                             commonFormat:AVAudioPCMFormatFloat32
                                              interleaved:NO
                                                    error:&error];
  if (!file || file.processingFormat.sampleRate != kSampleRate || file.processingFormat.channelCount != 1) {
    if (errorMessage) *errorMessage = file ? @"audioFile must be 16 kHz mono" : error.localizedDescription;
    return NO;
  }
  const AVAudioFrameCount chunkFrames = kSampleRate / 10;
  AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:file.processingFormat
                                                           frameCapacity:chunkFrames];
  [self resetSegmenter];
  _running = true;
  const double t0 = CACurrentMediaTime();
  _fileTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _audioQueue);
  dispatch_source_set_timer(_fileTimer, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC),
                            100 * NSEC_PER_MSEC, 0);
  __weak __typeof(self) weakSelf = self;
  // Not strongSelf->_fileTimer: stop clears that on another thread
  __weak dispatch_source_t weakTimer = _fileTimer;
  dispatch_source_set_event_handler(_fileTimer, ^{
    __typeof(self) strongSelf = weakSelf;
    dispatch_source_t timer = weakTimer;
    if (!strongSelf || !timer) return;
    const AVAudioFramePosition due =
        MIN(file.length, (AVAudioFramePosition)((CACurrentMediaTime() - t0) * kSampleRate));
    while (strongSelf->_running && file.framePosition < due) {
      const AVAudioFrameCount frames = (AVAudioFrameCount)MIN(due - file.framePosition, (AVAudioFramePosition)chunkFrames);
      NSError *readError = nil;
      if (![file readIntoBuffer:buffer frameCount:frames error:&readError] || buffer.frameLength == 0) {
        dispatch_source_cancel(timer);
        if (readError) {
          strongSelf->_onError([NSString stringWithFormat:@"Could not read audioFile: %@", readError.localizedDescription]);
        }
        return;
      }
      const float *samples = buffer.floatChannelData[0];
      [strongSelf feed:std::vector<float>(samples, samples + buffer.frameLength)];
    }
    // Like a microphone that keeps running: the session stays open until stop
    if (file.framePosition >= file.length) dispatch_source_cancel(timer);
  });
  dispatch_resume(_fileTimer);
  return YES;
}

/// Runs on the real-time audio thread: convert to 16 kHz mono and hand off.
- (void)onInputBuffer:(AVAudioPCMBuffer *)buffer {
  if (!_running) return;
  double ratio = kSampleRate / buffer.format.sampleRate;
  AVAudioFrameCount capacity = (AVAudioFrameCount)(buffer.frameLength * ratio) + 32;
  AVAudioPCMBuffer *out = [[AVAudioPCMBuffer alloc] initWithPCMFormat:_targetFormat frameCapacity:capacity];

  __block BOOL consumed = NO;
  NSError *error = nil;
  [_converter convertToBuffer:out
                        error:&error
           withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount n, AVAudioConverterInputStatus *status) {
             if (consumed) {
               *status = AVAudioConverterInputStatus_NoDataNow;
               return nil;
             }
             consumed = YES;
             *status = AVAudioConverterInputStatus_HaveData;
             return buffer;
           }];
  if (error || out.frameLength == 0) return;

  std::vector<float> samples(out.floatChannelData[0], out.floatChannelData[0] + out.frameLength);
  dispatch_async(_audioQueue, ^{
    [self feed:samples];
  });
}

- (void)onInterruption:(NSNotification *)note {
  AVAudioSessionInterruptionType type =
      (AVAudioSessionInterruptionType)[note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
  // Reason: 0 default (another app or a call), 2 built-in mic muted (e.g. a closed iPad case),
  // 3 route disconnected
  NSLog(@"[WhisperStt] Audio interruption %@ reason=%@ options=%@",
        type == AVAudioSessionInterruptionTypeBegan ? @"began" : @"ended",
        note.userInfo[AVAudioSessionInterruptionReasonKey], note.userInfo[AVAudioSessionInterruptionOptionKey]);
  if (type == AVAudioSessionInterruptionTypeBegan) {
    _onState(@"interrupted");
  } else if (_running) {
    // Resume after the interruption ends (call declined/ended). The notification arrives on the
    // main thread, and setActive blocks while the audio server works, so resume off it
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      [self resumeAfterInterruption];
    });
  }
}

- (void)resumeAfterInterruption {
  @synchronized(self) { // against stopWithCompletion tearing the engine down
    if (!_running || !_audioEngine) return;
    NSError *error = nil;
    [AVAudioSession.sharedInstance setActive:YES error:&error];
    if ([_audioEngine startAndReturnError:&error]) {
      _onState(@"resumed");
    } else {
      _onError([NSString stringWithFormat:@"Could not resume recording: %@", error.localizedDescription]);
    }
  }
}

- (void)stopWithCompletion:(dispatch_block_t)completion {
  if (!_running) {
    completion();
    return;
  }
  _running = false;
  if (_fileTimer) {
    dispatch_source_cancel(_fileTimer);
    _fileTimer = nil;
  } else {
    [NSNotificationCenter.defaultCenter removeObserver:self name:AVAudioSessionInterruptionNotification object:nil];
    @synchronized(self) { // a resume after an interruption may be in progress
      [_audioEngine.inputNode removeTapOnBus:0];
      [_audioEngine stop];
      _audioEngine = nil;
      [AVAudioSession.sharedInstance setActive:NO
                                   withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation
                                         error:nil];
    }
  }

  // Audio queue first (flush the trailing utterance), then drain the worker: both are serial
  dispatch_async(_audioQueue, ^{
    [self flush:YES];
    dispatch_async(self->_worker, ^{
      completion();
    });
  });
}

#pragma mark - Segmenter (_audioQueue)

- (int)chunkMs {
  return WSTVad.chunkSize * 1000 / kSampleRate;
}

- (void)resetSegmenter {
  dispatch_sync(_audioQueue, ^{
    self->_pending.clear();
    self->_preRoll.clear();
    self->_audio.clear();
    self->_active = self->_inSpeech = NO;
    self->_segmentId = 0;
    self->_carry.clear();
    self->_levels.clear();
    self->_gain = 1;
    [self->_vad reset];
  });
}

- (void)feed:(const std::vector<float> &)samples {
  if (_hbStartMs > 0) { // microphone only
    const double now = WallMs();
    _hbSamples += (int64_t)samples.size();
    if (now - _hbLastFeedMs > kAudioGapMs) {
      NSLog(@"[WhisperStt] Audio gap: no microphone audio for %.0fms", now - _hbLastFeedMs);
    }
    _hbLastFeedMs = now;
    if (now - _hbLastLogMs >= kHeartbeatMs) {
      _hbLastLogMs = now;
      const double wallMs = now - _hbStartMs;
      const double audioMs = _hbSamples * 1000.0 / kSampleRate;
      NSLog(@"[WhisperStt] Audio heartbeat: wall=%.0fms audio=%.0fms lost=%.0fms", wallMs, audioMs,
            MAX(0.0, wallMs - audioMs));
    }
  }
  _pending.insert(_pending.end(), samples.begin(), samples.end());
  const size_t chunk = WSTVad.chunkSize;
  size_t offset = 0;
  while (_pending.size() - offset >= chunk) {
    std::vector<float> frame(_pending.begin() + offset, _pending.begin() + offset + chunk);
    offset += chunk;
    // Silero is level-sensitive, and the iPhone mic in measurement mode has no automatic gain:
    // far-field speech arrived at RMS 0.005-0.015 and scored 0.1-0.3 (0.6-0.9 once amplified).
    // Scale the VAD's copy so the loud part of the last ~10 s sits near kVadTargetRms. A
    // percentile, not the peak: one bang must not pull the gain down (a peak tracker lost 40 s of
    // speech that way). Whisper still gets the original samples.
    double sum = 0;
    for (float x : frame) sum += (double)x * x;
    const float rms = (float)sqrt(sum / frame.size());
    _levels.push_back(rms);
    if (_levels.size() > kLevelWindowChunks) _levels.pop_front();
    std::vector<float> sorted(_levels.begin(), _levels.end());
    const size_t rank = sorted.size() * 9 / 10;
    std::nth_element(sorted.begin(), sorted.begin() + rank, sorted.end());
    _gain = MAX(1.0f, MIN(kMaxVadGain, kVadTargetRms / MAX(sorted[rank], 1e-5f)));
    std::vector<float> boosted(frame);
    for (float &x : boosted) x = MAX(-1.0f, MIN(1.0f, x * _gain));
    float prob = [_vad process:boosted.data()];
    [self push:frame prob:prob rms:rms * _gain];
  }
  _pending.erase(_pending.begin(), _pending.begin() + offset);
}

- (void)push:(const std::vector<float> &)frame prob:(float)prob rms:(float)rms {
  const int chunkMs = [self chunkMs];
  if (!_active) {
    if (!_carry.empty() && ++_chunksSinceCarry * chunkMs > _config.carryWindowMs) {
      NSLog(@"[WhisperStt] Dropped %dms speech burst (nothing followed)", _carrySpeechMs);
      _carry.clear();
    }
    if (prob >= _config.speechThreshold) {
      _active = _inSpeech = YES;
      _segmentId++;
      _audio.clear();
      _speechMs = _trailingSilenceMs = 0;
      _speechProbSum = 0;
      _speechChunks = 0;
      _speechEnd = 0;
      _submittedSpeechEnd = -1;
      _lastPartialAt = NowMs();
      if (!_carry.empty()) {
        NSLog(@"[WhisperStt] #%d starts with a carried %dms burst", _segmentId, _carrySpeechMs);
        _audio = _carry;
        _speechMs = _carrySpeechMs;
        _carry.clear();
      }
      for (size_t i = [self preRollStart]; i < _preRoll.size(); i++) {
        _audio.insert(_audio.end(), _preRoll[i].frame.begin(), _preRoll[i].frame.end());
      }
      _preRoll.clear();
    } else {
      _preRoll.push_back({frame, prob, rms});
      if ((int)_preRoll.size() > MAX(_config.preRollMs, kLookBackMs) / chunkMs) _preRoll.pop_front();
      return;
    }
  }

  _audio.insert(_audio.end(), frame.begin(), frame.end());
  _inSpeech = _inSpeech ? prob >= _config.silenceThreshold : prob >= _config.speechThreshold;
  if (_inSpeech) {
    _speechMs += chunkMs;
    _speechProbSum += prob;
    _speechChunks++;
    _trailingSilenceMs = 0;
    _speechEnd = _audio.size();
  } else {
    _trailingSilenceMs += chunkMs;
  }

  int utteranceMs = (int)(_audio.size() * 1000 / kSampleRate);
  BOOL ended = (_trailingSilenceMs >= _config.endSilenceMs && _speechMs >= _config.minUtteranceMs) ||
               _trailingSilenceMs >= _config.maxHoldSilenceMs || utteranceMs >= _config.maxUtteranceMs;
  if (ended) {
    // Silero's recurrent state drifts during a recording (Android, vivo V2231: speech after the
    // first utterance scored 0.1-0.5 instead of 0.6-0.95 and whole phrases were missed). Start
    // each utterance with a fresh state, but not after a max-length cut: speech is still going on
    BOOL endedOnPause = _trailingSilenceMs >= _config.endSilenceMs;
    if (_submittedSpeechEnd != (long)_speechEnd) [self cancelLivePartial];
    [self flush:NO];
    if (endedOnPause) [_vad reset];
  } else if (_workerBusy) {
    // Not cancelled at a speculativeSilenceMs pause: those happen mid-sentence all the time, and
    // cancelling there wasted 68 s of 267 s of compute in a 5-minute session (Android, "small").
    // Only the end of the utterance cancels (above)
    return;
  } else if (!_inSpeech && _trailingSilenceMs >= _config.speculativeSilenceMs &&
             _speechMs >= _config.minSpeechMs && _submittedSpeechEnd != (long)_speechEnd) {
    // Speech probably ended: transcribe now instead of waiting out endSilenceMs
    [self submit:[self trimmedEnd] isFinal:NO live:NO];
  } else if (_config.livePartials && _inSpeech && !_engine.inBackground &&
             NowMs() - _lastPartialAt >= _config.partialIntervalMs && NowMs() >= _nextLivePartialAt) {
    // Partials only update the UI: skip them in the background, where runs are on the CPU
    [self submit:_audio.size() isFinal:NO live:YES];
  }
}

/// Enough speech, scored high enough, to ask the engine to try again when it returns no text. On 543
/// utterances cut from ESC-50 noise, TinyASR's second try without this check invented Hindi for 201;
/// with it, 31 (24 without a second try). It still filled in 7 of the 9 noisy Hindi phone calls that
/// had come back empty.
- (BOOL)surelySpeech {
  return _speechMs >= kRetryMinSpeechMs && _speechChunks > 0 && _speechProbSum / _speechChunks >= kRetryMinProb;
}

- (void)cancelLivePartial {
  const int runId = _liveRunId;
  if (runId != 0 && runId != _cancelledRunId) {
    _cancelledRunId = runId;
    [_engine abortRun:runId];
    NSLog(@"[WhisperStt] #%d cancelled the partial in progress: speech ended", _segmentId);
  }
}

/// Where in _preRoll the new utterance starts. Normally the last preRollMs.
///
/// Silero can score real speech near zero: "ask not" in the JFK clip is as loud as its neighbours
/// but scored 0.0-0.4, so it never started an utterance and was lost. Whisper is the better judge,
/// so when the audio before the onset holds evidence of speech (a weak VAD score, or audio well
/// above the noise floor) the utterance starts there instead. The search walks back from the onset
/// and stops at the first quiet gap of kLookBackGapMs.
- (size_t)preRollStart {
  const int chunkMs = [self chunkMs];
  const long size = (long)_preRoll.size();
  const long fallback = MAX(0L, size - _config.preRollMs / chunkMs);
  float floor = FLT_MAX;
  for (const auto &c : _preRoll) floor = MIN(floor, c.rms);
  const float loud = MAX(floor * kLoudOverFloor, kMinLoudRms);
  auto evidence = [&](long i) { return _preRoll[i].prob >= kWeakSpeechProb || _preRoll[i].rms >= loud; };
  long start = fallback;
  for (long i = fallback - 1; i >= 0; i--) {
    // Two chunks in a row: a single click isn't evidence
    if (evidence(i) && evidence(i + 1)) {
      start = i;
    } else if ((start - i) * chunkMs > kLookBackGapMs) {
      break;
    }
  }
  return (size_t)(start == fallback ? fallback : MAX(0L, start - kLookBackMarginChunks));
}

/// Keep ~300 ms of the trailing pause; Whisper doesn't need the rest
- (size_t)trimmedEnd {
  return MIN(_audio.size(), _speechEnd + (size_t)MIN(_trailingSilenceMs, 300) * kSampleRate / 1000);
}

- (void)flush:(BOOL)force {
  if (!_active) return;
  _active = NO;
  if (_speechMs < _config.minSpeechMs) {
    // Too short to transcribe alone. Keep it in case more speech follows; the UI drops any
    // partial it showed for this id
    if (!force) {
      // All of it, not just up to the last detected speech: the VAD may have missed the rest of
      // the phrase (see preRollStart)
      _carry = _audio;
      _carrySpeechMs = _speechMs;
      _chunksSinceCarry = 0;
    }
    if (_config.livePartials) _onTranscript(_segmentId, @"", YES, 0, 0, _fixedLanguage);
    return;
  }
  const size_t end = [self trimmedEnd];
  [self submit:end isFinal:YES live:NO];
  if (!force) {
    // The pause after the last detected speech can hold speech the VAD scored low (e.g. the next
    // phrase starting while a short utterance waited out maxHoldSilenceMs). Don't discard it:
    // hand it to the look-back of the next utterance
    const size_t chunk = WSTVad.chunkSize;
    for (size_t i = end; i + chunk <= _audio.size(); i += chunk) {
      std::vector<float> f(_audio.begin() + i, _audio.begin() + i + chunk);
      double sum = 0;
      for (float x : f) sum += (double)x * x;
      _preRoll.push_back({f, 0.0f, (float)sqrt(sum / chunk) * _gain});
    }
    while ((int)_preRoll.size() > MAX(_config.preRollMs, kLookBackMs) / [self chunkMs]) _preRoll.pop_front();
  }
}

/// _worker only
- (NSString *)languageFor:(int)segmentId samples:(const std::vector<float> &)samples live:(BOOL)live {
  if (!_autoDetect) return _fixedLanguage;
  if (_lockedId == segmentId) return _lockedLanguage;
  // A guess on less than kLockLanguageMs can't lock and is often wrong, and each costs an encoder
  // pass: mid-speech partials that short show the session's language instead. Speculative runs
  // and finals always detect
  if (live && _sessionLanguage && samples.size() < (size_t)kLockLanguageMs * kSampleRate / 1000) {
    return _sessionLanguage;
  }
  float probability = 0;
  NSString *guess = [_engine detectLanguage:samples.data()
                                      count:(int)samples.size()
                                 candidates:_config.languages
                                probability:&probability];
  if (!guess) return _sessionLanguage ?: (_config.languages.firstObject ?: @"en");
  if (probability < kConfidentLanguage) return _sessionLanguage ?: guess;
  // An early partial can be confidently wrong: only a longer stretch decides for the utterance
  // (and the session). On 33 FLEURS clips (7 languages), 7 of 21 confident guesses on 1.5 s of
  // speech were wrong, 1 of 30 on 3 s
  if (samples.size() >= (size_t)kLockLanguageMs * kSampleRate / 1000) {
    _lockedId = segmentId;
    _lockedLanguage = guess;
    _sessionLanguage = guess;
  }
  return guess;
}

/// `live`: a partial during speech, cancelled once speech ends (see _liveRunId)
- (void)submit:(size_t)end isFinal:(BOOL)isFinal live:(BOOL)live {
  _lastPartialAt = NowMs();
  _submittedSpeechEnd = (long)_speechEnd;
  end = MAX((size_t)1, MIN(end, _audio.size()));

  int segmentId = _segmentId;
  size_t speechEnd = _speechEnd;
  const BOOL retryIfEmpty = isFinal && [self surelySpeech];
  auto samples = std::make_shared<std::vector<float>>(_audio.begin(), _audio.begin() + end);
  double queuedAt = NowMs();
  _workerBusy = true;
  dispatch_async(_worker, ^{
    self->_workerBusy = true;
    const int runId = live ? ++self->_runIds : 0;
    self->_liveRunId = runId;
    const double startedAt = NowMs();
    // A partial that already covered every speech chunk is as good as a fresh run
    // (unless it found nothing and the engine can try harder)
    BOOL reuse = isFinal && self->_cachedId == segmentId && self->_cachedSpeechEnd >= speechEnd &&
                 !(retryIfEmpty && self->_engine.canRetryIfEmpty && self->_cachedText.length == 0);
    NSString *language = reuse ? self->_cachedLanguage : [self languageFor:segmentId samples:*samples live:live];
    NSString *text = reuse ? self->_cachedText : [self->_engine transcribe:samples->data()
                                                                               count:(int)samples->size()
                                                                              prompt:self->_config.prompt
                                                                            language:language
                                                                               runId:runId
                                                                        retryIfEmpty:retryIfEmpty];
    self->_liveRunId = 0;
    if (!text) {
      NSLog(@"[WhisperStt] #%d partial cancelled after %.0fms", segmentId, NowMs() - queuedAt);
      self->_workerBusy = false;
      return;
    }
    // Whisper labels music or noise with symbols such as "♪ ♪" (suppress_nst only removes the
    // bracketed tags). Text without a letter or digit is treated as noise, like an empty result.
    if ([text rangeOfCharacterFromSet:NSCharacterSet.alphanumericCharacterSet].location == NSNotFound) text = @"";
    if (live) self->_nextLivePartialAt = NowMs() + (NowMs() - startedAt);
    self->_cachedId = segmentId;
    self->_cachedSpeechEnd = speechEnd;
    self->_cachedText = text;
    self->_cachedLanguage = language;
    int audioMs = (int)(samples->size() * 1000 / kSampleRate);
    double latency = NowMs() - queuedAt;
    NSLog(@"[WhisperStt] #%d %@ audio=%dms latency=%.0fms lang=%@: %@", segmentId,
          !isFinal ? @"partial" : (reuse ? @"final(reused)" : @"final"), audioMs, latency, language, LogText(text));
    self->_onTranscript(segmentId, text, isFinal, audioMs, latency, language);
    self->_workerBusy = false;
  });
}

@end
