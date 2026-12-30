#import "WSTTinyAsrEngine.h"

#import <UIKit/UIKit.h>

#include <atomic>

#include "../cpp/tinyasr/transcribe.h"

static const int kSampleRate = 16000;

@implementation WSTTinyAsrEngine {
  NSString *_vadPath;
  tinyasr_models *_models;
  NSArray<NSString *> *_languages;
  NSString *_loadError;
  std::atomic<bool> _background;
  id _backgroundObserver;
  id _foregroundObserver;
}

- (instancetype)initWithVadPath:(NSString *)vadPath {
  if ((self = [super init])) {
    _vadPath = [vadPath copy];
    _languages = @[];
    __weak WSTTinyAsrEngine *weakSelf = self;
    // By value: the blocks outlive this method
    auto observe = [weakSelf](NSNotificationName name, bool background) {
      return [NSNotificationCenter.defaultCenter addObserverForName:name
                                                             object:nil
                                                              queue:nil
                                                         usingBlock:^(NSNotification *note) {
                                                           WSTTinyAsrEngine *strongSelf = weakSelf;
                                                           if (strongSelf) strongSelf->_background = background;
                                                         }];
    };
    _backgroundObserver = observe(UIApplicationDidEnterBackgroundNotification, true);
    _foregroundObserver = observe(UIApplicationWillEnterForegroundNotification, false);
    dispatch_async(dispatch_get_main_queue(), ^{
      WSTTinyAsrEngine *strongSelf = weakSelf;
      if (strongSelf) {
        strongSelf->_background = UIApplication.sharedApplication.applicationState == UIApplicationStateBackground;
      }
    });
  }
  return self;
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:_backgroundObserver];
  [NSNotificationCenter.defaultCenter removeObserver:_foregroundObserver];
  [self unload];
}

- (BOOL)isLoaded {
  return _models != NULL;
}

- (BOOL)isMultilingual {
  return NO;
}

- (NSString *)defaultLanguage {
  return _languages.firstObject ?: @"en";
}

- (NSArray<NSString *> *)languages {
  return _languages;
}

- (NSString *)loadError {
  return _loadError;
}

- (BOOL)canRetryIfEmpty {
  return YES;
}

- (BOOL)inBackground {
  return _background;
}

- (BOOL)supportsLanguage:(NSString *)code {
  for (NSString *language in _languages) {
    if ([language caseInsensitiveCompare:code] == NSOrderedSame) return YES;
  }
  return NO;
}

- (BOOL)loadModelAtPath:(NSString *)path {
  [self unload];
  _loadError = nil;
  if (!_vadPath) {
    _loadError = @"silero_vad.onnx is missing from the WhisperStt resource bundle";
    return NO;
  }
  char reason[256] = "";
  tinyasr_models *models =
      tinyasr_load_file(path.fileSystemRepresentation, _vadPath.fileSystemRepresentation, reason, sizeof(reason));
  if (!models) {
    _loadError = @(reason);
    NSLog(@"[WhisperStt] TinyASR could not load the model: %s", reason);
    return NO;
  }
  NSMutableArray<NSString *> *languages = [NSMutableArray new];
  for (uint32_t i = 0; i < tinyasr_lang_count(models); i++) [languages addObject:@(tinyasr_lang(models, i))];
  _languages = [languages copy];
  _models = models; // last: isLoaded is read on other threads
  const int threads = WSTThreadCount();
  tinyasr_set_threads(_models, (uint32_t)threads);

  // Warm-up: the first run allocates buffers and starts the threads
  const CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  std::vector<float> silence(kSampleRate, 0.0f);
  [self transcribe:silence.data()
             count:(int)silence.size()
            prompt:nil
          language:self.defaultLanguage
             runId:0
      retryIfEmpty:NO];
  NSLog(@"[WhisperStt] tinyasr warmup=%.0fms threads=%d", (CFAbsoluteTimeGetCurrent() - t) * 1000, threads);
  return YES;
}

- (nullable NSString *)detectLanguage:(const float *)samples
                                count:(int)count
                           candidates:(nullable NSArray<NSString *> *)candidates
                          probability:(float *)probability {
  return nil;
}

- (nullable NSString *)transcribe:(const float *)samples
                            count:(int)count
                           prompt:(nullable NSString *)prompt
                         language:(NSString *)language
                            runId:(int)runId
                     retryIfEmpty:(BOOL)retryIfEmpty {
  const CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  std::string text, error;
  bool retried = false;
  if (!tinyasr_utterance::Transcribe(_models, samples, (size_t)count, language.UTF8String, retryIfEmpty, &text,
                                     &retried, &error)) {
    NSLog(@"[WhisperStt] TinyASR failed: %s", error.c_str());
    return @"";
  }
  NSLog(@"[WhisperStt] tinyasr audio=%dms total=%.0fms lang=%@%s", count / 16,
        (CFAbsoluteTimeGetCurrent() - t) * 1000, language, retried ? " retried" : "");
  return [[NSString alloc] initWithBytes:text.data() length:text.size() encoding:NSUTF8StringEncoding] ?: @"";
}

// TinyASR has no way to stop a run; the longest partial measured on an iPhone 13 Pro took well under
// half a second
- (void)abortRun:(int)runId {
}

- (void)unload {
  tinyasr_free(_models); // accepts NULL
  _models = NULL;
  _languages = @[];
}

@end
