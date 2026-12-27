#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// whisper.cpp model wrapper. Not thread-safe: use from one serial queue.
@interface WSTEngine : NSObject

@property (nonatomic, readonly) BOOL isLoaded;

/// NO for the English-only ".en" models. Safe to read from any thread once a model is loaded.
@property (nonatomic, readonly) BOOL isMultilingual;

/// Whether `code` is a Whisper language code ("en", "hi", ...) or "auto"
+ (BOOL)supportsLanguage:(NSString *)code;

/// The app is in the background. iOS forbids GPU work there, so runs use a CPU-only context;
/// callers can skip work nobody sees (live partials). Safe to read from any thread.
@property (nonatomic, readonly) BOOL inBackground;

/// Compiles ggml's Metal shaders (and registers its backends) ahead of the first model load. The
/// first compile after an install takes seconds (iPhone 13 Pro: ~8 s); iOS caches it after that.
/// Blocking: call on a background queue.
+ (void)prepareBackends;

/// Loads a ggml model (absolute path) and warms it up. Uses Metal in the foreground and a
/// lazily loaded CPU context in the background.
- (BOOL)loadModelAtPath:(NSString *)path;

/// Spoken language of 16 kHz mono PCM. `candidates`: Whisper codes to choose from (nil = all).
/// Returns the code and sets `probability` (renormalised over the candidates); nil on failure or
/// for English-only models.
- (nullable NSString *)detectLanguage:(const float *)samples
                                count:(int)count
                           candidates:(nullable NSArray<NSString *> *)candidates
                          probability:(float *)probability;

/// 16 kHz mono PCM in [-1, 1]; at most 30 s is used. `prompt`: vocabulary hint, treated as
/// text that came before this audio. `language`: Whisper code (not "auto": detect first);
/// English-only models always use "en". `runId` (unique, > 0) makes the run cancellable with
/// abortRun:, 0 = not cancellable. Nil when it was cancelled.
- (nullable NSString *)transcribe:(const float *)samples
                            count:(int)count
                           prompt:(nullable NSString *)prompt
                         language:(NSString *)language
                            runId:(int)runId;

/// Stops the transcribe call with this runId if it's in progress; otherwise no effect.
- (void)abortRun:(int)runId;

- (void)unload;

@end

NS_ASSUME_NONNULL_END
