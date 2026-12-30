#import "WSTVad.h"

#include "../cpp/tinyasr/vad.h"

@implementation WSTVad {
  tinyasr_vad *_vad;
}

+ (int)chunkSize {
  return 512;
}

- (nullable instancetype)initWithModelPath:(NSString *)path {
  if ((self = [super init])) {
    NSData *model = [NSData dataWithContentsOfFile:path];
    _vad = tinyasr_vad_new((const uint8_t *)model.bytes, model.length);
    if (!_vad) return nil;
  }
  return self;
}

- (float)process:(const float *)chunk {
  return tinyasr_vad_process(_vad, chunk);
}

- (void)reset {
  tinyasr_vad_reset(_vad);
}

- (void)dealloc {
  tinyasr_vad_free(_vad); // accepts NULL
}

@end
