#import "TAREngine.h"

#import <UIKit/UIKit.h>
#import <sys/sysctl.h>

#include <atomic>
#include <memory>

#include "../cpp/tinyasr/detect.h"
#include "../cpp/tinyasr/file.h"
#include "../cpp/tinyasr/transcribe.h"

static const int kSampleRate = 16000;

// Performance cores only (at most 4): the threads wait on the slowest one
static uint32_t ThreadCount(void) {
  int cores = 0;
  size_t size = sizeof(cores);
  if (sysctlbyname("hw.perflevel0.physicalcpu", &cores, &size, NULL, 0) != 0 || cores <= 0) {
    cores = (int)NSProcessInfo.processInfo.activeProcessorCount / 2;
  }
  return (uint32_t)MAX(1, MIN(4, cores));
}

@implementation TAREngine {
  NSString *_vadPath;
  NSString *_detectorPath;
  tinyasr_models *_models;
  TinylidModel *_detector; // loaded when first needed
  std::unique_ptr<tinyasr_recording::Job> _file; // the recording being transcribed, if any
  NSArray<NSString *> *_languages;
  NSString *_loadError;
  std::atomic<bool> _background;
  id _backgroundObserver;
  id _foregroundObserver;
}

- (instancetype)initWithVadPath:(NSString *)vadPath detectorPath:(NSString *)detectorPath {
  if ((self = [super init])) {
    _vadPath = [vadPath copy];
    _detectorPath = [detectorPath copy];
    _languages = @[];
    __weak TAREngine *weakSelf = self;
    // By value: the blocks outlive this method
    auto observe = [weakSelf](NSNotificationName name, bool background) {
      return [NSNotificationCenter.defaultCenter addObserverForName:name
                                                             object:nil
                                                              queue:nil
                                                         usingBlock:^(NSNotification *note) {
                                                           TAREngine *strongSelf = weakSelf;
                                                           if (strongSelf) strongSelf->_background = background;
                                                         }];
    };
    _backgroundObserver = observe(UIApplicationDidEnterBackgroundNotification, true);
    _foregroundObserver = observe(UIApplicationWillEnterForegroundNotification, false);
    dispatch_async(dispatch_get_main_queue(), ^{
      TAREngine *strongSelf = weakSelf;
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

- (NSString *)defaultLanguage {
  return _languages.firstObject ?: @"en";
}

- (NSArray<NSString *> *)languages {
  return _languages;
}

- (NSString *)loadError {
  return _loadError;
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

- (NSString *)modelCode:(NSString *)code {
  for (NSString *language in _languages) {
    if ([language caseInsensitiveCompare:code] == NSOrderedSame) return language;
  }
  return code;
}

- (BOOL)loadModelAtPath:(NSString *)path {
  [self unload];
  _loadError = nil;
  if (!_vadPath) {
    _loadError = @"silero_vad.onnx is missing from the TinyAsrRn resource bundle";
    return NO;
  }
  char reason[256] = "";
  tinyasr_models *models =
      tinyasr_load_file(path.fileSystemRepresentation, _vadPath.fileSystemRepresentation, reason, sizeof(reason));
  if (!models) {
    _loadError = @(reason);
    NSLog(@"[TinyAsrRn] TinyASR could not load the model: %s", reason);
    return NO;
  }
  NSMutableArray<NSString *> *languages = [NSMutableArray new];
  for (uint32_t i = 0; i < tinyasr_lang_count(models); i++) [languages addObject:@(tinyasr_lang(models, i))];
  _languages = [languages copy];
  _models = models; // last: isLoaded is read on other threads
  const uint32_t threads = ThreadCount();
  tinyasr_set_threads(_models, threads);

  // Warm-up: the first run allocates buffers and starts the threads
  const CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  std::vector<float> silence(kSampleRate, 0.0f);
  [self transcribe:silence.data() count:(int)silence.size() language:self.defaultLanguage hint:nil retryIfEmpty:NO words:nil];
  NSLog(@"[TinyAsrRn] warmup=%.0fms threads=%u", (CFAbsoluteTimeGetCurrent() - t) * 1000, threads);
  return YES;
}

- (BOOL)loadDetector {
  if (_detector) return YES;
  NSData *model = _detectorPath ? [NSData dataWithContentsOfFile:_detectorPath] : nil;
  if (model) _detector = tinylid_load((const uint8_t *)model.bytes, model.length);
  if (!_detector) {
    NSLog(@"[TinyAsrRn] could not load the language detection model");
    return NO;
  }
  tinylid_set_threads(_detector, ThreadCount());
  return YES;
}

- (nullable NSString *)detectLanguage:(const float *)samples
                                count:(int)count
                           candidates:(NSArray<NSString *> *)candidates
                          probability:(float *)probability {
  const CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  if (![self loadDetector]) return nil;
  const std::string code = tinyasr_language::Detect(_detector, samples, (size_t)count,
                                                    [candidates componentsJoinedByString:@","].UTF8String, probability);
  NSLog(@"[TinyAsrRn] language=%s p=%.2f audio=%dms total=%.0fms", code.c_str(), *probability, count / 16,
        (CFAbsoluteTimeGetCurrent() - t) * 1000);
  return code.empty() ? nil : @(code.c_str());
}

- (NSString *)transcribe:(const float *)samples
                   count:(int)count
                language:(NSString *)language
                    hint:(nullable NSString *)hint
            retryIfEmpty:(BOOL)retryIfEmpty
                   words:(NSArray<NSDictionary<NSString *, id> *> *_Nullable *_Nullable)words {
  const CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  std::string text, error;
  std::vector<tinyasr_utterance::Word> found;
  bool retried = false;
  if (words) *words = @[];
  if (!tinyasr_utterance::Transcribe(_models, samples, (size_t)count, language.UTF8String, hint.UTF8String ?: "",
                                     retryIfEmpty, &text, words ? &found : nullptr, &retried, &error)) {
    NSLog(@"[TinyAsrRn] transcribing failed: %s", error.c_str());
    return @"";
  }
  NSLog(@"[TinyAsrRn] audio=%dms total=%.0fms lang=%@%s", count / 16, (CFAbsoluteTimeGetCurrent() - t) * 1000,
        language, retried ? " retried" : "");
  if (words) {
    NSMutableArray<NSDictionary<NSString *, id> *> *list = [NSMutableArray arrayWithCapacity:found.size()];
    for (const auto &word : found) {
      NSString *wordText = [[NSString alloc] initWithBytes:word.text.data() length:word.text.size() encoding:NSUTF8StringEncoding];
      if (!wordText) continue;
      [list addObject:@{@"text" : wordText, @"startMs" : @(llround(word.start * 1000)), @"endMs" : @(llround(word.end * 1000))}];
    }
    *words = list;
  }
  return [[NSString alloc] initWithBytes:text.data() length:text.size() encoding:NSUTF8StringEncoding] ?: @"";
}

#pragma mark - A whole recording

- (nullable NSString *)detectLanguageOfRecording:(const float *)samples
                                           count:(size_t)count
                                      candidates:(NSArray<NSString *> *)candidates {
  const CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
  if (![self loadDetector]) return nil;
  float probability = 0;
  const std::string code = tinyasr_recording::DetectLanguage(
      _detector, samples, count, [candidates componentsJoinedByString:@","].UTF8String, &probability);
  NSLog(@"[TinyAsrRn] file language=%s p=%.2f total=%.0fms", code.c_str(), probability,
        (CFAbsoluteTimeGetCurrent() - t) * 1000);
  return code.empty() ? nil : @(code.c_str());
}

- (BOOL)beginFileWithLanguage:(NSString *)language hint:(nullable NSString *)hint error:(NSString **)error {
  _file = std::make_unique<tinyasr_recording::Job>();
  std::string reason;
  if (_file->Start(_models, language.UTF8String, hint.UTF8String ?: "", &reason)) return YES;
  _file.reset();
  if (error) *error = @(reason.c_str());
  return NO;
}

static NSArray<NSDictionary<NSString *, id> *> *SegmentList(const std::vector<tinyasr_recording::Segment> &segments) {
  NSMutableArray<NSDictionary<NSString *, id> *> *list = [NSMutableArray new];
  for (const auto &segment : segments) {
    NSString *text = [[NSString alloc] initWithBytes:segment.text.data()
                                              length:segment.text.size()
                                            encoding:NSUTF8StringEncoding];
    if (!text.length) continue;
    NSMutableArray<NSDictionary<NSString *, id> *> *words = [NSMutableArray new];
    for (const auto &word : segment.words) {
      NSString *wordText = [[NSString alloc] initWithBytes:word.text.data()
                                                    length:word.text.size()
                                                  encoding:NSUTF8StringEncoding];
      if (!wordText.length) continue;
      [words addObject:@{
        @"text" : wordText,
        @"startMs" : @(llround(word.start * 1000)),
        @"endMs" : @(llround(word.end * 1000)),
      }];
    }
    [list addObject:@{
      @"text" : text,
      @"startMs" : @(llround(segment.start * 1000)),
      @"endMs" : @(llround(segment.end * 1000)),
      @"words" : words,
    }];
  }
  return list;
}

- (NSArray<NSDictionary<NSString *, id> *> *)pushFileSamples:(const float *)samples count:(size_t)count {
  std::vector<tinyasr_recording::Segment> segments;
  if (_file) _file->Push(samples, count, &segments);
  return SegmentList(segments);
}

- (NSArray<NSDictionary<NSString *, id> *> *)finishFile {
  std::vector<tinyasr_recording::Segment> segments;
  if (_file) _file->Finish(&segments);
  return SegmentList(segments);
}

- (uint64_t)fileSamples {
  return _file ? _file->pushed() : 0;
}

- (void)endFile {
  _file.reset();
}

- (void)unload {
  _file.reset(); // before the model it reads
  tinyasr_free(_models); // accepts NULL
  _models = NULL;
  tinylid_free(_detector); // accepts NULL
  _detector = NULL;
  _languages = @[];
}

@end
