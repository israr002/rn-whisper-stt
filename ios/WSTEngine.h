#import "WSTSpeechEngine.h"

NS_ASSUME_NONNULL_BEGIN

/// whisper.cpp backend. Uses Metal in the foreground and a lazily loaded CPU context in the
/// background, where iOS forbids GPU work.
@interface WSTEngine : NSObject <WSTSpeechEngine>

/// Compiles ggml's Metal shaders (and registers its backends) ahead of the first model load. The
/// first compile after an install takes seconds (iPhone 13 Pro: ~8 s); iOS caches it after that.
/// Blocking: call on a background queue.
+ (void)prepareBackends;

@end

NS_ASSUME_NONNULL_END
