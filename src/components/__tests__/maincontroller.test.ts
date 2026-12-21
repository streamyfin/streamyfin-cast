import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    onEnded,
    onMediaElementVolumeChange,
    onMediaFinished,
    onStopPlayerBeforePlaybackDone,
    processMessage,
    translateItems
} from '../maincontroller';
import type { PreviousItem } from '../queueItemOptions';

const mocks = vi.hoisted(() => {
    /**
     * A function, so the stub below can be called and constructed; the traps
     * answer for it.
     */
    function stubTarget(): void {
        // Never runs.
    }

    // maincontroller wires the cast framework and the window at import. Any
    // property, call or construction of this stub gives the stub back, and
    // nothing on the paths under test reads what it got.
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

    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = stub;
    global.window = stub;

    // No sender has named a server yet, unless a test says so.
    const jellyfinApi: {
        jellyfinApi: unknown;
        serverAddress?: string;
        setServerInfo: (...args: unknown[]) => void;
    } = {
        jellyfinApi: undefined,
        setServerInfo: vi.fn()
    };

    return {
        commandProcess: vi.fn(),
        connectionError: vi.fn(),
        // No sleep timer ends with the item, unless a test says so.
        endsWithItem: vi.fn((): boolean => false),
        getItem: vi.fn(),
        getReportingParams: vi.fn(),
        getUser: vi.fn(),
        jellyfinApi,
        onStop: vi.fn(),
        // The stub, unless a test gives the playback state it needs.
        playbackState: stub,
        playItemInternal: vi.fn(),
        playNextItem: vi.fn(),
        reportPlaybackProgress: vi.fn(),
        reportPlaybackStopped: vi.fn(),
        resetPlaybackScope: vi.fn(),
        stopActiveEncodings: vi.fn(),
        stoppedDuringLoad: new Set<string>(),
        stub,
        translateRequestedItems: vi.fn()
    };
});

vi.mock('../../helpers', () => ({
    broadcastConnectionErrorMessage: mocks.connectionError,
    broadcastToMessageBus: vi.fn(),
    getCurrentPositionTicks: vi.fn(),
    getInstantMixItems: vi.fn(),
    getMetadata: vi.fn(),
    getReportingParams: mocks.getReportingParams,
    getShuffleItems: vi.fn(),
    getStopPositionTicks: vi.fn(),
    getStreamByIndex: vi.fn(),
    getUser: mocks.getUser,
    nextMaxBitrate: (_data: unknown, current: unknown): unknown => current,
    TicksPerSecond: 10000000,
    ticksToSeconds: vi.fn(),
    translateRequestedItems: mocks.translateRequestedItems
}));
vi.mock('../jellyfinActions', () => ({
    detectBitrate: vi.fn(),
    noteStopReported: vi.fn(),
    play: vi.fn(),
    reportPlaybackProgress: mocks.reportPlaybackProgress,
    reportPlaybackStart: vi.fn(),
    reportPlaybackStopped: mocks.reportPlaybackStopped,
    stopActiveEncodings: mocks.stopActiveEncodings
}));
vi.mock('../deviceprofileBuilder', () => ({ getDeviceProfile: vi.fn() }));
vi.mock('../jellyfinApi', () => ({ JellyfinApi: mocks.jellyfinApi }));
vi.mock('../playbackManager', () => ({
    PlaybackManager: new Proxy(
        {},
        {
            get: (_target, key): unknown => {
                if (key === 'playbackState') {
                    return mocks.playbackState;
                }

                switch (key) {
                    case 'onStop':
                        return mocks.onStop;
                    case 'playItemInternal':
                        return mocks.playItemInternal;
                    case 'playNextItem':
                        return mocks.playNextItem;
                    case 'resetPlaybackScope':
                        return mocks.resetPlaybackScope;
                    default:
                        return mocks.stub;
                }
            }
        }
    )
}));
vi.mock('../stopDuringLoad', () => ({
    installStopDuringLoad: vi.fn(),
    trackLoad: vi.fn(),
    wasStoppedDuringLoad: (playSessionId?: string | null): boolean =>
        !!playSessionId && mocks.stoppedDuringLoad.has(playSessionId)
}));
vi.mock('../commandHandler', () => ({
    CommandHandler: new Proxy(
        {},
        {
            get: (_target, key): unknown =>
                key === 'processMessage' ? mocks.commandProcess : mocks.stub
        }
    )
}));
vi.mock('../sleepTimer', () => ({
    SleepTimer: { endsWithItem: mocks.endsWithItem, install: vi.fn() }
}));
vi.mock('../codecSupportHelper', () => ({
    getMaxBitrateSupport: (): number => 0
}));
vi.mock('@jellyfin/sdk/lib/utils/api', () => ({
    getSessionApi: (): unknown => mocks.stub,
    getUserLibraryApi: (): unknown => ({ getItem: mocks.getItem })
}));

beforeEach(() => {
    vi.clearAllMocks();
    mocks.playbackState = mocks.stub;
    mocks.stoppedDuringLoad.clear();
    // In place: the mocked module holds this very object.
    mocks.jellyfinApi.jellyfinApi = undefined;
    delete mocks.jellyfinApi.serverAddress;
});

describe('a question a sender asks', () => {
    // A second phone, on another account, asks what the TV can do as it
    // joins: the TV plays on for the account that sent its queue.
    test('GetCapabilities is answered with the TV left on the account it plays for', () => {
        processMessage({
            accessToken: 'token-b',
            command: 'GetCapabilities',
            maxBitrate: 1000000,
            options: {},
            serverAddress: 'https://b.example',
            userId: 'user-b'
        });

        expect(mocks.jellyfinApi.setServerInfo).not.toHaveBeenCalled();
        expect(mocks.reportPlaybackProgress).not.toHaveBeenCalled();
        expect(mocks.commandProcess).toHaveBeenCalledWith(
            expect.objectContaining({ command: 'GetCapabilities' }),
            'GetCapabilities'
        );
    });
});

describe('a server the receiver cannot reach', () => {
    test('is reported when the items of a PlayNow are looked up', async () => {
        mocks.translateRequestedItems.mockRejectedValue(
            new Error('Network Error')
        );

        await translateItems({}, { items: [{ Id: 'itemId' }] }, 'PlayNow');

        expect(mocks.connectionError).toHaveBeenCalledTimes(1);
    });

    test('is reported when the item to play is fetched', async () => {
        mocks.getItem.mockRejectedValue(new Error('Network Error'));

        await onStopPlayerBeforePlaybackDone({ Id: 'itemId' }, { items: [] });

        expect(mocks.connectionError).toHaveBeenCalledTimes(1);
    });
});

describe('a volume change on the TV', () => {
    const volumeChanged = {
        data: { level: 0.5, muted: false }
    } as unknown as framework.system.Event;

    // The handler keeps the level on the window, which the stub would not.
    beforeEach(() => {
        global.window = {} as Window & typeof globalThis;
        mocks.playbackState = { playSessionId: '' };
    });

    afterEach(() => {
        global.window = mocks.stub;
    });

    // The receiver starts with the TV's volume, before any sender has named
    // a server: there is no API to report it with.
    test('is not reported before a sender has named the server', () => {
        onMediaElementVolumeChange(volumeChanged);

        expect(mocks.reportPlaybackProgress).not.toHaveBeenCalled();
    });

    test('is reported once a sender has named the server', () => {
        Object.assign(mocks.jellyfinApi, {
            jellyfinApi: {},
            serverAddress: 'server'
        });

        onMediaElementVolumeChange(volumeChanged);

        expect(mocks.reportPlaybackProgress).toHaveBeenCalledWith(
            expect.anything(),
            undefined,
            true,
            'volumechange'
        );
    });
});

describe('the end of a media', () => {
    test('is reported as a stop', async () => {
        mocks.playbackState = { playSessionId: 'playing' };

        await onMediaFinished({ endedReason: 'STOPPED' });

        expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(1);
        expect(mocks.onStop).toHaveBeenCalledTimes(1);
    });

    // The server can answer a stop seconds later, once another item's load
    // has set its own play session.
    test.each([
        ['PlayNow or Next stopped it to load another', 'STOPPED'],
        ['it ended, before ENDED moved to the next item', 'END_OF_STREAM']
    ] as const)(
        'leaves the screen to the item loaded while its stop was reported, when %s',
        async (_case, endedReason) => {
            mocks.playbackState = { playSessionId: 'replaced' };
            mocks.reportPlaybackStopped.mockImplementationOnce(async () => {
                mocks.playbackState.playSessionId = 'new-session';
            });

            await onMediaFinished({ endedReason });

            expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(1);
            expect(mocks.onStop).not.toHaveBeenCalled();
        }
    );

    test('is not reported again when its stop was reported during its load', async () => {
        mocks.playbackState = { playSessionId: 'stopped' };
        mocks.stoppedDuringLoad.add('stopped');

        await onMediaFinished({ endedReason: 'STOPPED' });

        expect(mocks.reportPlaybackStopped).not.toHaveBeenCalled();
        expect(mocks.onStop).toHaveBeenCalledTimes(1);
    });

    test('ends the transcodes the load started after its stop was reported', async () => {
        mocks.playbackState = { playSessionId: 'stopped' };
        mocks.stoppedDuringLoad.add('stopped');

        await onMediaFinished({ endedReason: 'STOPPED' });

        expect(mocks.stopActiveEncodings).toHaveBeenCalledTimes(1);
        expect(mocks.stopActiveEncodings).toHaveBeenCalledWith('stopped');
    });
});

/**
 * Start loading the next item of the queue, as far as the playback state goes.
 * @returns true, there is a next item
 */
function playNext(): boolean {
    Object.assign(mocks.playbackState, {
        itemId: 'next',
        playSessionId: 'next-session'
    });

    return true;
}

describe('a media that plays to its end', () => {
    // A play session of its own for each test, as each load has.
    let run = 0;
    let session = '';

    beforeEach(() => {
        session = `ended-session-${++run}`;
        mocks.playbackState = {
            isChangingStream: false,
            itemId: 'ended',
            playSessionId: session
        };
        mocks.getReportingParams.mockImplementation(
            (state: { itemId: string; playSessionId: string }) => ({
                ItemId: state.itemId,
                PlaySessionId: state.playSessionId
            })
        );
        // As the real one, it clears the playback state in place.
        mocks.resetPlaybackScope.mockImplementation(() =>
            Object.assign(mocks.playbackState, {
                itemId: '',
                playSessionId: ''
            })
        );
    });

    // ENDED comes before MEDIA_FINISHED: the scope is reset, and the next
    // item may already be loading, by the time the stop is reported.
    // The idle screen comes once, from ENDED, and only when nothing follows.
    test.each([
        ['the last of its queue', (): boolean => false, 1],
        ['followed by an item already loading', playNext, 0]
    ])(
        'reports its own stop when it is %s',
        async (_case, playNextItem, idleScreens) => {
            mocks.playNextItem.mockImplementation(playNextItem);

            onEnded();
            await onMediaFinished({
                currentMediaTime: 150,
                endedReason: 'END_OF_STREAM'
            });

            expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(1);
            expect(mocks.reportPlaybackStopped).toHaveBeenCalledWith(
                expect.objectContaining({ itemId: 'ended' }),
                expect.objectContaining({
                    ItemId: 'ended',
                    PlaySessionId: session
                })
            );
            expect(mocks.onStop).toHaveBeenCalledTimes(idleScreens);
        }
    );

    test('loads nothing after it when the sleep timer ends with it', async () => {
        mocks.playNextItem.mockImplementation(playNext);
        mocks.endsWithItem.mockReturnValueOnce(true);

        onEnded();
        await onMediaFinished({
            currentMediaTime: 150,
            endedReason: 'END_OF_STREAM'
        });

        expect(mocks.playNextItem).not.toHaveBeenCalled();
        // Its stop is reported as any end's, then the receiver rests.
        expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(1);
        expect(mocks.reportPlaybackStopped).toHaveBeenCalledWith(
            expect.objectContaining({ itemId: 'ended' }),
            expect.objectContaining({ PlaySessionId: session })
        );
        expect(mocks.onStop).toHaveBeenCalledTimes(1);
    });

    test('is reported once when MEDIA_FINISHED comes before ENDED', async () => {
        mocks.playNextItem.mockImplementation(playNext);

        await onMediaFinished({ endedReason: 'END_OF_STREAM' });
        onEnded();
        // Then the next item ends, in the same order.
        await onMediaFinished({ endedReason: 'END_OF_STREAM' });

        expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(2);
        expect(mocks.reportPlaybackStopped).toHaveBeenLastCalledWith(
            expect.objectContaining({ itemId: 'next' }),
            expect.objectContaining({ ItemId: 'next' })
        );
    });

    test('hands its state to the next item of the queue', () => {
        Object.assign(mocks.playbackState, {
            audioStreamIndex: 2,
            subtitleStreamIndex: 3
        });

        onEnded();

        expect(mocks.playNextItem).toHaveBeenCalledWith(
            false,
            expect.objectContaining({
                audioStreamIndex: 2,
                itemId: 'ended',
                subtitleStreamIndex: 3
            })
        );
    });

    test('is not reported when a change of stream ended it', async () => {
        // The copy of a media whose MEDIA_FINISHED never came is not reused.
        onEnded();
        mocks.playbackState = { isChangingStream: true };
        vi.clearAllMocks();

        onEnded();
        await onMediaFinished({ endedReason: 'END_OF_STREAM' });

        expect(mocks.resetPlaybackScope).not.toHaveBeenCalled();
        expect(mocks.reportPlaybackStopped).not.toHaveBeenCalled();
    });
});

describe('an item the queue moves to', () => {
    // The tracks picked on the item before: French audio, full English subtitles.
    const previous: PreviousItem = {
        audioStreamIndex: 2,
        itemId: 'previous',
        mediaSource: {
            MediaStreams: [
                { Index: 0, Type: 'Video' },
                { Codec: 'aac', Index: 1, Language: 'eng', Type: 'Audio' },
                { Codec: 'aac', Index: 2, Language: 'fre', Type: 'Audio' },
                {
                    Codec: 'subrip',
                    Index: 3,
                    Language: 'eng',
                    Type: 'Subtitle'
                },
                {
                    Codec: 'subrip',
                    Index: 4,
                    IsForced: true,
                    Language: 'eng',
                    Type: 'Subtitle'
                }
            ]
        },
        subtitleStreamIndex: 3
    };

    beforeEach(() => {
        // Its tracks come in another order, under other indexes.
        mocks.getItem.mockResolvedValue({
            data: {
                Id: 'next',
                MediaSources: [
                    {
                        Id: 'nextSource',
                        MediaStreams: [
                            { Index: 0, Type: 'Video' },
                            {
                                Codec: 'aac',
                                Index: 1,
                                Language: 'fre',
                                Type: 'Audio'
                            },
                            {
                                Codec: 'aac',
                                Index: 2,
                                Language: 'eng',
                                Type: 'Audio'
                            },
                            {
                                Codec: 'subrip',
                                Index: 3,
                                IsForced: true,
                                Language: 'eng',
                                Type: 'Subtitle'
                            },
                            {
                                Codec: 'subrip',
                                Index: 4,
                                Language: 'eng',
                                Type: 'Subtitle'
                            }
                        ]
                    }
                ],
                UserData: { PlaybackPositionTicks: 838000000 }
            }
        });
        mocks.getUser.mockResolvedValue({
            Configuration: {
                RememberAudioSelections: true,
                RememberSubtitleSelections: true
            }
        });
    });

    test('keeps the languages picked on the item before, from its resume point', async () => {
        await onStopPlayerBeforePlaybackDone(
            { Id: 'next' },
            { items: [] },
            previous
        );

        expect(mocks.playItemInternal).toHaveBeenCalledWith(
            expect.objectContaining({ Id: 'next' }),
            expect.objectContaining({
                audioStreamIndex: 1,
                startPositionTicks: 838000000,
                subtitleStreamIndex: 4
            })
        );
    });

    test('still plays when the user cannot be read', async () => {
        mocks.getUser.mockRejectedValue(new Error('Network Error'));

        await onStopPlayerBeforePlaybackDone(
            { Id: 'next' },
            { items: [] },
            previous
        );

        expect(mocks.playItemInternal).toHaveBeenCalledWith(
            expect.objectContaining({ Id: 'next' }),
            { items: [], startPositionTicks: 838000000 }
        );
    });
});
