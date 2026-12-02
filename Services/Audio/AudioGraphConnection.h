#import <AVFoundation/AVFoundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Connect two newly created nodes. Returns the AVFAudio exception reason on failure.
FOUNDATION_EXPORT NSString * _Nullable EmuConnectAudioChain(AVAudioEngine *engine,
                                                           AVAudioPlayerNode *player,
                                                           AVAudioUnitVarispeed *speed,
                                                           AVAudioFormat *format);

NS_ASSUME_NONNULL_END
