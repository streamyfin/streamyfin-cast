import { getCurrentPositionTicks, TicksPerSecond } from '../helpers';
import type {
    BusMessage,
    SleepTimerData,
    SleepTimerRequest
} from '../types/global';
import { PlaybackManager } from './playbackManager';

const NAMESPACE = 'urn:x-cast:com.connectsdk';

// The longest wait setTimeout takes: past it, it fires at once.
const LONGEST_WAIT_MS = 2147483647;

type Running =
    | { mode: 'off' }
    // Played time left, as of when the clock last stopped.
    | { mode: 'duration'; leftMs: number }
    | { mode: 'endOfItem' }
    // The item it was set on: it ends with it.
    | { mode: 'position'; positionSeconds: number; itemId: string | undefined };

/**
 * Reads a SetSleepTimer request.
 * @param options - the options a sender sent
 * @returns the request, or null when it does not read
 */
function readRequest(options: unknown): SleepTimerRequest | null {
    const request = (options ?? {}) as Record<string, unknown>;
    const isTime = (value: unknown): value is number =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0;

    switch (request.mode) {
        case 'off':
        case 'endOfItem':
            return { mode: request.mode };
        case 'duration':
            return isTime(request.seconds) && request.seconds > 0
                ? { mode: 'duration', seconds: request.seconds }
                : null;
        case 'position':
            return isTime(request.positionSeconds)
                ? { mode: 'position', positionSeconds: request.positionSeconds }
                : null;
        default:
            return null;
    }
}

/**
 * A sleep timer the receiver keeps itself, so it holds with every phone asleep
 * or gone: after a time played, at the end of the item playing, or at a
 * position of it. At its end the TV does what Stop does: a stop report at the
 * position, then rest. Every sender hears of it, a second phone included.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export abstract class SleepTimer {
    private static playerManager: framework.PlayerManager;
    private static running: Running = { mode: 'off' };
    // When the clock started, while the player plays.
    private static playingSince: number | null = null;
    private static wakeUp: ReturnType<typeof setTimeout> | undefined;
    // The position last read while playing: a position stops the item as it
    // goes past it, never on a seek.
    private static lastPosition: number | null = null;

    /**
     * Follow the player: the clock runs while it plays.
     * @param playerManager - the player
     */
    static install(playerManager: framework.PlayerManager): void {
        const events = cast.framework.events.EventType;

        this.playerManager = playerManager;
        this.running = { mode: 'off' };
        this.stopClock();
        playerManager.addEventListener(events.PLAYING, () => this.startClock());
        playerManager.addEventListener(
            [
                events.PAUSE,
                events.WAITING,
                events.ERROR,
                events.ENDED,
                events.MEDIA_FINISHED
            ],
            () => this.stopClock()
        );
        playerManager.addEventListener(events.BUFFERING, (event) => {
            if (event.isBuffering) {
                this.stopClock();
            } else if (
                playerManager.getPlayerState() ===
                cast.framework.messages.PlayerState.PLAYING
            ) {
                this.startClock();
            }
        });
        // A seek, or a load: a transcoded stream seeks by loading itself
        // again from the new place, with no SEEKING.
        playerManager.addEventListener(
            [events.SEEKING, events.PLAYER_LOAD_COMPLETE],
            () => {
                this.lastPosition = null;
            }
        );
        playerManager.addEventListener(events.TIME_UPDATE, () =>
            this.checkPosition()
        );
        // A position ends with its item, reached or not.
        playerManager.addEventListener(events.ENDED, () => {
            if (this.running.mode === 'position') {
                this.set({ mode: 'off' });
            }
        });
    }

    /**
     * Take a SetSleepTimer request: it replaces the timer that runs. One that
     * does not read changes nothing, and the timer goes out as it is.
     * @param options - the options a sender sent
     */
    static request(options: unknown): void {
        const request = readRequest(options);

        if (request) {
            this.set(request);
        } else {
            this.publish(false);
        }
    }

    /**
     * Tell every sender the timer that runs, if one does: after each answer to
     * GetCapabilities, for a phone that comes back to read the time left.
     */
    static publishIfRunning(): void {
        if (this.running.mode !== 'off') {
            this.publish(false);
        }
    }

    /**
     * Asked at the end of an item, before the next one loads: true when the
     * timer ends with it, which ends the timer. Nothing more plays then.
     * @returns whether the receiver stops instead of loading the next item
     */
    static endsWithItem(): boolean {
        if (this.running.mode !== 'endOfItem') {
            return false;
        }

        this.expire();

        return true;
    }

    private static set(request: SleepTimerRequest): void {
        this.stopClock();

        switch (request.mode) {
            case 'duration':
                this.running = {
                    leftMs: request.seconds * 1000,
                    mode: 'duration'
                };
                break;
            case 'position':
                this.running = {
                    itemId: this.playingItemId(),
                    mode: 'position',
                    positionSeconds: request.positionSeconds
                };
                this.lastPosition = this.position();
                break;
            default:
                this.running = { mode: request.mode };
        }

        if (
            this.playerManager.getPlayerState() ===
            cast.framework.messages.PlayerState.PLAYING
        ) {
            this.startClock();
        }

        this.publish(false);
    }

    private static startClock(): void {
        if (this.running.mode !== 'duration' || this.playingSince !== null) {
            return;
        }

        this.playingSince = Date.now();
        this.wakeUp = setTimeout(
            () => this.wakeUpNow(),
            Math.min(this.running.leftMs, LONGEST_WAIT_MS)
        );
    }

    // A wait cut to the longest a timer takes goes on from where it is.
    private static wakeUpNow(): void {
        if (this.leftMs() > 0) {
            this.stopClock();
            this.startClock();
        } else {
            this.expire();
        }
    }

    private static stopClock(): void {
        clearTimeout(this.wakeUp);
        this.wakeUp = undefined;

        if (this.running.mode === 'duration' && this.playingSince !== null) {
            this.running = {
                leftMs: this.leftMs(),
                mode: 'duration'
            };
        }

        this.playingSince = null;
    }

    private static leftMs(): number {
        if (this.running.mode !== 'duration') {
            return 0;
        }

        const played =
            this.playingSince === null ? 0 : Date.now() - this.playingSince;

        return Math.max(0, this.running.leftMs - played);
    }

    private static playingItemId(): string | undefined {
        return (
            this.playerManager.getMediaInformation()?.customData?.itemId ??
            undefined
        );
    }

    private static position(): number | null {
        if (!this.playingItemId()) {
            return null;
        }

        return (
            getCurrentPositionTicks(PlaybackManager.playbackState) /
            TicksPerSecond
        );
    }

    private static checkPosition(): void {
        if (this.running.mode !== 'position') {
            return;
        }

        // Another item took the place of its own without an end (a PlayNow,
        // a Next): it ended with it.
        if (this.playingItemId() !== this.running.itemId) {
            this.set({ mode: 'off' });

            return;
        }

        const position = this.position();
        const last = this.lastPosition;

        this.lastPosition = position;

        if (
            position !== null &&
            last !== null &&
            last < this.running.positionSeconds &&
            position >= this.running.positionSeconds
        ) {
            this.expire();
        }
    }

    /**
     * The end: the senders hear of it first, then the TV does what Stop does.
     * The end of an item stops nothing, the item is over already.
     */
    private static expire(): void {
        const ended = this.running.mode;

        this.stopClock();
        this.running = { mode: 'off' };
        this.publish(true, ended);

        if (ended !== 'endOfItem') {
            this.playerManager.stop();
        }
    }

    private static publish(
        expired: boolean,
        mode: SleepTimerRequest['mode'] = this.running.mode
    ): void {
        const data: SleepTimerData = {
            expired,
            mode,
            remainingSeconds: null
        };

        if (mode === 'duration') {
            data.remainingSeconds = expired
                ? 0
                : Math.ceil(this.leftMs() / 1000);
        }

        const message: BusMessage = { data, type: 'sleepTimer' };

        // An undefined sender id is a broadcast.
        window.castReceiverContext.sendCustomMessage(
            NAMESPACE,
            undefined,
            message
        );
    }
}
