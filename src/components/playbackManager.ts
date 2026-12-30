import type {
    BaseItemDto,
    MediaSourceInfo,
    PlaybackInfoResponse,
    PlayMethod
} from '@jellyfin/sdk/lib/generated-client';
import { RepeatMode } from '@jellyfin/sdk/lib/generated-client';
import { AppStatus } from '../types/appStatus';
import {
    broadcastConnectionErrorMessage,
    createStreamInfo,
    getCurrentPositionTicks,
    getPlayerStartTime
} from '../helpers';
import { DocumentManager } from './documentManager';
import { getDeviceProfile } from './deviceprofileBuilder';
import {
    getPlaybackInfo,
    getLiveStream,
    load,
    stopPingInterval
} from './jellyfinActions';
import {
    onStopPlayerBeforePlaybackDone,
    getMaxBitrate,
    getOptimalMediaSource,
    showPlaybackInfoErrorMessage,
    checkDirectPlay,
    createMediaInformation
} from './maincontroller';
import type { PreviousItem } from './queueItemOptions';
import { applyQueueEdit, publishQueue, rejectQueueEdit } from './queueEdits';
import { isLoading, trackLoad } from './stopDuringLoad';
import {
    dropStreamChange,
    isStreamChangeWanted,
    type StreamChange
} from './streamChange';
import { PlaybackRate } from './playbackRate';
import type { ItemIndex, PlayRequest, QueueEditRequest } from '~/types/global';

export interface PlaybackState {
    startPositionTicks: number;
    // False from a load until its media plays: the player sits at 0 meanwhile.
    hasPlayed: boolean;
    mediaType: string | null | undefined;
    itemId: string | undefined;

    audioStreamIndex: number | null;
    subtitleStreamIndex: number | null;
    mediaSource: MediaSourceInfo | null;
    mediaSourceId: string | null;
    PlaybackMediaSource: MediaSourceInfo | null;

    playMethod: PlayMethod | undefined;
    canSeek: boolean;
    isChangingStream: boolean;
    playNextItemBool: boolean;

    item: BaseItemDto | null;
    liveStreamId: string | null;
    playSessionId: string;

    runtimeTicks: number | null;
}

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export abstract class PlaybackManager {
    private static playerManager: framework.PlayerManager;
    private static activePlaylist: BaseItemDto[];
    private static activePlaylistIndex: number;
    // Counts changes of the items, for an edit to say which queue it was
    // computed on. A new index alone keeps it: an edit names its items.
    private static queueVersion = 0;
    // The items asked to play that the player does not load yet: the media
    // before them stops meanwhile.
    private static itemsStarting = 0;

    static playbackState: PlaybackState = {
        audioStreamIndex: null,
        canSeek: false,
        hasPlayed: false,
        isChangingStream: false,
        item: null,
        itemId: '',
        liveStreamId: '',
        mediaSource: null,
        mediaSourceId: '',
        mediaType: '',
        PlaybackMediaSource: null,
        playMethod: undefined,
        playNextItemBool: true,
        playSessionId: '',
        runtimeTicks: 0,
        startPositionTicks: 0,
        subtitleStreamIndex: null
    };

    static setPlayerManager(playerManager: framework.PlayerManager): void {
        // Parameters
        this.playerManager = playerManager;
        // Nothing to publish: no sender is there yet.
        this.activePlaylistIndex = -1;
        this.activePlaylist = [];
    }

    /* This is used to check if we can switch to
     * some other info overlay.
     *
     * Returns true when playing or paused.
     * (before: true only when playing)
     */
    static isPlaying(): boolean {
        return (
            this.playerManager.getPlayerState() ===
                cast.framework.messages.PlayerState.PLAYING ||
            this.playerManager.getPlayerState() ===
                cast.framework.messages.PlayerState.PAUSED
        );
    }

    static isBuffering(): boolean {
        return (
            this.playerManager.getPlayerState() ===
            cast.framework.messages.PlayerState.BUFFERING
        );
    }

    static isIdle(): boolean {
        return (
            this.playerManager.getPlayerState() ===
            cast.framework.messages.PlayerState.IDLE
        );
    }

    static async playFromOptions(options: PlayRequest): Promise<void> {
        const firstItem = options.items[0];

        if (options.startPositionTicks || firstItem.MediaType !== 'Video') {
            return this.playFromOptionsInternal(options);
        }

        return this.playFromOptionsInternal(options);
    }

    private static playFromOptionsInternal(
        options: PlayRequest
    ): Promise<void> {
        const stopPlayer =
            this.activePlaylist && this.activePlaylist.length > 0;

        this.activePlaylist = options.items;
        this.activePlaylistIndex = options.startIndex ?? 0;
        PlaybackRate.newQueueStarted();
        this.queueChanged();

        console.log('Loaded new playlist:', this.activePlaylist);

        // When starting playback initially, don't use
        // the next item facility.
        return this.playItem(options, stopPlayer);
    }

    // add items at the end of the playlist, for PlayNext and PlayLast alike
    static enqueue(items: BaseItemDto[]): void {
        this.activePlaylist.push(...items);
        this.queueChanged();
    }

    static resetPlaylist(): void {
        this.activePlaylistIndex = -1;
        this.activePlaylist = [];
        this.queueChanged();
    }

    /**
     * Tell every sender the queue as it is.
     */
    static publishQueue(): void {
        publishQueue(this.queueVersion, {
            index: this.activePlaylistIndex,
            items: this.activePlaylist
        });
    }

    private static queueChanged(): void {
        this.queueVersion++;
        this.publishQueue();
    }

    /**
     * Apply an edit a sender computed on the queue it was last sent. One
     * computed on another version, or that names no such place, is refused,
     * and the queue goes out again for the sender to follow.
     * @param command - QueueInsertNext, QueueRemove or QueueMove
     * @param options - the edit, with the version it was computed on
     */
    static editQueue(command: string, options: QueueEditRequest): void {
        if (options.baseVersion !== this.queueVersion) {
            rejectQueueEdit(this.queueVersion, 'stale');
            this.publishQueue();

            return;
        }

        const edited = applyQueueEdit(
            { index: this.activePlaylistIndex, items: this.activePlaylist },
            command,
            options
        );

        if (edited === 'range') {
            rejectQueueEdit(this.queueVersion, 'range');
            this.publishQueue();

            return;
        }

        this.activePlaylist = edited.items;
        this.activePlaylistIndex = edited.index;
        this.queueChanged();
    }

    // If there are items in the queue after the current one
    static hasNextItem(): boolean {
        return this.activePlaylistIndex < this.activePlaylist.length - 1;
    }

    // If there are items in the queue before the current one
    static hasPrevItem(): boolean {
        return this.activePlaylistIndex > 0;
    }

    /**
     * Play the next item of the queue.
     * @param stopPlayer - whether to stop the media playing first
     * @param previous - state of the item before it, a copy of the current one by default
     * @returns false when the queue has no next item
     */
    static playNextItem(
        stopPlayer = false,
        previous: PreviousItem = { ...this.playbackState }
    ): boolean {
        const nextItemInfo = this.getNextPlaybackItemInfo();

        if (nextItemInfo) {
            const moved = nextItemInfo.index !== this.activePlaylistIndex;

            this.activePlaylistIndex = nextItemInfo.index;

            if (moved) {
                this.publishQueue();
            }

            this.playItem({ items: [] }, stopPlayer, previous);

            return true;
        }

        return false;
    }

    static playPreviousItem(): boolean {
        if (this.activePlaylist && this.activePlaylistIndex > 0) {
            this.activePlaylistIndex--;
            this.publishQueue();
            this.playItem({ items: [] }, true, { ...this.playbackState });

            return true;
        }

        return false;
    }

    // play item from playlist
    private static async playItem(
        options: PlayRequest,
        stopPlayer = false,
        previous?: PreviousItem
    ): Promise<void> {
        // Before the stop: the player may tell of it at once.
        this.itemsStarting++;

        try {
            if (stopPlayer) {
                this.stop();
            }

            const item = this.activePlaylist[this.activePlaylistIndex];

            console.log(`Playing index ${this.activePlaylistIndex}`, item);

            await onStopPlayerBeforePlaybackDone(item, options, previous);
        } finally {
            this.itemsStarting--;

            // It failed to start, and nothing else starts, loads or plays: the
            // stop of the media before it left the screen for it.
            if (this.itemsStarting === 0 && this.isIdle() && !isLoading()) {
                this.onStop();
            }
        }
    }

    /**
     * Ask the server for the stream of an item, and load it.
     * Would set private, but some refactorings need to happen first.
     * @param item - the item
     * @param options - how to play it
     * @param change - the change of the media in the player it is for, if any: it may no longer be wanted once the server has answered
     * @returns once it is loading, or refused
     */
    static async playItemInternal(
        item: BaseItemDto,
        options: PlayRequest,
        change?: StreamChange
    ): Promise<void> {
        const isWanted = (): boolean =>
            !change ||
            isStreamChangeWanted(change, this.playbackState.playSessionId);

        DocumentManager.setAppStatus(AppStatus.Loading);

        const maxBitrate = await getMaxBitrate();
        const deviceProfile = getDeviceProfile(maxBitrate);
        let playbackInfo: PlaybackInfoResponse = {};

        try {
            playbackInfo = await getPlaybackInfo(
                item,
                maxBitrate,
                deviceProfile,
                options.startPositionTicks ?? null,
                options.mediaSourceId ?? null,
                options.audioStreamIndex ?? null,
                options.subtitleStreamIndex ?? null,
                options.liveStreamId
            );
        } catch {
            // Stop here: the stream check below would add a NoCompatibleStream.
            if (isWanted()) {
                broadcastConnectionErrorMessage();
            }

            return;
        }

        if (!isWanted()) {
            return;
        }

        if (playbackInfo.ErrorCode) {
            return showPlaybackInfoErrorMessage(playbackInfo.ErrorCode);
        }

        const mediaSource = getOptimalMediaSource(
            playbackInfo.MediaSources ?? []
        );

        if (!mediaSource) {
            return showPlaybackInfoErrorMessage('NoCompatibleStream');
        }

        let itemToPlay = mediaSource;

        if (mediaSource.RequiresOpening && playbackInfo.PlaySessionId) {
            const openLiveStreamResult = await getLiveStream(
                item,
                playbackInfo.PlaySessionId,
                maxBitrate,
                deviceProfile,
                options.startPositionTicks ?? null,
                mediaSource,
                null,
                null
            );

            if (openLiveStreamResult.MediaSource) {
                checkDirectPlay(openLiveStreamResult.MediaSource);
                itemToPlay = openLiveStreamResult.MediaSource;
            }
        }

        // Opening a live stream took time too.
        if (playbackInfo.PlaySessionId && isWanted()) {
            this.playMediaSource(
                playbackInfo.PlaySessionId,
                item,
                itemToPlay,
                options,
                change
            );
        }
    }

    private static playMediaSource(
        playSessionId: string,
        item: BaseItemDto,
        mediaSource: MediaSourceInfo,
        options: PlayRequest,
        change?: StreamChange
    ): void {
        DocumentManager.setAppStatus(AppStatus.Loading);

        let streamInfo = createStreamInfo(
            item,
            mediaSource,
            options.startPositionTicks ?? null
        );

        // The media played on, or was moved, since the request. Only a stream
        // the server starts at the position asked for has to start there.
        if (change && streamInfo.canClientSeek) {
            streamInfo = createStreamInfo(
                item,
                mediaSource,
                change.positionTicks ??
                    getCurrentPositionTicks(this.playbackState)
            );
        }

        const mediaInfo = createMediaInformation(
            playSessionId,
            item,
            streamInfo
        );
        const loadRequestData = new cast.framework.messages.LoadRequestData();

        loadRequestData.media = mediaInfo;
        loadRequestData.autoplay = true;
        // The rate a sender set holds over the queue. Set here, not left to
        // the framework, which keeps its last rate over a new queue too.
        loadRequestData.playbackRate = PlaybackRate.forLoad({
            item,
            mediaSource,
            playMethod: mediaInfo.customData?.playMethod
        });

        const startTime = getPlayerStartTime(mediaInfo.customData);

        if (startTime !== undefined) {
            loadRequestData.currentTime = startTime;
        }

        if (mediaInfo.customData) {
            load(mediaInfo.customData, item);
        }

        // From here to the end of the load, the events of the media replaced
        // are not those of the new one.
        this.playbackState.isChangingStream = change !== undefined;
        // Its promise settles when the load is over: a STOP meanwhile waits.
        trackLoad(playSessionId, this.playerManager.load(loadRequestData));

        this.playbackState.PlaybackMediaSource = mediaSource;

        console.log(`setting src to ${streamInfo.url}`);
        this.playbackState.mediaSource = mediaSource;

        DocumentManager.setPlayerBackdrop(item);

        this.playbackState.audioStreamIndex = streamInfo.audioStreamIndex;
        this.playbackState.subtitleStreamIndex = streamInfo.subtitleStreamIndex;

        // We use false as we do not want to broadcast the new status yet
        // we will broadcast manually when the media has been loaded, this
        // is to be sure the duration has been updated in the media element
        this.playerManager.setMediaInformation(mediaInfo, false);
    }

    /**
     * stop playback, as requested by the client
     */
    static stop(): void {
        dropStreamChange();
        this.playerManager.stop();
        // onStop will be called when playback comes to a halt.
    }

    /**
     * Called when media stops playing. The receiver rests on its waiting
     * screen, whatever is left in the queue, which is kept.
     */
    static onStop(): void {
        const hasNext = this.getNextPlaybackItemInfo() !== null;

        this.playbackState.playNextItemBool = hasNext;

        // Stopped for another item of the queue: no waiting screen between the
        // two. The last item still shows it until it loads.
        if (hasNext && this.itemsStarting > 0) {
            return;
        }

        DocumentManager.setAppStatus(AppStatus.Waiting);

        stopPingInterval();

        DocumentManager.startBackdropInterval();
    }

    /**
     * Get information about the next item to play from window.playlist
     * @returns item and index, or null to end playback
     */
    static getNextPlaybackItemInfo(): ItemIndex | null {
        if (this.activePlaylist.length < 1) {
            return null;
        }

        let newIndex: number;

        if (this.activePlaylistIndex < 0) {
            // negative = play the first item
            newIndex = 0;
        } else {
            switch (window.repeatMode) {
                case RepeatMode.RepeatOne:
                    newIndex = this.activePlaylistIndex;
                    break;
                case RepeatMode.RepeatAll:
                    newIndex = this.activePlaylistIndex + 1;

                    if (newIndex >= this.activePlaylist.length) {
                        newIndex = 0;
                    }

                    break;
                default:
                    newIndex = this.activePlaylistIndex + 1;
                    break;
            }
        }

        if (newIndex < this.activePlaylist.length) {
            return {
                index: newIndex,
                item: this.activePlaylist[newIndex]
            };
        }

        return null;
    }

    /**
     * Attempt to clean the receiver state.
     */
    static resetPlaybackScope(): void {
        DocumentManager.setAppStatus(AppStatus.Waiting);

        this.playbackState.startPositionTicks = 0;
        this.playbackState.hasPlayed = false;
        DocumentManager.setWaitingBackdrop(null, null);
        this.playbackState.mediaType = '';
        this.playbackState.itemId = '';

        this.playbackState.audioStreamIndex = null;
        this.playbackState.subtitleStreamIndex = null;
        this.playbackState.mediaSource = null;
        this.playbackState.mediaSourceId = '';
        this.playbackState.PlaybackMediaSource = null;

        this.playbackState.playMethod = undefined;
        this.playbackState.canSeek = false;
        this.playbackState.isChangingStream = false;
        this.playbackState.playNextItemBool = true;

        this.playbackState.item = null;
        this.playbackState.liveStreamId = '';
        this.playbackState.playSessionId = '';

        // Detail content
        DocumentManager.setLogo(null);
        DocumentManager.setDetailImage(null);
    }
}
