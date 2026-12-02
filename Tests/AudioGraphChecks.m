#import "../Services/Audio/AudioGraphConnection.h"

@interface RejectingMixerEngine : AVAudioEngine
@end

@implementation RejectingMixerEngine
- (void)connect:(AVAudioNode *)from to:(AVAudioNode *)to format:(AVAudioFormat *)format {
    if ([from isKindOfClass:AVAudioUnitVarispeed.class]) {
        [NSException raise:NSInvalidArgumentException format:@"test: mixer rejected format"];
    }
    [super connect:from to:to format:format];
}
@end

static void checkConnection(AVAudioEngine *engine, double rate, AVAudioChannelCount channels, BOOL reject) {
    AVAudioPlayerNode *player = [AVAudioPlayerNode new];
    AVAudioUnitVarispeed *speed = [AVAudioUnitVarispeed new];
    AVAudioFormat *source = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:rate channels:channels];
    NSString *reason = EmuConnectAudioChain(engine, player, speed, source);
    if (reject) {
        NSCAssert([reason containsString:@"mixer rejected format"], @"Return the format rejection");
        NSCAssert(!player.engine && !speed.engine, @"Roll back both newly attached nodes");
        return;
    }
    NSCAssert(!reason, @"%@", reason);
    AVAudioFormat *output = [speed outputFormatForBus:0];
    NSCAssert(output.sampleRate == rate && output.channelCount == channels, @"Preserve the stream format through varispeed");
    NSCAssert([engine outputConnectionPointsForNode:speed outputBus:0].firstObject.node == engine.mainMixerNode,
              @"The mixer receives the varispeed output");
}

int main(void) {
    @autoreleasepool {
        AVAudioEngine *engine = [AVAudioEngine new];
        AVAudioFormat *output = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:48000 channels:2];
        NSError *error = nil;
        BOOL offline = [engine enableManualRenderingMode:AVAudioEngineManualRenderingModeOffline
                                                  format:output maximumFrameCount:4096 error:&error];
        NSCAssert(offline, @"%@", error);
        checkConnection(engine, 44100, 1, NO);
        checkConnection(engine, 22050, 1, NO);
        checkConnection(engine, 44100, 2, NO);
        checkConnection(engine, 48000, 2, NO);
        checkConnection([RejectingMixerEngine new], 44100, 1, YES);
    }
    return 0;
}
