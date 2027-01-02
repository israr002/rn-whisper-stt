#import "TinyAsrRn.h"

#import <AVFoundation/AVFoundation.h>

#import "TAREngine.h"
#import "TARFileTranscriber.h"
#import "TARModelStore.h"
#import "TARStreamingTranscriber.h"
#import "TAREngine.h"

#include <atomic>

static NSString *const kEventTranscript = @"TinyAsrRnTranscript";
static NSString *const kEventError = @"TinyAsrRnError";
static NSString *const kEventDownloadProgress = @"TinyAsrRnDownloadProgress";
static NSString *const kEventRecordingState = @"TinyAsrRnRecordingState";
static NSString *const kEventFileProgress = @"TinyAsrRnFileProgress";

static NSString *const kFileRunning = @"A file is being transcribed: wait for it, or call cancelTranscribeFile(),";

static NSString *Trimmed(NSString *text) {
  return [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

@interface TinyAsrRn ()
/// transcribeFile() in progress: it has the worker and the model to itself. Atomic: the worker
/// clears it
@property (atomic, strong, nullable) TARFileTranscriber *fileJob;
@end

@implementation TinyAsrRn {
  TAREngine *_engine;
  TARModelStore *_models;
  // Serial: model loading, then every transcription job, strictly in order
  dispatch_queue_t _worker;
  dispatch_group_t _stopping; // stopRecording() calls that still transcribe the end of the recording
  // Loads and releases not finished yet. Recording can't start meanwhile: its model is
  // about to be freed
  std::atomic<int> _engineChanges;
  TARStreamingTranscriber *_transcriber;
  NSMutableDictionary<NSNumber *, NSString *> *_finalSegments;
  BOOL _hasListeners;
}

RCT_EXPORT_MODULE()

- (instancetype)init {
  if ((self = [super init])) {
    _engine = [[TAREngine alloc] initWithVadPath:[self resourcePath:@"silero_vad" ofType:@"onnx"]
                                    detectorPath:[self resourcePath:@"tinylid" ofType:@"bin"]];
    _stopping = dispatch_group_create();
    _models = [TARModelStore new];
    _worker = dispatch_queue_create("TinyAsrWorker", dispatch_queue_attr_make_with_qos_class(
                                                       DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
    _finalSegments = [NSMutableDictionary new];
  }
  return self;
}

+ (BOOL)requiresMainQueueSetup {
  return NO;
}

- (NSArray<NSString *> *)supportedEvents {
  return @[ kEventTranscript, kEventError, kEventDownloadProgress, kEventRecordingState, kEventFileProgress ];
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
  if (self.fileJob) {
    reject(@"E_BUSY", [kFileRunning stringByAppendingString:@" before loading a model"], nil);
    return;
  }
  _engineChanges++;
  // After a stopRecording() that is still finishing: it needs the engine it recorded with
  dispatch_group_notify(_stopping, _worker, ^{
    const BOOL loaded = [self->_engine loadModelAtPath:modelPath];
    self->_engineChanges--;
    if (loaded) {
      resolve(nil);
    } else {
      NSString *reason = self->_engine.loadError ? [@": " stringByAppendingString:self->_engine.loadError] : @"";
      reject(@"E_MODEL", [NSString stringWithFormat:@"Failed to load model at %@%@", modelPath, reason], nil);
    }
  });
}

- (NSNumber *)isInitialized {
  return @(_engine.isLoaded);
}

- (void)releaseModel:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  if (_transcriber) {
    reject(@"E_ALREADY_RECORDING", @"Stop recording before releasing the model", nil);
    return;
  }
  if (self.fileJob) {
    reject(@"E_BUSY", [kFileRunning stringByAppendingString:@" before releasing the model"], nil);
    return;
  }
  _engineChanges++;
  dispatch_group_notify(_stopping, _worker, ^{
    [self->_engine unload];
    self->_engineChanges--;
    resolve(nil);
  });
}

#pragma mark - Recording

- (nullable NSString *)resourcePath:(NSString *)name ofType:(NSString *)type {
  NSURL *bundleURL = [[NSBundle bundleForClass:TinyAsrRn.class] URLForResource:@"TinyAsrRn" withExtension:@"bundle"];
  return [[NSBundle bundleWithURL:bundleURL] pathForResource:name ofType:type];
}

/// Why the loaded model can't record in these languages, or nil.
- (nullable NSString *)problemWithLanguages:(NSArray<NSString *> *)wanted {
  for (NSString *code in wanted) {
    if ([_engine supportsLanguage:code]) continue;
    return [NSString stringWithFormat:@"The loaded model doesn't have language '%@'. It has: %@", code,
                                      [_engine.languages componentsJoinedByString:@", "]];
  }
  return nil;
}

- (void)startRecording:(JS::NativeTinyAsrRn::SpecStartRecordingOptions &)options
               resolve:(RCTPromiseResolveBlock)resolve
                reject:(RCTPromiseRejectBlock)reject {
  if (_engineChanges > 0) {
    reject(@"E_NOT_INITIALIZED", @"The model is still loading: wait for init() to finish before startRecording()", nil);
    return;
  }
  if (!_engine.isLoaded) {
    reject(@"E_NOT_INITIALIZED", @"Call init() before startRecording()", nil);
    return;
  }
  if (_transcriber) {
    reject(@"E_ALREADY_RECORDING", @"Already recording", nil);
    return;
  }
  if (self.fileJob) {
    reject(@"E_BUSY", [kFileRunning stringByAppendingString:@" before recording"], nil);
    return;
  }
  NSString *audioFile = options.audioFile();
  if (!audioFile.length && AVAudioSession.sharedInstance.recordPermission != AVAudioSessionRecordPermissionGranted) {
    reject(@"E_PERMISSION", @"Microphone permission not granted", nil);
    return;
  }
  NSString *vadPath = [self resourcePath:@"silero_vad" ofType:@"onnx"];
  if (!vadPath) {
    reject(@"E_MODEL", @"VAD model missing from the TinyAsrRn resource bundle", nil);
    return;
  }

  TARStreamingConfig *config = [TARStreamingConfig new];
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
  NSMutableArray<NSString *> *wanted = [candidates mutableCopy];
  if (language.length && ![language isEqualToString:@"auto"]) [wanted insertObject:language atIndex:0];
  NSString *problem = [self problemWithLanguages:wanted];
  if (problem) {
    reject(@"E_MODEL", problem, nil);
    return;
  }
  // As the model spells them ("zh-Hans"): transcripts report these
  if (language.length) config.language = [_engine modelCode:language];
  if (candidates.count) {
    NSMutableArray<NSString *> *codes = [NSMutableArray new];
    for (NSString *code in candidates) [codes addObject:[_engine modelCode:code]];
    config.languages = codes;
  }
  if (audioFile.length) config.audioFile = audioFile;
  // foregroundService / notification*: Android only. On iOS, background recording needs the app's
  // UIBackgroundModes to include "audio".

  @synchronized(_finalSegments) {
    [_finalSegments removeAllObjects];
  }
  __weak __typeof(self) weakSelf = self;
  TARStreamingTranscriber *transcriber = [[TARStreamingTranscriber alloc]
      initWithEngine:_engine
              worker:_worker
        vadModelPath:vadPath
              config:config
        onTranscript:^(int segmentId, NSString *text, NSArray<NSDictionary<NSString *, id> *> *words, BOOL isFinal,
                       int audioMs, double latencyMs, NSString *lang) {
          [weakSelf onTranscript:segmentId text:text words:words isFinal:isFinal audioMs:audioMs latencyMs:latencyMs language:lang];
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
               words:(NSArray<NSDictionary<NSString *, id> *> *)words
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
          @"words" : words,
        }];
}

- (void)stopRecording:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  TARStreamingTranscriber *transcriber = _transcriber;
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

#pragma mark - Files

- (void)transcribeFile:(NSString *)path
               options:(JS::NativeTinyAsrRn::SpecTranscribeFileOptions &)options
               resolve:(RCTPromiseResolveBlock)resolve
                reject:(RCTPromiseRejectBlock)reject {
  if (_engineChanges > 0) {
    reject(@"E_NOT_INITIALIZED", @"The model is still loading: wait for init() to finish before transcribeFile()", nil);
    return;
  }
  if (!_engine.isLoaded) {
    reject(@"E_NOT_INITIALIZED", @"Call init() before transcribeFile()", nil);
    return;
  }
  if (_transcriber) {
    reject(@"E_ALREADY_RECORDING", @"Stop recording before transcribing a file", nil);
    return;
  }
  if (self.fileJob) {
    reject(@"E_BUSY", @"Another file is being transcribed", nil);
    return;
  }
  // `language` may be "auto"; `languages` (the candidates for detection) must be real codes
  NSString *language = Trimmed(options.language()).lowercaseString;
  NSMutableArray<NSString *> *candidates = [NSMutableArray new];
  if (options.languages()) {
    auto list = *options.languages();
    for (size_t i = 0; i < list.size(); i++) {
      NSString *code = Trimmed(list[i]).lowercaseString;
      if (code.length && ![candidates containsObject:code]) [candidates addObject:code];
    }
  }
  NSMutableArray<NSString *> *wanted = [candidates mutableCopy];
  if (language.length && ![language isEqualToString:@"auto"]) [wanted insertObject:language atIndex:0];
  NSString *problem = [self problemWithLanguages:wanted];
  if (problem) {
    reject(@"E_MODEL", problem, nil);
    return;
  }
  // As the model spells them ("zh-Hans")
  if (language.length) language = [_engine modelCode:language];
  for (NSUInteger i = 0; i < candidates.count; i++) candidates[i] = [_engine modelCode:candidates[i]];
  NSString *prompt = Trimmed(options.prompt());

  TARFileTranscriber *job = [[TARFileTranscriber alloc] initWithEngine:_engine
                                                                  path:path
                                                              language:language.length ? language : nil
                                                             languages:candidates.count ? candidates : nil
                                                                prompt:prompt.length ? prompt : nil];
  self.fileJob = job;
  __weak __typeof(self) weakSelf = self;
  // After a stopRecording() that is still finishing: its last utterance comes first
  dispatch_group_notify(_stopping, _worker, ^{
    NSString *code = nil;
    NSString *message = nil;
    NSDictionary<NSString *, id> *result = [job
        runWithProgress:^(double progress, double positionMs, NSDictionary<NSString *, id> *segment) {
          NSMutableDictionary<NSString *, id> *body = [@{@"progress" : @(progress), @"positionMs" : @(positionMs)} mutableCopy];
          if (segment) body[@"segment"] = segment;
          [weakSelf emit:kEventFileProgress body:body];
        }
              errorCode:&code
           errorMessage:&message];
    self.fileJob = nil; // before the promise settles: the app may start the next thing at once
    if (result) {
      resolve(result);
    } else {
      reject(code ?: @"E_FILE", message ?: @"File transcription failed", nil);
    }
  });
}

// Not on the worker: the file it cancels is running there
- (void)cancelTranscribeFile:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  TARFileTranscriber *job = self.fileJob;
  [job cancel];
  resolve(@(job != nil));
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
  [self.fileJob cancel];
  dispatch_async(_worker, ^{
    [self->_engine unload];
  });
  [super invalidate];
}

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::NativeTinyAsrRnSpecJSI>(params);
}

@end
