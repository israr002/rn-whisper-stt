#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Turns one utterance into text with TinyASR (Apache-2.0, https://github.com/dkaraush/tinyasr), and
/// tells its language with tinylid, which is part of it. CPU only, so it runs the same way in the
/// background.
///
/// Each utterance goes through its file API. Its own live mode isn't used: it keeps the CPU busy
/// all the time, and our segmenter already does its job.
///
/// Not thread-safe: use from one serial queue, except the properties.
@interface TAREngine : NSObject

/// `vadPath`: silero_vad.onnx. TinyASR's loader insists on one, although we do our own detection.
/// `detectorPath`: tinylid.bin.
- (instancetype)initWithVadPath:(nullable NSString *)vadPath
                   detectorPath:(nullable NSString *)detectorPath NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@property (nonatomic, readonly) BOOL isLoaded;

/// Codes the loaded model can transcribe, its main one first
@property (nonatomic, readonly) NSArray<NSString *> *languages;

/// Used when the app names no language
@property (nonatomic, readonly) NSString *defaultLanguage;

/// Why the last loadModelAtPath: failed, if known
@property (nonatomic, readonly, nullable) NSString *loadError;

/// The app is in the background: callers can skip work nobody sees (live partials)
@property (nonatomic, readonly) BOOL inBackground;

- (BOOL)supportsLanguage:(NSString *)code;

/// `code` as the model spells it ("zh-hans": "zh-Hans"), which is what transcripts report. Others unchanged
- (NSString *)modelCode:(NSString *)code;

/// `path`: absolute path of an unpacked .tzf file. Frees the current model first.
- (BOOL)loadModelAtPath:(NSString *)path;

/// Which of `candidates` is spoken in 16 kHz mono PCM. The likeliest one is returned even when it is
/// none of them: `probability` is then low. Nil when it can't tell at all.
- (nullable NSString *)detectLanguage:(const float *)samples
                                count:(int)count
                           candidates:(NSArray<NSString *> *)candidates
                          probability:(float *)probability;

/// 16 kHz mono PCM in [-1, 1]. `hint`: names and terms to prefer. `retryIfEmpty`: there surely was
/// speech, so try harder before returning no text. A run can't be stopped.
- (NSString *)transcribe:(const float *)samples
                   count:(int)count
                language:(NSString *)language
                    hint:(nullable NSString *)hint
            retryIfEmpty:(BOOL)retryIfEmpty;

- (void)unload;

@end

NS_ASSUME_NONNULL_END
