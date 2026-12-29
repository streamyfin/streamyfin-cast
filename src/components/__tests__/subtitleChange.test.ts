import type { PlaybackInfoDto } from '@jellyfin/sdk/lib/generated-client';
import { beforeEach, describe, expect, test, vi } from 'vitest';
// First, as app.ts loads it: the modules import each other, and maincontroller
// uses the PlaybackManager as it loads.
import { setSubtitleStreamIndex } from '../maincontroller';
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
        subtitleAppearance: undefined
    }) as Window & typeof globalThis;

    return { getPostedPlaybackInfo: vi.fn(), player, stub };
});

// Only the server and the player are replaced.
vi.mock('@jellyfin/sdk/lib/utils/api', () => ({
    getHlsSegmentApi: (): unknown => mocks.stub,
    getInstantMixApi: (): unknown => mocks.stub,
    getItemsApi: (): unknown => mocks.stub,
    getMediaInfoApi: (): unknown => ({
        getPostedPlaybackInfo: mocks.getPostedPlaybackInfo
    }),
    getPlaystateApi: (): unknown => mocks.stub,
    getSessionApi: (): unknown => mocks.stub,
    getTvShowsApi: (): unknown => mocks.stub,
    getUserApi: (): unknown => mocks.stub,
    getUserLibraryApi: (): unknown => mocks.stub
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
            PlaySessionId: 'session'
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
