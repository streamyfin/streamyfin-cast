// How far the browser's position may be from the time played since the resume:
// the sound starts a little after the player says it plays.
const TOLERANCE_SECONDS = 0.5;
// The browser is right again before this. It counts in no more than the sound
// it has buffered, about 4 s on a Google TV Streamer.
const LONGEST_CORRECTION_SECONDS = 10;

let player: framework.PlayerManager | undefined;
// Where the media paused last, in seconds, until a seek, a load or a change of
// speed.
let pausedAt: number | null = null;
// When it resumed from there, null while it is paused.
let resumedAt: number | null = null;

/**
 * Give the senders the position the media is played at after a pause.
 *
 * On an Android TV, the browser resumes with the length of the pause counted
 * in its position: its audio clock adds the time since the last sound it
 * played, up to the sound it has buffered. The media does go on from the
 * pause, and the browser holds its position still until the sound gets there.
 * The framework copies that position into the media status.
 * @param playerManager - the player
 */
export function installResumedPosition(
    playerManager: framework.PlayerManager
): void {
    const { EventType } = cast.framework.events;

    player = playerManager;
    playerManager.addEventListener(EventType.PAUSE, () => {
        pausedAt = playedPosition(playerManager.getCurrentTimeSec());
        resumedAt = null;
    });
    playerManager.addEventListener([EventType.PLAY, EventType.PLAYING], () => {
        resumedAt ??= performance.now();
    });
    // At both ends of a load: the media it replaces may pause meanwhile.
    playerManager.addEventListener(
        [
            EventType.REQUEST_SEEK,
            EventType.SEEKING,
            EventType.RATE_CHANGE,
            EventType.PLAYER_LOADING,
            EventType.PLAYER_LOAD_COMPLETE
        ],
        forgetPause
    );
    playerManager.setMessageInterceptor(
        cast.framework.messages.MessageType.MEDIA_STATUS,
        (status) => {
            status.currentTime = playedPosition(status.currentTime);

            return status;
        }
    );
}

/**
 * Follow the browser's position again.
 */
function forgetPause(): void {
    pausedAt = null;
    resumedAt = null;
}

/**
 * The position the media is played at, see installResumedPosition.
 * @param seconds - the position the browser gives
 * @returns that position, or the one counted from the pause while it is ahead
 */
export function playedPosition(seconds: number): number {
    if (pausedAt === null) {
        return seconds;
    }

    // A pause that came while the browser was still ahead.
    if (resumedAt === null) {
        return Math.min(seconds, pausedAt);
    }

    const elapsed = (performance.now() - resumedAt) / 1000;

    if (elapsed > LONGEST_CORRECTION_SECONDS) {
        forgetPause();

        return seconds;
    }

    const played = pausedAt + elapsed * (player?.getPlaybackRate() ?? 1);

    return seconds > played + TOLERANCE_SECONDS ? played : seconds;
}
