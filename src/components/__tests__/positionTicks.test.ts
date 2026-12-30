import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
// First, as app.ts loads it: the modules import each other, and maincontroller
// uses the PlaybackManager as it loads.
import {
    onMediaFinished,
    setAudioStreamIndex,
    setSubtitleStreamIndex
} from '../maincontroller';
import { getStopPositionTicks } from '../../helpers';
import { CommandHandler } from '../commandHandler';
import { PlaybackManager, type PlaybackState } from '../playbackManager';

const mocks = vi.hoisted(() => {
    /**
     * A function, so the stub below can be called and constructed; the traps
     * answer for it.
     */
    function stubTarget(): void {
        // Never runs.
    }

    // The receiver wires the cast framework and the window at import. Any
    // property, call or construction of this stub gives the stub back.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stub: any = new Proxy(stubTarget, {
        apply: (): unknown => stub,
        construct: (): object => stub,
        get: (_target, key): unknown => {
            if (typeof key === 'symbol' || key === 'then') {
                return undefined;
            }

            return stub;
        }
    });

    // Where the player is, and whether it seeks in the stream itself.
    const player = { canClientSeek: true, currentTimeSec: 0 };
    const listeners: { listener: () => void; types: unknown }[] = [];

    const playerManager = new Proxy(
        {},
        {
            get: (_target, key): unknown => {
                switch (key) {
                    case 'addEventListener':
                        return (types: unknown, listener: () => void): void => {
                            listeners.push({ listener, types });
                        };
                    case 'getCurrentTimeSec':
                        return (): number => player.currentTimeSec;
                    case 'getMediaInformation':
                        return (): object => ({
                            customData: { canClientSeek: player.canClientSeek }
                        });
                    case 'getPlaybackRate':
                        return (): number => 1;
                    case 'then':
                        return undefined;
                    default:
                        return stub;
                }
            }
        }
    );

    // The events of the player are their own names.
    const events = {
        category: stub,
        EventType: new Proxy(
            {},
            { get: (_target, key): unknown => String(key) }
        )
    };

    // The receiver assigns its player manager to the window at import: the
    // one above stays in place.
    const windowValues: Record<string, unknown> = {
        MaxBitrate: 8000000,
        playerManager,
        volume: { level: 1, muted: false }
    };

    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: new Proxy(
            {},
            {
                get: (_target, key): unknown =>
                    key === 'events' ? events : stub
            }
        )
    };
    global.window = new Proxy(
        {},
        {
            get: (_target, key): unknown => {
                if (typeof key === 'symbol' || key === 'then') {
                    return undefined;
                }

                return key in windowValues ? windowValues[key] : stub;
            },
            set: (): boolean => true
        }
    ) as Window & typeof globalThis;

    return {
        /**
         * Fire an event of the player.
         * @param type - its type
         */
        fire: (type: string): void => {
            listeners
                .filter(({ types }) => [types].flat().includes(type))
                .forEach(({ listener }) => {
                    listener();
                });
        },
        getPostedPlaybackInfo: vi.fn(),
        player,
        reportPlaybackStopped: vi.fn(),
        stub
    };
});

// Only the server is replaced: the position goes through the receiver's own
// code, from the player to the request body.
vi.mock('@jellyfin/sdk/lib/utils/api', () => ({
    getHlsSegmentApi: (): unknown => mocks.stub,
    getInstantMixApi: (): unknown => mocks.stub,
    getItemsApi: (): unknown => mocks.stub,
    getMediaInfoApi: (): unknown => ({
        getPostedPlaybackInfo: mocks.getPostedPlaybackInfo
    }),
    getPlaystateApi: (): unknown => ({
        reportPlaybackProgress: (): Promise<void> => Promise.resolve(),
        reportPlaybackStopped: mocks.reportPlaybackStopped
    }),
    getSessionApi: (): unknown => mocks.stub,
    getTvShowsApi: (): unknown => mocks.stub,
    getUserApi: (): unknown => mocks.stub,
    getUserLibraryApi: (): unknown => mocks.stub
}));
// It reads the page's document at import.
vi.mock('../documentManager', () => ({
    DocumentManager: new Proxy(
        {},
        {
            get: (_target, key): unknown =>
                key === 'getAppStatus' ? (): string => '' : mocks.stub
        }
    )
}));
vi.mock('../deviceprofileBuilder', () => ({
    getDeviceProfile: (): object => ({})
}));
vi.mock('../codecSupportHelper', () => ({
    getMaxBitrateSupport: (): number => 8000000
}));

// A time in the stream whose product with 10,000,000 is not a whole number:
// 68.183666634 s is 681836666.34 ticks.
const playerTime = 68.183666634;
const wholeTicks = 681836666;

/**
 * The StartTimeTicks of the PlaybackInfo request the receiver sent last.
 * @returns the value in the request body
 */
function sentStartTimeTicks(): unknown {
    return mocks.getPostedPlaybackInfo.mock.lastCall?.[0]?.playbackInfoDto
        ?.StartTimeTicks;
}

/**
 * A media that has played, on a stream the receiver seeks in itself.
 * @param overrides - fields to change for the case
 * @returns playback state
 */
function playingState(overrides: Partial<PlaybackState> = {}): PlaybackState {
    return Object.assign(PlaybackManager.playbackState, {
        audioStreamIndex: 1,
        hasPlayed: true,
        isChangingStream: false,
        item: { Id: 'itemId', MediaType: 'Video' },
        mediaSourceId: 'mediaSourceId',
        playSessionId: 'session',
        startPositionTicks: 0,
        subtitleStreamIndex: -1,
        ...overrides
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    // The server answers with an error, so the load stops after the request.
    mocks.getPostedPlaybackInfo.mockResolvedValue({
        data: { ErrorCode: 'NoCompatibleStream' }
    });
    mocks.reportPlaybackStopped.mockResolvedValue({});
    mocks.player.canClientSeek = true;
    mocks.player.currentTimeSec = playerTime;
});

describe('the position a track change restarts the stream at', () => {
    test('is sent in whole ticks when the audio track changes', async () => {
        await setAudioStreamIndex(playingState(), 2);

        expect(sentStartTimeTicks()).toBe(wholeTicks);
    });

    test('is sent in whole ticks when a subtitle burnt into the video changes', async () => {
        const state = playingState({
            PlaybackMediaSource: {
                MediaStreams: [
                    { DeliveryMethod: 'Encode', Index: 3, Type: 'Subtitle' }
                ]
            }
        });

        setSubtitleStreamIndex(state, 3);
        await vi.waitFor(() =>
            expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(1)
        );

        expect(sentStartTimeTicks()).toBe(wholeTicks);
    });

    // A progressive transcode starts at the load's start position: the
    // receiver adds it to the time in the stream.
    test('is sent in whole ticks on a stream that begins at the start position', async () => {
        mocks.player.canClientSeek = false;
        mocks.player.currentTimeSec = 8.183666634;

        await setAudioStreamIndex(
            playingState({ startPositionTicks: 600000000 }),
            2
        );

        expect(sentStartTimeTicks()).toBe(wholeTicks);
    });
});

// On an Android TV, the browser counts the pause in its position for a while.
test('a track change just after a pause restarts the stream at the pause', async () => {
    playingState();
    vi.useFakeTimers();
    onTestFinished(() => {
        mocks.fire('PLAYER_LOADING');
        vi.useRealTimers();
    });

    mocks.player.currentTimeSec = 60;
    mocks.fire('PAUSE');
    vi.advanceTimersByTime(4000);
    mocks.fire('PLAY');
    mocks.player.currentTimeSec = 64;
    await setAudioStreamIndex(PlaybackManager.playbackState, 2);

    expect(sentStartTimeTicks()).toBe(600000000);
});

describe('a seek on a stream the receiver cannot seek in', () => {
    test('restarts the stream at whole ticks', async () => {
        mocks.player.canClientSeek = false;
        playingState();

        CommandHandler.SeekHandler({
            command: 'Seek',
            options: { position: playerTime }
        });
        await vi.waitFor(() =>
            expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(1)
        );

        expect(sentStartTimeTicks()).toBe(wholeTicks);
    });
});

describe('the stop of a media', () => {
    test('is reported in whole ticks at the time the player stopped', async () => {
        playingState();

        await onMediaFinished({
            currentMediaTime: playerTime,
            endedReason: 'STOPPED'
        });

        expect(
            mocks.reportPlaybackStopped.mock.lastCall?.[0]?.playbackStopInfo
                ?.PositionTicks
        ).toBe(wholeTicks);
    });

    // The stop reported during a load takes the player's own position.
    test('is reported in whole ticks at the position of the player', () => {
        expect(getStopPositionTicks(playingState())).toBe(wholeTicks);
    });
});
