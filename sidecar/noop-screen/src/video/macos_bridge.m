#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <VideoToolbox/VideoToolbox.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef void (*NoopFrameCallback)(
    void *ctx,
    const uint8_t *data,
    size_t len,
    uint64_t timestamp_us,
    int is_keyframe,
    uint32_t width,
    uint32_t height
);

static inline void append_annexb_nalu(NSMutableData *out, const uint8_t *bytes, size_t len) {
    static const uint8_t start_code[4] = {0, 0, 0, 1};
    [out appendBytes:start_code length:4];
    [out appendBytes:bytes length:len];
}

@interface NoopCaptureSession : NSObject <SCStreamOutput, SCStreamDelegate>
@property (nonatomic, strong) SCStream *stream;
@property (nonatomic, assign) VTCompressionSessionRef encoder;
@property (nonatomic, assign) NoopFrameCallback callback;
@property (nonatomic, assign) void *userCtx;
@property (nonatomic, assign) uint32_t width;
@property (nonatomic, assign) uint32_t height;
@property (nonatomic, assign) uint32_t fps;
@property (nonatomic, assign) uint32_t bitrateKbps;
@property (nonatomic, assign) volatile int32_t forceKeyframe;
@property (nonatomic, strong) dispatch_queue_t sampleQueue;
@end

static void vt_output_callback(
    void *outputCallbackRefCon,
    void *sourceFrameRefCon,
    OSStatus status,
    VTEncodeInfoFlags infoFlags,
    CMSampleBufferRef sampleBuffer
) {
    (void)sourceFrameRefCon;
    (void)infoFlags;
    if (status != noErr || !sampleBuffer || !CMSampleBufferDataIsReady(sampleBuffer)) {
        return;
    }
    NoopCaptureSession *self = (__bridge NoopCaptureSession *)outputCallbackRefCon;
    if (!self || !self.callback) return;

    BOOL isKeyframe = NO;
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
    if (attachments && CFArrayGetCount(attachments) > 0) {
        CFDictionaryRef dict = (CFDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
        isKeyframe = !CFDictionaryContainsKey(dict, kCMSampleAttachmentKey_NotSync);
    }

    NSMutableData *annexB = [NSMutableData dataWithCapacity:65536];

    if (isKeyframe) {
        CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
        if (fmt) {
            size_t paramCount = 0;
            int nalUnitHeaderLen = 4;
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, NULL, NULL, &paramCount, &nalUnitHeaderLen);
            for (size_t i = 0; i < paramCount; i++) {
                const uint8_t *ps = NULL;
                size_t psLen = 0;
                if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, i, &ps, &psLen, NULL, NULL) == noErr && ps && psLen > 0) {
                    append_annexb_nalu(annexB, ps, psLen);
                }
            }
        }
    }

    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sampleBuffer);
    if (!block) return;
    size_t totalLen = 0;
    char *dataPtr = NULL;
    if (CMBlockBufferGetDataPointer(block, 0, NULL, &totalLen, &dataPtr) != noErr || !dataPtr || totalLen < 4) {
        return;
    }

    // Convert AVCC length-prefixed NALUs to Annex-B start-code delimited NALUs.
    size_t offset = 0;
    while (offset + 4 <= totalLen) {
        uint32_t naluLen = 0;
        memcpy(&naluLen, dataPtr + offset, 4);
        naluLen = CFSwapInt32BigToHost(naluLen);
        offset += 4;
        if (naluLen == 0 || offset + naluLen > totalLen) break;
        append_annexb_nalu(annexB, (const uint8_t *)(dataPtr + offset), naluLen);
        offset += naluLen;
    }

    if (annexB.length == 0) return;

    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
    uint64_t tsUs = 0;
    if (CMTIME_IS_VALID(pts) && pts.timescale > 0) {
        double sec = CMTimeGetSeconds(pts);
        if (sec > 0.0) tsUs = (uint64_t)(sec * 1000000.0);
    }

    self.callback(
        self.userCtx,
        (const uint8_t *)annexB.bytes,
        (size_t)annexB.length,
        tsUs,
        isKeyframe ? 1 : 0,
        self.width,
        self.height
    );
}

@implementation NoopCaptureSession

- (BOOL)setupEncoderWithWidth:(uint32_t)w height:(uint32_t)h fps:(uint32_t)fps bitrateKbps:(uint32_t)kbps {
    self.width = w;
    self.height = h;
    self.fps = fps;
    self.bitrateKbps = kbps;

    NSDictionary *encoderSpec = @{
        (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: @YES,
    };

    VTCompressionSessionRef session = NULL;
    OSStatus st = VTCompressionSessionCreate(
        NULL,
        (int32_t)w,
        (int32_t)h,
        kCMVideoCodecType_H264,
        (__bridge CFDictionaryRef)encoderSpec,
        NULL,
        NULL,
        vt_output_callback,
        (__bridge void *)self,
        &session
    );
    if (st != noErr || !session) return NO;

    // Low-latency live remote control settings: real-time, zero B-frames, Baseline profile.
    VTSessionSetProperty(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Baseline_AutoLevel);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_AllowTemporalCompression, kCFBooleanTrue);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFNumberRef)@0);

    [self applyFps:fps bitrateKbps:kbps toSession:session];
    VTCompressionSessionPrepareToEncodeFrames(session);
    self.encoder = session;
    return YES;
}

- (void)applyFps:(uint32_t)fps bitrateKbps:(uint32_t)kbps toSession:(VTCompressionSessionRef)session {
    if (!session) return;
    int32_t bps = (int32_t)kbps * 1000;
    int32_t gop = (int32_t)(fps * 2);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFNumberRef)@(fps));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef)@(bps));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFNumberRef)@(gop));
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFNumberRef)@2.0);
    // Data rate limit (bytes per second, 1s window) prevents bitrate spikes over congested links.
    int32_t bytesPerSec = (bps / 8) * 3 / 2;
    NSArray *limits = @[@(bytesPerSec), @1.0];
    VTSessionSetProperty(session, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFArrayRef)limits);
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeScreen || !self.encoder) return;
    // Zero-copy: pass ScreenCaptureKit's IOSurface-backed CVPixelBuffer straight to VideoToolbox.
    CVImageBufferRef pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!pixelBuffer) return;

    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
    CMTime dur = CMSampleBufferGetDuration(sampleBuffer);

    NSDictionary *frameProps = nil;
    if (__sync_lock_test_and_set(&_forceKeyframe, 0) != 0) {
        frameProps = @{
            (__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES,
        };
    }

    VTCompressionSessionEncodeFrame(
        self.encoder,
        pixelBuffer,
        pts,
        dur,
        (__bridge CFDictionaryRef)frameProps,
        NULL,
        NULL
    );
}

- (void)requestKeyframe {
    __sync_lock_test_and_set(&_forceKeyframe, 1);
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    if (error) {
        fprintf(stderr, "[noop-screen] SCStream stopped with error: %s\n", error.localizedDescription.UTF8String);
    }
}

- (void)dealloc {
    if (_encoder) {
        VTCompressionSessionInvalidate(_encoder);
        CFRelease(_encoder);
        _encoder = NULL;
    }
}

@end

int noop_macos_has_screen_permission(void) {
    return CGPreflightScreenCaptureAccess() ? 1 : 0;
}

void *noop_macos_capture_start(
    uint32_t fps,
    uint32_t bitrate_kbps,
    NoopFrameCallback callback,
    void *user_ctx,
    uint32_t *out_width,
    uint32_t *out_height
) {
    if (!CGPreflightScreenCaptureAccess()) {
        return NULL;
    }
    if (@available(macOS 12.3, *)) {
        __block SCShareableContent *content = nil;
        __block NSError *contentErr = nil;
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                   onScreenWindowsOnly:YES
                                                     completionHandler:^(SCShareableContent *c, NSError *err) {
            content = c;
            contentErr = err;
            dispatch_semaphore_signal(sem);
        }];
        dispatch_time_t wait = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC));
        if (dispatch_semaphore_wait(sem, wait) != 0 || contentErr || !content || content.displays.count == 0) {
            return NULL;
        }

        SCDisplay *display = content.displays.firstObject;
        uint32_t w = (uint32_t)display.width;
        uint32_t h = (uint32_t)display.height;
        // Ensure even dimensions for H.264 4:2:0.
        if (w % 2 != 0) w -= 1;
        if (h % 2 != 0) h -= 1;
        if (w < 64 || h < 64) return NULL;

        NoopCaptureSession *sess = [[NoopCaptureSession alloc] init];
        sess.callback = callback;
        sess.userCtx = user_ctx;
        sess.sampleQueue = dispatch_queue_create("dev.noop.screen.capture", DISPATCH_QUEUE_SERIAL);
        if (![sess setupEncoderWithWidth:w height:h fps:fps bitrateKbps:bitrate_kbps]) {
            return NULL;
        }

        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        cfg.width = w;
        cfg.height = h;
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
        cfg.showsCursor = YES;
        cfg.queueDepth = 3;
        cfg.minimumFrameInterval = CMTimeMake(1, (int32_t)fps);

        SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:sess];
        NSError *addErr = nil;
        if (![stream addStreamOutput:sess type:SCStreamOutputTypeScreen sampleHandlerQueue:sess.sampleQueue error:&addErr]) {
            return NULL;
        }

        __block NSError *startErr = nil;
        dispatch_semaphore_t startSem = dispatch_semaphore_create(0);
        [stream startCaptureWithCompletionHandler:^(NSError *err) {
            startErr = err;
            dispatch_semaphore_signal(startSem);
        }];
        if (dispatch_semaphore_wait(startSem, wait) != 0 || startErr) {
            return NULL;
        }

        sess.stream = stream;
        if (out_width) *out_width = w;
        if (out_height) *out_height = h;
        return (__bridge_retained void *)sess;
    }
    return NULL;
}

void noop_macos_capture_force_keyframe(void *handle) {
    if (!handle) return;
    NoopCaptureSession *sess = (__bridge NoopCaptureSession *)handle;
    [sess requestKeyframe];
}

void noop_macos_capture_reconfigure(void *handle, uint32_t fps, uint32_t bitrate_kbps) {
    if (!handle) return;
    NoopCaptureSession *sess = (__bridge NoopCaptureSession *)handle;
    if (fps < 5) fps = 5;
    if (fps > 120) fps = 120;
    if (bitrate_kbps < 250) bitrate_kbps = 250;
    if (bitrate_kbps > 30000) bitrate_kbps = 30000;
    sess.fps = fps;
    sess.bitrateKbps = bitrate_kbps;
    [sess applyFps:fps bitrateKbps:bitrate_kbps toSession:sess.encoder];
    if (@available(macOS 12.3, *)) {
        if (sess.stream) {
            SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
            cfg.width = sess.width;
            cfg.height = sess.height;
            cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
            cfg.showsCursor = YES;
            cfg.queueDepth = 3;
            cfg.minimumFrameInterval = CMTimeMake(1, (int32_t)fps);
            [sess.stream updateConfiguration:cfg completionHandler:^(NSError *err) {
                (void)err;
            }];
        }
    }
}

void noop_macos_capture_stop(void *handle) {
    if (!handle) return;
    NoopCaptureSession *sess = (__bridge_transfer NoopCaptureSession *)handle;
    if (@available(macOS 12.3, *)) {
        if (sess.stream) {
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            [sess.stream stopCaptureWithCompletionHandler:^(NSError *err) {
                (void)err;
                dispatch_semaphore_signal(sem);
            }];
            dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)));
            sess.stream = nil;
        }
    }
    if (sess.encoder) {
        VTCompressionSessionCompleteFrames(sess.encoder, kCMTimeInvalid);
        VTCompressionSessionInvalidate(sess.encoder);
        CFRelease(sess.encoder);
        sess.encoder = NULL;
    }
}
