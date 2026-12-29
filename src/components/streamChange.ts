/**
 * What a sender changed that only another stream can give. The media plays on
 * until that stream loads.
 */
export interface StreamChange {
    // The media it changes: for another one, it is late.
    playSessionId: string;
    audioStreamIndex?: number;
    subtitleStreamIndex?: number;
    // Only for a seek the player cannot do in the stream it plays.
    positionTicks?: number;
}

// The last change asked for, until its stream loads or is refused. Only this
// one may load.
let pending: StreamChange | null = null;

/**
 * Whether a change of a media waits for its stream.
 * @param playSessionId - play session of the media
 * @returns true when one does
 */
export function isStreamChangePending(playSessionId: string): boolean {
    return pending?.playSessionId === playSessionId;
}

/**
 * Take the place of the change that waits, and keep what it changed.
 * @param change - the change asked for
 * @returns the change to load
 */
export function replaceStreamChange(change: StreamChange): StreamChange {
    pending = isStreamChangePending(change.playSessionId)
        ? { ...pending, ...change }
        : change;

    return pending;
}

/**
 * Whether a change is still the one to load.
 * @param change - the change
 * @param playSessionId - play session of the media in the player
 * @returns false once another took its place, the media changed or stopped
 */
export function isStreamChangeWanted(
    change: StreamChange,
    playSessionId: string
): boolean {
    return pending === change && change.playSessionId === playSessionId;
}

/**
 * Forget the change that waits: its stream loads or is refused, or a stop came.
 * @param change - the only change to forget, any by default
 */
export function dropStreamChange(change = pending): void {
    if (pending === change) {
        pending = null;
    }
}
