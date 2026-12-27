#import "WSTModelStore.h"

#import <QuartzCore/QuartzCore.h>

static BOOL IsGgml(NSURL *url);
static BOOL IsRetryable(NSError *error);
static void DeleteResumeTempFile(NSData *_Nullable resumeData);

// Attempts in a row that receive no new bytes before giving up (waits 2+4+8 s in between)
static const int kMaxStalledAttempts = 4;

@interface WSTDownloadJob : NSObject
@property (nonatomic, copy) NSString *fileName;
@property (nonatomic, strong) NSURL *remote;
@property (nonatomic, strong) NSMutableArray<WSTDownloadProgress> *progressBlocks;
@property (nonatomic, strong) NSMutableArray<WSTDownloadCompletion> *completions;
@property (nonatomic, strong, nullable) NSURLSessionDownloadTask *task;
@property (nonatomic, strong, nullable) NSData *resumeData; // for the next attempt
@property (nonatomic) BOOL attemptResumed;
@property (nonatomic) int64_t written;
@property (nonatomic) int64_t writtenAtAttemptStart;
@property (nonatomic) int64_t expected;
@property (nonatomic) int stalled;
@property (nonatomic) BOOL cancelled;
@property (nonatomic) CFTimeInterval lastReport;
@end

@implementation WSTDownloadJob
@end

@interface WSTModelStore () <NSURLSessionDownloadDelegate>
@end

@implementation WSTModelStore {
  NSURLSession *_session;
  NSMutableDictionary<NSString *, WSTDownloadJob *> *_jobs; // guarded by @synchronized(self)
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
  return [support URLByAppendingPathComponent:@"whisper-models" isDirectory:YES];
}

- (nullable NSURL *)urlForFileName:(NSString *)fileName {
  if (fileName.length == 0 || [fileName containsString:@"/"] || [fileName hasPrefix:@"."]) return nil;
  return [[self directory] URLByAppendingPathComponent:fileName];
}

/// Where the resume data of an interrupted download is kept between downloadModel() calls.
- (NSURL *)resumeURLForFileName:(NSString *)fileName {
  return [[self directory] URLByAppendingPathComponent:[fileName stringByAppendingString:@".resume"]];
}

- (void)discardPartialForFileName:(NSString *)fileName {
  NSURL *resumeURL = [self resumeURLForFileName:fileName];
  DeleteResumeTempFile([NSData dataWithContentsOfURL:resumeURL]);
  [NSFileManager.defaultManager removeItemAtURL:resumeURL error:nil];
}

- (nullable NSString *)pathForFileName:(NSString *)fileName {
  NSURL *url = [self urlForFileName:fileName];
  return url && IsGgml(url) ? url.path : nil;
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
        progress:(WSTDownloadProgress)progress
      completion:(WSTDownloadCompletion)completion {
  NSURL *remote = [NSURL URLWithString:url];
  if (!remote || ![self urlForFileName:fileName]) {
    completion(nil, @"E_DOWNLOAD", [NSString stringWithFormat:@"Invalid model URL or file name: %@", fileName]);
    return;
  }
  @synchronized(self) {
    WSTDownloadJob *job = _jobs[fileName];
    if (job) { // already downloading: wait for the same download
      [job.progressBlocks addObject:progress];
      [job.completions addObject:completion];
      return;
    }
    job = [WSTDownloadJob new];
    job.fileName = fileName;
    job.remote = remote;
    job.progressBlocks = [NSMutableArray arrayWithObject:progress];
    job.completions = [NSMutableArray arrayWithObject:completion];
    NSURL *resumeURL = [self resumeURLForFileName:fileName];
    job.resumeData = [NSData dataWithContentsOfURL:resumeURL];
    [NSFileManager.defaultManager removeItemAtURL:resumeURL error:nil];
    _jobs[fileName] = job;
    [self startAttempt:job];
  }
}

/// Call inside @synchronized(self).
- (void)startAttempt:(WSTDownloadJob *)job {
  job.attemptResumed = job.resumeData != nil;
  job.writtenAtAttemptStart = job.written;
  job.task = job.resumeData ? [_session downloadTaskWithResumeData:job.resumeData]
                            : [_session downloadTaskWithURL:job.remote];
  job.resumeData = nil;
  [job.task resume];
}

- (BOOL)cancelFileName:(NSString *)fileName {
  WSTDownloadJob *job;
  @synchronized(self) {
    job = _jobs[fileName];
    if (!job || job.cancelled) return NO;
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

- (nullable WSTDownloadJob *)jobForTask:(NSURLSessionTask *)task {
  @synchronized(self) {
    for (WSTDownloadJob *job in _jobs.allValues) {
      if (job.task == task) return job;
    }
    return nil;
  }
}

- (void)finish:(WSTDownloadJob *)job
          path:(nullable NSString *)path
          code:(nullable NSString *)code
       message:(nullable NSString *)message {
  NSArray<WSTDownloadCompletion> *completions;
  @synchronized(self) {
    if (_jobs[job.fileName] != job) return; // already finished
    [_jobs removeObjectForKey:job.fileName];
    completions = [job.completions copy];
  }
  for (WSTDownloadCompletion completion in completions) completion(path, code, message);
}

- (void)report:(WSTDownloadJob *)job written:(int64_t)written total:(int64_t)total {
  NSArray<WSTDownloadProgress> *blocks;
  @synchronized(self) {
    blocks = [job.progressBlocks copy];
  }
  for (WSTDownloadProgress block in blocks) block(written, total);
}

#pragma mark - NSURLSessionDownloadDelegate

- (void)URLSession:(NSURLSession *)session
                 downloadTask:(NSURLSessionDownloadTask *)downloadTask
                 didWriteData:(int64_t)bytesWritten
            totalBytesWritten:(int64_t)totalBytesWritten
    totalBytesExpectedToWrite:(int64_t)totalBytesExpectedToWrite {
  WSTDownloadJob *job = [self jobForTask:downloadTask];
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
  WSTDownloadJob *job = [self jobForTask:downloadTask];
  if (!job) return;

  NSInteger status = [(NSHTTPURLResponse *)downloadTask.response statusCode];
  NSFileManager *fm = NSFileManager.defaultManager;
  int64_t size = [[fm attributesOfItemAtPath:location.path error:nil] fileSize];
  NSString *error = nil;
  if (status != 200 && status != 206) {
    error = [NSString stringWithFormat:@"HTTP %ld downloading model", (long)status];
  } else if (job.expected > 0 && size < job.expected) {
    error = [NSString stringWithFormat:@"Download incomplete: %lld of %lld bytes", size, job.expected];
  } else if (!IsGgml(location)) {
    error = @"Downloaded file is not a ggml model";
  }
  if (error) {
    [self finish:job path:nil code:@"E_DOWNLOAD" message:error];
    return;
  }

  // The temp file is deleted when this method returns: move it into place now
  NSURL *target = [self urlForFileName:job.fileName];
  NSError *fsError = nil;
  [fm createDirectoryAtURL:[self directory] withIntermediateDirectories:YES attributes:nil error:nil];
  [fm removeItemAtURL:target error:nil];
  if (![fm moveItemAtURL:location toURL:target error:&fsError]) {
    [self finish:job
            path:nil
            code:@"E_DOWNLOAD"
         message:[NSString stringWithFormat:@"Could not move model into place: %@", fsError.localizedDescription]];
    return;
  }
  // Re-downloadable, and large: keep it out of iCloud/device backups
  [target setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil];
  [self report:job written:size total:size];
  [self finish:job path:target.path code:nil message:nil];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  if (!error) return; // success is handled in didFinishDownloadingToURL
  WSTDownloadJob *job = [self jobForTask:task];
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
    NSLog(@"[WhisperStt] download of %@ interrupted (%@); retrying in %.0f s from %lld bytes",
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

// whisper.cpp ggml files start with the magic 0x67676d6c, stored little-endian ("lmgg")
static BOOL IsGgml(NSURL *url) {
  NSFileHandle *handle = [NSFileHandle fileHandleForReadingFromURL:url error:nil];
  NSData *head = [handle readDataOfLength:4];
  [handle closeFile];
  return head.length == 4 && memcmp(head.bytes, "lmgg", 4) == 0;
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
