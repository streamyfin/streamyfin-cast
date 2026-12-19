import { beforeEach, expect, test, vi } from 'vitest';
import { PlaybackManager } from '../playbackManager';

const mocks = vi.hoisted(() => ({
    connectionError: vi.fn(),
    getPlaybackInfo: vi.fn(),
    playbackInfoError: vi.fn(),
    playBeforeDone: vi.fn()
}));

// vi.mock is hoisted above the imports. The real maincontroller starts the
// receiver on import; the load only needs what these modules export.
vi.mock('../../helpers', () => ({
    broadcastConnectionErrorMessage: mocks.connectionError,
    createStreamInfo: vi.fn(),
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
    createMediaInformation: vi.fn(),
    getMaxBitrate: (): Promise<number> => Promise.resolve(8000000),
    getOptimalMediaSource: (): null => null,
    onStopPlayerBeforePlaybackDone: mocks.playBeforeDone,
    showPlaybackInfoErrorMessage: mocks.playbackInfoError
}));
vi.mock('../documentManager', () => ({
    DocumentManager: {
        setAppStatus: vi.fn(),
        setDetailImage: vi.fn(),
        setLogo: vi.fn(),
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
    PlaybackManager.setPlayerManager({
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
