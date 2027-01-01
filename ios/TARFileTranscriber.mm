#import "TARFileTranscriber.h"

#import <AVFoundation/AVFoundation.h>

#include <atomic>
#include <vector>

#include "../cpp/tinyasr/file.h"

static const double kProgressInterval = 0.25; // seconds between events that carry no text
static const NSInteger kEndOfFileError = -39; // eofErr, what AVAudioFile gives for a read past the end

@implementation TARFileTranscriber {
  TAREngine *_engine;
  NSString *_path;
  NSString *_language;
  NSArray<NSString *> *_languages;
  NSString *_prompt;
  std::atomic<bool> _cancelled;
}

- (instancetype)initWithEngine:(TAREngine *)engine
                          path:(NSString *)path
                      language:(nullable NSString *)language
                     languages:(nullable NSArray<NSString *> *)languages
                        prompt:(nullable NSString *)prompt {
  if ((self = [super init])) {
    _engine = engine;
    _path = [path copy];
    _language = [language copy];
    _languages = [languages copy];
    _prompt = [prompt copy];
  }
  return self;
}

- (void)cancel {
  _cancelled = true;
}

- (nullable NSDictionary<NSString *, id> *)runWithProgress:(TARFileProgressHandler)progress
                                                 errorCode:(NSString **)errorCode
                                              errorMessage:(NSString **)errorMessage {
  const CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
  NSString *path = [_path hasPrefix:@"file://"] ? [NSURL URLWithString:_path].path : _path;
  if (path.length && !path.isAbsolutePath) {
    // Relative to the app's Documents folder
    NSString *docs = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    path = [docs stringByAppendingPathComponent:path];
  }
  if (!path.length || ![NSFileManager.defaultManager fileExistsAtPath:path]) {
    *errorCode = @"E_FILE";
    *errorMessage = [NSString stringWithFormat:@"No such file: %@", path.length ? path : _path];
    return nil;
  }
  NSError *error = nil;
  // Decoded by the system to float samples at the file's own sample rate, a channel each
  AVAudioFile *file = [[AVAudioFile alloc] initForReading:[NSURL fileURLWithPath:path]
                                             commonFormat:AVAudioPCMFormatFloat32
                                              interleaved:NO
                                                    error:&error];
  AVAudioFormat *format = file.processingFormat;
  const int rate = (int)lround(format.sampleRate);
  const AVAudioChannelCount channels = format.channelCount;
  AVAudioPCMBuffer *buffer = nil;
  if (file && rate >= 1000 && rate <= 768000 && channels >= 1) {
    buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:(AVAudioFrameCount)rate]; // 1 s
  }
  if (!buffer) {
    *errorCode = @"E_FILE";
    *errorMessage = [NSString stringWithFormat:@"Unsupported audio file: %@",
                                               error.localizedDescription ?: @"unknown format"];
    return nil;
  }
  const double totalMs = file.length > 0 ? (double)file.length / format.sampleRate * 1000 : 0;

  // The same rules as TARStreamingTranscriber's
  NSArray<NSString *> *candidates = _languages ?: _engine.languages;
  const BOOL autoDetect = candidates.count > 1 && ([_language isEqualToString:@"auto"] || (!_language && _languages));
  NSString *language = _language && ![_language isEqualToString:@"auto"]
                           ? _language
                           : (_languages.count == 1 ? _languages.firstObject : _engine.defaultLanguage);

  NSMutableArray<NSDictionary<NSString *, id> *> *segments = [NSMutableArray new];
  tinyasr_recording::Resampler resampler(rate);
  std::vector<float> mono;
  std::vector<float> pending; // 16 kHz, not given to TinyASR yet
  BOOL started = NO;
  __block CFAbsoluteTime lastProgress = 0;

  void (^report)(NSArray<NSDictionary<NSString *, id> *> *, BOOL) = ^(NSArray<NSDictionary<NSString *, id> *> *added, BOOL done) {
    const double positionMs = (double)self->_engine.fileSamples * 1000 / tinyasr_recording::kSampleRate;
    const double fraction = done ? 1 : (totalMs > 0 ? MIN(1, positionMs / totalMs) : -1);
    const CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    if (!added.count && !done && now - lastProgress < kProgressInterval) return;
    lastProgress = now;
    if (!added.count) progress(fraction, positionMs, nil);
    for (NSDictionary<NSString *, id> *segment in added) progress(fraction, positionMs, segment);
  };

  NSString *failure = nil; // an error code
  NSString *reason = nil;
  for (BOOL atEnd = NO; !failure;) {
    // A pool for each round: a long file makes many short-lived objects on this queue
    @autoreleasepool {
      if (_cancelled) {
        failure = @"E_CANCELLED";
        reason = @"File transcription cancelled";
        break;
      }
      if (!atEnd) {
        // Reading at the end is an error (-39, end of file), so stop at the stated length. That
        // can be a little off (MP3): reading nothing, or that error, also ends the audio
        BOOL more = file.framePosition < file.length;
        NSError *readError = nil;
        if (more && ![file readIntoBuffer:buffer error:&readError]) {
          if (readError.code != kEndOfFileError) {
            failure = @"E_FILE";
            reason = [NSString stringWithFormat:@"Could not decode the file: %@", readError.localizedDescription ?: @"read failed"];
            break;
          }
          more = NO;
        }
        const AVAudioFrameCount frames = more ? buffer.frameLength : 0;
        if (frames == 0) {
          atEnd = YES;
          resampler.Flush(&pending);
        } else {
          // Mono: the mean of the channels
          mono.assign(frames, 0.0f);
          float *const *data = buffer.floatChannelData;
          for (AVAudioChannelCount c = 0; c < channels; c++) {
            for (AVAudioFrameCount i = 0; i < frames; i++) mono[i] += data[c][i];
          }
          if (channels > 1) {
            for (float &x : mono) x /= (float)channels;
          }
          resampler.Process(mono.data(), mono.size(), &pending);
        }
      }
      if (!started && (atEnd || pending.size() >= (autoDetect ? tinyasr_recording::kHeadSamples : tinyasr_recording::kPushSamples))) {
        if (autoDetect) {
          NSString *guess = [_engine detectLanguageOfRecording:pending.data() count:pending.size() candidates:candidates];
          language = guess && [_engine supportsLanguage:guess] ? guess : candidates.firstObject;
        }
        NSString *startError = nil;
        if (![_engine beginFileWithLanguage:language hint:_prompt error:&startError]) {
          failure = @"E_MODEL";
          reason = startError.length ? startError : @"Could not start the transcription";
          break;
        }
        started = YES;
      }
      if (started && (atEnd || pending.size() >= tinyasr_recording::kPushSamples)) {
        NSArray<NSDictionary<NSString *, id> *> *added = [_engine pushFileSamples:pending.data() count:pending.size()];
        pending.clear();
        if (atEnd) added = [added arrayByAddingObjectsFromArray:[_engine finishFile]];
        [segments addObjectsFromArray:added];
        report(added, atEnd);
        if (atEnd) break;
      }
    }
  }
  const double audioMs = (double)_engine.fileSamples * 1000 / tinyasr_recording::kSampleRate;
  [_engine endFile];
  if (!failure && audioMs <= 0) {
    failure = @"E_FILE";
    reason = @"The file has no audio";
  }
  if (failure) {
    *errorCode = failure;
    *errorMessage = reason;
    return nil;
  }
  const double elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000;
  NSLog(@"[TinyAsrRn] file audio=%.0fms total=%.0fms lang=%@ segments=%lu", audioMs, elapsedMs, language,
        (unsigned long)segments.count);
  NSMutableArray<NSString *> *texts = [NSMutableArray new];
  for (NSDictionary<NSString *, id> *segment in segments) [texts addObject:segment[@"text"]];
  return @{
    @"text" : [texts componentsJoinedByString:@" "],
    @"segments" : segments,
    @"language" : language ?: @"",
    @"audioMs" : @(llround(audioMs)),
    @"elapsedMs" : @(llround(elapsedMs)),
  };
}

@end
