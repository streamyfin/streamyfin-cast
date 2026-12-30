import type {
    BaseItemDto,
    MediaSourceInfo
} from '@jellyfin/sdk/lib/generated-client';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { PlaybackManager } from '../playbackManager';
import { PlaybackRate } from '../playbackRate';

const mocks = vi.hoisted(() => ({
    connectionError: vi.fn(),
    createMediaInformation: vi.fn(),
    createStreamInfo: vi.fn(),
    getOptimalMediaSource: vi.fn((): unknown => null),
    getPlaybackInfo: vi.fn(),
    playbackInfoError: vi.fn(),
    playBeforeDone: vi.fn()
}));

// vi.mock is hoisted above the imports. The real maincontroller starts the
// receiver on import; the load only needs what these modules export.
vi.mock('../../helpers', () => ({
    broadcastConnectionErrorMessage: mocks.connectionError,
    createStreamInfo: mocks.createStreamInfo,
    getPlayerStartTime: (): undefined => undefined,
    ticksToSeconds: (ticks: number): number => ticks / 10000000
}));
vi.mock('../jellyfinActions', () => ({
    getLiveStream: vi.fn(),
    getPlaybackInfo: mocks.getPlaybackInfo,
    load: vi.fn(),
    stopPingInterval: vi.fn()
}));
vi.mock('../maincontroller', () => ({
    checkDirectPlay: vi.fn(),
    createMediaInformation: mocks.createMediaInformation,
    getMaxBitrate: (): Promise<number> => Promise.resolve(8000000),
    getOptimalMediaSource: mocks.getOptimalMediaSource,
    onStopPlayerBeforePlaybackDone: mocks.playBeforeDone,
    showPlaybackInfoErrorMessage: mocks.playbackInfoError
}));
vi.mock('../documentManager', () => ({
    DocumentManager: {
        setAppStatus: vi.fn(),
        setDetailImage: vi.fn(),
        setLogo: vi.fn(),
        setPlayerBackdrop: vi.fn(),
        setWaitingBackdrop: vi.fn()
    }
}));
vi.mock('../deviceprofileBuilder', () => ({
    getDeviceProfile: (): object => ({})
}));

beforeEach(() => {
    vi.clearAllMocks();
});

test('a PlaybackInfo request that fails is reported once, as a connection error', async () => {
    mocks.getPlaybackInfo.mockRejectedValue(new Error('Network Error'));

    await PlaybackManager.playItemInternal({ Id: 'itemId' }, { items: [] });

    expect(mocks.connectionError).toHaveBeenCalledTimes(1);
    expect(mocks.playbackInfoError).not.toHaveBeenCalled();
});

// Every load resets the scope: its media has not played until PLAYING says so.
test('a new load starts out not played', () => {
    PlaybackManager.playbackState.hasPlayed = true;

    PlaybackManager.resetPlaybackScope();

    expect(PlaybackManager.playbackState.hasPlayed).toBe(false);
});

test('an item the queue moves to gets the state of the item before it', async () => {
    // The queue is published to the senders on every change.
    vi.stubGlobal('window', {
        castReceiverContext: { sendCustomMessage: vi.fn() }
    });
    vi.stubGlobal('cast', {
        framework: { messages: { PlayerState: { IDLE: 'IDLE' } } }
    });
    PlaybackManager.setPlayerManager({
        getPlayerState: (): string => 'PLAYING',
        stop: vi.fn()
    } as unknown as framework.PlayerManager);
    await PlaybackManager.playFromOptions({
        items: [{ Id: 'first' }, { Id: 'second' }]
    });
    Object.assign(PlaybackManager.playbackState, {
        audioStreamIndex: 2,
        itemId: 'first',
        subtitleStreamIndex: 3
    });

    PlaybackManager.playNextItem();
    // The next item's load resets the state before its tracks are chosen.
    PlaybackManager.resetPlaybackScope();

    expect(mocks.playBeforeDone).toHaveBeenLastCalledWith(
        { Id: 'second' },
        { items: [] },
        expect.objectContaining({
            audioStreamIndex: 2,
            itemId: 'first',
            subtitleStreamIndex: 3
        })
    );

    PlaybackManager.playbackState.itemId = 'second';
    PlaybackManager.playPreviousItem();

    expect(mocks.playBeforeDone).toHaveBeenLastCalledWith(
        { Id: 'first' },
        { items: [] },
        expect.objectContaining({ itemId: 'second' })
    );
});

describe('a load', () => {
    const BOOK: BaseItemDto = {
        Id: 'book-part',
        MediaType: 'Audio',
        Type: 'AudioBook'
    };
    const CHANNEL: BaseItemDto = {
        Id: 'channel',
        MediaType: 'Video',
        Type: 'TvChannel'
    };

    /**
     * Loads an item, its media source as given, on a player that keeps the
     * load requests.
     * @param item - the item
     * @param mediaSource - its media source
     * @param rate - the rate a sender asked for before
     * @returns the load request the player got
     */
    async function loadAt(
        item: BaseItemDto,
        mediaSource: MediaSourceInfo,
        rate: number
    ): Promise<{ playbackRate?: number }> {
        const loads: { playbackRate?: number }[] = [];
        const playerManager = {
            addEventListener: vi.fn(),
            getMediaInformation: (): null => null,
            load: (request: { playbackRate?: number }): Promise<void> => {
                loads.push(request);

                return Promise.resolve();
            },
            setMediaInformation: vi.fn(),
            setMessageInterceptor: vi.fn()
        } as unknown as framework.PlayerManager;

        vi.stubGlobal('cast', {
            framework: {
                events: { EventType: {} },
                messages: {
                    LoadRequestData: class {
                        playbackRate?: number;
                    },
                    MessageType: { SET_PLAYBACK_RATE: 'SET_PLAYBACK_RATE' }
                }
            }
        });
        vi.stubGlobal('window', {
            castReceiverContext: { sendCustomMessage: vi.fn() }
        });
        mocks.getPlaybackInfo.mockResolvedValue({
            MediaSources: [mediaSource],
            PlaySessionId: 'session'
        });
        mocks.getOptimalMediaSource.mockReturnValue(mediaSource);
        mocks.createStreamInfo.mockReturnValue({ url: 'stream' });
        mocks.createMediaInformation.mockReturnValue({
            customData: { playMethod: 'DirectStream' }
        });
        PlaybackManager.setPlayerManager(playerManager);
        PlaybackRate.install(playerManager);
        PlaybackRate.request({ rate });

        await PlaybackManager.playItemInternal(item, { items: [] });

        expect(loads).toHaveLength(1);

        return loads[0];
    }

    test('starts at the rate a sender asked for, held over the queue', async () => {
        const request = await loadAt(
            BOOK,
            { Id: 'source', IsInfiniteStream: false },
            1.5
        );

        expect(request.playbackRate).toBe(1.5);
    });

    test('of a live stream starts at 1 whatever the rate held', async () => {
        const request = await loadAt(
            CHANNEL,
            { Id: 'source', IsInfiniteStream: true },
            1.5
        );

        expect(request.playbackRate).toBe(1);
    });
});
