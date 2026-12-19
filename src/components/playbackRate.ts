import type { PlaybackRateRequest } from '../types/global';
import type { PlaybackState } from './playbackManager';
import { PlaybackManager } from './playbackManager';

// The range the Cast framework takes: it refuses a rate outside it, in a
// SetPlaybackRate request as in a load.
export const PLAYBACK_RATE_RANGE = { max: 2, min: 0.5 };

// What the speed of a media depends on. The rule does not read playMethod
// yet: it is there for when a measure on the TVs settles whether a transcoded
// stream changes speed.
export type RateMedia = Pick<
    PlaybackState,
    'item' | 'mediaSource' | 'playMethod'
>;

/**
 * Whether the speed of a media can change. A live stream cannot: it comes at
 * the pace it is made. This is the one place the rule lives, so a measure on
 * a TV that says otherwise changes it and its test only.
 * @param media - the media, nothing loaded when its item is null
 * @returns false for a media that plays at 1 whatever a sender asks
 */
export function canChangeRate(media: RateMedia): boolean {
    return (
        media.mediaSource?.IsInfiniteStream !== true &&
        media.item?.Type !== 'TvChannel'
    );
}

/**
 * Reads the rate of a SetPlaybackRate request, clamped to the range.
 * @param options - the options a sender sent
 * @returns the rate, or null when there is no positive one
 */
function readRate(options: unknown): number | null {
    const { rate } = (options ?? {}) as Partial<PlaybackRateRequest>;

    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
        return null;
    }

    return Math.min(
        PLAYBACK_RATE_RANGE.max,
        Math.max(PLAYBACK_RATE_RANGE.min, rate)
    );
}

/**
 * The playback speed a sender sets. The receiver holds it over the next items
 * of its queue, and a new queue goes back to 1: a video cast after a book does
 * not play fast. The media status carries the rate the player plays at, for
 * every sender.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export abstract class PlaybackRate {
    private static playerManager: framework.PlayerManager | undefined;
    // The rate asked for, which every load of the queue starts at.
    private static held = 1;
    // A command asked for a new queue, and no rate came after it.
    private static newQueueAt1 = false;

    /**
     * Follow the loads, and the standard rate request of the senders.
     * @param playerManager - the player
     */
    static install(playerManager: framework.PlayerManager): void {
        this.playerManager = playerManager;
        this.held = 1;
        this.newQueueAt1 = false;
        // A sender's standard media command, a voice command included, is
        // held as SetPlaybackRate is, and kept off a media whose speed cannot
        // change.
        playerManager.setMessageInterceptor(
            cast.framework.messages.MessageType.SET_PLAYBACK_RATE,
            (request) => {
                if (request.customData?.fromReceiver) {
                    return request;
                }

                const rate = readRate({
                    rate:
                        request.playbackRate ??
                        (request.relativePlaybackRate ?? Number.NaN) *
                            playerManager.getPlaybackRate()
                });

                // The framework refuses it.
                if (rate === null) {
                    return request;
                }

                this.hold(rate);
                request.playbackRate = this.forLoad(
                    PlaybackManager.playbackState
                );

                return request;
            }
        );
        // A safety net: the framework queues a request that comes while a
        // load runs, and a load that still ends at another rate gets it again.
        playerManager.addEventListener(
            cast.framework.events.EventType.PLAYER_LOAD_COMPLETE,
            () => {
                const rate = this.forLoad(PlaybackManager.playbackState);

                if (playerManager.getPlaybackRate() !== rate) {
                    this.send(rate);
                }
            }
        );
    }

    /**
     * SetPlaybackRate: holds the rate and applies it to the media playing. A
     * request without a positive rate changes nothing.
     * @param options - the options a sender sent
     */
    static request(options: unknown): void {
        const rate = readRate(options);

        if (rate === null) {
            return;
        }

        this.hold(rate);

        // Nothing loaded: the next load starts at it.
        if (this.playerManager?.getMediaInformation()) {
            this.send(this.forLoad(PlaybackManager.playbackState));
        }
    }

    /**
     * PlayNow, Shuffle or InstantMix, as it arrives: the queue it starts goes
     * back to 1 once it is in place, unless a rate comes first. That is the
     * sender's SetPlaybackRate after its command, sent before the server
     * gives the items; the queue that plays keeps its rate meanwhile, and
     * after a command whose items never come.
     */
    static newQueueAsked(): void {
        this.newQueueAt1 = true;
    }

    /**
     * The queue a command asked for is in place.
     */
    static newQueueStarted(): void {
        if (this.newQueueAt1) {
            this.newQueueAt1 = false;
            this.held = 1;
        }
    }

    /**
     * The rate a load starts at.
     * @param media - the media loaded
     * @returns the rate held, 1 for a media whose speed cannot change
     */
    static forLoad(media: RateMedia): number {
        return canChangeRate(media) ? this.held : 1;
    }

    /**
     * The feature announced to the senders, for the media loaded.
     * @returns the range a rate is clamped to, or null when the speed of the
     * media loaded cannot change
     */
    static feature(): typeof PLAYBACK_RATE_RANGE | null {
        return canChangeRate(PlaybackManager.playbackState)
            ? { ...PLAYBACK_RATE_RANGE }
            : null;
    }

    private static hold(rate: number): void {
        this.held = rate;
        this.newQueueAt1 = false;
    }

    // The player has no setter: a rate goes as the request a sender would
    // send, which the framework answers with a media status. Marked, so the
    // interceptor lets it through: 1 on a live stream is not a rate asked.
    private static send(rate: number): void {
        const request =
            new cast.framework.messages.SetPlaybackRateRequestData();

        request.playbackRate = rate;
        request.customData = { fromReceiver: true };
        this.playerManager?.sendLocalMediaRequest(request);
    }
}
