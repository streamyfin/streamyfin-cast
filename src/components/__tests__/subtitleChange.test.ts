import type { PlaybackInfoDto } from '@jellyfin/sdk/lib/generated-client';
import { beforeEach, describe, expect, test, vi } from 'vitest';
// First, as app.ts loads it: the modules import each other, and maincontroller
// uses the PlaybackManager as it loads.
import {
    onEnded,
    onMediaElementPause,
    onMediaFinished,
    seek,
    setAudioStreamIndex,
    setSubtitleStreamIndex
} from '../maincontroller';
import { CommandHandler } from '../commandHandler';
import { JellyfinApi } from '../jellyfinApi';
import { PlaybackManager } from '../playbackManager';
import { AppStatus } from '../../types/appStatus';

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
        get: (_target, key): unknown =>
            typeof key === 'symbol' || key === 'then' ? undefined : stub
    });

    /**
     * The stub, with some of its properties replaced.
     * @param values - the properties replaced
     * @returns the stub to use
     */
    const stubWith = (values: Record<string, unknown>): unknown =>
        new Proxy(
            {},
            {
                get: (_target, key): unknown => {
                    if (typeof key === 'symbol' || key === 'then') {
                        return undefined;
                    }

                    return key in values ? values[key] : stub;
                },
                set: (): boolean => true
            }
        );

    /**
     * A message of the framework: it keeps what the receiver sets on it.
     */
    class Message {
        [key: string]: unknown;
    }

    /**
     * A track, looked up by its id.
     */
    class Track {
        constructor(public trackId: number) {}
    }

    // Every listener the receiver adds to the player, by event.
    const listeners: Record<string, ((event: object) => void)[]> = {};

    // What the player holds, and what the receiver asked of it.
    const player = {
        activeTracks: [] as (number[] | null)[],
        // An event of the player, for all its listeners.
        emit: (type: string): void =>
            listeners[type]?.forEach((listener) => listener({ type })),
        media: undefined as
            | {
                  customData?: {
                      canClientSeek?: boolean;
                      startPositionTicks?: number;
                      subtitleStreamIndex?: number | null;
                  };
                  tracks?: Track[];
              }
            | undefined,
        onLoadComplete: (): void => {
            player.emit('PLAYER_LOAD_COMPLETE');
            player.settleLoad();
        },
        // A message on the media channel, as it arrives.
        onMediaMessage: undefined as
            ((event: { data: object }) => void) | undefined,
        seconds: 60,
        settleLoad: (): void => undefined
    };

    const playerManager = stubWith({
        addEventListener: (
            types: string | string[],
            listener: (event: object) => void
        ): void => {
            for (const type of [types].flat()) {
                // Not the category a debug build listens to.
                if (typeof type === 'string') {
                    (listeners[type] ??= []).push(listener);
                }
            }
        },
        getCurrentTimeSec: (): number => player.seconds,
        getMediaInformation: (): unknown => player.media,
        getTextTracksManager: (): object => ({
            getTrackById: (id: number): Track | undefined =>
                player.media?.tracks?.find((track) => track.trackId === id),
            setActiveByIds: (ids: number[] | null): void => {
                player.activeTracks.push(ids);
            }
        }),
        load: (request: { media: typeof player.media }): Promise<void> => {
            player.media = request.media;

            // Over once the media has loaded, see onLoadComplete.
            return new Promise((resolve) => {
                player.settleLoad = resolve;
            });
        },
        seek: (seconds: number): void => {
            player.seconds = seconds;
        }
    });

    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: stubWith({
            events: stubWith({
                // Each event goes by its name.
                EventType: new Proxy(
                    {},
                    { get: (_target, key): unknown => key }
                )
            }),
            messages: stubWith({
                LoadRequestData: Message,
                MediaInformation: Message,
                Track
            })
        })
    };

    const sendCustomMessage = vi.fn();

    global.window = stubWith({
        castReceiverContext: stubWith({
            addCustomMessageListener: (
                namespace: string,
                listener: typeof player.onMediaMessage
            ): void => {
                if (namespace === 'urn:x-cast:com.google.cast.media') {
                    player.onMediaMessage = listener;
                }
            },
            getPlayerManager: (): unknown => playerManager,
            sendCustomMessage
        }),
        MaxBitrate: 8000000,
        playerManager,
        repeatMode: 'RepeatNone',
        subtitleAppearance: undefined,
        volume: undefined
    }) as Window & typeof globalThis;

    return {
        getAppStatus: vi.fn(),
        getItem: vi.fn(),
        getPostedPlaybackInfo: vi.fn(),
        openLiveStream: vi.fn(),
        player,
        reportPlaybackProgress: vi.fn(() => Promise.resolve()),
        reportPlaybackStopped: vi.fn(() => Promise.resolve()),
        sendCustomMessage,
        setAppStatus: vi.fn(),
        stub,
        stubWith
    };
});

// Only the server and the player are replaced.
vi.mock('@jellyfin/sdk/lib/utils/api', () => ({
    getHlsSegmentApi: (): unknown => mocks.stub,
    getInstantMixApi: (): unknown => mocks.stub,
    getItemsApi: (): unknown => mocks.stub,
    getMediaInfoApi: (): unknown => ({
        getPostedPlaybackInfo: mocks.getPostedPlaybackInfo,
        openLiveStream: mocks.openLiveStream
    }),
    getPlaystateApi: (): unknown =>
        mocks.stubWith({
            reportPlaybackProgress: mocks.reportPlaybackProgress,
            reportPlaybackStopped: mocks.reportPlaybackStopped
        }),
    getSessionApi: (): unknown => mocks.stub,
    getTvShowsApi: (): unknown => mocks.stub,
    getUserApi: (): unknown => mocks.stub,
    getUserLibraryApi: (): unknown => ({ getItem: mocks.getItem })
}));
// It reads the page's document at import.
vi.mock('../documentManager', () => ({
    DocumentManager: mocks.stubWith({
        getAppStatus: mocks.getAppStatus,
        setAppStatus: mocks.setAppStatus
    })
}));
vi.mock('../deviceprofileBuilder', () => ({
    getDeviceProfile: (): object => ({})
}));
vi.mock('../codecSupportHelper', () => ({
    getMaxBitrateSupport: (): number => 8000000
}));

const TEXT = 0;
const OTHER_TEXT = 1;
const BURNT = 3;
const OTHER_BURNT = 4;
const OFF = -1;

// Each answer of the server opens a play session of its own.
let sessions = 0;

/**
 * The server's answer: the subtitle asked for is the one of the stream.
 * @param request - the request of the receiver
 * @param request.playbackInfoDto - its body
 * @returns the answer
 */
function playbackInfo(request: { playbackInfoDto?: PlaybackInfoDto }): unknown {
    const text = { DeliveryMethod: 'External', Type: 'Subtitle' };
    const burnt = { DeliveryMethod: 'Encode', Type: 'Subtitle' };

    return Promise.resolve({
        data: {
            MediaSources: [
                {
                    Container: 'mkv',
                    DefaultSubtitleStreamIndex:
                        request.playbackInfoDto?.SubtitleStreamIndex,
                    Id: 'mediaSourceId',
                    MediaStreams: [
                        { ...text, DeliveryUrl: '/0.vtt', Index: TEXT },
                        { ...text, DeliveryUrl: '/1.vtt', Index: OTHER_TEXT },
                        { ...burnt, Index: BURNT },
                        { ...burnt, Index: OTHER_BURNT }
                    ],
                    SupportsDirectStream: true
                }
            ],
            PlaySessionId: `session-${++sessions}`
        }
    });
}

/**
 * Load an item with a subtitle, and let the player finish the load.
 * @param subtitleStreamIndex - the subtitle
 * @param itemId - the item
 */
async function playWith(
    subtitleStreamIndex: number,
    itemId = 'itemId'
): Promise<void> {
    await PlaybackManager.playItemInternal(
        { Id: itemId, MediaType: 'Video' },
        { items: [], subtitleStreamIndex }
    );
    mocks.player.onLoadComplete();
    PlaybackManager.playbackState.hasPlayed = true;
    mocks.player.activeTracks = [];
    mocks.getPostedPlaybackInfo.mockClear();
}

/**
 * A request whose answer the test gives.
 * @returns the ways to answer it
 */
function holdRequest(): { answer: () => void; refuse: () => void } {
    const held = { answer: vi.fn(), refuse: vi.fn() };

    mocks.getPostedPlaybackInfo.mockImplementationOnce(
        (request) =>
            new Promise((resolve, reject) => {
                held.answer.mockImplementation(() =>
                    resolve(playbackInfo(request))
                );
                held.refuse.mockImplementation(() =>
                    reject(new Error('refused'))
                );
            })
    );

    return held;
}

/**
 * Let the receiver go through the answers it got.
 * @returns once it has
 */
function answersHandled(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve));
}

beforeEach(() => {
    mocks.getPostedPlaybackInfo.mockReset().mockImplementation(playbackInfo);
    mocks.player.seconds = 60;
    JellyfinApi.setServerInfo('accessToken', 'serverAddress');
});

describe('a subtitle picked while another plays', () => {
    // A burnt subtitle is part of the picture: only another stream removes it.
    test.each([
        ['a text one, over a burnt one', BURNT, TEXT, [[TEXT]]],
        // The framework turns on again the text track that was: off with it.
        ['a burnt one, over another burnt one', BURNT, OTHER_BURNT, [null]],
        ['a burnt one, over a text one', TEXT, BURNT, [null]],
        ['none, over a burnt one', BURNT, OFF, [null]]
    ])(
        'reloads the stream for %s',
        async (_case, playing, picked, activeTracks) => {
            await playWith(playing);

            setSubtitleStreamIndex(PlaybackManager.playbackState, picked);
            await vi.waitFor(() =>
                expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(1)
            );

            expect(
                mocks.getPostedPlaybackInfo.mock.lastCall?.[0].playbackInfoDto
            ).toMatchObject({
                StartTimeTicks: 600000000,
                SubtitleStreamIndex: picked
            });
            // Not on the stream being replaced.
            expect(mocks.player.activeTracks).toStrictEqual([]);

            await vi.waitFor(() =>
                expect(PlaybackManager.playbackState.subtitleStreamIndex).toBe(
                    picked
                )
            );
            mocks.player.onLoadComplete();

            // The new stream comes with the track of a text subtitle turned on.
            expect(mocks.player.activeTracks).toStrictEqual(activeTracks);
        }
    );

    test.each([
        ['another text one', OTHER_TEXT, [OTHER_TEXT]],
        ['none', OFF, null]
    ])(
        'keeps the stream for %s, over a text one',
        async (_case, picked, activeTracks) => {
            await playWith(TEXT);

            setSubtitleStreamIndex(PlaybackManager.playbackState, picked);

            expect(mocks.player.activeTracks).toStrictEqual([activeTracks]);
            expect(PlaybackManager.playbackState.subtitleStreamIndex).toBe(
                picked
            );
            expect(mocks.getPostedPlaybackInfo).not.toHaveBeenCalled();
        }
    );
});

describe('a change of stream the server refuses', () => {
    beforeEach(async () => {
        mocks.getItem.mockImplementation(({ itemId }: { itemId: string }) =>
            Promise.resolve({ data: { Id: itemId, MediaType: 'Video' } })
        );
        await PlaybackManager.playFromOptions({
            items: [{ Id: 'itemId' }, { Id: 'next' }]
        });
        await playWith(BURNT);
        mocks.getItem.mockClear();
        mocks.reportPlaybackProgress.mockClear();
        mocks.sendCustomMessage.mockClear();
        mocks.openLiveStream.mockReset();
    });

    /**
     * The media still plays: its reports go on, and the queue moves on at its
     * end.
     */
    function expectPlaybackGoesOn(): void {
        onMediaElementPause();
        expect(mocks.reportPlaybackProgress).toHaveBeenCalledTimes(1);

        onEnded();
        expect(mocks.getItem).toHaveBeenCalledWith({ itemId: 'next' });
    }

    /**
     * The failures the sender was told of.
     * @returns their number
     */
    function failuresTold(): number {
        return mocks.sendCustomMessage.mock.calls.filter(([, , message]) =>
            ['connectionerror', 'playbackerror'].includes(message.type)
        ).length;
    }

    const refusals: [string, () => unknown][] = [
        [
            'the request fails',
            (): unknown => Promise.reject(new Error('refused'))
        ],
        [
            'no stream suits the TV',
            (): unknown =>
                Promise.resolve({ data: { ErrorCode: 'NoCompatibleStream' } })
        ],
        [
            'the live stream does not open',
            (): unknown => {
                mocks.openLiveStream.mockRejectedValueOnce(
                    new Error('refused')
                );

                return Promise.resolve({
                    data: {
                        MediaSources: [
                            {
                                RequiresOpening: true,
                                SupportsDirectStream: true
                            }
                        ],
                        PlaySessionId: `session-${++sessions}`
                    }
                });
            }
        ]
    ];

    test.each(refusals)(
        'leaves the media playing as it was when %s',
        async (_case, answer) => {
            const state = PlaybackManager.playbackState;

            mocks.getPostedPlaybackInfo.mockImplementationOnce(answer);
            setSubtitleStreamIndex(state, TEXT);
            await answersHandled();

            // The subtitle still in the picture.
            expect(state.subtitleStreamIndex).toBe(BURNT);
            expect(failuresTold()).toBe(1);
            expectPlaybackGoesOn();
        }
    );

    test.each(refusals)(
        'tells the sender nothing when another change took its place and %s',
        async (_case, answer) => {
            const state = PlaybackManager.playbackState;

            mocks.getPostedPlaybackInfo.mockImplementationOnce(answer);
            setSubtitleStreamIndex(state, TEXT);
            setSubtitleStreamIndex(state, OTHER_TEXT);
            await answersHandled();

            expect(state.subtitleStreamIndex).toBe(OTHER_TEXT);
            expect(failuresTold()).toBe(0);
        }
    );

    test('is forgotten: a text subtitle changes without a stream again', async () => {
        await playWith(TEXT);

        const state = PlaybackManager.playbackState;

        mocks.getPostedPlaybackInfo.mockRejectedValueOnce(new Error('refused'));
        setSubtitleStreamIndex(state, BURNT);
        await answersHandled();
        setSubtitleStreamIndex(state, OTHER_TEXT);

        expect(state.subtitleStreamIndex).toBe(OTHER_TEXT);
        expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(1);
    });

    test('does the same for an audio track', async () => {
        mocks.getPostedPlaybackInfo.mockRejectedValueOnce(new Error('refused'));
        await setAudioStreamIndex(PlaybackManager.playbackState, 2);

        expectPlaybackGoesOn();
    });

    test('still waits for the last of two changes when the first is refused', async () => {
        const state = PlaybackManager.playbackState;
        const [first, last] = [holdRequest(), holdRequest()];

        setSubtitleStreamIndex(state, TEXT);
        setSubtitleStreamIndex(state, OTHER_TEXT);
        await answersHandled();
        first.refuse();
        await answersHandled();
        expect(state.subtitleStreamIndex).toBe(BURNT);

        last.answer();
        await answersHandled();
        expect(state.subtitleStreamIndex).toBe(OTHER_TEXT);
    });

    test.each([
        ['answered before it', true],
        ['answered after it', false]
    ])(
        'leaves the media playing as it was when the last of two is refused, the first %s',
        async (_case, answeredBefore) => {
            const state = PlaybackManager.playbackState;
            const [first, last] = [holdRequest(), holdRequest()];
            const answers = [first.answer, last.refuse];

            setSubtitleStreamIndex(state, TEXT);
            setSubtitleStreamIndex(state, OTHER_TEXT);
            await answersHandled();

            for (const answer of answeredBefore ? answers : answers.reverse()) {
                answer();
                await answersHandled();
            }

            expect(state.subtitleStreamIndex).toBe(BURNT);
            expectPlaybackGoesOn();
        }
    );

    // The item before asked for a stream too, and its answer has not come.
    test.each([
        ['refused', 'refuse' as const],
        ['answered', 'answer' as const]
    ])(
        'leaves the next item playing, the request of the item before %s later',
        async (_case, outcome) => {
            const state = PlaybackManager.playbackState;
            const before = holdRequest();

            setSubtitleStreamIndex(state, TEXT);
            await answersHandled();
            await playWith(OTHER_BURNT, 'next');

            const refused = holdRequest();

            setSubtitleStreamIndex(state, OTHER_TEXT);
            await answersHandled();
            refused.refuse();
            await answersHandled();
            expect(state.isChangingStream).toBe(false);

            before[outcome]();
            await answersHandled();
            expect(state.itemId).toBe('next');
            expect(state.subtitleStreamIndex).toBe(OTHER_BURNT);
            expectPlaybackGoesOn();
        }
    );
});

describe('a track picked while the stream of another is on its way', () => {
    test.each([
        ['a text one, over a burnt one', BURNT, TEXT, OTHER_TEXT],
        ['a burnt one, over a text one', TEXT, BURNT, OTHER_BURNT],
        ['a text one, over a burnt one on its way', TEXT, BURNT, OTHER_TEXT],
        ['none, over a burnt one on its way', TEXT, BURNT, OFF]
    ])(
        'is the subtitle that plays in the end, in either order of the answers: %s',
        async (_case, playing, first, last) => {
            for (const inOrder of [true, false]) {
                await playWith(playing);

                const state = PlaybackManager.playbackState;
                const requests = [holdRequest(), holdRequest()];

                setSubtitleStreamIndex(state, first);
                setSubtitleStreamIndex(state, last);
                await answersHandled();
                expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(2);

                for (const request of inOrder ? requests : requests.reverse()) {
                    request.answer();
                    await answersHandled();
                }

                expect(state.subtitleStreamIndex).toBe(last);
                expect(
                    mocks.player.media?.customData?.subtitleStreamIndex
                ).toBe(last);
            }
        }
    );

    test('is not replaced by a live stream that opens after it', async () => {
        await playWith(BURNT);

        const state = PlaybackManager.playbackState;
        let open = (): void => undefined;

        mocks.openLiveStream.mockReturnValueOnce(
            new Promise((resolve) => {
                open = (): void => resolve({ data: {} });
            })
        );
        mocks.getPostedPlaybackInfo.mockResolvedValueOnce({
            data: {
                MediaSources: [
                    {
                        DefaultSubtitleStreamIndex: TEXT,
                        RequiresOpening: true,
                        SupportsDirectStream: true
                    }
                ],
                PlaySessionId: `session-${++sessions}`
            }
        });
        setSubtitleStreamIndex(state, TEXT);
        await answersHandled();
        expect(mocks.openLiveStream).toHaveBeenCalledTimes(1);

        const last = holdRequest();

        setSubtitleStreamIndex(state, OTHER_TEXT);
        await answersHandled();
        last.answer();
        open();
        await answersHandled();

        expect(state.subtitleStreamIndex).toBe(OTHER_TEXT);
    });

    test('keeps the audio track picked just before a subtitle', async () => {
        await playWith(TEXT);

        const state = PlaybackManager.playbackState;

        void setAudioStreamIndex(state, 2);
        setSubtitleStreamIndex(state, OTHER_TEXT);
        await answersHandled();

        expect(
            mocks.getPostedPlaybackInfo.mock.lastCall?.[0].playbackInfoDto
        ).toMatchObject({
            AudioStreamIndex: 2,
            SubtitleStreamIndex: OTHER_TEXT
        });
        expect(state.subtitleStreamIndex).toBe(OTHER_TEXT);
    });
});

describe('what happens while the server is asked for a stream', () => {
    beforeEach(async () => {
        mocks.getItem.mockImplementation(({ itemId }: { itemId: string }) =>
            Promise.resolve({ data: { Id: itemId, MediaType: 'Video' } })
        );
        await PlaybackManager.playFromOptions({
            items: [{ Id: 'itemId' }, { Id: 'next' }]
        });
        await playWith(BURNT);
        mocks.getItem.mockClear();
        mocks.reportPlaybackProgress.mockClear();
        mocks.reportPlaybackStopped.mockClear();
    });

    test('is reported: the media still plays', async () => {
        holdRequest();
        setSubtitleStreamIndex(PlaybackManager.playbackState, TEXT);
        await answersHandled();
        onMediaElementPause();

        expect(mocks.reportPlaybackProgress).toHaveBeenCalledTimes(1);
    });

    // MEDIA_FINISHED may come once the next item has loaded.
    test('goes on when the item before finishes late', async () => {
        onEnded();
        await answersHandled();
        await playWith(BURNT, 'next');

        const request = holdRequest();

        setSubtitleStreamIndex(PlaybackManager.playbackState, TEXT);
        await answersHandled();
        await onMediaFinished({
            currentMediaTime: 60,
            endedReason: 'END_OF_STREAM'
        });
        request.answer();
        await answersHandled();

        expect(PlaybackManager.playbackState).toMatchObject({
            itemId: 'next',
            subtitleStreamIndex: TEXT
        });
    });

    // The player finishes the media on its own time, after the command.
    test.each([
        ['the command', (): void => CommandHandler.StopHandler()],
        [
            'the media channel',
            (): void =>
                mocks.player.onMediaMessage?.({ data: { type: 'STOP' } })
        ]
    ])('a stop by %s is a stop, reported', async (_case, stop) => {
        const state = PlaybackManager.playbackState;
        const { playSessionId } = state;
        const { media } = mocks.player;
        const request = holdRequest();

        setSubtitleStreamIndex(state, TEXT);
        await answersHandled();
        stop();
        request.answer();
        await answersHandled();
        expect(mocks.player.media).toBe(media);

        await onMediaFinished({
            currentMediaTime: 60,
            endedReason: 'STOPPED'
        });
        expect(mocks.reportPlaybackStopped).toHaveBeenCalledWith({
            playbackStopInfo: expect.objectContaining({
                ItemId: 'itemId',
                PlaySessionId: playSessionId
            })
        });
    });

    test.each([
        ['refused', 'refuse' as const],
        ['answered', 'answer' as const]
    ])(
        'the end of the media moves the queue on, the request %s later',
        async (_case, outcome) => {
            const state = PlaybackManager.playbackState;
            const request = holdRequest();

            setSubtitleStreamIndex(state, TEXT);
            await answersHandled();
            onEnded();
            expect(mocks.getItem).toHaveBeenCalledWith({ itemId: 'next' });

            await answersHandled();

            const { media } = mocks.player;

            request[outcome]();
            await answersHandled();
            expect(state.itemId).toBe('next');
            expect(mocks.player.media).toBe(media);
        }
    );

    test('an error of the media leaves it stopped', async () => {
        const { media } = mocks.player;
        const request = holdRequest();

        setSubtitleStreamIndex(PlaybackManager.playbackState, TEXT);
        await answersHandled();
        await onMediaFinished({ currentMediaTime: 60, endedReason: 'ERROR' });
        request.answer();
        await answersHandled();

        expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(1);
        expect(mocks.player.media).toBe(media);
    });

    test('the next item changes its text subtitle without a stream', async () => {
        holdRequest();
        setSubtitleStreamIndex(PlaybackManager.playbackState, TEXT);
        await answersHandled();
        await playWith(TEXT, 'next');
        setSubtitleStreamIndex(PlaybackManager.playbackState, OTHER_TEXT);

        expect(mocks.player.activeTracks).toStrictEqual([[OTHER_TEXT]]);
        expect(mocks.getPostedPlaybackInfo).not.toHaveBeenCalled();
    });

    test('a live stream that fails to open after a stop is not told', async () => {
        let fail = (): void => undefined;

        mocks.openLiveStream.mockReturnValueOnce(
            new Promise((_resolve, reject) => {
                fail = (): void => reject(new Error('refused'));
            })
        );
        mocks.getPostedPlaybackInfo.mockResolvedValueOnce({
            data: {
                MediaSources: [
                    { RequiresOpening: true, SupportsDirectStream: true }
                ],
                PlaySessionId: `session-${++sessions}`
            }
        });
        setSubtitleStreamIndex(PlaybackManager.playbackState, TEXT);
        await answersHandled();
        CommandHandler.StopHandler();
        mocks.sendCustomMessage.mockClear();
        fail();
        await answersHandled();

        expect(mocks.sendCustomMessage).not.toHaveBeenCalled();
    });

    test('another item asked for is the only one to load', async () => {
        const { media } = mocks.player;
        const request = holdRequest();

        setSubtitleStreamIndex(PlaybackManager.playbackState, TEXT);
        await answersHandled();
        // Its details have not come when the late answer does.
        mocks.getItem.mockReturnValueOnce(new Promise(() => undefined));
        CommandHandler.nextTrackHandler();
        request.answer();
        await answersHandled();

        expect(mocks.player.media).toBe(media);
    });

    test('the new stream starts where the media is by then', async () => {
        const state = PlaybackManager.playbackState;
        const request = holdRequest();

        setSubtitleStreamIndex(state, TEXT);
        await answersHandled();
        void seek(state, 9000000000);
        request.answer();
        await answersHandled();

        expect(mocks.player.media?.customData).toMatchObject({
            startPositionTicks: 9000000000,
            subtitleStreamIndex: TEXT
        });
        expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(1);
    });

    // A progressive transcode: the server starts it at the position asked for.
    test('a stream the server starts keeps the position it was asked for', async () => {
        const state = PlaybackManager.playbackState;

        mocks.getPostedPlaybackInfo.mockResolvedValueOnce({
            data: {
                MediaSources: [
                    {
                        SupportsTranscoding: true,
                        TranscodingContainer: 'webm',
                        TranscodingUrl: '/stream.webm'
                    }
                ],
                PlaySessionId: `session-${++sessions}`
            }
        });
        setSubtitleStreamIndex(state, TEXT);
        mocks.player.seconds = 63;
        await answersHandled();

        expect(mocks.player.media?.customData).toMatchObject({
            canClientSeek: false,
            startPositionTicks: 600000000
        });
    });

    test('a seek only the server can do keeps its position when a track follows', async () => {
        const state = PlaybackManager.playbackState;

        if (mocks.player.media?.customData) {
            mocks.player.media.customData.canClientSeek = false;
        }

        void seek(state, 9000000000);
        setSubtitleStreamIndex(state, TEXT);
        await answersHandled();

        expect(
            mocks.getPostedPlaybackInfo.mock.lastCall?.[0].playbackInfoDto
        ).toMatchObject({
            StartTimeTicks: 9000000000,
            SubtitleStreamIndex: TEXT
        });
        expect(mocks.player.media?.customData?.startPositionTicks).toBe(
            9000000000
        );
    });
});

describe('what happens while the new stream loads', () => {
    beforeEach(async () => {
        await playWith(BURNT);
        setSubtitleStreamIndex(PlaybackManager.playbackState, TEXT);
        await answersHandled();
        mocks.reportPlaybackProgress.mockClear();
    });

    test.each([
        ['a text subtitle', OTHER_TEXT, [OTHER_TEXT]],
        ['no subtitle', OFF, null]
    ])(
        '%s picked then is the one that shows',
        async (_case, picked, activeTracks) => {
            setSubtitleStreamIndex(PlaybackManager.playbackState, picked);
            mocks.player.onLoadComplete();

            expect(mocks.player.activeTracks.slice(-1)).toStrictEqual([
                activeTracks
            ]);
            expect(PlaybackManager.playbackState.subtitleStreamIndex).toBe(
                picked
            );
        }
    );

    test.each(['PAUSE', 'PLAY'])(
        'a %s of the media replaced is not reported for the new one',
        (type) => {
            mocks.player.emit(type);

            expect(mocks.reportPlaybackProgress).not.toHaveBeenCalled();
        }
    );

    // Only its report is held back.
    test('a PLAY still shows the player', async () => {
        mocks.getAppStatus.mockReturnValueOnce(AppStatus.Backdrop);
        mocks.player.emit('PLAY');

        await vi.waitFor(() =>
            expect(mocks.setAppStatus).toHaveBeenLastCalledWith(
                AppStatus.PlayingWithControls
            )
        );
    });

    // The framework finishes the media replaced, then its element aborts.
    test('the media replaced does not bring the idle screen back', async () => {
        // With nothing after it: an item to come keeps that screen away.
        PlaybackManager.resetPlaylist();
        await onMediaFinished({
            currentMediaTime: 60,
            endedReason: 'INTERRUPTED'
        });
        mocks.setAppStatus.mockClear();
        mocks.player.emit('ABORT');

        expect(mocks.setAppStatus).not.toHaveBeenCalled();
    });

    // The player finishes no media for a load it had barely begun.
    test.each(['PAUSE', 'PLAY'])(
        'a %s is reported once it has loaded, with no media finished',
        (type) => {
            mocks.player.onLoadComplete();
            mocks.player.emit(type);

            expect(mocks.reportPlaybackProgress).toHaveBeenLastCalledWith({
                playbackProgressInfo: expect.objectContaining({
                    ItemId: 'itemId',
                    PlaySessionId: `session-${sessions}`
                })
            });
        }
    );
});

describe('a media whose stream does not change', () => {
    test('leaves the idle screen when it aborts', async () => {
        PlaybackManager.resetPlaylist();
        await playWith(TEXT);
        await answersHandled();
        mocks.player.emit('ABORT');

        expect(mocks.setAppStatus).toHaveBeenLastCalledWith(AppStatus.Waiting);
    });

    test.each(['PAUSE', 'PLAY'])('has its %s reported', async (type) => {
        await playWith(TEXT);
        mocks.reportPlaybackProgress.mockClear();
        mocks.player.emit(type);

        expect(mocks.reportPlaybackProgress).toHaveBeenLastCalledWith({
            playbackProgressInfo: expect.objectContaining({
                ItemId: 'itemId',
                PlaySessionId: `session-${sessions}`
            })
        });
    });
});
