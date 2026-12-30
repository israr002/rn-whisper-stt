#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Silero VAD v5, run by TinyASR. Feed consecutive 512-sample (32 ms, 16 kHz) chunks.
/// Not thread-safe: use from one serial queue.
@interface TARVad : NSObject

+ (int)chunkSize;

- (nullable instancetype)initWithModelPath:(NSString *)path;

/// Speech probability of the next chunk; keeps the model's state across calls.
- (float)process:(const float *)chunk;

- (void)reset;

@end

NS_ASSUME_NONNULL_END
