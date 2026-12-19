import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import vectors from '../../__tests__/fixtures/sleep-timer.json';
import type { BusMessage, DataMessage } from '../../types/global';

const NAMESPACE = 'urn:x-cast:com.connectsdk';

type Listener = (event: {
    endedReason?: string;
    isBuffering?: boolean;
}) => void;

const mocks = vi.hoisted(() => ({
    // The player's position in the item, in seconds.
    position: 0,
    // Every message the receiver sent, in order, with the sender it went to.
    sent: [] as { message: BusMessage; senderId: string | undefined }[]
}));

// vi.mock is hoisted above the imports. The real modules start the receiver
// on import, which needs a DOM and the cast framework; the timer only needs
// what they export.
vi.mock('../../helpers', () => ({
    broadcastConnectionErrorMessage: vi.fn(),
    broadcastToMessageBus: (message: BusMessage): void => {
        mocks.sent.push({ message, senderId: window.senderId });
    },
    createStreamInfo: vi.fn(),
    getCurrentPositionTicks: (): number => mocks.position * 10000000,
    getPlayerStartTime: vi.fn(),
    getReportingParams: (): object => ({}),
    TicksPerSecond: 10000000
}));
vi.mock('../maincontroller', () => ({
    instantMix: vi.fn(),
    onStopPlayerBeforePlaybackDone: (): Promise<void> => Promise.resolve(),
    seek: vi.fn(),
    setAudioStreamIndex: vi.fn(),
    setSubtitleStreamIndex: vi.fn(),
    shuffle: vi.fn(),
    translateItems: vi.fn()
}));
vi.mock('../jellyfinActions', () => ({
    getLiveStream: vi.fn(),
    getPlaybackInfo: vi.fn(),
    load: vi.fn(),
    reportPlaybackProgress: vi.fn(),
    stopPingInterval: vi.fn()
}));
vi.mock('../documentManager', () => ({ DocumentManager: {} }));
vi.mock('../deviceprofileBuilder', () => ({ getDeviceProfile: vi.fn() }));

// A step of a case, one key each.
type Step =
    | { play: number }
    | { pause: number }
    | { end: boolean }
    | { request: { command: string; options: object } };

/**
 * A player that plays the items of the copy: its state, the item and the
 * listeners the receiver added, which it fires as the framework does.
 */
class FakePlayer {
    state = 'PAUSED';
    itemId: string | undefined = vectors.items[0].id;
    // Where each stop as Stop does left the item, in seconds.
    stops: number[] = [];
    private listeners = new Map<string, Listener[]>();

    addEventListener(types: string | string[], listener: Listener): void {
        for (const type of Array.isArray(types) ? types : [types]) {
            this.listeners.set(type, [
                ...(this.listeners.get(type) ?? []),
                listener
            ]);
        }
    }

    fire(type: string, event: Parameters<Listener>[0] = {}): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }

    getPlayerState(): string {
        return this.state;
    }

    getMediaInformation(): object | null {
        return this.itemId ? { customData: { itemId: this.itemId } } : null;
    }

    stop(): void {
        this.stops.push(mocks.position);
        this.state = 'IDLE';
        this.itemId = undefined;
        this.fire('MEDIA_FINISHED', { endedReason: 'STOPPED' });
    }
}

let player: FakePlayer;

/**
 * The modules, fresh, the timer listening to a new player.
 * @returns the command handler and the timer
 */
async function load(): Promise<{
    CommandHandler: typeof import('../commandHandler').CommandHandler;
    SleepTimer: typeof import('../sleepTimer').SleepTimer;
}> {
    const { CommandHandler } = await import('../commandHandler');
    const { SleepTimer } = await import('../sleepTimer');

    player = new FakePlayer();
    CommandHandler.configure(player as unknown as framework.PlayerManager);
    SleepTimer.install(player as unknown as framework.PlayerManager);

    return { CommandHandler, SleepTimer };
}

/**
 * A request as a sender sends it.
 * @param request - the command and its options
 * @param request.command - the command
 * @param request.options - its options
 * @returns the message
 */
const messageOf = (request: {
    command: string;
    options: object;
}): DataMessage =>
    ({ command: request.command, options: request.options }) as DataMessage;

/**
 * The sleep timer messages sent so far.
 * @returns their messages, in order
 */
const published = (): BusMessage[] =>
    mocks.sent
        .map((s) => s.message)
        .filter((message) => message.type === 'sleepTimer');

/**
 * Lets a number of seconds go by, the item playing: one time update a second,
 * as long as the player plays.
 * @param seconds - how long
 */
function play(seconds: number): void {
    // Nothing loaded plays: after a stop or an end with nothing next.
    if (!player.itemId) {
        return;
    }

    player.state = 'PLAYING';
    player.fire('PLAYING');

    for (let second = 0; second < seconds; second++) {
        if (player.state !== 'PLAYING') {
            return;
        }

        mocks.position += 1;
        vi.advanceTimersByTime(1000);

        if (player.state === 'PLAYING') {
            player.fire('TIME_UPDATE');
        }
    }
}

/**
 * Plays the steps of a case.
 * @param steps - the steps
 * @param CommandHandler - the handler the requests go to
 * @param SleepTimer - the timer, which the end of an item asks
 * @returns whether the last end of an item loaded the next one
 */
function run(
    steps: Step[],
    CommandHandler: typeof import('../commandHandler').CommandHandler,
    SleepTimer: typeof import('../sleepTimer').SleepTimer
): boolean | null {
    let next: boolean | null = null;

    for (const step of steps) {
        if ('play' in step) {
            play(step.play);
        } else if ('pause' in step) {
            if (player.state === 'PLAYING') {
                player.state = 'PAUSED';
                player.fire('PAUSE');
            }

            vi.advanceTimersByTime(step.pause * 1000);
        } else if ('end' in step) {
            player.state = 'IDLE';
            player.fire('ENDED');
            // What the receiver asks at the end of an item (onEnded).
            next = !SleepTimer.endsWithItem();
            player.fire('MEDIA_FINISHED', { endedReason: 'END_OF_STREAM' });

            const at = vectors.items.findIndex(
                (item) => item.id === player.itemId
            );

            // The next item loads at 0, or nothing does.
            player.itemId = next ? vectors.items[at + 1]?.id : undefined;
            mocks.position = 0;
        } else {
            CommandHandler.processMessage(
                messageOf(step.request),
                step.request.command
            );
        }
    }

    return next;
}

beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    mocks.sent.length = 0;
    mocks.position = 0;
    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: {
            events: {
                EventType: {
                    BUFFERING: 'BUFFERING',
                    ENDED: 'ENDED',
                    ERROR: 'ERROR',
                    MEDIA_FINISHED: 'MEDIA_FINISHED',
                    PAUSE: 'PAUSE',
                    PLAYER_LOAD_COMPLETE: 'PLAYER_LOAD_COMPLETE',
                    PLAYING: 'PLAYING',
                    SEEKED: 'SEEKED',
                    SEEKING: 'SEEKING',
                    TIME_UPDATE: 'TIME_UPDATE',
                    WAITING: 'WAITING'
                }
            },
            messages: {
                PlayerState: {
                    BUFFERING: 'BUFFERING',
                    IDLE: 'IDLE',
                    PAUSED: 'PAUSED',
                    PLAYING: 'PLAYING'
                }
            }
        }
    };
    global.window = {
        castReceiverContext: {
            sendCustomMessage: (
                namespace: string,
                senderId: string | undefined,
                message: BusMessage
            ): void => {
                expect(namespace).toBe(NAMESPACE);
                mocks.sent.push({ message, senderId });
            }
        },
        senderId: 'sender-1'
    } as unknown as Window & typeof globalThis;
});

afterEach(() => {
    vi.useRealTimers();
});

describe('the copy', () => {
    test.each(vectors.cases.map((c) => [c.name, c] as const))(
        '%s',
        async (_name, testCase) => {
            const { CommandHandler, SleepTimer } = await load();
            const { request, steps } = testCase.input;

            CommandHandler.processMessage(messageOf(request), request.command);

            const next = run(steps, CommandHandler, SleepTimer);

            expect(published()).toEqual(testCase.expected.messages);
            expect(player.stops).toEqual(
                testCase.expected.stop
                    ? [testCase.expected.stop.positionSeconds]
                    : []
            );
            expect(next).toBe(testCase.expected.next);
        }
    );
});

describe('the sleep timer', () => {
    const set = async (
        options: object
    ): Promise<{
        CommandHandler: typeof import('../commandHandler').CommandHandler;
        SleepTimer: typeof import('../sleepTimer').SleepTimer;
    }> => {
        const loaded = await load();

        loaded.CommandHandler.processMessage(
            messageOf({ command: 'SetSleepTimer', options }),
            'SetSleepTimer'
        );

        return loaded;
    };

    test('goes to every sender', async () => {
        await set({ mode: 'duration', seconds: 60 });

        // No sender id is a broadcast: a second phone shows the same timer.
        expect(mocks.sent.map((s) => [s.message.type, s.senderId])).toEqual([
            ['sleepTimer', undefined]
        ]);
    });

    test('stops its clock while the player buffers', async () => {
        await set({ mode: 'duration', seconds: 60 });
        play(30);
        player.state = 'BUFFERING';
        player.fire('BUFFERING', { isBuffering: true });
        vi.advanceTimersByTime(45000);

        expect(player.stops).toEqual([]);

        player.fire('BUFFERING', { isBuffering: false });
        play(30);

        expect(player.stops).toEqual([60]);
    });

    test('is not tripped by a seek past its position', async () => {
        await set({ mode: 'position', positionSeconds: 90 });
        play(20);
        player.fire('SEEKING');
        mocks.position = 120;
        player.fire('TIME_UPDATE');
        player.fire('SEEKED');
        play(10);

        expect(player.stops).toEqual([]);
    });

    // A transcoded stream seeks by loading itself again from the new place:
    // no SEEKING then, the item's load completes there.
    test('is not tripped by a seek that reloads the stream past its position', async () => {
        await set({ mode: 'position', positionSeconds: 90 });
        play(20);
        mocks.position = 120;
        player.fire('PLAYER_LOAD_COMPLETE');
        play(10);

        expect(player.stops).toEqual([]);
    });

    // setTimeout takes no wait past 2^31 - 1 ms (about 24.8 days): it would
    // fire at once.
    test('a duration past the longest wait of a timer still waits', async () => {
        await set({ mode: 'duration', seconds: 3000000 });
        play(5);

        expect(player.stops).toEqual([]);
        expect(published().map((m) => m.data)).toEqual([
            { expired: false, mode: 'duration', remainingSeconds: 3000000 }
        ]);
    });

    test('a position stops the item it was set on only', async () => {
        await set({ mode: 'position', positionSeconds: 90 });
        play(20);
        // Another item took its place without an end: a PlayNow or a Next.
        player.itemId = 'b';
        mocks.position = 0;
        play(100);

        expect(player.stops).toEqual([]);
        expect(published().map((m) => m.data)).toEqual([
            { expired: false, mode: 'position', remainingSeconds: null },
            { expired: false, mode: 'off', remainingSeconds: null }
        ]);
    });

    test.each([
        ['an unknown mode', { mode: 'chapter' }],
        ['a duration of no time', { mode: 'duration', seconds: 0 }],
        ['a duration that is not a number', { mode: 'duration', seconds: '9' }],
        ['a position below zero', { mode: 'position', positionSeconds: -1 }]
    ])(
        'a request it cannot read leaves the timer as it is, and says so: %s',
        async (_name, options) => {
            const { CommandHandler } = await set({
                mode: 'duration',
                seconds: 60
            });

            play(10);
            mocks.sent.length = 0;
            CommandHandler.processMessage(
                messageOf({ command: 'SetSleepTimer', options }),
                'SetSleepTimer'
            );

            expect(published().map((m) => m.data)).toEqual([
                { expired: false, mode: 'duration', remainingSeconds: 50 }
            ]);
        }
    );

    test('a time left in part of a second shows as the whole second', async () => {
        const { CommandHandler } = await set({ mode: 'duration', seconds: 60 });

        player.state = 'PLAYING';
        player.fire('PLAYING');
        vi.advanceTimersByTime(1500);
        mocks.sent.length = 0;
        CommandHandler.processMessage(
            messageOf({ command: 'GetCapabilities', options: {} }),
            'GetCapabilities'
        );

        expect(published().map((m) => m.data)).toEqual([
            { expired: false, mode: 'duration', remainingSeconds: 59 }
        ]);
    });

    test('goes out after the capabilities answer', async () => {
        const { CommandHandler } = await set({ mode: 'endOfItem' });

        mocks.sent.length = 0;
        CommandHandler.processMessage(
            messageOf({ command: 'GetCapabilities', options: {} }),
            'GetCapabilities'
        );

        expect(mocks.sent.map((s) => s.message.type)).toEqual([
            'capabilities',
            'sleepTimer'
        ]);
    });

    test('is announced in the capabilities', async () => {
        const { Capabilities } = await import('../capabilities');

        expect(Capabilities.getFeatures()).toHaveProperty('sleepTimer', {});
    });
});
