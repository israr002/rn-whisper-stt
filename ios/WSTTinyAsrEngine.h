#import "WSTSpeechEngine.h"

NS_ASSUME_NONNULL_BEGIN

/// TinyASR backend (Apache-2.0, https://github.com/dkaraush/tinyasr). CPU only, so it runs
/// the same way in the background.
///
/// Each utterance goes through its file API. Its own live mode isn't used: it keeps the CPU busy
/// all the time, and our segmenter already does its job.
@interface WSTTinyAsrEngine : NSObject <WSTSpeechEngine>

/// `vadPath`: silero_vad.onnx. Its loader insists on one, although we do our own detection.
- (instancetype)initWithVadPath:(nullable NSString *)vadPath NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

NS_ASSUME_NONNULL_END
