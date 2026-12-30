import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { installResumedPosition, playedPosition } from '../resumedPosition';

type StatusInterceptor = (status: { currentTime: number }) => {
    currentTime: number;
};

// Where the browser says the player is, and at which speed it plays.
const player = { rate: 1, time: 0 };
const listeners = new Map<string, (() => void)[]>();
let interceptStatus: StatusInterceptor;

/**
 * Fire an event of the player.
 * @param type - its type
 */
function fire(type: string): void {
    listeners.get(type)?.forEach((listener) => {
        listener();
    });
}

/**
 * The position in the status the senders get.
 * @returns the position, in seconds
 */
function announced(): number {
    return interceptStatus({ currentTime: player.time }).currentTime;
}

/**
 * Let time pass, up to where the browser says the player is.
 * @param milliseconds - the time that passes
 * @param time - the position the browser gives then
 */
function after(milliseconds: number, time: number): void {
    vi.advanceTimersByTime(milliseconds);
    player.time = time;
}

/**
 * Pause at 3.49 s, and resume 4.16 s later: a run recorded on a Google TV
 * Streamer, where the browser then gave 7.64, 7.66 and 8.10 s.
 */
function pauseAndResume(): void {
    player.time = 3.49;
    fire('PAUSE');
    after(4156, 3.49);
    fire('PLAY');
}

beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    player.rate = 1;
    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: {
            events: {
                EventType: {
                    PAUSE: 'PAUSE',
                    PLAY: 'PLAY',
                    PLAYER_LOAD_COMPLETE: 'PLAYER_LOAD_COMPLETE',
                    PLAYER_LOADING: 'PLAYER_LOADING',
                    PLAYING: 'PLAYING',
                    RATE_CHANGE: 'RATE_CHANGE',
                    REQUEST_SEEK: 'REQUEST_SEEK',
                    SEEKING: 'SEEKING'
                }
            },
            messages: { MessageType: { MEDIA_STATUS: 'MEDIA_STATUS' } }
        }
    };
    installResumedPosition({
        addEventListener: (
            types: string | string[],
            listener: () => void
        ): void => {
            [types].flat().forEach((type) => {
                listeners.set(type, [...(listeners.get(type) ?? []), listener]);
            });
        },
        getCurrentTimeSec: (): number => player.time,
        getPlaybackRate: (): number => player.rate,
        setMessageInterceptor: (
            _type: string,
            interceptor: StatusInterceptor
        ): void => {
            interceptStatus = interceptor;
        }
    } as unknown as framework.PlayerManager);
    // The state is the module's: every test starts on a new media.
    fire('PLAYER_LOADING');
});

afterEach(() => {
    vi.useRealTimers();
});

describe('the position after a pause', () => {
    test('goes on from the pause while the browser counts the pause in', () => {
        pauseAndResume();

        after(30, 7.64);
        expect(announced()).toBeCloseTo(3.52);
        after(503, 7.66);
        expect(announced()).toBeCloseTo(4.02);
        // The server and the track changes read the same position.
        expect(playedPosition(player.time)).toBeCloseTo(4.02);
    });

    test('is the one of the browser again once the sound got there', () => {
        pauseAndResume();

        after(4544, 8.1);
        expect(announced()).toBe(8.1);
    });

    test('is the one of the browser when the player falls behind', () => {
        pauseAndResume();

        // It buffers.
        after(3000, 3.6);
        expect(announced()).toBe(3.6);
    });

    test('follows the speed of the player', () => {
        player.rate = 2;
        pauseAndResume();

        after(1000, 11.8);
        expect(announced()).toBeCloseTo(5.49);
    });

    test('goes on from a second pause that comes before the browser is right', () => {
        pauseAndResume();
        after(1000, 7.66);
        fire('PAUSE');

        expect(announced()).toBeCloseTo(4.49);

        after(2000, 7.66);
        fire('PLAY');
        after(500, 9.6);

        expect(announced()).toBeCloseTo(4.99);
    });

    // What was played at the old speed is not counted again at the new one.
    test('is the one of the browser once the speed changes', () => {
        player.rate = 2;
        pauseAndResume();
        after(5000, 13.49);
        player.rate = 1;
        fire('RATE_CHANGE');

        after(100, 13.59);
        expect(announced()).toBe(13.59);
    });

    // The browser never counts in more than the sound it has buffered: past
    // that, a gap is real.
    test('is the one of the browser some seconds later, whatever the gap', () => {
        pauseAndResume();

        after(10001, 20);
        expect(announced()).toBe(20);
    });
});

test.each(['SEEKING', 'REQUEST_SEEK', 'PLAYER_LOADING'])(
    'the position is the one of the browser after %s',
    (event) => {
        pauseAndResume();
        fire(event);

        after(100, 120);
        expect(announced()).toBe(120);
    }
);

test('a pause of the media before, during a load, says nothing of the next one', () => {
    fire('PLAYER_LOADING');
    player.time = 20;
    fire('PAUSE');
    fire('PLAYER_LOAD_COMPLETE');
    fire('PLAYING');

    after(100, 139);
    expect(announced()).toBe(139);
});

test('a seek during a pause moves the position at once', () => {
    player.time = 3.49;
    fire('PAUSE');
    fire('REQUEST_SEEK');
    player.time = 60;

    expect(announced()).toBe(60);
});
