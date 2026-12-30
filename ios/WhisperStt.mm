#import "WhisperStt.h"

#import <AVFoundation/AVFoundation.h>

#import "WSTEngine.h"
#import "WSTModelStore.h"
#import "WSTStreamingTranscriber.h"
#import "WSTTinyAsrEngine.h"

#include <atomic>

static NSString *const kEventTranscript = @"WhisperSttTranscript";
static NSString *const kEventError = @"WhisperSttError";
static NSString *const kEventDownloadProgress = @"WhisperSttDownloadProgress";
static NSString *const kEventRecordingState = @"WhisperSttRecordingState";

@interface WhisperStt ()
// Replaced (on _worker) when a model of the other engine is loaded; read from other threads
@property (atomic, strong) id<WSTSpeechEngine> engine;
@end

@implementation WhisperStt {
  WSTModelStore *_models;
  // Serial: model loading, then every transcription job, strictly in order
  dispatch_queue_t _worker;
  dispatch_group_t _backendsReady; // Whisper's Metal shaders are compiled
  dispatch_group_t _stopping; // stopRecording() calls that still transcribe the end of the recording
  // Loads and releases not finished yet. Recording can't start meanwhile: it would hold on to an
  // engine that is about to be unloaded
  std::atomic<int> _engineChanges;
  WSTStreamingTranscriber *_transcriber;
  NSMutableDictionary<NSNumber *, NSString *> *_finalSegments;
  BOOL _hasListeners;
}

RCT_EXPORT_MODULE()

- (instancetype)init {
  if ((self = [super init])) {
    _engine = [WSTEngine new];
    _backendsReady = dispatch_group_create();
    _stopping = dispatch_group_create();
    _models = [WSTModelStore new];
    _worker = dispatch_queue_create("WhisperWorker", dispatch_queue_attr_make_with_qos_class(
                                                       DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
    _finalSegments = [NSMutableDictionary new];
    // Overlaps the one-time Metal shader compile with the model download. Loading a Whisper model
    // waits for it; nothing else uses the GPU
    dispatch_group_async(_backendsReady, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      [WSTEngine prepareBackends];
    });
  }
  return self;
}

+ (BOOL)requiresMainQueueSetup {
  return NO;
}

- (NSArray<NSString *> *)supportedEvents {
  return @[ kEventTranscript, kEventError, kEventDownloadProgress, kEventRecordingState ];
}

- (void)startObserving {
  _hasListeners = YES;
}

- (void)stopObserving {
  _hasListeners = NO;
}

- (void)emit:(NSString *)name body:(NSDictionary *)body {
  if (_hasListeners) [self sendEventWithName:name body:body];
}

#pragma mark - Models

- (void)downloadModel:(NSString *)url
             fileName:(NSString *)fileName
               sha256:(NSString *_Nullable)sha256
              resolve:(RCTPromiseResolveBlock)resolve
               reject:(RCTPromiseRejectBlock)reject {
  NSString *existing = [_models pathForFileName:fileName];
  if (existing) {
    resolve(existing);
    return;
  }
  __weak __typeof(self) weakSelf = self;
  [_models download:url
      fileName:fileName
        sha256:sha256
      progress:^(int64_t written, int64_t total) {
        [weakSelf emit:kEventDownloadProgress
                  body:@{
                    @"fileName" : fileName,
                    @"bytesWritten" : @(written),
                    @"totalBytes" : @(total),
                    @"progress" : @(total > 0 ? (double)written / total : -1),
                  }];
      }
      completion:^(NSString *path, NSString *code, NSString *message) {
        if (path) {
          resolve(path);
        } else {
          reject(code ?: @"E_DOWNLOAD", message ?: @"Download failed", nil);
        }
      }];
}

- (void)cancelDownload:(NSString *)fileName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  resolve(@([_models cancelFileName:fileName]));
}

- (void)getModelPath:(NSString *)fileName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  resolve([_models pathForFileName:fileName] ?: (id)[NSNull null]);
}

- (void)deleteModel:(NSString *)fileName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_models deleteFileName:fileName];
  resolve(nil);
}

#pragma mark - Engine

- (void)loadModel:(NSString *)modelPath resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  if (_transcriber) {
    reject(@"E_ALREADY_RECORDING", @"Stop recording before loading a model", nil);
    return;
  }
  _engineChanges++;
  // After a stopRecording() that is still finishing: it needs the engine it recorded with
  dispatch_group_notify(_stopping, _worker, ^{
    const BOOL tinyAsr = WSTModelFormatOfFile(modelPath) == WSTModelFormatTinyAsr;
    if (tinyAsr != [self.engine isKindOfClass:WSTTinyAsrEngine.class]) {
      [self.engine unload]; // before loading, so both models are never in memory
      if (tinyAsr) {
        self.engine = [[WSTTinyAsrEngine alloc] initWithVadPath:[self resourcePath:@"silero_vad" ofType:@"onnx"]];
      } else {
        self.engine = [WSTEngine new];
      }
    }
    if (!tinyAsr) dispatch_group_wait(self->_backendsReady, DISPATCH_TIME_FOREVER);
    id<WSTSpeechEngine> engine = self.engine;
    const BOOL loaded = [engine loadModelAtPath:modelPath];
    self->_engineChanges--;
    if (loaded) {
      resolve(nil);
    } else {
      NSString *reason = engine.loadError ? [@": " stringByAppendingString:engine.loadError] : @"";
      reject(@"E_MODEL", [NSString stringWithFormat:@"Failed to load model at %@%@", modelPath, reason], nil);
    }
  });
}

- (NSNumber *)isInitialized {
  return @(self.engine.isLoaded);
}

- (void)releaseModel:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  if (_transcriber) {
    reject(@"E_ALREADY_RECORDING", @"Stop recording before releasing the model", nil);
    return;
  }
  _engineChanges++;
  dispatch_group_notify(_stopping, _worker, ^{
    [self.engine unload];
    self->_engineChanges--;
    resolve(nil);
  });
}

#pragma mark - Recording

- (nullable NSString *)resourcePath:(NSString *)name ofType:(NSString *)type {
  NSURL *bundleURL = [[NSBundle bundleForClass:WhisperStt.class] URLForResource:@"WhisperStt" withExtension:@"bundle"];
  return [[NSBundle bundleWithURL:bundleURL] pathForResource:name ofType:type];
}

/// Why the loaded model can't record with these language options (and the error code), or nil.
- (nullable NSString *)problemWithLanguage:(nullable NSString *)language
                                candidates:(NSArray<NSString *> *)candidates
                                    engine:(id<WSTSpeechEngine>)engine
                                      code:(NSString **)code {
  *code = @"E_MODEL";
  if (engine.languages) { // TinyASR: exactly one language per recording
    NSString *available = [engine.languages componentsJoinedByString:@", "];
    if ([language isEqualToString:@"auto"] || (!language.length && candidates.count > 1)) {
      return [NSString stringWithFormat:@"The loaded model can't detect the language. Set `language` to one of: %@", available];
    }
    NSString *wanted = language.length ? language : candidates.firstObject;
    if (!wanted || [engine supportsLanguage:wanted]) return nil;
    return [NSString stringWithFormat:@"The loaded model doesn't have language '%@'. It has: %@", wanted, available];
  }
  NSMutableArray<NSString *> *unknown = [NSMutableArray new];
  if (language.length && ![engine supportsLanguage:language]) [unknown addObject:language];
  for (NSString *candidate in candidates) {
    if ([candidate isEqualToString:@"auto"] || ![engine supportsLanguage:candidate]) [unknown addObject:candidate];
  }
  if (unknown.count) {
    *code = @"E_RECORDING";
    return [NSString stringWithFormat:@"Unknown language '%@'. Use Whisper codes such as \"en\", \"de\" or \"hi\" (\"auto\" only as `language`)", unknown[0]];
  }
  NSMutableArray<NSString *> *wanted = [candidates mutableCopy];
  if (language.length) [wanted insertObject:language atIndex:0];
  for (NSString *candidate in wanted) {
    if (![candidate isEqualToString:@"en"] && ![candidate isEqualToString:@"auto"] && !engine.isMultilingual) {
      return [NSString stringWithFormat:@"The loaded model is English-only. Load a multilingual model (\"tiny\", \"base\" or \"small\") to use language '%@'", candidate];
    }
  }
  return nil;
}

- (void)startRecording:(JS::NativeWhisperStt::SpecStartRecordingOptions &)options
               resolve:(RCTPromiseResolveBlock)resolve
                reject:(RCTPromiseRejectBlock)reject {
  if (_engineChanges > 0) {
    reject(@"E_NOT_INITIALIZED", @"The model is still loading: wait for init() to finish before startRecording()", nil);
    return;
  }
  id<WSTSpeechEngine> engine = self.engine;
  if (!engine.isLoaded) {
    reject(@"E_NOT_INITIALIZED", @"Call init() before startRecording()", nil);
    return;
  }
  if (_transcriber) {
    reject(@"E_ALREADY_RECORDING", @"Already recording", nil);
    return;
  }
  NSString *audioFile = options.audioFile();
  if (!audioFile.length && AVAudioSession.sharedInstance.recordPermission != AVAudioSessionRecordPermissionGranted) {
    reject(@"E_PERMISSION", @"Microphone permission not granted", nil);
    return;
  }
  NSString *vadPath = [self resourcePath:@"silero_vad" ofType:@"onnx"];
  if (!vadPath) {
    reject(@"E_MODEL", @"VAD model missing from the WhisperStt resource bundle", nil);
    return;
  }

  WSTStreamingConfig *config = [WSTStreamingConfig new];
  if (options.speechThreshold()) config.speechThreshold = *options.speechThreshold();
  if (options.silenceThreshold()) config.silenceThreshold = *options.silenceThreshold();
  if (options.endSilenceMs()) config.endSilenceMs = (int)*options.endSilenceMs();
  if (options.minUtteranceMs()) config.minUtteranceMs = (int)*options.minUtteranceMs();
  if (options.maxUtteranceMs()) config.maxUtteranceMs = MIN(29000, (int)*options.maxUtteranceMs());
  if (options.preRollMs()) config.preRollMs = (int)*options.preRollMs();
  if (options.livePartials()) config.livePartials = *options.livePartials();
  if (options.partialIntervalMs()) config.partialIntervalMs = (int)*options.partialIntervalMs();
  NSString *prompt = [options.prompt() stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (prompt.length) config.prompt = prompt;
  // `language` may be "auto"; `languages` (the candidates for detection) must be real codes
  NSString *language = [options.language() stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].lowercaseString;
  NSMutableArray<NSString *> *candidates = [NSMutableArray new];
  if (options.languages()) {
    auto list = *options.languages();
    for (size_t i = 0; i < list.size(); i++) {
      NSString *code = [list[i] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].lowercaseString;
      if (code.length && ![candidates containsObject:code]) [candidates addObject:code];
    }
  }
  NSString *problemCode = nil;
  NSString *problem = [self problemWithLanguage:language candidates:candidates engine:engine code:&problemCode];
  if (problem) {
    reject(problemCode, problem, nil);
    return;
  }
  if (language.length) config.language = language;
  if (candidates.count) config.languages = candidates;
  if (audioFile.length) config.audioFile = audioFile;
  // foregroundService / notification*: Android only. On iOS, background recording needs the app's
  // UIBackgroundModes to include "audio".

  @synchronized(_finalSegments) {
    [_finalSegments removeAllObjects];
  }
  __weak __typeof(self) weakSelf = self;
  WSTStreamingTranscriber *transcriber = [[WSTStreamingTranscriber alloc]
      initWithEngine:engine
              worker:_worker
        vadModelPath:vadPath
              config:config
        onTranscript:^(int segmentId, NSString *text, BOOL isFinal, int audioMs, double latencyMs, NSString *lang) {
          [weakSelf onTranscript:segmentId text:text isFinal:isFinal audioMs:audioMs latencyMs:latencyMs language:lang];
        }
             onError:^(NSString *message) {
               [weakSelf emit:kEventError body:@{@"code" : @"E_RECORDING", @"message" : message}];
             }
             onState:^(NSString *state) {
               [weakSelf emit:kEventRecordingState body:@{@"state" : state}];
             }];

  NSString *error = nil;
  if (![transcriber start:&error]) {
    reject(@"E_RECORDING", error ?: @"Could not start recording", nil);
    return;
  }
  _transcriber = transcriber;
  resolve(nil);
}

- (void)onTranscript:(int)segmentId
                text:(NSString *)text
             isFinal:(BOOL)isFinal
             audioMs:(int)audioMs
           latencyMs:(double)latencyMs
            language:(NSString *)language {
  if (isFinal) {
    @synchronized(_finalSegments) {
      _finalSegments[@(segmentId)] = text;
    }
  }
  [self emit:kEventTranscript
        body:@{
          @"id" : @(segmentId),
          @"text" : text,
          @"isFinal" : @(isFinal),
          @"audioMs" : @(audioMs),
          @"latencyMs" : @(latencyMs),
          @"language" : language,
        }];
}

- (void)stopRecording:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  WSTStreamingTranscriber *transcriber = _transcriber;
  if (!transcriber) {
    resolve(@"");
    return;
  }
  _transcriber = nil;
  dispatch_group_enter(_stopping);
  [transcriber stopWithCompletion:^{
    dispatch_group_leave(self->_stopping);
    NSMutableArray<NSString *> *parts = [NSMutableArray new];
    @synchronized(self->_finalSegments) {
      for (NSNumber *key in [self->_finalSegments.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
        NSString *text = self->_finalSegments[key];
        if (text.length) [parts addObject:text];
      }
    }
    resolve([parts componentsJoinedByString:@" "]);
  }];
}

- (NSNumber *)isRecording {
  return @(_transcriber != nil);
}

- (void)requestMicrophonePermission:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [AVAudioSession.sharedInstance requestRecordPermission:^(BOOL granted) {
    resolve(@(granted));
  }];
}

// addListener / removeListeners come from RCTEventEmitter

- (void)invalidate {
  [_transcriber stopWithCompletion:^{}];
  _transcriber = nil;
  dispatch_async(_worker, ^{
    [self.engine unload];
  });
  [super invalidate];
}

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::NativeWhisperSttSpecJSI>(params);
}

@end
