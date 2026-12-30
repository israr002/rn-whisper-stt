#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Turns one utterance into text: whisper.cpp (WSTEngine) or TinyASR (WSTTinyAsrEngine).
/// Not thread-safe: use from one serial queue, except where noted.
@protocol WSTSpeechEngine <NSObject>

@property (nonatomic, readonly) BOOL isLoaded;

/// Whether it can detect the language: NO for Whisper's English-only ".en" models and for TinyASR.
/// Safe to read from any thread once a model is loaded.
@property (nonatomic, readonly) BOOL isMultilingual;

/// Used when the app doesn't name a language and it can't be detected
@property (nonatomic, readonly) NSString *defaultLanguage;

/// The loaded model's languages when each recording needs exactly one of them (TinyASR); nil for
/// Whisper, whose rules are isMultilingual and supportsLanguage:
@property (nonatomic, readonly, nullable) NSArray<NSString *> *languages;

/// Why the last loadModelAtPath: failed, if the engine knows
@property (nonatomic, readonly, nullable) NSString *loadError;

/// Whether transcribe does anything with retryIfEmpty
@property (nonatomic, readonly) BOOL canRetryIfEmpty;

/// The app is in the background: callers can skip work nobody sees (live partials). Safe to read
/// from any thread.
@property (nonatomic, readonly) BOOL inBackground;

/// Whether `code` is a language code of the engine ("en", "hi", ...), or "auto" for Whisper
- (BOOL)supportsLanguage:(NSString *)code;

/// Loads a model file of this engine (absolute path) and warms it up.
- (BOOL)loadModelAtPath:(NSString *)path;

/// Spoken language of 16 kHz mono PCM. `candidates`: codes to choose from (nil = all).
/// Returns the code and sets `probability` (renormalised over the candidates); nil on failure or
/// when not isMultilingual.
- (nullable NSString *)detectLanguage:(const float *)samples
                                count:(int)count
                           candidates:(nullable NSArray<NSString *> *)candidates
                          probability:(float *)probability;

/// 16 kHz mono PCM in [-1, 1]; at most 30 s is used. `prompt`: vocabulary hint, treated as
/// text that came before this audio (Whisper only). `language`: a code (not "auto": detect first);
/// English-only models always use "en". `runId` (unique, > 0) makes the run cancellable with
/// abortRun:, 0 = not cancellable. `retryIfEmpty`: there surely was speech, so try harder before
/// returning no text. Nil when it was cancelled.
- (nullable NSString *)transcribe:(const float *)samples
                            count:(int)count
                           prompt:(nullable NSString *)prompt
                         language:(NSString *)language
                            runId:(int)runId
                     retryIfEmpty:(BOOL)retryIfEmpty;

/// Stops the transcribe call with this runId if it's in progress; otherwise no effect.
- (void)abortRun:(int)runId;

- (void)unload;

@end

/// Performance cores only (at most 4): both engines' thread pools wait on their slowest thread
int WSTThreadCount(void);

typedef NS_ENUM(NSInteger, WSTModelFormat) {
  WSTModelFormatUnknown,
  WSTModelFormatWhisper,
  WSTModelFormatTinyAsr,
};

/// Model file type, told by its first bytes
WSTModelFormat WSTModelFormatOfFile(NSString *path);

NS_ASSUME_NONNULL_END
