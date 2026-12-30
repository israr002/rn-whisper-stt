#import "TARModelStore.h"

#import <CommonCrypto/CommonDigest.h>
#import <QuartzCore/QuartzCore.h>
#import <zlib.h>


@class TARDownloadJob;
static BOOL IsModel(NSURL *url);
static BOOL IsGzip(NSURL *url);
static NSString *_Nullable HashOf(NSURL *url, TARDownloadJob *job);
static NSString *_Nullable Unpack(NSURL *gz, NSURL *out, TARDownloadJob *job);
static BOOL IsRetryable(NSError *error);
static void DeleteResumeTempFile(NSData *_Nullable resumeData);

// Attempts in a row that receive no new bytes before giving up (waits 2+4+8 s in between)
static const int kMaxStalledAttempts = 4;

@interface TARDownloadJob : NSObject
@property (nonatomic, copy) NSString *fileName;
@property (nonatomic, strong) NSURL *remote;
@property (nonatomic, copy, nullable) NSString *sha256;
@property (nonatomic, strong) NSMutableArray<TARDownloadProgress> *progressBlocks;
@property (nonatomic, strong) NSMutableArray<TARDownloadCompletion> *completions;
@property (nonatomic, strong, nullable) NSURLSessionDownloadTask *task;
@property (nonatomic, strong, nullable) NSData *resumeData; // for the next attempt
@property (nonatomic) BOOL attemptResumed;
@property (nonatomic) int64_t written;
@property (nonatomic) int64_t writtenAtAttemptStart;
@property (nonatomic) int64_t expected;
@property (nonatomic) int stalled;
@property (atomic) BOOL cancelled; // also read while unpacking
@property (nonatomic) BOOL installed; // the model is in place: too late to cancel
@property (nonatomic, strong) NSMutableArray<dispatch_block_t> *afterwards; // downloads asked for after a cancel
@property (nonatomic) CFTimeInterval lastReport;
@end

@implementation TARDownloadJob
@end

@interface TARModelStore () <NSURLSessionDownloadDelegate>
@end

@implementation TARModelStore {
  NSURLSession *_session;
  NSMutableDictionary<NSString *, TARDownloadJob *> *_jobs; // guarded by @synchronized(self)
}

- (instancetype)init {
  if ((self = [super init])) {
    NSOperationQueue *queue = [NSOperationQueue new];
    queue.maxConcurrentOperationCount = 1;
    _session = [NSURLSession sessionWithConfiguration:NSURLSessionConfiguration.defaultSessionConfiguration
                                             delegate:self
                                        delegateQueue:queue];
    _jobs = [NSMutableDictionary new];
  }
  return self;
}

- (NSURL *)directory {
  NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                        inDomains:NSUserDomainMask].firstObject;
  return [support URLByAppendingPathComponent:@"tinyasr-models" isDirectory:YES];
}

- (nullable NSURL *)urlForFileName:(NSString *)fileName {
  if (fileName.length == 0 || [fileName containsString:@"/"] || [fileName hasPrefix:@"."]) return nil;
  return [[self directory] URLByAppendingPathComponent:fileName];
}

/// Where the resume data of an interrupted download is kept between downloadModel() calls.
- (NSURL *)resumeURLForFileName:(NSString *)fileName {
  return [[self directory] URLByAppendingPathComponent:[fileName stringByAppendingString:@".resume"]];
}

/// Where a gzipped model is unpacked before it is moved into place.
- (NSURL *)unpackedURLForFileName:(NSString *)fileName {
  return [[self directory] URLByAppendingPathComponent:[fileName stringByAppendingString:@".unpacked"]];
}

- (void)discardPartialForFileName:(NSString *)fileName {
  NSURL *resumeURL = [self resumeURLForFileName:fileName];
  DeleteResumeTempFile([NSData dataWithContentsOfURL:resumeURL]);
  [NSFileManager.defaultManager removeItemAtURL:resumeURL error:nil];
  // Left behind only if the app was killed while unpacking
  [NSFileManager.defaultManager removeItemAtURL:[self unpackedURLForFileName:fileName] error:nil];
}

- (nullable NSString *)pathForFileName:(NSString *)fileName {
  NSURL *url = [self urlForFileName:fileName];
  return url && IsModel(url) ? url.path : nil;
}

- (void)deleteFileName:(NSString *)fileName {
  NSURL *url = [self urlForFileName:fileName];
  if (!url) return;
  [self cancelFileName:fileName];
  [NSFileManager.defaultManager removeItemAtURL:url error:nil];
  [self discardPartialForFileName:fileName];
}

- (void)download:(NSString *)url
        fileName:(NSString *)fileName
          sha256:(NSString *)sha256
        progress:(TARDownloadProgress)progress
      completion:(TARDownloadCompletion)completion {
  NSURL *remote = [NSURL URLWithString:url];
  if (!remote || ![self urlForFileName:fileName]) {
    completion(nil, @"E_DOWNLOAD", [NSString stringWithFormat:@"Invalid model URL or file name: %@", fileName]);
    return;
  }
  @synchronized(self) {
    TARDownloadJob *job = _jobs[fileName];
    if (job.cancelled) { // on its way out: start again when it's gone
      [job.afterwards addObject:^{
        [self download:url fileName:fileName sha256:sha256 progress:progress completion:completion];
      }];
      return;
    }
    if (job) { // already downloading: wait for the same download
      [job.progressBlocks addObject:progress];
      [job.completions addObject:completion];
      return;
    }
    job = [TARDownloadJob new];
    job.fileName = fileName;
    job.remote = remote;
    job.sha256 = sha256;
    job.progressBlocks = [NSMutableArray arrayWithObject:progress];
    job.completions = [NSMutableArray arrayWithObject:completion];
    job.afterwards = [NSMutableArray new];
    NSURL *resumeURL = [self resumeURLForFileName:fileName];
    job.resumeData = [NSData dataWithContentsOfURL:resumeURL];
    [NSFileManager.defaultManager removeItemAtURL:resumeURL error:nil];
    _jobs[fileName] = job;
    [self startAttempt:job];
  }
}

/// Call inside @synchronized(self).
- (void)startAttempt:(TARDownloadJob *)job {
  job.attemptResumed = job.resumeData != nil;
  job.writtenAtAttemptStart = job.written;
  job.task = job.resumeData ? [_session downloadTaskWithResumeData:job.resumeData]
                            : [_session downloadTaskWithURL:job.remote];
  job.resumeData = nil;
  [job.task resume];
}

- (BOOL)cancelFileName:(NSString *)fileName {
  TARDownloadJob *job;
  @synchronized(self) {
    job = _jobs[fileName];
    if (!job || job.cancelled || job.installed) return NO;
    job.cancelled = YES;
    if (job.task) {
      [job.task cancel]; // didCompleteWithError finishes the job; a plain cancel deletes the temp file
      return YES;
    }
  }
  // Between attempts: no task to cancel
  DeleteResumeTempFile(job.resumeData);
  [self finish:job path:nil code:@"E_CANCELLED" message:@"Download cancelled"];
  return YES;
}

- (nullable TARDownloadJob *)jobForTask:(NSURLSessionTask *)task {
  @synchronized(self) {
    for (TARDownloadJob *job in _jobs.allValues) {
      if (job.task == task) return job;
    }
    return nil;
  }
}

- (void)finish:(TARDownloadJob *)job
          path:(nullable NSString *)path
          code:(nullable NSString *)code
       message:(nullable NSString *)message {
  NSArray<TARDownloadCompletion> *completions;
  NSArray<dispatch_block_t> *afterwards;
  @synchronized(self) {
    if (_jobs[job.fileName] != job) return; // already finished
    [_jobs removeObjectForKey:job.fileName];
    completions = [job.completions copy];
    afterwards = [job.afterwards copy];
  }
  for (TARDownloadCompletion completion in completions) completion(path, code, message);
  for (dispatch_block_t next in afterwards) next();
}

- (void)report:(TARDownloadJob *)job written:(int64_t)written total:(int64_t)total {
  NSArray<TARDownloadProgress> *blocks;
  @synchronized(self) {
    blocks = [job.progressBlocks copy];
  }
  for (TARDownloadProgress block in blocks) block(written, total);
}

#pragma mark - NSURLSessionDownloadDelegate

- (void)URLSession:(NSURLSession *)session
                 downloadTask:(NSURLSessionDownloadTask *)downloadTask
                 didWriteData:(int64_t)bytesWritten
            totalBytesWritten:(int64_t)totalBytesWritten
    totalBytesExpectedToWrite:(int64_t)totalBytesExpectedToWrite {
  TARDownloadJob *job = [self jobForTask:downloadTask];
  if (!job) return;
  CFTimeInterval now = CACurrentMediaTime();
  BOOL report;
  int64_t total;
  @synchronized(self) {
    job.written = totalBytesWritten; // includes the bytes of earlier attempts when resumed
    if (totalBytesExpectedToWrite > job.expected) job.expected = totalBytesExpectedToWrite;
    total = job.expected > 0 ? job.expected : -1;
    report = now - job.lastReport >= 0.1; // ~10 updates/s
    if (report) job.lastReport = now;
  }
  if (report) [self report:job written:totalBytesWritten total:total];
}

- (void)URLSession:(NSURLSession *)session
                 downloadTask:(NSURLSessionDownloadTask *)downloadTask
    didFinishDownloadingToURL:(NSURL *)location {
  TARDownloadJob *job = [self jobForTask:downloadTask];
  if (!job) return;

  NSInteger status = [(NSHTTPURLResponse *)downloadTask.response statusCode];
  NSFileManager *fm = NSFileManager.defaultManager;
  int64_t size = [[fm attributesOfItemAtPath:location.path error:nil] fileSize];
  NSString *error = nil;
  NSURL *model = location;
  NSURL *unpacked = [self unpackedURLForFileName:job.fileName];
  if (status != 200 && status != 206) {
    error = [NSString stringWithFormat:@"HTTP %ld downloading model", (long)status];
  } else if (job.expected > 0 && size < job.expected) {
    error = [NSString stringWithFormat:@"Download incomplete: %lld of %lld bytes", size, job.expected];
  } else if (job.sha256 && [HashOf(location, job) caseInsensitiveCompare:job.sha256] != NSOrderedSame) {
    error = @"Downloaded file is damaged or not the expected version (SHA-256 mismatch)";
  } else if (IsGzip(location)) {
    [fm createDirectoryAtURL:[self directory] withIntermediateDirectories:YES attributes:nil error:nil];
    error = Unpack(location, unpacked, job);
    model = unpacked;
  }
  if (!error && !IsModel(model)) error = @"Downloaded file is not a TinyASR model";

  // The temp file is deleted when this method returns: move it into place now
  NSURL *target = [self urlForFileName:job.fileName];
  @synchronized(self) { // a cancel comes either before the move, or too late
    if (!error && !job.cancelled) {
      NSError *fsError = nil;
      [fm createDirectoryAtURL:[self directory] withIntermediateDirectories:YES attributes:nil error:nil];
      [fm removeItemAtURL:target error:nil];
      job.installed = [fm moveItemAtURL:model toURL:target error:&fsError];
      if (!job.installed) {
        error = [NSString stringWithFormat:@"Could not move model into place: %@", fsError.localizedDescription];
      }
    }
  }
  if (!job.installed) {
    [fm removeItemAtURL:unpacked error:nil];
    // The task has finished, so a cancel during the steps above only set the flag
    if (job.cancelled) {
      [self finish:job path:nil code:@"E_CANCELLED" message:@"Download cancelled"];
    } else {
      [self finish:job path:nil code:@"E_DOWNLOAD" message:error];
    }
    return;
  }
  // Re-downloadable, and large: keep it out of iCloud/device backups
  [target setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil];
  [self report:job written:size total:size];
  [self finish:job path:target.path code:nil message:nil];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  if (!error) return; // success is handled in didFinishDownloadingToURL
  TARDownloadJob *job = [self jobForTask:task];
  if (!job) return;

  NSData *resumeData = error.userInfo[NSURLSessionDownloadTaskResumeData];
  BOOL retryable = IsRetryable(error);
  int64_t written;
  double delay = 0;
  @synchronized(self) {
    job.task = nil;
    if (job.cancelled) {
      retryable = NO;
    } else {
      if (!retryable && job.attemptResumed) { // e.g. stale resume data: start over once
        retryable = YES;
        resumeData = nil;
      }
      job.stalled = job.written > job.writtenAtAttemptStart ? 0 : job.stalled + 1;
      if (retryable && job.stalled < kMaxStalledAttempts) {
        job.resumeData = resumeData;
        delay = job.stalled == 0 ? 1.0 : MIN(16.0, 2.0 * (1 << (job.stalled - 1)));
      }
    }
    written = job.written;
  }

  if (job.cancelled) {
    DeleteResumeTempFile(resumeData);
    [self finish:job path:nil code:@"E_CANCELLED" message:@"Download cancelled"];
    return;
  }
  if (delay > 0) {
    NSLog(@"[TinyAsrRn] download of %@ interrupted (%@); retrying in %.0f s from %lld bytes",
          job.fileName, error.localizedDescription, delay, resumeData ? written : 0);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * NSEC_PER_SEC)),
                   dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      @synchronized(self) {
        if (self->_jobs[job.fileName] == job && !job.cancelled && !job.task) [self startAttempt:job];
      }
    });
    return;
  }

  // Giving up. After a network failure keep what was downloaded, so the next call continues it.
  if (retryable && resumeData) {
    [NSFileManager.defaultManager createDirectoryAtURL:[self directory]
                           withIntermediateDirectories:YES
                                            attributes:nil
                                                 error:nil];
    [resumeData writeToURL:[self resumeURLForFileName:job.fileName] atomically:YES];
  } else {
    DeleteResumeTempFile(resumeData);
  }
  [self finish:job path:nil code:@"E_DOWNLOAD" message:error.localizedDescription];
}

#pragma mark - Helpers

static BOOL IsModel(NSURL *url) {
  // TinyASR's files start with "TZF" and the format version, e.g. "TZF6"
  NSFileHandle *handle = [NSFileHandle fileHandleForReadingAtPath:url.path];
  NSData *head = [handle readDataOfLength:4];
  [handle closeFile];
  return head.length == 4 && memcmp(head.bytes, "TZF", 3) == 0;
}

static const size_t kBlockSize = 256 * 1024;

static BOOL IsGzip(NSURL *url) {
  NSFileHandle *handle = [NSFileHandle fileHandleForReadingFromURL:url error:nil];
  NSData *head = [handle readDataOfLength:2];
  [handle closeFile];
  return head.length == 2 && memcmp(head.bytes, "\x1f\x8b", 2) == 0;
}

/// SHA-256 as hex, or "" if the file can't be read or the download was cancelled.
static NSString *HashOf(NSURL *url, TARDownloadJob *job) {
  FILE *in = fopen(url.fileSystemRepresentation, "rb");
  if (!in) return @"";
  CC_SHA256_CTX ctx;
  CC_SHA256_Init(&ctx);
  NSMutableData *block = [NSMutableData dataWithLength:kBlockSize];
  size_t n = 0;
  while (!job.cancelled && (n = fread(block.mutableBytes, 1, kBlockSize, in)) > 0) {
    CC_SHA256_Update(&ctx, block.bytes, (CC_LONG)n);
  }
  const BOOL complete = feof(in) != 0;
  fclose(in);
  if (!complete) return @"";
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256_Final(digest, &ctx);
  NSMutableString *hex = [NSMutableString new];
  for (unsigned char byte : digest) [hex appendFormat:@"%02x", byte];
  return hex;
}

/// Unpacks `gz` into `out`; returns an error message, or nil when it worked.
static NSString *Unpack(NSURL *gz, NSURL *out, TARDownloadJob *job) {
  gzFile in = gzopen(gz.fileSystemRepresentation, "rb");
  FILE *file = fopen(out.fileSystemRepresentation, "wb");
  NSString *error = in && file ? nil : @"Could not unpack the model";
  if (!error) {
    gzbuffer(in, 128 * 1024);
    NSMutableData *block = [NSMutableData dataWithLength:kBlockSize];
    int n = 0;
    while (!error && !job.cancelled && (n = gzread(in, block.mutableBytes, (unsigned)kBlockSize)) > 0) {
      if (fwrite(block.bytes, 1, (size_t)n, file) != (size_t)n) error = @"Not enough space to unpack the model";
    }
    if (n < 0 && !error && !job.cancelled) error = @"Downloaded file is damaged";
  }
  // gzclose_r reports a file that ends too early, which gzread treats as a normal end
  if (in && gzclose_r(in) != Z_OK && !job.cancelled && !error) error = @"Downloaded file is damaged";
  if (file && fclose(file) != 0 && !error) error = @"Not enough space to unpack the model";
  return error;
}

static BOOL IsRetryable(NSError *error) {
  if (![error.domain isEqualToString:NSURLErrorDomain]) return NO;
  switch (error.code) {
    case NSURLErrorTimedOut:
    case NSURLErrorNetworkConnectionLost:
    case NSURLErrorNotConnectedToInternet:
    case NSURLErrorCannotConnectToHost:
    case NSURLErrorCannotFindHost:
    case NSURLErrorDNSLookupFailed:
    case NSURLErrorSecureConnectionFailed:
    case NSURLErrorInternationalRoamingOff:
    case NSURLErrorDataNotAllowed:
    case NSURLErrorCallIsActive:
      return YES;
    default:
      return NO;
  }
}

// Resume data is a plist naming the partial file in the app's tmp directory. The key isn't public
// API, so this is best effort; iOS also clears tmp on its own.
static void DeleteResumeTempFile(NSData *_Nullable resumeData) {
  if (!resumeData) return;
  id plist = [NSPropertyListSerialization propertyListWithData:resumeData options:0 format:nil error:nil];
  if (![plist isKindOfClass:NSDictionary.class]) return;
  NSString *name = plist[@"NSURLSessionResumeInfoTempFileName"];
  if (![name isKindOfClass:NSString.class] || name.length == 0 || [name containsString:@"/"]) return;
  [NSFileManager.defaultManager removeItemAtPath:[NSTemporaryDirectory() stringByAppendingPathComponent:name]
                                           error:nil];
}

@end
