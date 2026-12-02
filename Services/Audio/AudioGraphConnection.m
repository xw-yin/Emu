#import "AudioGraphConnection.h"

NSString *EmuConnectAudioChain(AVAudioEngine *engine, AVAudioPlayerNode *player,
                               AVAudioUnitVarispeed *speed, AVAudioFormat *format) {
    // AVAudioEngine reports a rejected bus format via NSException, outside Swift do/catch.
    @try {
        [engine attachNode:player];
        [engine attachNode:speed];
        [engine connect:player to:speed format:format];
        // Let the mixer convert to the output route's rate and channel count.
        [engine connect:speed to:engine.mainMixerNode format:format];
        return nil;
    } @catch (NSException *exception) {
        if (player.engine == engine) [engine detachNode:player];
        if (speed.engine == engine) [engine detachNode:speed];
        return exception.reason ?: exception.name;
    }
}
