#import <Foundation/Foundation.h>

#import "TAREngine.h"

NS_ASSUME_NONNULL_BEGIN

/// `progress`: 0..1 of the file. `segment`: new text, @{@"text", @"startMs", @"endMs"}, if any.
typedef void (^TARFileProgressHandler)(double progress, double positionMs, NSDictionary<NSString *, id> *_Nullable segment);

/// Transcribes a recorded file faster than it was spoken: it is decoded a second at a time, brought
/// to 16 kHz mono and handed to TinyASR's file mode, which finds the speech and the sentences
/// itself. Neither the file nor its audio is ever held in memory as a whole.
///
/// Reads what AVAudioFile reads: WAV, M4A (AAC), MP3 and Core Audio's other formats.
@interface TARFileTranscriber : NSObject

/// `path`: absolute, a file:// URL, or relative to the app's Documents folder.
/// `language`: a code, "auto" or nil; `languages`: the candidates for "auto", as for a recording.
- (instancetype)initWithEngine:(TAREngine *)engine
                          path:(NSString *)path
                      language:(nullable NSString *)language
                     languages:(nullable NSArray<NSString *> *)languages
                        prompt:(nullable NSString *)prompt;

/// From any thread: -run... then fails with E_CANCELLED within a few seconds of audio.
- (void)cancel;

/// On the engine's queue. The result (@"text", @"segments", @"language", @"audioMs", @"elapsedMs"),
/// or nil with `errorCode` (E_FILE, E_CANCELLED, E_MODEL) and `errorMessage` set.
- (nullable NSDictionary<NSString *, id> *)runWithProgress:(TARFileProgressHandler)progress
                                                 errorCode:(NSString *_Nullable *_Nonnull)errorCode
                                              errorMessage:(NSString *_Nullable *_Nonnull)errorMessage;

@end

NS_ASSUME_NONNULL_END
