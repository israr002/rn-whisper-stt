#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

typedef void (^WSTDownloadProgress)(int64_t written, int64_t total);
/// On failure `errorCode` is E_DOWNLOAD or E_CANCELLED.
typedef void (^WSTDownloadCompletion)(NSString *_Nullable path,
                                      NSString *_Nullable errorCode,
                                      NSString *_Nullable errorMessage);

/// Downloads models (ggml or TinyASR) into Application Support/whisper-models and finds downloaded ones.
///
/// A dropped connection is retried and continues from the bytes already received. When the
/// retries run out, the partial download is kept so the next download of that file continues it.
///
/// A gzipped model (TinyASR's are only published that way) is unpacked after the download.
@interface WSTModelStore : NSObject

/// Path of a complete, valid model, or nil.
- (nullable NSString *)pathForFileName:(NSString *)fileName;

/// Deletes the model and any partial download of it.
- (void)deleteFileName:(NSString *)fileName;

/// `sha256`: expected hash of the downloaded file (hex), or nil to skip that check.
/// A second call for a file that is already downloading joins that download.
- (void)download:(NSString *)url
        fileName:(NSString *)fileName
          sha256:(nullable NSString *)sha256
        progress:(WSTDownloadProgress)progress
      completion:(WSTDownloadCompletion)completion;

/// Cancels a running download (its callers get E_CANCELLED) and discards the partial file.
/// Returns NO if that file wasn't downloading.
- (BOOL)cancelFileName:(NSString *)fileName;

@end

NS_ASSUME_NONNULL_END
