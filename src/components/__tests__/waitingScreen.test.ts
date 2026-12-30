import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
// First, as app.ts loads it: the modules import each other, and maincontroller
// uses the PlaybackManager as it loads.
import { processMessage } from '../maincontroller';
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
        new Proxy(values, {
            get: (_target, key): unknown => {
                if (typeof key === 'symbol' || key === 'then') {
                    return undefined;
                }

                return key in values ? values[key] : stub;
            },
            // The receiver sets its player on the window: this one stays.
            set: (): boolean => true
        });

    /**
     * A message of the framework: it keeps what the receiver sets on it.
     */
    class Message {
        [key: string]: unknown;
    }

    // Every listener the receiver adds to the player, by event.
    const listeners: Record<string, ((event: object) => void)[]> = {};

    const player = {
        emit: (type: string, event: object = {}): void =>
            listeners[type]?.forEach((listener) =>
                listener({ type, ...event })
            ),
        media: undefined as object | undefined,
        // A message on the media channel, as it arrives.
        onMediaMessage: undefined as
            ((event: { data: object }) => void) | undefined,
        settleLoad: (): void => undefined,
        state: 'IDLE',
        // Its state once asked to load.
        stateOnLoad: 'BUFFERING'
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
        getCurrentTimeSec: (): number => 60,
        getMediaInformation: (): unknown => player.media,
        getPlaybackRate: (): number => 1,
        getPlayerState: (): string => player.state,
        load: (request: { media: object }): Promise<void> => {
            player.media = request.media;
            player.state = player.stateOnLoad;

            return new Promise((resolve) => {
                player.settleLoad = resolve;
            });
        },
        // As the framework does: nothing to stop, no event.
        stop: (): void => {
            if (player.state === 'IDLE') {
                return;
            }

            player.state = 'IDLE';
            player.media = undefined;
            player.emit('ABORT');
            player.emit('MEDIA_FINISHED', {
                currentMediaTime: 60,
                endedReason: 'STOPPED'
            });
        }
    });

    const named = new Proxy({}, { get: (_target, key): unknown => key });

    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: stubWith({
            events: stubWith({ EventType: named }),
            messages: stubWith({
                LoadRequestData: Message,
                MediaInformation: Message,
                PlayerState: named
            })
        })
    };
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
            getPlayerManager: (): unknown => playerManager
        }),
        MaxBitrate: 8000000,
        playerManager,
        repeatMode: 'RepeatNone',
        reportEventType: undefined,
        subtitleAppearance: undefined,
        volume: undefined
    }) as Window & typeof globalThis;

    return {
        getItem: vi.fn(),
        getPostedPlaybackInfo: vi.fn(),
        player,
        reportPlaybackStopped: vi.fn(),
        // What the TV shows.
        screen: '',
        sessions: 0,
        startBackdropInterval: vi.fn(),
        stub,
        stubWith
    };
});

// Only the server, the player and the page are replaced.
vi.mock('@jellyfin/sdk/lib/utils/api', () => ({
    getHlsSegmentApi: (): unknown => mocks.stub,
    getInstantMixApi: (): unknown => mocks.stub,
    getItemsApi: (): unknown => mocks.stub,
    getMediaInfoApi: (): unknown => ({
        getPostedPlaybackInfo: mocks.getPostedPlaybackInfo
    }),
    getPlaystateApi: (): unknown =>
        mocks.stubWith({ reportPlaybackStopped: mocks.reportPlaybackStopped }),
    getSessionApi: (): unknown => mocks.stub,
    getTvShowsApi: (): unknown => mocks.stub,
    getUserApi: (): unknown => mocks.stub,
    getUserLibraryApi: (): unknown => ({ getItem: mocks.getItem })
}));
vi.mock('../documentManager', () => ({
    DocumentManager: mocks.stubWith({
        getAppStatus: (): string => mocks.screen,
        setAppStatus: (status: string): void => {
            mocks.screen = status;
        },
        startBackdropInterval: mocks.startBackdropInterval
    })
}));
vi.mock('../deviceprofileBuilder', () => ({
    getDeviceProfile: (): object => ({})
}));
vi.mock('../codecSupportHelper', () => ({
    getMaxBitrateSupport: (): number => 8000000
}));

const { player } = mocks;

/**
 * Let the receiver go through the answers it got.
 */
async function answersHandled(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
}

/**
 * A command, as a sender sends it.
 * @param command - its name
 * @param options - its options
 */
function send(command: string, options: object = {}): void {
    processMessage({
        accessToken: 'accessToken',
        command,
        options,
        serverAddress: 'https://server.example',
        userId: 'userId'
    });
}

/**
 * The media the player loads starts to play.
 */
async function loadCompletes(): Promise<void> {
    player.state = 'PLAYING';
    player.emit('PLAYER_LOAD_COMPLETE');
    player.settleLoad();
    player.emit('PLAY');
    player.emit('PLAYING');
    // The receiver puts the player on the screen a little later.
    await vi.advanceTimersByTimeAsync(20);
}

/**
 * Play a queue of songs from one of them.
 * @param startIndex - its place among the three
 */
async function playQueue(startIndex = 0): Promise<void> {
    void PlaybackManager.playFromOptions({
        items: [{ Id: 'one' }, { Id: 'two' }, { Id: 'three' }],
        startIndex
    });
    await answersHandled();
    await loadCompletes();
    expect(mocks.screen).toBe(AppStatus.Audio);
    mocks.startBackdropInterval.mockClear();
}

/**
 * Hold the next answer of the server to a request.
 * @param request - the request
 * @param refusal - the error it answers with, if any
 * @returns a function that lets the answer go
 */
function hold(request: typeof mocks.getItem, refusal?: Error): () => void {
    const answer = request.getMockImplementation();
    let release = (): void => undefined;

    request.mockImplementationOnce(async (...args: unknown[]) => {
        await new Promise<void>((resolve) => {
            release = resolve;
        });

        if (refusal) {
            throw refusal;
        }

        return answer?.(...args);
    });

    return () => release();
}

/**
 * The media plays to its end, as the framework tells it.
 */
function mediaEnds(): void {
    player.state = 'IDLE';
    player.emit('ENDED');
    player.emit('MEDIA_FINISHED', {
        currentMediaTime: 150,
        endedReason: 'END_OF_STREAM'
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    player.state = 'IDLE';
    player.stateOnLoad = 'BUFFERING';
    player.media = undefined;
    PlaybackManager.resetPlaylist();
    mocks.getItem.mockReset().mockImplementation(({ itemId }) =>
        Promise.resolve({
            data: { Id: itemId, MediaType: 'Audio', Type: 'Audio' }
        })
    );
    // Each answer opens a play session of its own.
    mocks.getPostedPlaybackInfo.mockReset().mockImplementation(() =>
        Promise.resolve({
            data: {
                MediaSources: [
                    {
                        Container: 'flac',
                        Id: 'mediaSourceId',
                        MediaStreams: [],
                        SupportsDirectStream: true
                    }
                ],
                PlaySessionId: `session-${++mocks.sessions}`
            }
        })
    );
    mocks.reportPlaybackStopped
        .mockReset()
        .mockImplementation(() => Promise.resolve());
});

afterEach(() => {
    vi.useRealTimers();
});

/**
 * The receiver rests: its waiting screen shows, with its backdrops.
 */
function expectWaitingScreen(): void {
    expect(mocks.screen).toBe(AppStatus.Waiting);
    expect(mocks.startBackdropInterval).toHaveBeenCalled();
}

describe('the waiting screen shows after', () => {
    test('a sleep timer that ends in the middle of a song, the queue kept', async () => {
        await playQueue();
        send('SetSleepTimer', { mode: 'duration', seconds: 300 });
        await vi.advanceTimersByTimeAsync(299000);
        expect(mocks.screen).toBe(AppStatus.Audio);

        await vi.advanceTimersByTimeAsync(1000);

        expect(player.state).toBe('IDLE');
        expectWaitingScreen();
        expect(PlaybackManager.getNextPlaybackItemInfo()?.item.Id).toBe('two');
    });

    test('a Stop with songs left, the queue kept', async () => {
        await playQueue();
        send('Stop');
        await answersHandled();

        expectWaitingScreen();
        expect(PlaybackManager.getNextPlaybackItemInfo()?.item.Id).toBe('two');
    });

    test('a Stop on the last song', async () => {
        await playQueue(2);
        send('Stop');
        await answersHandled();

        expectWaitingScreen();
    });

    test('a Stop sent while a song loads', async () => {
        void PlaybackManager.playFromOptions({
            items: [{ Id: 'one' }, { Id: 'two' }]
        });
        await answersHandled();
        // It waits in the framework until the load is over.
        player.onMediaMessage?.({ data: { type: 'STOP' } });
        await answersHandled();
        player.settleLoad();
        PlaybackManager.stop();
        await answersHandled();

        expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(1);
        expectWaitingScreen();
    });

    test('a sleep timer set to the end of the song', async () => {
        await playQueue();
        send('SetSleepTimer', { mode: 'endOfItem' });
        mediaEnds();
        await answersHandled();

        expectWaitingScreen();
        expect(player.media).toMatchObject({ customData: { itemId: 'one' } });
    });

    test('the end of the last song', async () => {
        await playQueue(2);
        mediaEnds();
        await answersHandled();

        expectWaitingScreen();
    });

    test('a Stop on the song the queue moved to', async () => {
        await playQueue();
        send('NextTrack');
        await answersHandled();
        await loadCompletes();
        expect(mocks.screen).toBe(AppStatus.Audio);
        mocks.startBackdropInterval.mockClear();

        send('Stop');
        await answersHandled();

        expectWaitingScreen();
    });

    test('a Stop once the server could not give the next song', async () => {
        await playQueue();
        mocks.getItem.mockRejectedValueOnce(new Error('Network Error'));
        send('NextTrack');
        await answersHandled();
        // Another song is asked for, and plays.
        await playQueue();

        send('Stop');
        await answersHandled();

        expectWaitingScreen();
    });

    test('a next song the server cannot give, once the stop is answered', async () => {
        await playQueue();

        const refuseItem = hold(mocks.getItem, new Error('Network Error'));

        send('NextTrack');
        await answersHandled();
        expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(1);
        expect(mocks.screen).toBe(AppStatus.Audio);

        refuseItem();
        await answersHandled();

        expectWaitingScreen();
        expect(PlaybackManager.getNextPlaybackItemInfo()?.item.Id).toBe(
            'three'
        );
    });

    test('a next song the server cannot give, before the stop is answered', async () => {
        await playQueue();
        mocks.getItem.mockRejectedValueOnce(new Error('Network Error'));

        const answerStop = hold(mocks.reportPlaybackStopped);

        send('NextTrack');
        await answersHandled();
        expectWaitingScreen();

        answerStop();
        await answersHandled();
        expectWaitingScreen();
    });

    test('the end of a song, when the server cannot give the next one', async () => {
        await playQueue();
        mocks.getItem.mockRejectedValueOnce(new Error('Network Error'));
        mediaEnds();
        await answersHandled();

        expectWaitingScreen();
        expect(PlaybackManager.getNextPlaybackItemInfo()?.item.Id).toBe(
            'three'
        );
    });

    // The item is known, its stream is not.
    describe.each([
        ['Next', (): void => send('NextTrack')],
        ['the end of a song', mediaEnds]
    ])('%s, when the next one', (_name, moveOn) => {
        test.each([
            [
                'gets no answer for its stream',
                (): Promise<object> =>
                    Promise.reject(new Error('Network Error'))
            ],
            [
                'is refused with an error code',
                (): Promise<object> =>
                    Promise.resolve({ data: { ErrorCode: 'NotAllowed' } })
            ],
            [
                'has no compatible stream',
                (): Promise<object> =>
                    Promise.resolve({ data: { MediaSources: [] } })
            ]
        ])('%s', async (_failure, answer) => {
            await playQueue();
            mocks.getPostedPlaybackInfo.mockImplementationOnce(answer);
            moveOn();
            await answersHandled();

            expectWaitingScreen();
        });
    });
});

describe('the waiting screen stays away', () => {
    // The song before is stopped, its stop reported and answered, before the
    // next one is even known.
    test.each([
        ['NextTrack', 0],
        ['PreviousTrack', 1]
    ])('while %s changes the song', async (command, startIndex) => {
        await playQueue(startIndex);

        const answerItem = hold(mocks.getItem);

        send(command);
        await answersHandled();

        expect(mocks.reportPlaybackStopped).toHaveBeenCalledTimes(1);
        expect(mocks.screen).toBe(AppStatus.Audio);

        answerItem();
        await answersHandled();
        expect(mocks.screen).toBe(AppStatus.Backdrop);

        await loadCompletes();
        expect(mocks.screen).toBe(AppStatus.Audio);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });

    test('while another queue takes the place of the one that plays', async () => {
        await playQueue();

        const answerItem = hold(mocks.getItem);

        void PlaybackManager.playFromOptions({
            items: [{ Id: 'four' }, { Id: 'five' }]
        });
        await answersHandled();

        expect(mocks.screen).toBe(AppStatus.Audio);

        answerItem();
        await answersHandled();
        await loadCompletes();
        expect(mocks.screen).toBe(AppStatus.Audio);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });

    test('when the server answers the stop before it gives the next stream', async () => {
        await playQueue();

        const answerStop = hold(mocks.reportPlaybackStopped);
        const answerStream = hold(mocks.getPostedPlaybackInfo);

        send('NextTrack');
        await answersHandled();
        answerStop();
        await answersHandled();

        expect(mocks.screen).toBe(AppStatus.Loading);

        answerStream();
        await answersHandled();
        await loadCompletes();
        expect(mocks.screen).toBe(AppStatus.Audio);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });

    test('when the server answers the stop after the next song has loaded', async () => {
        await playQueue();

        const answerStop = hold(mocks.reportPlaybackStopped);

        send('NextTrack');
        await answersHandled();
        await loadCompletes();
        answerStop();
        await answersHandled();

        expect(mocks.screen).toBe(AppStatus.Audio);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });

    test('once a song that ended has given way to the next', async () => {
        await playQueue();

        const answerStop = hold(mocks.reportPlaybackStopped);
        const answerItem = hold(mocks.getItem);

        mediaEnds();
        await answersHandled();
        // The player may let go of the song before the next one is known.
        player.emit('ABORT');
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();

        answerItem();
        await answersHandled();
        // Or as the next one loads.
        player.emit('ABORT');
        expect(mocks.screen).toBe(AppStatus.Backdrop);

        await loadCompletes();
        answerStop();
        await answersHandled();

        expect(player.media).toMatchObject({ customData: { itemId: 'two' } });
        expect(mocks.screen).toBe(AppStatus.Audio);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });

    test('while the player, still idle, starts to load the next song', async () => {
        await playQueue();
        player.stateOnLoad = 'IDLE';
        send('NextTrack');
        await answersHandled();

        expect(player.media).toMatchObject({ customData: { itemId: 'two' } });
        expect(mocks.screen).toBe(AppStatus.Backdrop);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });

    test('when the stream asked for the song that plays is refused', async () => {
        await playQueue();
        mocks.getPostedPlaybackInfo.mockRejectedValueOnce(
            new Error('Network Error')
        );
        send('SetAudioStreamIndex', { index: 1 });
        await answersHandled();

        expect(mocks.getPostedPlaybackInfo).toHaveBeenCalledTimes(2);
        expect(player.state).toBe('PLAYING');
        expect(mocks.screen).not.toBe(AppStatus.Waiting);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });

    test('when a song fails to start while another one starts', async () => {
        await playQueue();

        const refuseSecond = hold(mocks.getItem, new Error('Network Error'));

        send('NextTrack');
        await answersHandled();

        const answerThird = hold(mocks.getItem);

        send('NextTrack');
        await answersHandled();
        // The last song shows it until it loads.
        mocks.screen = AppStatus.Audio;
        mocks.startBackdropInterval.mockClear();

        refuseSecond();
        await answersHandled();
        expect(mocks.screen).toBe(AppStatus.Audio);

        answerThird();
        await answersHandled();
        await loadCompletes();

        expect(player.media).toMatchObject({ customData: { itemId: 'three' } });
        expect(mocks.screen).toBe(AppStatus.Audio);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });

    test('when a song fails to start once another one plays', async () => {
        await playQueue();

        const refuseSecond = hold(mocks.getItem, new Error('Network Error'));

        send('NextTrack');
        await answersHandled();
        await playQueue();

        refuseSecond();
        await answersHandled();

        expect(mocks.screen).toBe(AppStatus.Audio);
        expect(mocks.startBackdropInterval).not.toHaveBeenCalled();
    });
});
