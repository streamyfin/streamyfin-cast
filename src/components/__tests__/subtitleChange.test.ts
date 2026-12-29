import type { PlaybackInfoDto } from '@jellyfin/sdk/lib/generated-client';
import { beforeEach, describe, expect, test, vi } from 'vitest';
// First, as app.ts loads it: the modules import each other, and maincontroller
// uses the PlaybackManager as it loads.
import {
    onEnded,
    onMediaElementPause,
    setAudioStreamIndex,
    setSubtitleStreamIndex
} from '../maincontroller';
import { JellyfinApi } from '../jellyfinApi';
import { PlaybackManager } from '../playbackManager';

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

    // What the player holds, and what the receiver asked of it.
    const player = {
        activeTracks: [] as (number[] | null)[],
        media: undefined as { tracks?: Track[] } | undefined,
        onLoadComplete: (): void => undefined
    };

    const playerManager = stubWith({
        addEventListener: (type: unknown, listener: () => void): void => {
            if (type === 'PLAYER_LOAD_COMPLETE') {
                player.onLoadComplete = listener;
            }
        },
        getCurrentTimeSec: (): number => 60,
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

            return Promise.resolve();
        }
    });

    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: stubWith({
            events: stubWith({
                EventType: { PLAYER_LOAD_COMPLETE: 'PLAYER_LOAD_COMPLETE' }
            }),
            messages: stubWith({
                LoadRequestData: Message,
                MediaInformation: Message,
                Track
            })
        })
    };
    global.window = stubWith({
        MaxBitrate: 8000000,
        playerManager,
        subtitleAppearance: undefined,
        volume: undefined
    }) as Window & typeof globalThis;

    return {
        getItem: vi.fn(),
        getPostedPlaybackInfo: vi.fn(),
        openLiveStream: vi.fn(),
        player,
        reportPlaybackProgress: vi.fn(() => Promise.resolve()),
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
            reportPlaybackProgress: mocks.reportPlaybackProgress
        }),
    getSessionApi: (): unknown => mocks.stub,
    getTvShowsApi: (): unknown => mocks.stub,
    getUserApi: (): unknown => mocks.stub,
    getUserLibraryApi: (): unknown => ({ getItem: mocks.getItem })
}));
// It reads the page's document at import.
vi.mock('../documentManager', () => ({ DocumentManager: mocks.stub }));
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
 * Load the item with a subtitle, and let the player finish the load.
 * @param subtitleStreamIndex - the subtitle
 */
async function playWith(subtitleStreamIndex: number): Promise<void> {
    await PlaybackManager.playItemInternal(
        { Id: 'itemId', MediaType: 'Video' },
        { items: [], subtitleStreamIndex }
    );
    mocks.player.onLoadComplete();
    PlaybackManager.playbackState.hasPlayed = true;
    PlaybackManager.playbackState.isChangingStream = false;
    mocks.player.activeTracks = [];
    mocks.getPostedPlaybackInfo.mockClear();
}

beforeEach(() => {
    mocks.getPostedPlaybackInfo.mockImplementation(playbackInfo);
    JellyfinApi.setServerInfo('accessToken', 'serverAddress');
});

describe('a subtitle picked while another plays', () => {
    // A burnt subtitle is part of the picture: only another stream removes it.
    test.each([
        ['a text one, over a burnt one', BURNT, TEXT, [[TEXT]]],
        ['a burnt one, over another burnt one', BURNT, OTHER_BURNT, []],
        ['a burnt one, over a text one', TEXT, BURNT, []],
        ['none, over a burnt one', BURNT, OFF, []]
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

    test.each([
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
    ])('leaves the media playing as it was when %s', async (_case, answer) => {
        const state = PlaybackManager.playbackState;

        mocks.getPostedPlaybackInfo.mockImplementationOnce(answer);
        setSubtitleStreamIndex(state, TEXT);
        await vi.waitFor(() => expect(state.isChangingStream).toBe(false));

        // The subtitle still in the picture.
        expect(state.subtitleStreamIndex).toBe(BURNT);
        expectPlaybackGoesOn();
    });

    test('does the same for an audio track', async () => {
        mocks.getPostedPlaybackInfo.mockRejectedValueOnce(new Error('refused'));
        await setAudioStreamIndex(PlaybackManager.playbackState, 2);

        expectPlaybackGoesOn();
    });

    test.each([
        ['the first', 0],
        ['the second', 1]
    ])(
        'still waits for the other of two changes when %s is refused',
        async (_case, refused) => {
            const state = PlaybackManager.playbackState;
            const requests = [holdRequest(), holdRequest()];
            const changes = [
                setAudioStreamIndex(state, 1),
                setAudioStreamIndex(state, 2)
            ];

            await vi.waitFor(() =>
                expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(2)
            );
            requests[refused].refuse();
            await changes[refused];
            expect(state.isChangingStream).toBe(true);

            // Until the player finishes the media the new stream replaces.
            requests[1 - refused].answer();
            await changes[1 - refused];
            expect(state.isChangingStream).toBe(true);
        }
    );

    test('keeps waiting for a stream loaded while a second change was refused', async () => {
        const state = PlaybackManager.playbackState;
        const first = holdRequest();
        const second = holdRequest();
        const changes = [
            setAudioStreamIndex(state, 1),
            setAudioStreamIndex(state, 2)
        ];

        await vi.waitFor(() =>
            expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(2)
        );
        first.answer();
        await changes[0];
        second.refuse();
        await changes[1];

        expect(state.isChangingStream).toBe(true);
    });

    test('leaves the media playing as it was when two changes are refused', async () => {
        const requests = [holdRequest(), holdRequest()];
        const changes = [1, 2].map((index) =>
            setAudioStreamIndex(PlaybackManager.playbackState, index)
        );

        await vi.waitFor(() =>
            expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(2)
        );
        requests.forEach((request) => request.refuse());
        await Promise.all(changes);

        expectPlaybackGoesOn();
    });
});
