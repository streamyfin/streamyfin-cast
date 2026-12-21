import { version as packageVersion } from '../../package.json';
import type { BusMessage, Features } from '../types/global';
import { PlaybackRate } from './playbackRate';

const NAMESPACE = 'urn:x-cast:com.connectsdk';

// Raised when a message changes its meaning, so a sender can tell a receiver
// it does not understand from one that lacks a feature.
const PROTOCOL = 1;

/**
 * What the receiver can do, for the senders to offer only that. A sender asks
 * with GetCapabilities once its channel is open: an announcement sent as the
 * receiver starts would arrive before it listens.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export abstract class Capabilities {
    // The features last announced, until a sender asks there are none.
    private static announced: string | undefined;

    /**
     * The functions this receiver has beyond the commands every receiver
     * takes, each with its details.
     * @returns one key per function
     */
    static getFeatures(): Features {
        const playbackRate = PlaybackRate.feature();

        return {
            // AAC in an m4b plays directly (deviceprofileBuilder): a sender
            // keeps such a book on the phone until a receiver says so.
            m4b: {},
            // SetPlaybackRate and its range, left out for a media whose speed
            // cannot change: a load that changes it sends the answer again.
            ...(playbackRate ? { playbackRate } : {}),
            // GetQueue, QueueInsertNext, QueueRemove and QueueMove
            queueEdit: {},
            // SetSleepTimer
            sleepTimer: {}
        };
    }

    /**
     * Tell every sender the version and the features. All of them, not only
     * the one that asked: a second phone on the same TV shows the same
     * controls.
     */
    static announce(): void {
        const features = Capabilities.getFeatures();
        const message: BusMessage = {
            data: { features, protocol: PROTOCOL, version: packageVersion },
            type: 'capabilities'
        };

        Capabilities.announced = JSON.stringify(features);
        // An undefined sender id is a broadcast.
        window.castReceiverContext.sendCustomMessage(
            NAMESPACE,
            undefined,
            message
        );
    }

    /**
     * Tell the senders again after a load when the features changed: some may
     * depend on the media loaded.
     * @param playerManager - the player whose loads are followed
     */
    static install(playerManager: framework.PlayerManager): void {
        playerManager.addEventListener(
            cast.framework.events.EventType.PLAYER_LOAD_COMPLETE,
            () => {
                // No sender has asked: none would read it.
                if (Capabilities.announced === undefined) {
                    return;
                }

                if (
                    JSON.stringify(Capabilities.getFeatures()) !==
                    Capabilities.announced
                ) {
                    Capabilities.announce();
                }
            }
        );
    }
}
